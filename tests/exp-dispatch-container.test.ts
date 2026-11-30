/**
 * Dispatch suites in the trial container (docs/specs/2026-11-30-dispatch-in-container.md): the startup self-check that
 * lifts the sandbox refusal, its failure when Herdr cannot start, and the network policy reaching children.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { arch, homedir } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import { join } from "node:path";
import { after, test } from "node:test";

import { openSandbox, sandboxRefusal } from "../src/exp/run.ts";
import { dummyAccessToken, dummyAuthJson } from "../src/exp/sandbox/model-proxy.ts";
import { dispatchMemory, IN, imageId, isolationArgs, MODEL_PORT, runnerImageTag, trialDockerArgs, type TrialContainer } from "../src/exp/sandbox/container.ts";
import { DISPATCH_REPORT_PREFIX, dispatchPreflight, dispatchReport, dispatchSelfCheck, expDispatchSha, HERDR_LABEL, type SelfCheckReport, selfCheckDockerArgs, selfCheckRefusal } from "../src/exp/sandbox/dispatch-check.ts";
import { buildFixture } from "../src/exp/fixture.ts";
import { loadSuite } from "../src/exp/task.ts";
import { dispatchAgentFiles, dispatchArgs, gradeTrial, runTrial, type TrialSandbox } from "../src/exp/trial.ts";
import { fakeDocker } from "./fake-docker.ts";

// Short: unix socket paths are limited to 104 bytes on macOS.
const tempRoot = mkdtempSync("/tmp/pe-dct-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const DISPATCH_MJS = join(import.meta.dirname, "..", "src", "exp", "sandbox", "runner", "dispatch.mjs");

/** A dispatch suite whose tasks grade in containers, its host and extensions under vendor/. */
function dispatchSuite() {
	const root = mkdtempSync(join(tempRoot, "s-"));
	const host = join(root, "vendor", "pi-herdr-agents");
	mkdirSync(join(host, "pi-extension", "subagents"), { recursive: true });
	writeFileSync(join(host, "pi-extension", "subagents", "index.ts"), "export default () => {};\n");
	writeFileSync(join(root, "vendor", "ledger.ts"), "export default () => {};\n");
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "openai-codex/gpt-6.2-astra", thinking: "medium", extensions: ["vendor/ledger.ts"], dispatch: { herdrAgents: "vendor/pi-herdr-agents", maxConcurrent: 2, maxLaunches: 5 } }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), JSON.stringify({ extensions: [], skills: [], appendSystemPrompt: [] }));
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	mkdirSync(join(t, "fixture"));
	writeFileSync(join(t, "fixture", "a.txt"), "a\n");
	writeFileSync(join(t, "check", "grade.sh"), "exit 0\n");
	writeFileSync(join(t, "prompt.md"), "Launch one child.\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "r" }, timeout_min: 1, exec: { image: "img:1", check: "grade.sh" } }));
	return loadSuite(root);
}

const passing = (over: Partial<SelfCheckReport> = {}): SelfCheckReport => ({
	ok: true,
	herdr: "herdr 0.9.5",
	panes: 2,
	child: { uid: 501, env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: IN.agent, EXP_MODEL_PORT: String(MODEL_PORT), HOME: IN.home }, interfaces: ["lo"], egress: "blocked (ENETUNREACH)" },
	expDispatchSha: expDispatchSha(),
	...over,
});

/** A Docker CLI for the self-check: image labels from a file, `run`/`start` print the report and exit with its status. */
function selfCheckDocker(o: { label?: string; report?: string; exit?: number }) {
	const dir = mkdtempSync(join(tempRoot, "d-"));
	const bin = join(dir, "docker");
	writeFileSync(join(dir, "report"), o.report ?? "");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(a) + "\\n");
