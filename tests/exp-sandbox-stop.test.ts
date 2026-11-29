/** Sixth review, ISO-18/21/23: a run-level stop signal reaching every stage, one error boundary per trial, no mount work on an unconfirmed runner. */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildFixture } from "../src/exp/fixture.ts";
import { watchDockerStorage } from "../src/exp/sandbox/disk-watch.ts";
import { startExecBroker } from "../src/exp/sandbox/exec-broker.ts";
import { diffInContainer, runGrader } from "../src/exp/sandbox/grader.ts";
import { loadSuite } from "../src/exp/task.ts";
import { gradeTrial, runTrial, type TrialSandbox } from "../src/exp/trial.ts";
import { fakeDocker } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-stp-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const port = (b: { endpoint: unknown }) => (b.endpoint as { port: number }).port;

function call(p: number, text: string, ms = 10_000): Promise<string> {
	return new Promise((resolve) => {
		const c = connect(p, "127.0.0.1");
		let out = "";
		const t = setTimeout(() => (c.destroy(), resolve(out)), ms);
		c.on("data", (d) => (out += d));
		c.on("close", () => (clearTimeout(t), resolve(out)));
		c.on("error", () => {});
		c.write(text);
	});
}

function suite(task: Record<string, unknown> = {}) {
	const root = mkdtempSync(join(tempRoot, "s-"));
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "m/x", thinking: "low" }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	mkdirSync(join(t, "fixture"));
	writeFileSync(join(t, "fixture", "a.txt"), "a\n");
	writeFileSync(join(t, "check", "grade.sh"), "exit 0\n");
	writeFileSync(join(t, "prompt.md"), "x\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "r" }, timeout_min: 1, exec: { image: "img:1", check: "grade.sh" }, ...task }));
	const s = loadSuite(root);
	return { s, fixture: buildFixture(s, s.tasks[0]!, mkdtempSync(join(tempRoot, "fx-"))) };
}

const fakeSandbox = (docker: string, over: Record<string, unknown> = {}) =>
	({
		runId: "r",
		user: "501:20", env: { PATH: process.env.PATH }, checkDaemon: async () => undefined,
		image: "runner:1",
		docker,
		confirmMs: 800,
		sockets: { kind: "volume", name: "v" },
		proxy: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "m", unregister() {}, requests: () => 0, close: async () => {} },
		broker: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "e", unregister: async () => ({ confirmed: true, leftovers: [] }), runs: () => 0, close: async () => {} },
		...over,
	}) as unknown as TrialSandbox;

const stopped = (why: string) => {
	const c = new AbortController();
	c.abort(why);
	return c;
};

// --- ISO-18: one run-level stop signal ----------------------------------------------------------------------------

test("ISO-18: the Docker storage watch aborts its signal when low, and the stop latches", async () => {
	const st = join(mkdtempSync(join(tempRoot, "f-")), "free");
	writeFileSync(st, "99999999999");
	const docker = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true, onRun: `echo "F 1 1 $(cat ${st}) 1% /"; exit 0` }).bin;
	const w = await watchDockerStorage({ docker, image: "img", floorBytes: 1 << 20, intervalMs: 100 });
	assert.equal(w.signal.aborted, false);
	writeFileSync(st, "1");
	await sleep(1500);
	assert.equal(w.signal.aborted, true, "low Docker storage did not abort the run's signal");
	assert.match(String(w.signal.reason), /Docker storage free space below the floor/);
	writeFileSync(st, "99999999999");
	await sleep(1500);
	assert.match(w.reason() ?? "", /below the floor/, "the stop did not latch");
	await w.stop();
});

