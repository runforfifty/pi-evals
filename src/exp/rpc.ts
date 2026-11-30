/**
 * Drive one dispatching main in `pi --mode rpc` (LF-framed JSONL on stdin/stdout): send the prompt; on each
 * `agent_settled` ask `/exp-busy` whether children are still out; while they are, keep reading (a child's result
 * starts the next turn); once not busy for a short grace, send the suite's follow-up once and wait again; then close
 * stdin and wait for pi to exit. Dialogs are cancelled. The timeout kills the main's process group.
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { CappedFile, type DiskBudget } from "./sandbox/budget.ts";

/** Bytes of the main's stderr kept in memory, whatever the file cap: the dispatch entry's report is its last line. */
const STDERR_TAIL = 16 * 1024;

export const BUSY_COMMAND = "/exp-busy";
/** The notify text `/exp-busy` answers with: `exp-busy {"busy":…}`. */
export const BUSY_PREFIX = "exp-busy ";

export interface RpcRun {
	exit: number | null;
	signal: string | null;
	timedOut: boolean;
	followedUp: boolean;
	/** Time spent settled while children were still out. */
	waitedMs: number;
	probes: number;
	/** A command pi refused, or a probe pi did not treat as a command (no exp-dispatch extension). */
	error?: string;
	/** The end of the main's stderr. */
	stderrTail: string;
	/** Why the runner killed the main, if it did: its deadline, its exit grace after stdin closed, or an abort (halt). */
	forcedStop?: "deadline" | "exit-grace" | "abort";
}

export interface RpcOptions {
	bin: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	trialDir: string;
	timeoutMs: number;
	prompt: string;
	followUp?: string;
	/** Quiet time after a not-busy answer before the run counts as finished (a just-delivered result may start a turn). */
	graceMs?: number;
	/** Time pi gets to exit after stdin closes, before it is killed. */
	exitMs?: number;
	/** Sandboxed trials: events and stderr reach the host capped, and count against the run's disk budget. */
	capped?: { eventBytes: number; stderrBytes: number; budget?: DiskBudget };
	/** A stop (the run's, the disk watcher's) ends the main as its deadline does, without counting as a timeout. */
	halt?: AbortSignal;
	/** Called once before the main is killed (the sandbox removes its container). */
	onKill?: () => void;
}