if (a[0] === "image" && a[1] === "inspect") { process.stdout.write(${JSON.stringify(o.label ?? "")} + "\\n"); process.exit(${o.label === undefined ? 1 : 0}); }
if (a[0] === "create") { process.stdout.write("g123\\n"); process.exit(0); }
if (a[0] === "run" || a[0] === "start") { process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, "report"))}, "utf8")); process.exit(${o.exit ?? 0}); }
if (a[0] === "inspect") { process.stderr.write("Error: No such object: x\\n"); process.exit(1); }
process.exit(0);
`,
	);
	chmodSync(bin, 0o755);
	const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
	return { bin, calls };
}

const check = (docker: string, user = "501:20") => dispatchSelfCheck({ docker, image: "pi-evals-runner:x-r2", user, runId: "r1", dispatch: { maxConcurrent: 2, maxLaunches: 5 }, checkDaemon: async () => undefined, confirmMs: 500 });

// --- 1. past the guard ---------------------------------------------------------------------------------------------

test("guard: a dispatch suite graded in containers is not refused outright, and a passing self-check opens it", async () => {
	const s = dispatchSuite();
	assert.equal(sandboxRefusal(s, s.tasks), undefined, "the sandbox no longer refuses dispatch suites up front");
	const d = selfCheckDocker({ label: "0.9.5", report: `${JSON.stringify(passing())}\n` });
	const r = await check(d.bin);
	assert.equal(r.herdr, "herdr 0.9.5");
	assert.deepEqual(r.child.interfaces, ["lo"]);
	const run = d.calls().find((c) => c[0] === "run") ?? [];
	assert.deepEqual(run, selfCheckDockerArgs({ name: run[run.indexOf("--name") + 1] as string, image: "pi-evals-runner:x-r2", user: "501:20", runId: "r1", dispatch: { maxConcurrent: 2, maxLaunches: 5 } }));
	const at = (flag: string) => run[run.indexOf(flag) + 1];
	assert.equal(at("--network"), "none");
	assert.equal(at("--user"), "501:20");
	assert.ok(run.includes("--read-only") && run.includes("--cap-drop") && run.includes("no-new-privileges"));
	assert.ok(!run.includes("-v"), "the self-check mounts nothing from the host");
	assert.deepEqual(run.slice(-5), ["node", IN.entry, "node", IN.dispatch, "--self-check"], "the trial's entry chain");
	// The isolation flags and the env are the trial container's own, assembled by the same code.
	const shared = isolationArgs({ user: "501:20", memory: dispatchMemory(2) });
	const at0 = run.indexOf("--network");
	assert.deepEqual(run.slice(at0, at0 + shared.length), shared);
	const trial = trialDockerArgs(spec({ dispatch: { maxConcurrent: 2, maxLaunches: 5 } }), []).args;
	const t0 = trial.indexOf("--network");
	assert.deepEqual(trial.slice(t0, t0 + shared.length), shared);
	const envOf = (a: string[]) => a.flatMap((x, i) => (a[i - 1] === "-e" ? [x] : [])).sort();
	assert.deepEqual(envOf(run), envOf(trial));
	// 0:0 is created, checked and only then started, as the runner is.
	const root = selfCheckDocker({ label: "0.9.5", report: `${JSON.stringify(passing({ child: { ...passing().child!, uid: 0 } }))}\n` });
	await check(root.bin, "0:0");
	const verbs = root.calls().map((c) => c[0]).filter((v) => v === "create" || v === "start" || v === "run");
	assert.deepEqual(verbs, ["create", "start"]);
});

// --- 2. a clear failure when Herdr cannot start --------------------------------------------------------------------

/** A herdr whose server dies at once: `--version` works, the socket never appears. */
function deadHerdr() {
	const dir = mkdtempSync(join(tempRoot, "h-"));
	writeFileSync(join(dir, "herdr"), `#!/bin/sh\nif [ "$1" = --version ]; then echo "herdr 0.9.5"; exit 0; fi\necho "error: cannot bind the api socket: Permission denied" >&2\nexit 1\n`);
	chmodSync(join(dir, "herdr"), 0o755);
	writeFileSync(join(dir, "pi"), `#!/bin/sh\ntouch ${JSON.stringify(join(dir, "pi-ran"))}\n`);
	chmodSync(join(dir, "pi"), 0o755);
	return dir;
}

test("herdr down: dispatch.mjs names the server step and the server's own error, and never starts pi", () => {
	const bin = deadHerdr();
	const env = { PATH: `${bin}:${process.env.PATH}`, EXP_HERDR_ROOT: mkdtempSync(join(tempRoot, "r-")), EXP_HERDR_WAIT_MS: "1000", HOME: tempRoot };
	const self = spawnSync(process.execPath, [DISPATCH_MJS, "--self-check"], { env, encoding: "utf8", timeout: 20_000 });
	assert.equal(self.status, 1);
	const report = JSON.parse(self.stdout.trim().split("\n").at(-1) as string) as SelfCheckReport;
	assert.equal(report.ok, false);
	assert.equal(report.step, "server");
	assert.match(report.error ?? "", /herdr server did not answer/);
	assert.match(report.log ?? "", /cannot bind the api socket/);
	const trial = spawnSync(process.execPath, [DISPATCH_MJS, "pi", "--mode", "rpc"], { env: { ...env, EXP_HERDR_ROOT: mkdtempSync(join(tempRoot, "r-")) }, encoding: "utf8", timeout: 20_000 });
	assert.equal(trial.status, 70);
	assert.ok(!existsSync(join(bin, "pi-ran")), "pi never started without Herdr");
	const r = dispatchReport(trial.stderr);
	assert.equal(r?.ok, false);
	assert.equal(r?.step, "server");
	assert.ok(trial.stderr.trim().split("\n").at(-1)?.startsWith(DISPATCH_REPORT_PREFIX));
});

