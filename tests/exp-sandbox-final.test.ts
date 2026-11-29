/** Fifth review, ISO-17/18/21/22: the final disk measure, Docker storage free space, a strict quota probe, safe session reads, the poller's end. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildFixture } from "../src/exp/fixture.ts";
import { detectStorageOpt, dockerFreeBytes } from "../src/exp/sandbox/container.ts";
import { watchDisk, watchDockerStorage } from "../src/exp/sandbox/disk-watch.ts";
import { runGrader } from "../src/exp/sandbox/grader.ts";
import { loadSuite } from "../src/exp/task.ts";
import { gradeTrial, runTrial, type TrialSandbox } from "../src/exp/trial.ts";
import { fakeDocker } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-fin-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

const outcome = (sandbox: Record<string, unknown>) => ({ exit: 0, signal: null, timedOut: false, wallMs: 1, startedAt: "x", endedAt: "x", dirty: false, quota: false, sandbox: { modelRequests: 0, execRuns: 0, stopped: true, ...sandbox } });

// --- ISO-17 ------------------------------------------------------------------------------------------------------

test("ISO-17: a runner that writes past the cap and exits between polls is caught by the final measure; its raw data is not kept", async () => {
	const { s, fixture } = suite();
	const fill = `for x in "$@"; do case "$x" in *:/work) w="\${x%%:/work}"; head -c 3000000 /dev/zero > "$w/big.bin";; *:/exp/session) d="\${x%%:/exp/session}"; echo '{"type":"session"}' > "$d/s.jsonl"; head -c 100000 /dev/zero > "$d/blob";; *:/exp/agent) a="\${x%%:/exp/agent}"; echo x > "$a/note.txt";; esac; done; exit 0`;
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { onRun: fill, quick: true });
	// No poll ever runs inside the trial: only the final measure can see the growth.
	const sandbox = fakeSandbox(d.bin, { limits: { trialDiskBytes: 1_000_000, diskPollMs: 600_000 } });
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite: s, task: s.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox });
	assert.match(r.invalid ?? "", /disk cap/);
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	assert.deepEqual(readdirSync(join(trialDir, "session")), [], "raw session data was kept");
	assert.deepEqual(readdirSync(join(trialDir, "agent")), [], "raw agent data was kept");
	const raw = JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8"));
	assert.ok(raw.sandbox.disk?.growth >= 3_000_000, JSON.stringify(raw.sandbox.disk));
	assert.ok(typeof raw.sandbox.disk?.sessionBytes === "number" && typeof raw.sandbox.disk?.agentBytes === "number");
	assert.equal(d.calls().filter((c) => c.startsWith("run ")).length, 1, "the tree was read after a disk cap");
});

test("ISO-17: watchDisk.finish() measures once more and reports growth over the cap", async () => {
	const dir = mkdtempSync(join(tempRoot, "w-"));
	const reasons: string[] = [];
	const w = await watchDisk({ key: "k", dirs: [dir], capBytes: 1_000_000, intervalMs: 600_000, onOver: (why) => reasons.push(why) });
	writeFileSync(join(dir, "big"), Buffer.alloc(2_000_000, 1));
	const f = await w.finish();
	assert.match(f.over ?? "", /disk cap/);
	assert.ok(f.growth >= 2_000_000);
});

// --- ISO-18 ------------------------------------------------------------------------------------------------------

const probeDocker = (snippet: string) => fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true, onRun: snippet }).bin;
const SIZED = `printf '%s' "$*" | grep -q -- --storage-opt`;

test("ISO-18: storage-opt counts as enforced only on a quota error inside the sized container, with a clean control write", async () => {
	const enospc = `if ${SIZED}; then echo "dd: error writing '/tmp/.p': No space left on device"; echo rc=1; exit 0; fi; echo rc=0; exit 0`;
	const edquot = `if ${SIZED}; then echo "dd: error writing '/tmp/.p': Disk quota exceeded"; echo rc=1; exit 0; fi; echo rc=0; exit 0`;
	const other = `if ${SIZED}; then echo "dd: failed to open '/tmp/.p': Read-only file system"; echo rc=1; exit 0; fi; echo rc=0; exit 0`;
	const diskFull = `echo "dd: error writing '/tmp/.p': No space left on device"; echo rc=1; exit 0`;
	const rejected = `if ${SIZED}; then echo "Error: --storage-opt is supported only for overlay over xfs" >&2; exit 125; fi; echo rc=0; exit 0`;
	const ignored = `echo rc=0; exit 0`;
	assert.equal(await detectStorageOpt(probeDocker(enospc), "img"), true, "ENOSPC under the size");
	assert.equal(await detectStorageOpt(probeDocker(edquot), "img"), true, "EDQUOT under the size");
	assert.equal(await detectStorageOpt(probeDocker(other), "img"), false, "another write error is not a quota");
	assert.equal(await detectStorageOpt(probeDocker(diskFull), "img"), false, "the control write failed too: the disk is full");
	assert.equal(await detectStorageOpt(probeDocker(rejected), "img"), false, "the option refused");
	assert.equal(await detectStorageOpt(probeDocker(ignored), "img"), false, "the option accepted, not enforced");
});

test("ISO-18: Docker storage free space is read from df in a container; unreadable is undefined", async () => {
	const df = `echo "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "overlay 238813184 44454684 194358500 19% /"; exit 0`;
	assert.equal(await dockerFreeBytes(probeDocker(df), "img"), 194358500 * 1024);
	assert.equal(await dockerFreeBytes(probeDocker(`echo "Error: no such image" >&2; exit 125`), "img"), undefined);
	assert.equal(await dockerFreeBytes(probeDocker(`echo garbage; exit 0`), "img"), undefined);
});

test("ISO-18: the Docker storage watch reports below the floor and an unreadable answer; a trial watcher stops on it", async () => {
	const low = await watchDockerStorage({ docker: probeDocker(`echo "F 1 1 1000 1% /"; exit 0`), image: "img", floorBytes: 5 * 1024 ** 3, intervalMs: 100 });
	assert.match(low.reason() ?? "", /Docker storage free space below the floor/);
	await low.stop();
	const bad = await watchDockerStorage({ docker: probeDocker(`exit 1`), image: "img", floorBytes: 1, intervalMs: 100 });
	assert.match(bad.reason() ?? "", /could not be read/);
	await bad.stop();
	const ok = await watchDockerStorage({ docker: probeDocker(`echo "F 1 1 99999999999 1% /"; exit 0`), image: "img", floorBytes: 1, intervalMs: 100 });
	assert.equal(ok.reason(), undefined);
	await ok.stop();
	const reasons: string[] = [];
	const w = await watchDisk({ key: "k", dirs: [mkdtempSync(join(tempRoot, "w-"))], capBytes: 1e9, intervalMs: 100, alsoOver: () => "Docker storage free space below the floor (x)", onOver: (why) => reasons.push(why) });
	await sleep(300);
	await w.stop();
	assert.match(reasons[0] ?? "", /Docker storage/);
});

// --- ISO-21 ------------------------------------------------------------------------------------------------------

test("ISO-21: no session is parsed once a sandbox error exists, and a corrupt session makes only that trial invalid", () => {
	const { s } = suite({ kind: "should_not", facts: [["a"]], reference: { answer: "r.md" } });
	const mk = (sandbox: Record<string, unknown>) => {
		const trialDir = mkdtempSync(join(tempRoot, "tr-"));
		mkdirSync(join(trialDir, "session"));
		writeFileSync(join(trialDir, "session", "s.jsonl"), '{"type":"session"}\n{"type":"message","mess');
		writeFileSync(join(trialDir, "outcome.json"), JSON.stringify(outcome(sandbox)));
		return trialDir;
	};
	const a = gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir: mk({ error: "disk cap: x" }) });
	assert.equal(a.invalid, "sandbox: disk cap: x");
	assert.equal(a.session, undefined, "the session was read after a sandbox error");
	const b = gradeTrial({ suite: s, task: s.tasks[0]!, arm: "bare", n: 1, trialDir: mk({}) });
	assert.match(b.invalid ?? "", /session unreadable/);
});

// --- ISO-22 ------------------------------------------------------------------------------------------------------

test("ISO-22: a layer inspect still in flight when grading ends changes neither the result nor the closed log", async () => {
	const rejections: unknown[] = [];
	const onRej = (e: unknown) => rejections.push(e);
	process.on("unhandledRejection", onRej);
	try {
		const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { sizeRw: 5_000_000_000, sizeSleep: 1, startSleep: 0.3 });
		const dir = mkdtempSync(join(tempRoot, "g-"));
		const log = join(dir, "check.log");
		const r = await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log, timeoutS: 30, docker: d.bin, confirmMs: 1000, limits: { layerBytes: 1_000_000, layerPollMs: 100 } } as never);
		const frozen = JSON.stringify(r);
		const logged = readFileSync(log, "utf8");
		await sleep(1800);
		assert.equal(JSON.stringify(r), frozen, "a stale inspect changed the published result");
		assert.equal(readFileSync(log, "utf8"), logged, "a stale inspect wrote to the log");
		assert.deepEqual(rejections, []);
		assert.ok(!existsSync(join(dir, "nothing")));
	} finally {
		process.off("unhandledRejection", onRej);
	}
});