const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export function runRpc(o: RpcOptions): Promise<RpcRun> {
	return new Promise((resolve, reject) => {
		const child = spawn(o.bin, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
		const eventsFile = join(o.trialDir, "events.jsonl");
		const stderrFile = join(o.trialDir, "stderr.txt");
		const events = o.capped ? new CappedFile(eventsFile, o.capped.eventBytes, o.capped.budget) : createWriteStream(eventsFile);
		const stderr = o.capped ? new CappedFile(stderrFile, o.capped.stderrBytes, o.capped.budget) : createWriteStream(stderrFile);
		const r: RpcRun = { exit: null, signal: null, timedOut: false, followedUp: false, waitedMs: 0, probes: 0, stderrTail: "" };
		child.stderr.on("data", (d: Buffer) => {
			stderr.write(d);
			r.stderrTail = (r.stderrTail + d.toString("utf8")).slice(-STDERR_TAIL);
		});
		let seq = 0;
		let phase: "first" | "follow" | "closing" = "first";
		let running = false;
		/** The latest probe id; answers to older probes, or probes sent before a new run started, are ignored. */
		let probe: string | undefined;
		let busySince: number | undefined;
		let grace: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;
		const send = (record: Record<string, unknown>) => {
			if (!child.stdin.writable) return;
			child.stdin.write(`${JSON.stringify(record)}\n`);
		};
		let killed = false;
		const kill = (why: NonNullable<RpcRun["forcedStop"]>) => {
			if (killed) return;
			killed = true;
			r.forcedStop = why;
			o.onKill?.();
			for (const [signal, after] of [["SIGTERM", 0], ["SIGKILL", 10_000]] as const) {
				setTimeout(() => {
					try {
						process.kill(-(child.pid as number), signal);
					} catch {}
				}, after).unref();
			}
		};
		const close = () => {
			phase = "closing";
			if (grace) clearTimeout(grace);
			child.stdin.end();
			killTimer = setTimeout(() => kill("exit-grace"), o.exitMs ?? 60_000);
			killTimer.unref();
		};
		const fail = (error: string) => {
			r.error ??= error;
			close();
		};
		const idleDone = () => {
			if (phase === "first" && o.followUp) {
				phase = "follow";
				r.followedUp = true;
				send({ id: `prompt-${++seq}`, type: "prompt", message: o.followUp });
			} else if (phase !== "closing") close();
		};
		const askBusy = () => {
			probe = `busy-${++seq}`;
			r.probes++;
			send({ id: probe, type: "prompt", message: BUSY_COMMAND });
		};
		const onRecord = (rec: Record<string, unknown>) => {
			switch (rec.type) {
				case "agent_start":
					running = true;
					probe = undefined;
					if (grace) clearTimeout(grace);
					grace = undefined;
					if (busySince !== undefined) r.waitedMs += Date.now() - busySince;
					busySince = undefined;
					return;
				case "agent_settled":
					running = false;
					if (phase !== "closing") askBusy();
					return;
				case "response": {
					const id = String(rec.id ?? "");
					if (rec.success === false) return fail(`${rec.command}: ${String(rec.error ?? "refused")}`);
					const disposition = (rec.data as Record<string, unknown> | undefined)?.disposition;
					if (id.startsWith("busy-") && disposition !== "handled") return fail(`${BUSY_COMMAND} was not handled as a command (disposition ${String(disposition)}): the exp-dispatch extension is not loaded`);
					if (id.startsWith("prompt-") && disposition === "handled") idleDone();
					return;
				}
				case "extension_ui_request": {
					if (DIALOGS.has(String(rec.method))) {
						send({ type: "extension_ui_response", id: rec.id, cancelled: true });
						return;
					}
					const message = String(rec.message ?? "");
					if (rec.method !== "notify" || !message.startsWith(BUSY_PREFIX) || probe === undefined || running) return;
					let busy = true;
					try {
						busy = (JSON.parse(message.slice(BUSY_PREFIX.length)) as { busy?: boolean }).busy !== false;
					} catch {}
					probe = undefined;
					if (busy) {
						busySince ??= Date.now();
						return;
					}
					if (busySince !== undefined) r.waitedMs += Date.now() - busySince;
					busySince = undefined;
					if (grace) clearTimeout(grace);
					grace = setTimeout(() => {
						grace = undefined;
						if (!running && phase !== "closing") idleDone();
					}, o.graceMs ?? 3_000);
					return;
				}
			}
		};
		let buffer = "";
		child.stdout.on("data", (chunk: Buffer) => {
			events.write(chunk);
			buffer += chunk.toString("utf8");
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
				nl = buffer.indexOf("\n");
				if (!line.trim()) continue;
				try {
					onRecord(JSON.parse(line) as Record<string, unknown>);
				} catch {}
			}
		});
		child.stdin.on("error", () => {});
		const stopNow = (why: "deadline" | "abort") => {
			if (why === "deadline") r.timedOut = true;
			if (busySince !== undefined) r.waitedMs += Date.now() - busySince;
			busySince = undefined;
			phase = "closing";
			kill(why);
		};
		const timer = setTimeout(() => stopNow("deadline"), o.timeoutMs);
		const onHalt = () => stopNow("abort");
		if (o.halt?.aborted) queueMicrotask(onHalt);
		else o.halt?.addEventListener("abort", onHalt, { once: true });
		child.on("error", reject);
		child.on("close", (exit, signal) => {
			clearTimeout(timer);
			o.halt?.removeEventListener("abort", onHalt);
			if (grace) clearTimeout(grace);
			if (killTimer) clearTimeout(killTimer);
			if (events instanceof CappedFile) events.close();
			else events.end();
			if (stderr instanceof CappedFile) stderr.close();
			else stderr.end();
			r.exit = exit;
			r.signal = signal;
			resolve(r);
		});
		send({ id: `prompt-${++seq}`, type: "prompt", message: o.prompt });
	});
}
