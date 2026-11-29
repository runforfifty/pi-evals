/**
 * The exec broker behind a sandboxed trial's `./run-in-image`: one per run. A request is a trial's token line, then
 * one JSON line holding an argv array. The token is checked before the argv is read. The broker then runs one fixed
 * command: `docker run --rm --network none` on the task's image, with the trial's work tree mounted read-only at
 * /work and copied over the image's work dir, and the argv passed as separate arguments to `"$@"`. Pi-evals chooses
 * the image, mounts and limits; the trial chooses only the argv, which never reaches a shell as text.
 *
 * Every registration gets its own id: its containers are labelled with it, stopped by the ids Docker wrote to their
 * cidfiles, and confirmed gone. A registration's deadline (the trial's) revokes its token and stops its containers.
 *
 * Replies are NDJSON frames: `{"o": b64}` stdout, `{"e": b64}` stderr, then `{"x": exit}` or `{"err": message}`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cidOf, confirmGone, dockerAsync, ownerId } from "./container.ts";
import { closeServer, type Endpoint, listen } from "./listen.ts";

export interface ExecTarget {
	trial: string;
	image: string;
	/** The host path of the trial's work tree, mounted read-only at /work. */
	workDir: string;
	/** The image's work dir the tree is copied into (default /app). */
	workdir?: string;
	platform?: string;
	memory?: string;
	/** The trial's absolute deadline (epoch ms): then the token is revoked and its containers stopped. */
	deadline?: number;
}

export interface Revoked {
	/** Docker confirmed every container of the registration gone. */
	confirmed: boolean;
	/** Container ids or names Docker still had. */
	leftovers: string[];
}

export interface ExecBroker {
	endpoint: Endpoint;
	register(target: ExecTarget): string;
	/** Revoke the token: close its connections, stop its containers by id, and confirm them gone. */
	unregister(token: string): Promise<Revoked>;
	/** Commands run per trial so far. */
	runs(trial: string): number;
	close(): Promise<void>;
}

const MAX_TOKEN_LINE = 256;
/** The argv line, and one argument of it, at most. */
export const MAX_ARGV_BYTES = 1 << 20;
export const MAX_ARG_BYTES = 128 << 10;
const MAX_ARGC = 4096;
const MAX_CONCURRENT = 4;
/** Output (stdout plus stderr) one call may send back. */
export const DEFAULT_MAX_OUTPUT = 64 << 20;
/** Token and argv must arrive within this. */
export const DEFAULT_HANDSHAKE_MS = 10_000;
/** Connections open at once (pending or running), across trials. */
const MAX_SOCKETS = 256;
// Copies the trial's tree over the image's work dir, then runs the argv as given ("$@"): no word splitting, no eval.
// No capabilities: ownership is not kept (root without CAP_CHOWN cannot give files to the host uid), modes and times are.
const SCRIPT = 'cd -- "$1" || { echo "pi-evals: work dir $1 missing in the image" >&2; exit 125; }; shift; cp -R --preserve=mode,timestamps /work/. . || exit 125; rm -rf .exp-check; exec "$@"';
/** Processes one exec container may run at once. */
export const EXEC_PIDS_LIMIT = "2048";

/** A label-safe form of a trial key. */
export const labelOf = (trial: string) => trial.replace(/[^A-Za-z0-9_.-]/g, "_");

/** The argv the request carries, or why it is refused. */
export function parseArgv(line: string): string[] | { refused: string } {
	let v: unknown;
	try {
		v = JSON.parse(line);
	} catch {
		return { refused: "argv is not JSON" };
	}
	if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ARGC) return { refused: "argv must be a non-empty array" };
	if (!v.every((a) => typeof a === "string" && !a.includes("\0"))) return { refused: "argv must hold strings without NUL" };
	if (v.some((a: string) => Buffer.byteLength(a) > MAX_ARG_BYTES)) return { refused: "argument too long" };
	return v as string[];
}

/** The fixed docker command for one request: everything but the trailing argv is pi-evals'. */
export function execDockerArgs(t: ExecTarget, argv: string[], name: string, id = labelOf(t.trial), cidfile?: string, storageSize?: string): string[] {
	return [
		"run", "--rm", "--name", name,
		...(cidfile ? ["--cidfile", cidfile] : []),
		"--network", "none",
		// Output comes back over attach and the broker socket; Docker keeps no copy of it.
		"--log-driver", "none",
		// A hard size for the writable layer where the storage driver takes one; elsewhere it is polled.
		...(storageSize ? ["--storage-opt", `size=${storageSize}`] : []),
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", EXEC_PIDS_LIMIT,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-exec=${id}`, "--label", `pi-evals-owner=${ownerId()}`,
		"--platform", t.platform ?? "linux/amd64",
		"--memory", t.memory ?? "4g",
		"-v", `${t.workDir}:/work:ro`,
		"--entrypoint", "bash",
		t.image,
		"-c", SCRIPT, "bash", t.workdir ?? "/app",
		...argv,
	];
}