test("herdr down: the run is refused with the step and reason; an image without Herdr names the build command", async () => {
	const failed = selfCheckDocker({ label: "0.9.5", report: `${JSON.stringify({ ok: false, step: "server", error: "herdr server did not answer on /tmp/pi-evals-herdr/x.sock within 15000 ms", log: "cannot bind" })}\n`, exit: 1 });
	await assert.rejects(check(failed.bin), /failed the Herdr self-check \(server\): herdr server did not answer.*cannot bind/);
	const old = selfCheckDocker({ label: "" });
	await assert.rejects(check(old.bin), new RegExp(`has no Herdr \\(no ${HERDR_LABEL.replace(/\./g, "\\.")} label\\).*pi-evals exp image build`));
	assert.equal(old.calls().filter((c) => c[0] === "run").length, 0, "no self-check container for an image without Herdr");
	const silent = selfCheckDocker({ label: "0.9.5", report: "", exit: 125 });
	await assert.rejects(check(silent.bin), /failed the Herdr self-check: no report \(exit 125\)/);
	const lied = selfCheckDocker({ label: "0.9.5", report: `${JSON.stringify(passing())}\n`, exit: 1 });
	await assert.rejects(check(lied.bin), /failed the Herdr self-check: its container exited 1 after reporting ok/);
	const stale = selfCheckDocker({ label: "0.9.5", report: `${JSON.stringify(passing({ expDispatchSha: "0".repeat(64) }))}\n` });
	await assert.rejects(check(stale.bin), /exp-dispatch\.ts differs.*image build/);
});

// --- 3. the network policy reaches children ------------------------------------------------------------------------

test("network: a child pane with a network interface, open egress or without the trial env is refused", () => {
	const want = { herdr: "herdr 0.9.5", uid: 501, expDispatchSha: expDispatchSha() };
	assert.equal(selfCheckRefusal(passing(), want), undefined);
	const child = passing().child!;
	assert.match(selfCheckRefusal(passing({ child: { ...child, interfaces: ["lo", "eth0"] } }), want) ?? "", /child pane.*eth0.*network/);
	assert.match(selfCheckRefusal(passing({ child: { ...child, egress: "open" } }), want) ?? "", /child pane reached the network/);
	assert.match(selfCheckRefusal(passing({ child: { ...child, env: { ...child.env, PI_OFFLINE: null } } }), want) ?? "", /child pane.*PI_OFFLINE/);
	assert.match(selfCheckRefusal(passing({ child: { ...child, uid: 0 } }), want) ?? "", /child pane ran as uid 0, not 501/);
	assert.match(selfCheckRefusal(passing({ child: undefined }), want) ?? "", /no child pane/);
	assert.match(selfCheckRefusal(passing({ child: { ...child, env: { ...child.env, HOME: "/root" } } }), want) ?? "", /child pane.*HOME/);
	assert.match(selfCheckRefusal(passing({ child: { ...child, interfaces: [] } }), want) ?? "", /not exactly \[lo\]/, "an empty list proves nothing");
	assert.match(selfCheckRefusal(passing({ child: { ...child, interfaces: undefined as unknown as string[] } }), want) ?? "", /not exactly \[lo\]/);
	assert.match(selfCheckRefusal(passing({ herdr: "herdr 0.9.4" }), want) ?? "", /herdr 0\.9\.4.*label says herdr 0\.9\.5/);
});

const spec = (over: Partial<TrialContainer> = {}): TrialContainer => ({
	name: "pi-evals-r-t",
	image: "pi-evals-runner:x-r2",
	runId: "r",
	user: "501:20",
	workDir: "/tmp/box/work",
	agentDir: "/state/t/agent",
	sessionDir: "/state/t/session",
	suiteDir: tempRoot,
	sockets: { kind: "dir", path: "/tmp/pi-evals-s" },
	...over,
});

test("network: a dispatch runner is one network-less container whose children share its namespace and env", () => {
	const { args } = trialDockerArgs(spec({ dispatch: { maxConcurrent: 2, maxLaunches: 5 } }), ["--mode", "rpc"]);
	const at = (flag: string) => args[args.indexOf(flag) + 1];
	assert.equal(at("--network"), "none");
	assert.ok(args.includes("-i"), "stdin stays open for the RPC driver");
	assert.equal(at("--memory"), "9g", "3 GiB per pi that can run at once");
	const env = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === "-e" ? [a.split("=") as [string, string]] : [])));
	assert.equal(env.EXP_DISPATCH_MAX_CONCURRENT, "2");
	assert.equal(env.EXP_DISPATCH_MAX_LAUNCHES, "5");
	assert.equal(env.PI_OFFLINE, "1");
	assert.equal(env.PATH, undefined, "the image's PATH unless --pi is mounted");
	const i = args.indexOf(IN.entry);
	assert.deepEqual(args.slice(i - 1, i + 5), ["node", IN.entry, "node", IN.dispatch, "pi", "--mode"], "the model forwarder first, then Herdr, then pi");
	const plain = trialDockerArgs(spec(), ["-p", "x"]).args;
	assert.ok(!plain.includes("-i") && !plain.includes(IN.dispatch), "single-agent trials are unchanged");
	const probe = trialDockerArgs(spec({ dispatch: { maxConcurrent: 1, maxLaunches: 1 }, piBin: "/x/pi" }), []).args;
	assert.ok(probe.some((a) => a.startsWith(`PATH=${IN.pi.replace(/\/pi$/, "")}:`)), "children find the mounted pi first");
});