test("ISO-18: the stop signal stops a running grader and keeps a new one from starting", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { startSleep: 5 });
	const dir = mkdtempSync(join(tempRoot, "g-"));
	const c = new AbortController();
	setTimeout(() => c.abort("Docker storage free space below the floor (x)"), 300);
	const t0 = Date.now();
	const r = await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 1000, signal: c.signal } as never);
	assert.ok(Date.now() - t0 < 3500, `the grader ran on (${Date.now() - t0} ms)`);
	assert.match((r as { refused?: string }).refused ?? "", /run stopped: Docker storage/);
	const d2 = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const r2 = await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art2"), log: join(dir, "check2.log"), timeoutS: 30, docker: d2.bin, confirmMs: 1000, signal: stopped("low").signal } as never);
	assert.match((r2 as { refused?: string }).refused ?? "", /run stopped/);
	assert.equal(d2.calls().filter((x) => x.startsWith("create ")).length, 0, "a grader was created after the stop");
});

test("ISO-18: the stop signal stops a running diff container and keeps a new one from starting", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const c = new AbortController();
	setTimeout(() => c.abort("low"), 300);
	const t0 = Date.now();
	const r = await diffInContainer({ image: "i", user: "1:1", workDir: mkdtempSync(join(tempRoot, "w-")), outDir: mkdtempSync(join(tempRoot, "o-")), fixtureHead: "h", docker: d.bin, confirmMs: 1000, signal: c.signal } as never);
	assert.ok(Date.now() - t0 < 5000, `the diff ran on (${Date.now() - t0} ms)`);
	assert.match("error" in r ? r.error : "", /run stopped/);
	assert.deepEqual(d.running(), []);
	const d2 = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const r2 = await diffInContainer({ image: "i", user: "1:1", workDir: mkdtempSync(join(tempRoot, "w-")), outDir: mkdtempSync(join(tempRoot, "o-")), fixtureHead: "h", docker: d2.bin, confirmMs: 1000, signal: stopped("low").signal } as never);
	assert.match("error" in r2 ? r2.error : "", /run stopped/);
	assert.equal(d2.calls().filter((x) => x.startsWith("run ")).length, 0);
});

test("ISO-18: the stop signal revokes every exec registration; its trial collects the result; no new command runs", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const c = new AbortController();
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin, confirmMs: 1000, stop: c.signal } as never);
	try {
		const token = broker.register({ trial: "t/a/1", image: "img", workDir: "/w" });
		setTimeout(() => c.abort("Docker storage free space below the floor (x)"), 1500);
		const out = await call(port(broker), `${token}\n["sleep","600"]\n`, 8000);
		assert.match(out, /run stopped/);
		assert.deepEqual(d.running(), []);
		const r = await broker.unregister(token);
		assert.equal(r.confirmed, true);
		const late = broker.register({ trial: "t/a/2", image: "img", workDir: "/w" });
		assert.match(await call(port(broker), `${late}\n["true"]\n`, 4000), /refused/);
		assert.equal(d.calls().filter((x) => x.startsWith("run ")).length, 1, "a command ran after the stop");
	} finally {
		d.killAll();
		await broker.close();
	}
});

test("ISO-18: a trial running when the run stops is stopped at once, gets no diff or grader, and is invalid", async () => {
	const { s, fixture } = suite();
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const c = new AbortController();
	// Stop once the runner is up (its run call logged), whatever the machine's load.
	const up = setInterval(() => {
		if (d.calls().some((x) => x.startsWith("run "))) {
			clearInterval(up);
			setTimeout(() => c.abort("Docker storage free space below the floor (x)"), 200);
		}
	}, 50);
	const t0 = Date.now();
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox: fakeSandbox(d.bin, { stop: c.signal, limits: { diskPollMs: 600_000 } }) });
	assert.ok(Date.now() - t0 < 15_000, `the runner ran on (${Date.now() - t0} ms)`);
	assert.match(r.invalid ?? "", /run stopped: Docker storage/);
	assert.ok(d.calls().some((x) => x.startsWith("run ")), "the runner never started");
	assert.ok(!d.calls().some((x) => x.includes("pi-evals-diff-")), "a diff container ran after the stop");
	assert.equal(d.calls().filter((x) => x.startsWith("create ")).length, 0, "a grader ran after the stop");
	assert.deepEqual(d.running(), []);
});