/**
 * Read one line of at most `max` bytes from the socket; resolves with the line and whatever came after it, or
 * undefined when the line is longer than `max` (wherever its newline is) or the socket ends first.
 */
function readLine(socket: Socket, max: number, pending: Buffer): Promise<{ line: string; rest: Buffer } | undefined> {
	return new Promise((resolve) => {
		let buf = pending;
		const check = () => {
			const i = buf.indexOf(10);
			if (i > max || (i < 0 && buf.length > max)) {
				cleanup();
				resolve(undefined);
				return true;
			}
			if (i >= 0) {
				cleanup();
				resolve({ line: buf.subarray(0, i).toString("utf8"), rest: buf.subarray(i + 1) });
				return true;
			}
			return false;
		};
		const onData = (d: Buffer) => {
			buf = Buffer.concat([buf, d]);
			check();
		};
		const onEnd = () => {
			cleanup();
			resolve(undefined);
		};
		const cleanup = () => {
			socket.off("data", onData);
			socket.off("end", onEnd);
			socket.off("close", onEnd);
			socket.pause();
		};
		if (check()) return;
		socket.on("data", onData);
		socket.on("end", onEnd);
		socket.on("close", onEnd);
		socket.resume();
	});
}

interface Live {
	child: ChildProcess;
	name: string;
	cidfile: string;
	exited: boolean;
}

interface Registration {
	target: ExecTarget;
	/** Unique per registration: two runs' same task, arm and rep never share it. */
	id: string;
	sockets: Set<Socket>;
	live: Set<Live>;
	timer?: NodeJS.Timeout;
	revoking?: Promise<Revoked>;
	/** The revocation's result, kept until the trial collects it with unregister(). */
	result?: Revoked;
	/** Why the registration was revoked, when its callers are told (the deadline). */
	notice?: string;
}