test("children: the main's command and the agent dir name container paths, the image's exp-dispatch and no host home", () => {
	const s = dispatchSuite();
	const c = spec({ suiteDir: s.dir });
	const at = (p: string) => (p.startsWith(s.dir) ? `${IN.suite}${p.slice(s.dir.length)}` : p === c.sessionDir ? IN.session : p);
	const args = dispatchArgs(s, "bare", c.sessionDir, { at, expDispatch: IN.expDispatch });
	const ext = args.flatMap((a, i) => (a === "-e" ? [args[i + 1]] : []));
	assert.deepEqual(ext, [`${IN.suite}/vendor/pi-herdr-agents/pi-extension/subagents/index.ts`, IN.expDispatch, `${IN.suite}/vendor/ledger.ts`]);
	assert.equal(args[args.indexOf("--session-dir") + 1], IN.session);
	const settings = JSON.parse(dispatchAgentFiles(s, "bare", { at, expDispatch: IN.expDispatch, home: IN.home })["settings.json"] as string);
	assert.deepEqual(settings.extensions.slice(4), [`${IN.suite}/vendor/ledger.ts`, IN.expDispatch]);
	assert.deepEqual(settings.skills, [`!${IN.home}/.agents/skills/**`]);
});

// A stand-in for the RPC main inside the runner container: it records its docker argv, writes a main session that
// launched one child and the child's session into the mounted dirs, answers the driver, and on stdin's end prints the
// dispatch entry's report.
const FAKE_MAIN = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(a));
const mount = (to) => { for (let i = 0; i < a.length; i++) if (a[i] === "-v" && a[i + 1].endsWith(":" + to)) return a[i + 1].slice(0, -(to.length + 1)); };
const session = mount("/exp/session"), agent = mount("/exp/agent");
const line = (o) => JSON.stringify(o) + "\\n";
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } };
const stamp = { type: "custom", customType: "exp-arm-stamp", data: { skills: [], tools: ["read"], appendChars: 0, appendSha: "" } };
const childIn = "/exp/agent/sessions/--work--/c.jsonl";
fs.mkdirSync(path.join(agent, "sessions", "--work--"), { recursive: true });
fs.writeFileSync(path.join(agent, "sessions", "--work--", "c.jsonl"), [{ type: "session", timestamp: "2026-11-30T00:00:00Z" }, stamp, { type: "message", timestamp: "2026-11-30T00:00:09Z", message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage } }].map(line).join(""));
fs.writeFileSync(path.join(session, "main.jsonl"), [
  { type: "session", timestamp: "2026-11-30T00:00:00Z" }, stamp,
  { type: "message", message: { role: "user", content: [{ type: "text", text: "go" }] } },
  { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "s1", name: "subagent", arguments: { name: "kid" } }], usage } },
  { type: "message", message: { role: "toolResult", toolCallId: "s1", toolName: "subagent", isError: false, details: { name: "kid", sessionFile: childIn } } },
  { type: "custom", customType: "exp-dispatch", data: { launches: 1, blocked: 0, results: 1, maxConcurrentSeen: 1 } },
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "The child did it." }], usage } },
].map(line).join(""));
const out = (r) => process.stdout.write(JSON.stringify(r) + "\\n");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c; let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const cmd = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (cmd.type !== "prompt") continue;
    if (process.env.FAKE_HANG) { out({ type: "agent_start" }); continue; }
    if (cmd.message === "/exp-busy") {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } });
      out({ type: "extension_ui_request", id: "n", method: "notify", message: 'exp-busy {"busy":false}' });
    } else {
      out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
      out({ type: "agent_start" }); setTimeout(() => out({ type: "agent_settled" }), 20);
    }
  }
});
process.stdin.on("end", () => { if (process.env.FAKE_LINGER) { setInterval(() => {}, 1000); return; } if (!process.env.FAKE_NO_REPORT) process.stderr.write("${DISPATCH_REPORT_PREFIX}" + JSON.stringify({ ok: true, workspaceClosed: true, leftover: 2 }) + "\\n"); process.exit(0); });
`;

async function sandboxedDispatchTrial(o: { noReport?: boolean; hang?: boolean; linger?: boolean; abortDuringConfirm?: boolean } = {}) {
	const s = dispatchSuite();
	// A 3 s deadline for the hanging main.
	if (o.hang) s.tasks[0]!.timeout_min = 0.05;
	const fixture = buildFixture(s, s.tasks[0]!, mkdtempSync(join(tempRoot, "fx-")));
	const dir = mkdtempSync(join(tempRoot, "dk-"));
	writeFileSync(join(dir, "main.cjs"), FAKE_MAIN);
	const argvFile = join(dir, "argv.json");
	// The runner execs the fake main (stdin and all); the diff container leaves a patch; everything else is quick.
	const onRun = `case "$*" in *${IN.dispatch}*) FAKE_ARGV=${JSON.stringify(argvFile)} ${o.noReport ? "FAKE_NO_REPORT=1 " : ""}${o.hang ? "FAKE_HANG=1 " : ""}${o.linger ? "FAKE_LINGER=1 " : ""}exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, "main.cjs"))} "$@";; esac