// --- ISO-21: one error boundary per trial ------------------------------------------------------------------------

const outcome = { exit: 0, signal: null, timedOut: false, wallMs: 1, startedAt: "x", endedAt: "x", dirty: false, quota: false, sandbox: { modelRequests: 0, execRuns: 0, stopped: true } };

test("ISO-21: an unlistable session dir or a session with wrong field types makes only that trial invalid", () => {
	const { s } = suite({ kind: "should_not", facts: [["a"]], reference: { answer: "r.md" } });
	const mk = (lines: string) => {
		const trialDir = mkdtempSync(join(tempRoot, "tr-"));
		mkdirSync(join(trialDir, "session"));
		writeFileSync(join(trialDir, "session", "s.jsonl"), lines);
		writeFileSync(join(trialDir, "outcome.json"), JSON.stringify(outcome));
		return trialDir;
	};
	const locked = mk('{"type":"session"}\n');
	chmodSync(join(locked, "session"), 0);
	try {
		const a = gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir: locked });
		assert.equal(a.valid, false);
		assert.match(a.invalid ?? "", /session|grading/);
	} finally {
		chmodSync(join(locked, "session"), 0o755);
	}
	const typed = mk(`{"type":"session"}\n${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "edit", arguments: { path: { toString: 1 } } }] } })}\n${JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "a" } })}\n`);
	const b = gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir: typed });
	assert.equal(b.valid, false);
	assert.match(b.invalid ?? "", /grading failed|session/);
	assert.ok(existsSync(join(typed, "grade.json")));
	const lines = mk('{"type":"session"}\n[1,2]\n');
	assert.match(gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir: lines }).invalid ?? "", /session unreadable/);
});

test("ISO-21: a runner that locks its mounts (chmod 000) does not throw out of the trial", async () => {
	const { s, fixture } = suite();
	// Only the runner (it alone mounts /exp/session) locks its mounts; the diff container mounts /work too.
	const lock = `printf '%s' "$*" | grep -q /exp/session || exit 0; for x in "$@"; do case "$x" in *:/work) w="\${x%%:/work}"; mkdir -p "$w/locked"; chmod 000 "$w/locked";; *:/exp/session) chmod 000 "\${x%%:/exp/session}";; *:/exp/agent) mkdir -p "\${x%%:/exp/agent}/x"; chmod 000 "\${x%%:/exp/agent}/x";; esac; done; exit 0`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { onRun: lock, quick: true });
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox: fakeSandbox(d.bin, { limits: { diskPollMs: 600_000 } }) });
	assert.equal(r.valid, false);
});

// --- ISO-23 ------------------------------------------------------------------------------------------------------

test("ISO-23: with the runner not confirmed stopped, no final measure and no delete touch its mounts", async () => {
	const { s, fixture } = suite();
	const fill = `for x in "$@"; do case "$x" in *:/work) head -c 3000000 /dev/zero > "\${x%%:/work}/big.bin";; *:/exp/session) echo '{"type":"session"}' > "\${x%%:/exp/session}/s.jsonl";; esac; done; exit 0`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { onRun: fill, quick: true, stuckAll: true });
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox: fakeSandbox(d.bin, { limits: { trialDiskBytes: 1_000_000, diskPollMs: 600_000 } }) });
	assert.match(r.invalid ?? "", /runner not confirmed stopped/);
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	assert.ok(readdirSync(join(trialDir, "session")).includes("s.jsonl"), "the session dir of a runner that may still write was deleted");
	const raw = JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8"));
	assert.equal(raw.sandbox.disk, undefined, "a final measure ran on an unconfirmed runner");
});

// --- Seventh review: ISO-25, ISO-26, ISO-23 ----------------------------------------------------------------------