export async function startExecBroker(options: {
	listen: { kind: "unix"; path: string } | { kind: "tcp" };
	docker?: string;
	env?: NodeJS.ProcessEnv;
	onEvent?: (e: Record<string, unknown>) => void;
	maxOutputBytes?: number;
	handshakeMs?: number;
	/** How long to wait for Docker to confirm a stopped container gone (default 60 s). */
	confirmMs?: number;
	/** `--storage-opt size=` for every exec container, where the storage driver takes it (see detectStorageOpt). */
	storageSize?: string;
	/** Without storageSize: a container whose writable layer passes this many bytes is stopped (polled). */
	layerBytes?: number;
	layerPollMs?: number;
	/** The run's stop signal: every registration is revoked (its callers told why), and no command starts after it. */
	stop?: AbortSignal;
}): Promise<ExecBroker> {
	const docker = options.docker ?? "docker";
	const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
	const handshakeMs = options.handshakeMs ?? DEFAULT_HANDSHAKE_MS;
	const regs = new Map<string, Registration>();
	const counts = new Map<string, number>();
	const sockets = new Set<Socket>();
	// Made on the first command, so a broker that runs none leaves nothing behind.
	let cidDir: string | undefined;
	const cidPath = (name: string) => join((cidDir ??= mkdtempSync(join(tmpdir(), "pi-evals-cid-"))), `${name}.cid`);
	const emit = (e: Record<string, unknown>) => options.onEvent?.({ at: new Date().toISOString(), ...e });

	/** Stop one container by the id Docker gave it (its name before it has one) and confirm it gone. */
	const stopLive = async (l: Live): Promise<string | undefined> => {
		if (!l.exited) l.child.kill("SIGKILL");
		const ref = cidOf(l.cidfile) ?? l.name;
		const gone = await confirmGone(ref, docker, options.env, options.confirmMs);
		rmSync(l.cidfile, { force: true });
		return gone ? undefined : ref;
	};

	/** Revoke a token: refuse it at once, stop its containers and confirm them gone, then close its connections. */
	const revoke = (token: string, why: string, notify = false): Promise<Revoked> => {
		const reg = regs.get(token);
		if (!reg) return Promise.resolve({ confirmed: true, leftovers: [] });
		if (reg.revoking) return reg.revoking;
		clearTimeout(reg.timer);
		if (notify) reg.notice = `pi-evals exec broker: ${why}`;
		reg.revoking = (async () => {
			emit({ trial: reg.target.trial, revoked: why });
			const leftovers = (await Promise.all([...reg.live].map(stopLive))).filter((x): x is string => Boolean(x));
			for (const s of reg.sockets) {
				if (reg.notice && !s.destroyed && !s.writableEnded) s.end(`${JSON.stringify({ err: reg.notice })}\n`);
				else if (!reg.notice) s.destroy();
			}
			// Anything of this registration Docker still lists (its label is unique to it).
			const listed = await dockerAsync(docker, ["ps", "-aq", "--filter", `label=pi-evals-exec=${reg.id}`], { env: options.env, timeoutMs: 30_000 });
			for (const id of listed.stdout.split("\n").filter(Boolean)) {
				if (leftovers.some((l) => l === id || id.startsWith(l) || l.startsWith(id))) continue;
				if (!(await confirmGone(id, docker, options.env, options.confirmMs))) leftovers.push(id);
			}
			if (listed.status !== 0) leftovers.push(`exec containers of ${reg.target.trial} (docker ps failed)`);
			// Kept in regs until unregister() collects it: a failed deadline cleanup must reach the trial.
			const r = { confirmed: leftovers.length === 0, leftovers };
			reg.result = r;
			if (!r.confirmed) emit({ trial: reg.target.trial, leftovers });
			return r;
		})();
		return reg.revoking;
	};
	const live = (token: string) => {
		const reg = regs.get(token);
		return reg && !reg.revoking ? reg : undefined;
	};

	const server = createServer((socket) => {
		socket.pause();
		socket.on("error", () => socket.destroy());
		if (sockets.size >= MAX_SOCKETS) return socket.destroy();
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		// The token and argv must arrive in time; a silent or slow client is cut off.
		const deadline = setTimeout(() => socket.destroy(), handshakeMs);
		deadline.unref();
		socket.on("close", () => clearTimeout(deadline));
		const frame = (f: Record<string, unknown>) => (socket.destroyed ? true : socket.write(`${JSON.stringify(f)}\n`));
		const refuse = (why: string) => {
			clearTimeout(deadline);
			emit({ denied: why });
			frame({ err: `pi-evals exec broker: refused (${why})` });
			socket.end();
		};
		const serve = async () => {
			const first = await readLine(socket, MAX_TOKEN_LINE, Buffer.alloc(0));
			const token = first?.line.trim() ?? "";
			const reg0 = first ? live(token) : undefined;
			if (!first || !reg0) return refuse("token");
			reg0.sockets.add(socket);
			socket.on("close", () => reg0.sockets.delete(socket));
			const second = await readLine(socket, MAX_ARGV_BYTES, first.rest);
			if (socket.destroyed) return;
			if (!second) return refuse("argv too long or missing");
			const argv = parseArgv(second.line);
			if (!Array.isArray(argv)) return refuse(argv.refused);
			// The token may have been revoked (or its deadline passed) while the argv was on its way.
			const reg = live(token);
			if (!reg || (reg.target.deadline !== undefined && Date.now() >= reg.target.deadline)) return refuse("token");
			if (options.stop?.aborted) return refuse("run stopped");
			if ([...reg.live].filter((l) => !l.exited).length >= MAX_CONCURRENT) return refuse("too many commands at once");
			clearTimeout(deadline);
			const name = `pi-evals-exec-${reg.id}-${randomBytes(4).toString("hex")}`;
			const cidfile = cidPath(name);
			let child: ChildProcess;
			try {
				child = spawn(docker, execDockerArgs(reg.target, argv, name, reg.id, cidfile, options.storageSize), { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				frame({ err: `docker: ${error instanceof Error ? error.message : String(error)}` });
				socket.end();
				return;
			}
			const entry: Live = { child, name, cidfile, exited: false };
			reg.live.add(entry);
			counts.set(reg.target.trial, (counts.get(reg.target.trial) ?? 0) + 1);
			emit({ trial: reg.target.trial, argc: argv.length });
			let sent = 0;
			let over = false;
			const forward = (key: "o" | "e") => (d: Buffer) => {
				if (over) return;
				if (sent + d.length > maxOutput) {
					over = true;
					d = d.subarray(0, Math.max(0, maxOutput - sent));
					if (d.length) frame({ [key]: d.toString("base64") });
					frame({ err: `pi-evals exec broker: output limit (${maxOutput} bytes) reached; the command was stopped` });
					void stopLive(entry).then(() => socket.end());
					return;
				}
				sent += d.length;
				// Backpressure: a slow reader holds the command's output in its pipe, not in the host's memory.
				if (!frame({ [key]: d.toString("base64") })) {
					child.stdout?.pause();
					child.stderr?.pause();
					socket.once("drain", () => {
						child.stdout?.resume();
						child.stderr?.resume();
					});
				}
			};
			child.stdout?.on("data", forward("o"));
			child.stderr?.on("data", forward("e"));
			// No hard layer size here: poll the writable layer and stop the command past the cap.
			let polling = false;
			const polls = new AbortController();
			const layerTimer =
				!options.storageSize && options.layerBytes
					? setInterval(() => {
							const ref = cidOf(cidfile);
							if (polling || entry.exited || over || !ref) return;
							polling = true;
							void dockerAsync(docker, ["inspect", "--size", "-f", "{{.SizeRw}}", ref], { env: options.env, timeoutMs: 30_000, signal: polls.signal }).then((r) => {
								polling = false;
								const size = Number(r.stdout.trim());
								if (r.status !== 0 || !Number.isFinite(size) || size <= (options.layerBytes as number) || entry.exited || over) return;
								over = true;
								emit({ trial: reg.target.trial, layerBytes: size });
								frame({ err: `pi-evals exec broker: the container's writable layer grew past ${options.layerBytes} bytes; the command was stopped` });
								void stopLive(entry).then(() => socket.end());
							});
						}, options.layerPollMs ?? 5000)
					: undefined;
			const finish = () => {
				clearInterval(layerTimer);
				polls.abort();
				entry.exited = true;
				reg.live.delete(entry);
				rmSync(cidfile, { force: true });
			};
			child.on("error", (error) => {
				finish();
				frame({ err: `docker: ${error.message}` });
				socket.end();
			});
			child.on("close", (code, signal) => {
				if (entry.exited) return;
				finish();
				// Revoked at the deadline: the revocation tells the caller once the container is confirmed gone.
				// Stopped over a cap: that path ends the socket once the container is confirmed gone.
				if (reg.notice || over) return;
				if (!over) frame({ x: code ?? (signal ? 128 + 9 : 1) });
				socket.end();
			});
			// The caller went away (its tool call was cancelled): stop the container, not only the CLI.
			socket.on("close", () => {
				if (entry.exited || !reg.live.has(entry)) return;
				emit({ trial: reg.target.trial, cancelled: true });
				void stopLive(entry).then((left) => {
					reg.live.delete(entry);
					if (left) emit({ trial: reg.target.trial, leftovers: [left] });
				});
			});
			socket.resume();
		};
		serve().catch((error) => {
			emit({ error: error instanceof Error ? error.message : String(error) });
			socket.destroy();
		});
	});

	const stopAll = () => {
		for (const t of regs.keys()) void revoke(t, `run stopped: ${String(options.stop?.reason)}; the command was stopped`, true);
	};
	options.stop?.addEventListener("abort", stopAll, { once: true });
	const endpoint = await listen(server, options.listen);
	return {
		endpoint,
		register(target) {
			const token = randomBytes(24).toString("hex");
			const reg: Registration = { target, id: randomBytes(8).toString("hex"), sockets: new Set(), live: new Set() };
			regs.set(token, reg);
			if (target.deadline !== undefined) {
				reg.timer = setTimeout(() => void revoke(token, "trial deadline reached; the command was stopped", true), Math.max(0, target.deadline - Date.now()));
				reg.timer.unref();
			}
			if (options.stop?.aborted) void revoke(token, `run stopped: ${String(options.stop.reason)}`, true);
			return token;
		},
		// The stored result of an earlier (deadline) revocation, or a new one; an unknown token is never "confirmed".
		async unregister(token) {
			if (!regs.has(token)) return { confirmed: false, leftovers: ["unknown exec registration"] };
			const r = await revoke(token, "token revoked");
			regs.delete(token);
			return r;
		},
		runs: (trial) => counts.get(trial) ?? 0,
		async close() {
			options.stop?.removeEventListener("abort", stopAll);
			await Promise.all([...regs.keys()].map((t) => revoke(t, "broker closed")));
			regs.clear();
			for (const s of sockets) s.destroy();
			await closeServer(server);
			if (cidDir) rmSync(cidDir, { recursive: true, force: true });
		},
	};
}
