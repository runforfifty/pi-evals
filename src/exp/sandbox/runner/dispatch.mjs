#!/usr/bin/env node
// Dispatch entry of a trial container (docs/specs/2026-11-30-dispatch-in-container.md). It starts a headless Herdr
// server private to the container (state and socket on its tmpfs), gives the main pi a workspace's root pane as its
// caller pane, and after pi ends closes the workspace, kills what is left, stops the server and writes one report line
// to stderr: `pi-evals-dispatch {...}`. Children are panes of that server: processes of this container, in its network
// namespace, with its env.
//
//   dispatch.mjs <command> [args...]    the trial: Herdr, then the command (pi), then the teardown; exit 70 if Herdr fails
//   dispatch.mjs --self-check           start Herdr, launch a child pane, run --child-probe in it; print one JSON line
//   dispatch.mjs --child-probe <file>   what a child pane sees: uid, env, network interfaces, a public connect
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { constants, networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PREFIX = "pi-evals-dispatch ";
const ROOT = process.env.EXP_HERDR_ROOT || "/tmp/pi-evals-herdr";
const WAIT_MS = Number(process.env.EXP_HERDR_WAIT_MS) || 15_000;
const BIN = process.env.EXP_HERDR_BIN || "herdr";
const EXT = process.env.EXP_DISPATCH_EXT || "/opt/pi-evals/exp-dispatch.ts";
const SELF = fileURLToPath(import.meta.url);
const SESSION = "pe";
const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];
const PROBE_ENV = ["PI_OFFLINE", "PI_CODING_AGENT_DIR", "EXP_MODEL_PORT", "HOME"];
const EVIDENCE_BYTES = 256 * 1024;

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const message = (e) => (e instanceof Error ? e.message : String(e)).trim().slice(0, 600);

class StepError extends Error {
	constructor(step, text, log) {
		super(text);
		this.step = step;
		this.log = log;
	}
}