test("ISO-25: an over-cap trial with an unlistable, non-empty dir is cleaned after reclaim, without throwing", async () => {
	const { s, fixture } = suite();
	const fill = `printf '%s' "$*" | grep -q /exp/session || exit 0; for x in "$@"; do case "$x" in *:/work) head -c 3000000 /dev/zero > "\${x%%:/work}/big.bin";; *:/exp/session) d="\${x%%:/exp/session}"; mkdir -p "$d/locked"; echo x > "$d/locked/f"; chmod 000 "$d/locked";; *:/exp/agent) a="\${x%%:/exp/agent}"; mkdir -p "$a/locked"; echo x > "$a/locked/f"; chmod 000 "$a/locked";; esac; done; exit 0`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { onRun: fill, quick: true });
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox: fakeSandbox(d.bin, { limits: { trialDiskBytes: 1_000_000, diskPollMs: 600_000 } }) });
	assert.match(r.invalid ?? "", /disk cap/);
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	assert.deepEqual(readdirSync(join(trialDir, "session")), []);
	assert.deepEqual(readdirSync(join(trialDir, "agent")), []);
});

test("ISO-26: the stop signal reaches the grader's docker create", async () => {
	// The killed CLI leaves a child holding its pipes: the stop must not wait for them to close.
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { createSleep: 3, createHoldsPipes: 8 });
	const dir = mkdtempSync(join(tempRoot, "g-"));
	const c = new AbortController();
	// Stop once create is under way and its pipe-holding child is up, whatever the machine's load.
	let t0 = Date.now();
	const up = setInterval(() => {
		if (d.calls().some((x) => x.startsWith("create "))) {
			clearInterval(up);
			setTimeout(() => {
				t0 = Date.now();
				c.abort("low");
			}, 300);
		}
	}, 50);
	const r = await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 1000, signal: c.signal } as never);
	clearInterval(up);
	assert.ok(c.signal.aborted, "create ended before the stop");
	assert.ok(Date.now() - t0 < 2500, `the stop waited on create (${Date.now() - t0} ms after it)`);
	assert.match((r as { refused?: string }).refused ?? "", /run stopped/);
	assert.ok(!d.calls().some((x) => x.startsWith("start ")), "the check started after the stop");
});

test("ISO-26: a stop during artifact import stops it, and the trial is not published as valid", async () => {
	const { s, fixture } = suite();
	// The diff container writes an empty patch and its state into /out; the runner does nothing; cp is slow.
	const diff = `for x in "$@"; do case "$x" in *:/out) o="\${x%%:/out}"; : > "$o/diff.patch"; printf '{"status":0,"head":"none"}\\n' > "$o/state.json";; esac; done; exit 0`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true, onRun: diff, cpSleep: 4 });
	const c = new AbortController();
	const up = setInterval(() => {
		if (d.calls().some((x) => x.startsWith("cp "))) {
			clearInterval(up);
			c.abort("Docker storage free space below the floor (x)");
		}
	}, 50);
	const t0 = Date.now();
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox: fakeSandbox(d.bin, { stop: c.signal, limits: { diskPollMs: 600_000 } }) });
	clearInterval(up);
	assert.ok(d.calls().some((x) => x.startsWith("cp ")), `the grader never imported artifacts: ${r.invalid}`);
	assert.ok(Date.now() - t0 < 6000, `the import ran on (${Date.now() - t0} ms)`);
	assert.equal(r.valid, false);
	assert.match(r.invalid ?? "", /run stopped/);
});

test("ISO-23: with the runner not confirmed stopped, its agent dir keeps auth.json for the later cleanup", async () => {
	const { s, fixture } = suite();
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true, stuckAll: true });
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox: fakeSandbox(d.bin, { limits: { diskPollMs: 600_000 } }) });
	assert.match(r.invalid ?? "", /runner not confirmed stopped/);
	assert.ok(existsSync(join(runDir, "trials", "t1", "bare", "1", "agent", "auth.json")), "the agent dir of a runner that may still run was touched");
});
