/** Third review, ISO-16..20: kept cleanup results, the disk cap on writable mounts, Docker logs and layers. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildFixture } from "../src/exp/fixture.ts";
import { startRelay, sweepStale, trialDockerArgs } from "../src/exp/sandbox/container.ts";
import { execDockerArgs, startExecBroker } from "../src/exp/sandbox/exec-broker.ts";
import { diffDockerArgs, graderCreateArgs, runGrader } from "../src/exp/sandbox/grader.ts";
import { loadSuite } from "../src/exp/task.ts";
import { gradeTrial, runTrial, type TrialSandbox } from "../src/exp/trial.ts";
import { fakeDocker, tarEnd, tarEntry } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-cln-");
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

// --- ISO-16 ------------------------------------------------------------------------------------------------------

test("ISO-16: a deadline cleanup that failed is what the trial's later unregister() gets", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { stuckAll: true });
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin, confirmMs: 500 });
	try {
		const token = broker.register({ trial: "t/a/1", image: "img", workDir: "/w", deadline: Date.now() + 1500 });
		await call(port(broker), `${token}\n["sleep","600"]\n`, 8000);
		await sleep(1000);
		const r = await broker.unregister(token);
		assert.equal(r.confirmed, false, "a failed deadline cleanup was reported as confirmed");
		assert.ok(r.leftovers.length >= 1);
	} finally {
		d.killAll();
		await broker.close();
	}
});

test("ISO-16: with exec containers not confirmed gone, the host neither reads the tree nor makes a diff", async () => {
	const { s, fixture } = suite();
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
	const sandbox = fakeSandbox(d.bin, { broker: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "e", unregister: async () => ({ confirmed: false, leftovers: ["cx"] }), runs: () => 0, close: async () => {} } });
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox });
	assert.match(r.invalid ?? "", /exec containers not confirmed/);
	assert.equal(d.calls().filter((c) => c.startsWith("run ")).length, 1, "a diff container ran after an unconfirmed exec cleanup");
	assert.ok(!existsSync(join(runDir, "trials", "t1", "bare", "1", "diff.patch")));
});

test("runner and diff both receive the run's verified bind-mount identity", async () => {
	const { s, fixture } = suite();
	for (const user of ["999:983", "0:0"]) {
		const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
		await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox: fakeSandbox(d.bin, { user }) });
		const calls = d.calls().filter(c => c.startsWith(user === "0:0" ? "create " : "run "));
		assert.equal(calls.length, 2, calls.join("\n"));
		for (const c of calls) assert.ok(c.includes(` --user ${user} `));
	}
});

for (const stage of ["runner", "diff"]) {
	test(`after the ownership probe, a different daemon refuses the ${stage} before docker run`, async () => {
		const { s, fixture } = suite();
		const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
		let checks = 0;
		const sandbox = fakeSandbox(d.bin, { user: "0:0", checkDaemon: async () => ++checks >= (stage === "runner" ? 1 : 4) ? "Docker daemon identity changed" : undefined });
		const record = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox });
		assert.match(record.invalid ?? "", /Docker daemon identity changed/);
		assert.equal(d.calls().filter(c => c.startsWith("create ")).length, stage === "runner" ? 0 : 1);
	});

	test(`switch after ${stage} create refuses attachment; the newly created ID is force-removed`, async () => {
		const { s, fixture } = suite();
		const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
		const need = stage === "runner" ? 1 : 2;
		const checkDaemon = async () => d.calls().filter(c => c.startsWith("create ")).length >= need ? "Docker daemon identity changed" : undefined;
		const record = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox: fakeSandbox(d.bin, { user: "0:0", checkDaemon }) });
		assert.match(record.invalid ?? "", /daemon identity changed/);
		assert.equal(d.calls().filter(c => c.startsWith("start ")).length, need - 1);
		assert.equal(d.calls().filter(c => /^rm -f g\d+$/.test(c)).length, need);
	});
}

// --- ISO-17 (trial level) ----------------------------------------------------------------------------------------

test("ISO-17: a trial that fills its work mount past the cap is stopped at once and invalid", async () => {
	const { s, fixture } = suite();
	// The "runner" writes 3 MB into the host dir mounted at /work, then keeps running.
	const fill = `for x in "$@"; do case "$x" in *:/work) w="\${x%%:/work}"; head -c 3000000 /dev/zero > "$w/big.bin";; esac; done`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { onRun: fill });
	const sandbox = fakeSandbox(d.bin, { limits: { trialDiskBytes: 1_000_000, diskPollMs: 200 } });
	const t0 = Date.now();
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox });
	assert.ok(Date.now() - t0 < 20_000, `the runner ran on to the deadline (${Date.now() - t0} ms)`);
	assert.match(r.invalid ?? "", /disk cap/);
	assert.deepEqual(d.running(), []);
});

test("ISO-17: an oversized session is not read when grading (bounded export)", () => {
	const trialDir = mkdtempSync(join(tempRoot, "tr-"));
	mkdirSync(join(trialDir, "session"));
	const big = join(trialDir, "session", "s.jsonl");
	writeFileSync(big, "");
	truncateSync(big, 80 << 20);
	writeFileSync(join(trialDir, "outcome.json"), JSON.stringify({ exit: 0, signal: null, timedOut: false, wallMs: 1, startedAt: "x", endedAt: "x", dirty: false, quota: false, sandbox: { modelRequests: 0, execRuns: 0, stopped: true } }));
	const { s } = suite({ kind: "should_not", facts: [["a"]], reference: { answer: "r.md" } });
	const r = gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir });
	assert.match(r.invalid ?? "", /session/);
});

// --- ISO-18 ------------------------------------------------------------------------------------------------------

test("ISO-18: no Docker-kept logs for trial-controlled output; the relay's log rotates", async () => {
	const g = { image: "i", checkDir: "/c", script: "grade.sh", patchDir: "/p" };
	const runner = trialDockerArgs({ name: "n", image: "i", runId: "r", user: "1:1", workDir: "/w", agentDir: "/a", sessionDir: "/s", suiteDir: tempRoot, sockets: { kind: "volume", name: "v" } }, []).args;
	for (const [k, args] of Object.entries({ exec: execDockerArgs({ trial: "t", image: "i", workDir: "/w" }, ["x"], "n"), grader: graderCreateArgs(g, "n"), diff: diffDockerArgs({ image: "r", user: "1:1", workDir: "/w", outDir: "/o", fixtureHead: "h", name: "n" }), runner })) {
		assert.equal(args[args.indexOf("--log-driver") + 1], "none", `${k}: --log-driver none`);
		if (k === "exec" || k === "grader") assert.ok(!args.includes("--user"), `${k} keeps the task image's user`);
	}
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
	const relay = await startRelay({ runId: "r", image: "i", modelPort: 1, execPort: 2, docker: d.bin });
	relay.stop();
	const run = d.calls().find((c) => c.startsWith("run -d")) ?? "";
	assert.doesNotMatch(run, /--user /, "the relay keeps the image's user");
	assert.match(run, /--log-driver json-file/);
	assert.match(run, /--log-opt max-size=\S+/);
	assert.match(run, /--log-opt max-file=1/);
});

test("ISO-18: an exec container whose writable layer passes its cap is stopped", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { sizeRw: 5_000_000 });
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin, confirmMs: 1000, layerBytes: 1_000_000, layerPollMs: 200 } as never);
	try {
		const token = broker.register({ trial: "t/a/1", image: "img", workDir: "/w" });
		const out = await call(port(broker), `${token}\n["sleep","600"]\n`, 8000);
		assert.match(out, /writable layer/);
		assert.deepEqual(d.running(), []);
	} finally {
		d.killAll();
		await broker.close();
	}
});

test("ISO-18: a grading container whose writable layer passes its cap is stopped and refused", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { sizeRw: 5_000_000, startSleep: 4 });
	const dir = mkdtempSync(join(tempRoot, "g-"));
	const t0 = Date.now();
	const r = (await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 1000, limits: { layerBytes: 1_000_000, layerPollMs: 200 } } as never)) as { refused?: string; exit: number | null };
	assert.match(r.refused ?? "", /writable layer/);
	assert.equal(r.exit, null);
	assert.ok(Date.now() - t0 < 3500, "the grader ran to its end");
});

// --- ISO-19 ------------------------------------------------------------------------------------------------------

const art = (cpExit = 0, end = true) => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { cpExit });
	d.setArtifacts(Buffer.concat([tarEntry("./", "5"), tarEntry("./a.txt", "0", Buffer.from("a")), ...(end ? [tarEnd()] : [])]));
	return d;
};

test("ISO-19: artifacts count only with docker cp exit 0 and a complete tar; a refused import leaves nothing", async () => {
	for (const [d, why] of [
		[art(1), /docker cp/],
		[art(0, false), /end/],
	] as const) {
		const dir = mkdtempSync(join(tempRoot, "g-"));
		const r = (await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 1000 } as never)) as { artifacts?: { refused?: string } };
		assert.match(r.artifacts?.refused ?? "", why);
		assert.ok(!existsSync(join(dir, "art")) || readdirSync(join(dir, "art")).length === 0, "partial artifacts left");
	}
	const ok = art();
	const dir = mkdtempSync(join(tempRoot, "g-"));
	await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: ok.bin, confirmMs: 1000 } as never);
	assert.equal(readFileSync(join(dir, "art", "a.txt"), "utf8"), "a");
});

// --- ISO-20 ------------------------------------------------------------------------------------------------------

test("ISO-20: a volume whose removal cannot be checked is a leftover, not removed", () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { volumes: ["pi-evals-sock-x pi-evals-owner=999999@x,pi-evals-sock=1"], volumeQueryFails: true });
	const r = sweepStale(d.bin);
	assert.equal(r.volumes, 0);
	assert.ok(r.leftovers.some((l) => l.includes("pi-evals-sock-x")), JSON.stringify(r));
});
