/**
 * The exec broker behind a sandboxed trial's `./run-in-image`: one per run. A request is a trial's token line, then
 * one JSON line holding an argv array. The token is checked before the argv is read. The broker then runs one fixed
 * command: `docker run --rm --network none` on the task's image, with the trial's work tree mounted read-only at
 * /work and copied over the image's work dir, and the argv passed as separate arguments to `"$@"`. Pi-evals chooses
 * the image, mounts and limits; the trial chooses only the argv, which never reaches a shell as text.
 *
 * Replies are NDJSON frames: `{"o": b64}` stdout, `{"e": b64}` stderr, then `{"x": exit}` or `{"err": message}`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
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
}

export interface ExecBroker {
	endpoint: Endpoint;
	register(target: ExecTarget): string;
	/** Forget the token and remove every container its trial still has. */
	unregister(token: string): void;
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
const SCRIPT = 'cd -- "$1" || exit 125; shift; cp -a /work/. . || exit 125; rm -rf .exp-check; exec "$@"';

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
export function execDockerArgs(t: ExecTarget, argv: string[], name: string): string[] {
	return [
		"run", "--rm", "--name", name,
		"--network", "none",
		"--label", "pi-evals-trial=1", "--label", `pi-evals-exec=${labelOf(t.trial)}`, "--label", `pi-evals-pid=${process.pid}`,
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

export async function startExecBroker(options: {
	listen: { kind: "unix"; path: string } | { kind: "tcp" };
	docker?: string;
	env?: NodeJS.ProcessEnv;
	onEvent?: (e: Record<string, unknown>) => void;
	maxOutputBytes?: number;
	handshakeMs?: number;
}): Promise<ExecBroker> {
	const docker = options.docker ?? "docker";
	const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
	const handshakeMs = options.handshakeMs ?? DEFAULT_HANDSHAKE_MS;
	const targets = new Map<string, ExecTarget>();
	const live = new Map<string, Set<{ child: ChildProcess; name: string }>>();
	const counts = new Map<string, number>();
	/** Every open connection, and those that presented each token (pending or running). */
	const sockets = new Set<Socket>();
	const byToken = new Map<string, Set<Socket>>();
	const emit = (e: Record<string, unknown>) => options.onEvent?.({ at: new Date().toISOString(), ...e });
	// Cleanup never throws: a docker CLI that cannot start must not take the broker down.
	const docker0 = (args: string[]) => {
		try {
			return spawnSync(docker, args, { env: options.env, encoding: "utf8", timeout: 30_000 }).stdout ?? "";
		} catch {
			return "";
		}
	};
	const removeContainer = (name: string) => docker0(["rm", "-f", name]);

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
			if (!first || !targets.has(token)) return refuse("token");
			const mineSockets = byToken.get(token) ?? new Set<Socket>();
			byToken.set(token, mineSockets);
			mineSockets.add(socket);
			socket.on("close", () => mineSockets.delete(socket));
			const second = await readLine(socket, MAX_ARGV_BYTES, first.rest);
			if (socket.destroyed) return;
			if (!second) return refuse("argv too long or missing");
			const argv = parseArgv(second.line);
			if (!Array.isArray(argv)) return refuse(argv.refused);
			// The token may have been revoked while the argv was on its way.
			const target = targets.get(token);
			if (!target) return refuse("token");
			const mine = live.get(target.trial) ?? new Set();
			live.set(target.trial, mine);
			if (mine.size >= MAX_CONCURRENT) return refuse("too many commands at once");
			clearTimeout(deadline);
			const name = `pi-evals-exec-${labelOf(target.trial)}-${randomBytes(4).toString("hex")}`;
			let child: ChildProcess;
			try {
				child = spawn(docker, execDockerArgs(target, argv, name), { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				frame({ err: `docker: ${error instanceof Error ? error.message : String(error)}` });
				socket.end();
				return;
			}
			const entry = { child, name };
			mine.add(entry);
			counts.set(target.trial, (counts.get(target.trial) ?? 0) + 1);
			emit({ trial: target.trial, argc: argv.length });
			let exited = false;
			let sent = 0;
			let over = false;
			const stop = () => {
				child.kill("SIGKILL");
				removeContainer(name);
			};
			const forward = (key: "o" | "e") => (d: Buffer) => {
				if (over) return;
				if (sent + d.length > maxOutput) {
					over = true;
					d = d.subarray(0, Math.max(0, maxOutput - sent));
					if (d.length) frame({ [key]: d.toString("base64") });
					frame({ err: `pi-evals exec broker: output limit (${maxOutput} bytes) reached; the command was stopped` });
					stop();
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
			child.on("error", (error) => {
				exited = true;
				mine.delete(entry);
				frame({ err: `docker: ${error.message}` });
				socket.end();
			});
			child.on("close", (code, signal) => {
				exited = true;
				mine.delete(entry);
				if (!over) frame({ x: code ?? (signal ? 128 + 9 : 1) });
				socket.end();
			});
			// The caller went away (its tool call was cancelled, or its token revoked): stop the container too.
			socket.on("close", () => {
				if (!exited) stop();
			});
			socket.resume();
		};
		serve().catch((error) => {
			emit({ error: error instanceof Error ? error.message : String(error) });
			socket.destroy();
		});
	});

	const endpoint = await listen(server, options.listen);
	const dropTrial = (trial: string) => {
		for (const { child, name } of live.get(trial) ?? []) {
			child.kill("SIGKILL");
			removeContainer(name);
		}
		live.delete(trial);
		for (const id of docker0(["ps", "-aq", "--filter", `label=pi-evals-exec=${labelOf(trial)}`]).split("\n").filter(Boolean)) removeContainer(id);
	};
	const dropToken = (token: string) => {
		for (const s of byToken.get(token) ?? []) s.destroy();
		byToken.delete(token);
	};
	return {
		endpoint,
		register(target) {
			const token = randomBytes(24).toString("hex");
			targets.set(token, target);
			return token;
		},
		unregister(token) {
			const t = targets.get(token);
			targets.delete(token);
			dropToken(token);
			if (t && ![...targets.values()].some((o) => o.trial === t.trial)) dropTrial(t.trial);
		},
		runs: (trial) => counts.get(trial) ?? 0,
		async close() {
			for (const t of new Set([...targets.values()].map((x) => x.trial))) dropTrial(t);
			for (const token of [...byToken.keys()]) dropToken(token);
			targets.clear();
			for (const s of sockets) s.destroy();
			await closeServer(server);
		},
	};
}