for x in "$@"; do case "$x" in *:/out) o="\${x%%:/out}"; : > "$o/diff.patch"; a=("$@"); printf '{"status":0,"head":"%s"}' "\${a[$(($#-2))]}" > "$o/state.json";; esac; done`;
	const d = fakeDocker(dir, { quick: true, onRun });
	// The run's stop, fired while the runner's removal is being confirmed (after the main exited on its own).
	const stop = new AbortController();
	let bin = d.bin;
	if (o.abortDuringConfirm) {
		const marker = join(dir, "confirming");
		bin = join(dir, "docker-slow-rm");
		writeFileSync(bin, `#!/bin/sh\nif [ "$1" = rm ] && [ ! -e ${JSON.stringify(marker)} ]; then touch ${JSON.stringify(marker)}; sleep 1; fi\nexec ${JSON.stringify(d.bin)} "$@"\n`);
		chmodSync(bin, 0o755);
		const poll = setInterval(() => {
			if (existsSync(marker)) {
				clearInterval(poll);
				stop.abort("run stopped: Docker storage low");
			}
		}, 20);
	}
	let registered: number | undefined;
	const sandbox = {
		runId: "r", user: "501:20", env: { PATH: process.env.PATH }, checkDaemon: async () => undefined,
		image: "runner:2", docker: bin, confirmMs: 800, rpcExitMs: 500, stop: stop.signal, sockets: { kind: "dir", path: "/tmp/pi-evals-s" },
		proxy: { endpoint: { kind: "unix", path: "/x" }, register: (_k: string, max?: number) => ((registered = max), "m"), unregister() {}, requests: () => 7, close: async () => {} },
		broker: { endpoint: { kind: "unix", path: "/y" }, register: () => "e", unregister: async () => ({ confirmed: true, leftovers: [] }), runs: () => 0, close: async () => {} },
	} as unknown as TrialSandbox;
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox });
	return { s, r, d, argvFile, runDir, registered: () => registered };
}

test("children: a sandboxed dispatch trial runs the main in its one container, and its children are graded", async () => {
	const t = await sandboxedDispatchTrial();
	const { s, r, d, argvFile, runDir } = t;
	const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
	assert.equal(argv[argv.indexOf("--network") + 1], "none");
	assert.ok(argv.includes("-i"));
	assert.equal(d.calls().filter((c) => c.includes(IN.dispatch)).length, 1, "one runner container for main and children");
	assert.equal(argv[argv.indexOf("--mode") + 1], "rpc");
	assert.equal(t.registered(), 400 * (1 + 5), "the model request cap covers every launch");
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	const settings = JSON.parse(readFileSync(join(trialDir, "agent", "settings.json"), "utf8"));
	assert.ok(settings.extensions.includes(IN.expDispatch) && settings.extensions.every((e: string) => !e.startsWith(s.dir)), "container paths only");
	assert.equal(r.invalid, undefined, String(r.invalid));
	assert.equal(r.children?.length, 1);
	assert.equal(r.children?.[0]?.name, "kid");
	assert.deepEqual({ leftover: r.dispatch?.leftover, aliveAfter: r.dispatch?.aliveAfter, workspaceClosed: r.dispatch?.workspaceClosed, launches: r.dispatch?.launches }, { leftover: 2, aliveAfter: 0, workspaceClosed: true, launches: 1 });
	const outcome = JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8"));
	assert.equal(outcome.sandbox.modelRequests, 7);
});

test("teardown: without the dispatch entry's report, leftover is not measured, never 0, and the trial is invalid", async () => {
	const { r, runDir } = await sandboxedDispatchTrial({ noReport: true });
	assert.equal(r.valid, false);
	assert.match(r.invalid ?? "", /^dispatch_unmeasured: no teardown report from the dispatch entry/);
	assert.equal(r.dispatch?.leftover, null);
	assert.equal(r.dispatch?.aliveAfter, 0, "Docker confirmed the container gone");
	const raw = JSON.parse(readFileSync(join(runDir, "trials", "t1", "bare", "1", "outcome.json"), "utf8"));
	assert.equal(raw.dispatch.leftover, null);
	assert.equal(r.dispatch?.teardown, "entry");
	// A record without dispatch evidence at all is unmeasured too.
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	writeFileSync(join(trialDir, "outcome.json"), JSON.stringify({ ...raw, dispatch: undefined }));
	const regraded = gradeTrial({ suite: dispatchSuite(), task: dispatchSuite().tasks[0]!, arm: "bare", n: 1, trialDir });
	assert.equal(regraded.dispatch?.leftover, null);
	assert.equal(regraded.dispatch?.aliveAfter, null);
});

