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
const MAX_ARGV_BYTES = 1 << 20;
const MAX_CONCURRENT = 4;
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
	if (!Array.isArray(v) || v.length === 0 || v.length > 4096) return { refused: "argv must be a non-empty array" };
	if (!v.every((a) => typeof a === "string" && !a.includes("\0"))) return { refused: "argv must hold strings without NUL" };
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

/** Read one line of at most `max` bytes from the socket; resolves with the line and whatever came after it. */
function readLine(socket: Socket, max: number, pending: Buffer): Promise<{ line: string; rest: Buffer } | undefined> {
	return new Promise((resolve) => {
		let buf = pending;
		const check = () => {
			const i = buf.indexOf(10);
			if (i >= 0) {
				cleanup();
				resolve({ line: buf.subarray(0, i).toString("utf8"), rest: buf.subarray(i + 1) });
				return true;
			}
			if (buf.length > max) {
				cleanup();
				resolve(undefined);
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

export async function startExecBroker(options: { listen: { kind: "unix"; path: string } | { kind: "tcp" }; docker?: string; env?: NodeJS.ProcessEnv; onEvent?: (e: Record<string, unknown>) => void }): Promise<ExecBroker> {
	const docker = options.docker ?? "docker";
	const targets = new Map<string, ExecTarget>();
	const live = new Map<string, Set<{ child: ChildProcess; name: string }>>();
	const counts = new Map<string, number>();
	const emit = (e: Record<string, unknown>) => options.onEvent?.({ at: new Date().toISOString(), ...e });
	const removeContainer = (name: string) => spawnSync(docker, ["rm", "-f", name], { env: options.env, stdio: "ignore", timeout: 30_000 });

	const server = createServer((socket) => {
		socket.pause();
		socket.on("error", () => socket.destroy());
		const frame = (f: Record<string, unknown>) => {
			if (!socket.destroyed) socket.write(`${JSON.stringify(f)}\n`);
		};
		const refuse = (why: string) => {
			emit({ denied: why });
			frame({ err: `pi-evals exec broker: refused (${why})` });
			socket.end();
		};
		void (async () => {
			const first = await readLine(socket, MAX_TOKEN_LINE, Buffer.alloc(0));
			const target = first ? targets.get(first.line.trim()) : undefined;
			if (!first || !target) return refuse("token");
			const second = await readLine(socket, MAX_ARGV_BYTES, first.rest);
			if (!second) return refuse("argv too long or missing");
			const argv = parseArgv(second.line);
			if (!Array.isArray(argv)) return refuse(argv.refused);
			const mine = live.get(target.trial) ?? new Set();
			live.set(target.trial, mine);
			if (mine.size >= MAX_CONCURRENT) return refuse("too many commands at once");
			const name = `pi-evals-exec-${labelOf(target.trial)}-${randomBytes(4).toString("hex")}`;
			const child = spawn(docker, execDockerArgs(target, argv, name), { env: options.env, stdio: ["ignore", "pipe", "pipe"] });
			const entry = { child, name };
			mine.add(entry);
			counts.set(target.trial, (counts.get(target.trial) ?? 0) + 1);
			emit({ trial: target.trial, argc: argv.length });
			let exited = false;
			child.stdout?.on("data", (d: Buffer) => frame({ o: d.toString("base64") }));
			child.stderr?.on("data", (d: Buffer) => frame({ e: d.toString("base64") }));
			child.on("error", (error) => {
				exited = true;
				mine.delete(entry);
				frame({ err: `docker: ${error.message}` });
				socket.end();
			});
			child.on("close", (code, signal) => {
				exited = true;
				mine.delete(entry);
				frame({ x: code ?? (signal ? 128 + 9 : 1) });
				socket.end();
			});
			// The caller went away (its tool call was cancelled): stop the container, not only the CLI.
			socket.on("close", () => {
				if (exited) return;
				child.kill("SIGKILL");
				removeContainer(name);
			});
			socket.resume();
		})();
	});

	const endpoint = await listen(server, options.listen);
	const dropTrial = (trial: string) => {
		for (const { child, name } of live.get(trial) ?? []) {
			child.kill("SIGKILL");
			removeContainer(name);
		}
		live.delete(trial);
		const left = spawnSync(docker, ["ps", "-aq", "--filter", `label=pi-evals-exec=${labelOf(trial)}`], { env: options.env, encoding: "utf8", timeout: 30_000 });
		for (const id of (left.stdout ?? "").split("\n").filter(Boolean)) removeContainer(id);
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
			if (t && ![...targets.values()].some((o) => o.trial === t.trial)) dropTrial(t.trial);
		},
		runs: (trial) => counts.get(trial) ?? 0,
		async close() {
			for (const t of new Set([...targets.values()].map((x) => x.trial))) dropTrial(t);
			targets.clear();
			await closeServer(server);
		},
	};
}