function tail(file, bytes) {
	try {
		const b = readFileSync(file);
		return b.subarray(Math.max(0, b.length - bytes)).toString("utf8");
	} catch {
		return "";
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The container env without any HERDR_* of its own. */
function baseEnv() {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("HERDR_")) env[k] = v;
	return env;
}

function cli(h, args, timeout = 15_000) {
	return execFileSync(h.bin, args, { env: { ...baseEnv(), HERDR_SOCKET_PATH: h.socket }, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
}

/** `herdr --session pe server` with its HOME, XDG dirs and config under ROOT; resolves once the socket answers. */
async function startHerdr() {
	const home = join(ROOT, "h");
	for (const k of XDG) mkdirSync(join(home, k.toLowerCase()), { recursive: true, mode: 0o700 });
	// Pane shells get the trial's HOME and XDG variables back, then a plain non-login sh (no rc files).
	const shell = join(ROOT, "pane-shell.sh");
	const lines = ["#!/bin/sh", `HOME=${quote(process.env.HOME || "/home/trial")}; export HOME`];
	for (const k of XDG) lines.push(process.env[k] === undefined ? `unset ${k}` : `${k}=${quote(process.env[k])}; export ${k}`);
	lines.push('exec /bin/sh "$@"', "");
	writeFileSync(shell, lines.join("\n"));
	chmodSync(shell, 0o755);
	const config = join(ROOT, "config.toml");
	writeFileSync(config, [`onboarding = false`, ``, `[terminal]`, `default_shell = ${JSON.stringify(shell)}`, `shell_mode = "non_login"`, ``, `[session]`, `resume_agents_on_restore = false`, ``].join("\n"));
	const env = { ...baseEnv(), HOME: home, HERDR_CONFIG_PATH: config };
	for (const k of XDG) env[k] = join(home, k.toLowerCase());
	const logFile = join(ROOT, "server.log");
	const fd = openSync(logFile, "a");
	let exited = false;
	let spawnError;
	const child = spawn(BIN, ["--session", SESSION, "server"], { env, stdio: ["ignore", fd, fd], detached: true });
	closeSync(fd);
	child.on("exit", () => (exited = true));
	child.on("error", (e) => ((spawnError = e), (exited = true)));
	child.unref();
	const h = { bin: BIN, socket: join(env.XDG_CONFIG_HOME, "herdr", "sessions", SESSION, "herdr.sock"), pid: child.pid, logFile, sessionDir: join(env.XDG_CONFIG_HOME, "herdr", "sessions", SESSION) };
	const deadline = Date.now() + WAIT_MS;
	while (Date.now() < deadline) {
		if (existsSync(h.socket)) {
			try {
				cli(h, ["workspace", "list"], 5_000);
				return h;
			} catch {}
		}
		if (exited) break;
		await sleep(100);
	}
	await stopHerdr(h);
	const why = exited ? ` (the server exited${spawnError ? `: ${spawnError.message}` : ""})` : "";
	throw new StepError("server", `herdr server did not answer on ${h.socket} within ${WAIT_MS} ms${why}`, tail(logFile, 4_000));
}

/** API stop, then SIGTERM and SIGKILL to the server's group; true when it is gone. */
async function stopHerdr(h) {
	if (!h.pid) return true;
	try {
		cli(h, ["server", "stop"], 10_000);
	} catch {}
	for (let i = 0; i < 30 && alive(h.pid); i++) await sleep(100);
	for (const signal of ["SIGTERM", "SIGKILL"]) {
		if (!alive(h.pid)) break;
		try {
			process.kill(-h.pid, signal);
		} catch {}
		for (let i = 0; i < 20 && alive(h.pid); i++) await sleep(100);
	}
	return !alive(h.pid);
}

function createWorkspace(h, cwd) {
	let out;
	try {
		out = cli(h, ["workspace", "create", "--cwd", cwd, "--label", "trial", "--no-focus"]);
	} catch (e) {
		throw new StepError("workspace", `herdr workspace create failed: ${message(e.stderr || e)}`, tail(h.logFile, 4_000));
	}
	let r;
	try {
		r = JSON.parse(out)?.result;
	} catch {}
	const ws = { workspaceId: r?.workspace?.workspace_id, paneId: r?.root_pane?.pane_id, tabId: r?.root_pane?.tab_id };
	if (![ws.workspaceId, ws.paneId, ws.tabId].every((v) => typeof v === "string" && v)) throw new StepError("workspace", `unexpected herdr workspace create output: ${out.trim().slice(0, 400)}`);
	return ws;
}

function paneCount(h, workspaceId) {
	try {
		return (JSON.parse(cli(h, ["pane", "list", "--workspace", workspaceId]))?.result?.panes ?? []).length;
	} catch {
		return undefined;
	}
}

/** Process ids in this PID namespace, without zombies; undefined where there is no /proc. */
function processes() {
	if (!existsSync("/proc/self/stat")) return undefined;
	const out = [];
	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		try {
			const stat = readFileSync(`/proc/${name}/stat`, "utf8");
			const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (rest[0] !== "Z") out.push({ pid: Number(name), ppid: Number(rest[1]) });
		} catch {}
	}
	return out;
}

/** What is left in the container besides this process, its ancestors and the server: waited for, then killed. */
async function sweep(serverPid) {
	const keep = new Set([process.pid, serverPid]);
	const list = () => {
		const all = processes();
		if (!all) return [];
		const parent = new Map(all.map((p) => [p.pid, p.ppid]));
		for (let p = process.ppid; p > 0 && !keep.has(p); p = parent.get(p) ?? 0) keep.add(p);
		return all.map((p) => p.pid).filter((pid) => !keep.has(pid));
	};
	// Pane shells end shortly after their workspace closes.
	let left = list();
	for (let i = 0; i < 20 && left.length; i++) {
		await sleep(100);
		left = list();
	}
	for (const pid of left) {
		try {
			process.kill(pid, "SIGTERM");
		} catch {}
	}
	for (let i = 0; i < 30 && left.some(alive); i++) await sleep(100);
	for (const pid of left.filter(alive)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
	return left.length;
}

/** Herdr's logs, capped, into the trial's agent dir (a bind mount the host keeps). */
function keepEvidence(h) {
	const dir = process.env.PI_CODING_AGENT_DIR;
	if (!h || !dir || !existsSync(dir)) return;
	const text = `${tail(h.logFile, EVIDENCE_BYTES / 2)}\n--- herdr-server.log ---\n${tail(join(h.sessionDir, "herdr-server.log"), EVIDENCE_BYTES / 2)}`;
	try {
		writeFileSync(join(dir, "herdr-server.log"), text);
	} catch {}
}

const report = (r) => process.stderr.write(`${PREFIX}${JSON.stringify(r)}\n`);

async function trial(cmd, args) {
	let h;
	let ws;
	try {
		h = await startHerdr();
		ws = createWorkspace(h, process.cwd());
	} catch (e) {
		if (h) await stopHerdr(h);
		keepEvidence(h);
		report({ ok: false, step: e.step ?? "server", error: message(e), ...(e.log ? { log: e.log.slice(-2_000) } : {}) });
		process.exit(70);
	}
	const env = { ...baseEnv(), HERDR_ENV: "1", HERDR_SOCKET_PATH: h.socket, HERDR_WORKSPACE_ID: ws.workspaceId, HERDR_PANE_ID: ws.paneId, HERDR_TAB_ID: ws.tabId };
	const child = spawn(cmd, args, { stdio: "inherit", env });
	for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => child.kill(s));
	const [code, signal] = await new Promise((resolve) => {
		child.on("error", (e) => {
			process.stderr.write(`dispatch: ${e.message}\n`);
			resolve([127, null]);
		});
		child.on("close", (c, s) => resolve([c, s]));
	});
	const panes = paneCount(h, ws.workspaceId);
	let workspaceClosed = false;
	try {
		cli(h, ["workspace", "close", ws.workspaceId]);
		workspaceClosed = true;
	} catch {}
	const leftover = await sweep(h.pid);
	const serverStopped = await stopHerdr(h);
	keepEvidence(h);
	report({ ok: true, workspaceClosed, leftover, ...(panes === undefined ? {} : { panes }), serverStopped });
	process.exit(code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1));
}

async function selfCheck() {
	let h;
	const out = (r) => process.stdout.write(`${JSON.stringify(r)}\n`);
	try {
		let herdr;
		try {
			herdr = execFileSync(BIN, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
		} catch (e) {
			throw new StepError("binary", `${BIN} --version failed: ${message(e)}`);
		}
		h = await startHerdr();
		const ws = createWorkspace(h, "/tmp");
		let pane;
		try {
			pane = JSON.parse(cli(h, ["pane", "split", ws.paneId, "--direction", "right", "--cwd", "/tmp"]))?.result?.pane?.pane_id;
		} catch (e) {
			throw new StepError("pane", `herdr pane split failed: ${message(e.stderr || e)}`, tail(h.logFile, 4_000));
		}
		if (typeof pane !== "string" || !pane) throw new StepError("pane", "herdr pane split named no pane");
		const file = join(ROOT, "child.json");
		try {
			cli(h, ["pane", "run", pane, `${quote(process.execPath)} ${quote(SELF)} --child-probe ${quote(file)}`]);
		} catch (e) {
			throw new StepError("child", `herdr pane run failed: ${message(e.stderr || e)}`, tail(h.logFile, 4_000));
		}
		let child;
		for (let i = 0; i < WAIT_MS / 100 && !child; i++) {
			try {
				child = JSON.parse(readFileSync(file, "utf8"));
			} catch {
				await sleep(100);
			}
		}
		if (!child) {
			let screen = "";
			try {
				screen = cli(h, ["pane", "read", pane]).slice(-1_000);
			} catch {}
			throw new StepError("child", `the child pane did not run its probe within ${WAIT_MS} ms`, screen);
		}
		const panes = paneCount(h, ws.workspaceId);
		try {
			cli(h, ["workspace", "close", ws.workspaceId]);
		} catch {}
		await stopHerdr(h);
		let expDispatchSha = null;
		try {
			expDispatchSha = createHash("sha256").update(readFileSync(EXT)).digest("hex");
		} catch {}
		out({ ok: true, herdr, ...(panes === undefined ? {} : { panes }), child, expDispatchSha });
		process.exit(0);
	} catch (e) {
		if (h) await stopHerdr(h);
		out({ ok: false, step: e.step ?? "server", error: message(e), ...(e.log ? { log: e.log.slice(-2_000) } : {}) });
		process.exit(1);
	}
}

async function childProbe(file) {
	let interfaces = Object.keys(networkInterfaces());
	try {
		interfaces = readdirSync("/sys/class/net");
	} catch {}
	const egress = await new Promise((resolve) => {
		const s = connect({ host: "1.1.1.1", port: 443, timeout: 3_000 });
		s.on("connect", () => (s.destroy(), resolve("open")));
		s.on("timeout", () => (s.destroy(), resolve("blocked (timeout)")));
		s.on("error", (e) => resolve(`blocked (${e.code ?? e.message})`));
	});
	const probe = { uid: process.getuid?.() ?? -1, env: Object.fromEntries(PROBE_ENV.map((k) => [k, process.env[k] ?? null])), interfaces: interfaces.sort(), egress };
	writeFileSync(`${file}.tmp`, JSON.stringify(probe));
	renameSync(`${file}.tmp`, file);
}

const [first, ...rest] = process.argv.slice(2);
if (first === "--self-check") await selfCheck();
else if (first === "--child-probe" && rest[0]) await childProbe(rest[0]);
else if (first && !first.startsWith("--")) await trial(first, rest);
else {
	process.stderr.write("usage: dispatch.mjs <command> [args...] | --self-check | --child-probe <file>\n");
	process.exit(2);
}