test("teardown: a main stopped at its deadline is a timeout, force-removed, its leftover unmeasured but the trial graded", async () => {
	const { r } = await sandboxedDispatchTrial({ hang: true });
	assert.equal(r.timedOut, true);
	assert.equal(r.invalid, undefined, "a timeout is a measured failure, as for a single agent");
	assert.equal(r.outcome, true, "the check still grades what the tree holds");
	assert.equal(r.dispatch?.teardown, "forced");
	assert.equal(r.dispatch?.forcedBy, "deadline");
	assert.equal(r.dispatch?.leftover, null, "the entry's cleanup never ran");
	assert.equal(r.dispatch?.aliveAfter, 0, "Docker confirmed the container gone");
});

test("teardown: a main that outlives its exit grace is force-removed, recorded as such, and graded", async () => {
	const { r } = await sandboxedDispatchTrial({ linger: true });
	assert.equal(r.timedOut, false);
	assert.equal(r.invalid, undefined, String(r.invalid));
	assert.equal(r.dispatch?.teardown, "forced");
	assert.equal(r.dispatch?.forcedBy, "exit-grace");
	assert.equal(r.dispatch?.leftover, null);
	assert.equal(r.dispatch?.aliveAfter, 0);
});

test("teardown: a run stop that lands after the main exited on its own does not make its teardown forced", async () => {
	const { r } = await sandboxedDispatchTrial({ abortDuringConfirm: true });
	assert.match(r.invalid ?? "", /run stopped/, "the run's stop still makes the trial invalid");
	assert.equal(r.dispatch?.teardown, "entry", "the entry cleaned up before the stop");
	assert.equal(r.dispatch?.forcedBy, undefined);
	assert.equal(r.dispatch?.leftover, 2, "the entry's report is kept");
});

// --- exp check preflight ------------------------------------------------------------------------------------------

test("exp check: a sandboxed dispatch preflight reads Herdr from the runner image, never the host; --unsafe-host needs host herdr", () => {
	const s = dispatchSuite();
	mkdirSync(join(s.dispatch!.herdrAgents, "node_modules", "@nubl", "maestro"), { recursive: true });
	writeFileSync(join(s.dispatch!.herdrAgents, "package.json"), JSON.stringify({ version: "3.12.1" }));
	const dir = mkdtempSync(join(tempRoot, "pf-"));
	const marker = join(dir, "host-herdr-ran");
	const hostHerdr = join(dir, "herdr");
	writeFileSync(hostHerdr, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho "herdr 0.9.4"\n`);
	chmodSync(hostHerdr, 0o755);
	const r2 = selfCheckDocker({ label: "0.9.5" });
	const sandboxed = dispatchPreflight(s, { image: "pi-evals-runner:1.6.1-r2", docker: r2.bin, herdrBin: hostHerdr });
	assert.equal(sandboxed.ok, true, sandboxed.line);
	assert.match(sandboxed.line, /herdr 0\.9\.5 in pi-evals-runner:1\.6\.1-r2 · pi-herdr-agents 3\.12\.1 · max 2 at once, 5 launches/);
	assert.ok(!existsSync(marker), "a sandboxed preflight never runs the host's herdr");
	const missing = dispatchPreflight(s, { image: "pi-evals-runner:1.6.1-r2", docker: r2.bin, herdrBin: join(dir, "nowhere") });
	assert.equal(missing.ok, true, "no host herdr is needed for a sandboxed run");
	const r1 = dispatchPreflight(s, { image: "pi-evals-runner:1.6.1-r1", docker: selfCheckDocker({ label: "" }).bin });
	assert.equal(r1.ok, false);
	assert.match(r1.line, /pi-evals-runner:1\.6\.1-r1 has NO Herdr.*pi-evals exp image build/);
	const gone = dispatchPreflight(s, { image: "pi-evals-runner:1.6.1-r2", docker: selfCheckDocker({}).bin });
	assert.equal(gone.ok, false);
	assert.match(gone.line, /pi-evals-runner:1\.6\.1-r2 NOT FOUND/);
	const host = dispatchPreflight(s, { unsafeHost: true, herdrBin: hostHerdr, docker: selfCheckDocker({}).bin });
	assert.equal(host.ok, true, host.line);
	assert.match(host.line, /^dispatch: herdr 0\.9\.4 \(host\)/);
	const noHost = dispatchPreflight(s, { unsafeHost: true, herdrBin: join(dir, "nowhere") });
	assert.equal(noHost.ok, false);
	assert.match(noHost.line, /herdr NOT FOUND/);
	rmSync(join(s.dispatch!.herdrAgents, "node_modules"), { recursive: true });
	assert.match(dispatchPreflight(s, { image: "x-r2", docker: r2.bin }).line, /WITHOUT node_modules/);
});

// --- real Docker ---------------------------------------------------------------------------------------------------

const hostPi = (() => {
	try {
		return execFileSync("pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
})();
const image = process.env.PI_EVALS_RUNNER_IMAGE ?? (hostPi ? runnerImageTag(hostPi) : "");
const skip = !image || !imageId(image) ? `needs Docker and the runner image ${image || "(no pi on PATH)"}: pi-evals exp image build` : false;

test("real Docker: the runner image's Herdr starts headless and its child pane has loopback only", { skip }, async () => {
	const uid = process.getuid?.() ?? 1000;
	const r = await dispatchSelfCheck({ image, user: `${uid}:${process.getgid?.() ?? 1000}`, runId: "selfcheck-test", dispatch: { maxConcurrent: 3, maxLaunches: 8 }, checkDaemon: async () => undefined });
	assert.match(r.herdr, /^herdr \d/);
	assert.deepEqual(r.child.interfaces, ["lo"]);
	assert.match(r.child.egress, /^blocked/);
});

test("real Docker: the sandbox resolves the runner tag once and uses its image ID for identity, self-check and trials", { skip }, async () => {
	const s = dispatchSuite();
	const dir = mkdtempSync(join(tempRoot, "pin-"));
	const log = join(dir, "calls.log");
	const real = execFileSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).trim();
	const wrapper = join(dir, "docker");
	writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`);
	chmodSync(wrapper, 0o755);
	const auth = join(dir, "auth.json");
	writeFileSync(auth, dummyAuthJson(dummyAccessToken()));
	const runDir = mkdtempSync(join(tempRoot, "pinrun-"));
	const sandbox = await openSandbox({ suiteDir: s.dir, arms: ["bare"], k: 1, docker: wrapper, runnerImage: image, authFile: auth }, s, "pin-test", runDir);
	try {
		const id = imageId(image) as string;
		assert.match(id, /^sha256:[0-9a-f]{64}$/);
		assert.equal(sandbox.trial.image, id, "trials run the resolved image ID, not the tag");
		assert.deepEqual([sandbox.isolation.mode === "container" && sandbox.isolation.image, sandbox.isolation.mode === "container" && sandbox.isolation.imageId], [image, id]);
		const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
		const byTag = calls.filter((c) => c.split(" ").includes(image));
		assert.deepEqual(byTag, [`image inspect -f {{.Id}} ${image}`], "the tag is resolved once and never used again");
		const started = calls.filter((c) => /^(run|create) /.test(c));
		assert.ok(started.length >= 3, started.join("\n"));
		for (const c of started) assert.ok(c.includes(id), `not by ID: ${c}`);
		assert.ok(calls.some((c) => c.startsWith("image inspect") && c.includes(HERDR_LABEL) && c.endsWith(id)), "the Herdr label is read from the ID");
	} finally {
		await sandbox.close();
	}
});

// A full dispatch trial in the real runner image: the main over RPC, a child in a pane of the container's Herdr,
// pi-herdr-agents from the suite's vendor/, a fake model behind the real model proxy, and the evidence exported.
const herdrAgents = process.env.PI_EVALS_HERDR_AGENTS ?? join(homedir(), ".pi", "agent", "git", "github.com", "wayne930242", "pi-herdr-agents");
const fullSkip = skip || (!existsSync(join(herdrAgents, "node_modules", "@nubl", "maestro")) ? `needs a pi-herdr-agents checkout with node_modules (PI_EVALS_HERDR_AGENTS, default ${herdrAgents})` : false);

/** A Codex responses backend: the main launches one child and finishes on its result; the child writes a file. */
async function fakeCodex() {
	const requests: { who: string; step: string }[] = [];
	let n = 0;
	const sse = (events: Record<string, unknown>[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
	const done = (id: string, item: Record<string, unknown>) => [
		{ type: "response.created", response: { id } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, ...(item.type === "message" ? { content: [] } : { arguments: "" }) } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } },
	];
	const text = (id: string, t: string) => done(id, { type: "message", id: `m${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: t }] });
	const call = (id: string, name: string, args: unknown) => done(id, { type: "function_call", id: `fc${id}`, call_id: `call${id}`, name, arguments: JSON.stringify(args), status: "completed" });
	let upgrades = 0;
	const server = createServer((req, res) => {
		// This backend has no WebSocket: pi falls back to SSE, which the proxy counts per request.
		if (req.headers.upgrade) {
			upgrades++;
			res.writeHead(426, { "content-type": "application/json" });
			res.end('{"error":{"message":"no websocket here"}}');
			return;
		}
		const chunks: Buffer[] = [];
		req.on("data", (d: Buffer) => chunks.push(d));
		req.on("end", () => {
			let raw = Buffer.concat(chunks);
			if (req.headers["content-encoding"] === "zstd") raw = zstdDecompressSync(raw);
			const body = JSON.parse(raw.toString("utf8")) as { input?: { role?: string; type?: string; content?: unknown }[] };
			const input = body.input ?? [];
			const firstUser = JSON.stringify(input.find((i) => i.role === "user")?.content ?? "");
			const all = JSON.stringify(input);
			const outputs = input.filter((i) => i.type === "function_call_output").length;
			const id = String(++n);
			let events: Record<string, unknown>[];
			let who: string;
			let step: string;
			if (firstUser.includes("CHILD-TASK")) {
				who = "child";
				step = outputs ? "finish" : "write";
				events = outputs ? text(id, "CHILD-DONE") : call(id, "write", { path: "child.txt", content: "from the child\n" });
			} else {
				who = "main";
				step = all.includes("CHILD-DONE") ? "finish" : outputs ? "wait" : "launch";
				events = step === "finish" ? text(id, "All done.") : step === "wait" ? text(id, "Waiting for kid.") : call(id, "subagent", { name: "kid", task: "CHILD-TASK: write child.txt in the work dir, then reply CHILD-DONE." });
			}
			requests.push({ who, step });
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse(events));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, upgrades: () => upgrades, close: () => server.close() };
}

test("real Docker: a full dispatch trial runs main and child in the container, and its evidence is exported and graded", { skip: fullSkip, timeout: 300_000 }, async () => {
	const root = mkdtempSync(join(tempRoot, "full-"));
	symlinkSync(herdrAgents, join(root, "vendor"));
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "openai-codex/gpt-6-astra", thinking: "low", dispatch: { herdrAgents: "vendor", maxConcurrent: 1, maxLaunches: 2 } }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	mkdirSync(join(t, "fixture"));
	writeFileSync(join(t, "fixture", "a.txt"), "a\n");
	writeFileSync(join(t, "prompt.md"), "Launch one child to write child.txt, wait for it, then finish.\n");
	writeFileSync(join(t, "check", "grade.sh"), '#!/bin/bash\ngrep -q "from the child" "$EXP_PATCH"\n');
	const platform = arch() === "arm64" ? "linux/arm64" : "linux/amd64";
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "r" }, timeout_min: 4, exec: { image, workdir: "/tmp", platform, check: "grade.sh" } }));
	const s = loadSuite(root);
	const fixture = buildFixture(s, s.tasks[0]!, mkdtempSync(join(tempRoot, "ffx-")));
	const model = await fakeCodex();
	const auth = join(root, "auth.json");
	writeFileSync(auth, dummyAuthJson(dummyAccessToken()));
	const runDir = mkdtempSync(join(tempRoot, "frun-"));
	const sandbox = await openSandbox({ suiteDir: root, arms: ["bare"], k: 1, runnerImage: image, authFile: auth, proxyUpstream: model.url }, s, "full-dispatch", runDir);
	try {
		const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox: sandbox.trial });
		const trialDir = join(runDir, "trials", "t1", "bare", "1");
		const tail = (f: string) => (existsSync(join(trialDir, f)) ? readFileSync(join(trialDir, f), "utf8").slice(-1500) : "");
		assert.equal(r.invalid, undefined, `${r.invalid}\n${tail("stderr.txt")}\n${JSON.stringify(model.requests)}`);
		assert.equal(r.outcome, true, tail("check.log"));
		assert.deepEqual(model.requests.filter((q) => q.who === "child").map((q) => q.step), ["write", "finish"]);
		assert.deepEqual([model.requests[0], model.requests.at(-1)], [{ who: "main", step: "launch" }, { who: "main", step: "finish" }]);
		assert.equal(r.children?.length, 1);
		assert.equal(r.children?.[0]?.name, "kid");
		assert.ok(r.children?.[0]?.armStamp, "the child loaded the image's exp-dispatch");
		assert.equal(r.dispatch?.launches, 1);
		assert.equal(r.dispatch?.results, 1);
		assert.deepEqual(r.dispatch?.childSessions, { reported: 1, onDisk: 1, missing: [], ambiguous: [] });
		assert.equal(r.dispatch?.workspaceClosed, true);
		assert.equal(r.dispatch?.aliveAfter, 0);
		assert.equal(typeof r.dispatch?.leftover, "number");
		assert.match(readFileSync(join(trialDir, "agent", "herdr-server.log"), "utf8"), /herdr server running/);
		const outcome = JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8"));
		assert.equal(outcome.sandbox.modelRequests, model.requests.length, "every request, main and child, went through the proxy");
		assert.match(readFileSync(join(trialDir, "diff.patch"), "utf8"), /child\.txt/);
	} finally {
		await sandbox.close();
		model.close();
	}
});
