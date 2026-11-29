/** ISO-17/18 new pieces: the bounded tree measure, the per-trial disk watcher, session export caps, storage-opt detection. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { DiskBudget } from "../src/exp/sandbox/budget.ts";
import { detectStorageOpt } from "../src/exp/sandbox/container.ts";
import { measureTree, sessionOverCaps, watchDisk } from "../src/exp/sandbox/disk-watch.ts";
import { fakeDocker } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-dsk-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("ISO-17: measureTree counts allocated bytes without following links, and stops at its entry bound", async () => {
	const dir = mkdtempSync(join(tempRoot, "m-"));
	writeFileSync(join(dir, "a"), Buffer.alloc(100_000, 1));
	symlinkSync("/usr", join(dir, "link"));
	mkdirSync(join(dir, "sub"));
	writeFileSync(join(dir, "sub", "b"), Buffer.alloc(100_000, 1));
	const m = await measureTree(dir, 1000);
	assert.ok(m.bytes >= 200_000 && m.bytes < 1_000_000, `${m.bytes}`);
	assert.equal(m.capped, false);
	for (let i = 0; i < 20; i++) writeFileSync(join(dir, `f${i}`), "x");
	assert.equal((await measureTree(dir, 10)).capped, true);
});

test("ISO-17: the watcher calls over when a mount grows past the trial cap, and holds the growth in the run budget", async () => {
	const dir = mkdtempSync(join(tempRoot, "w-"));
	writeFileSync(join(dir, "base"), Buffer.alloc(2_000_000, 1));
	const budget = new DiskBudget(100_000_000);
	const reasons: string[] = [];
	const w = await watchDisk({ key: "t1", dirs: [dir], capBytes: 1_000_000, budget, intervalMs: 100, onOver: (why) => reasons.push(why) });
	await sleep(300);
	assert.deepEqual(reasons, [], "the baseline (the fixture clone) is not growth");
	writeFileSync(join(dir, "grow"), Buffer.alloc(1_500_000, 1));
	await sleep(500);
	await w.stop();
	assert.match(reasons[0] ?? "", /disk cap/);
	assert.ok(budget.used >= 1_000_000, `budget holds ${budget.used}`);
});

test("ISO-17: the watcher calls over when the run budget cannot hold the growth, or host free space is below the floor", async () => {
	const dir = mkdtempSync(join(tempRoot, "w-"));
	const reasons: string[] = [];
	const w = await watchDisk({ key: "t1", dirs: [dir], capBytes: 100_000_000, budget: new DiskBudget(500_000), intervalMs: 100, onOver: (why) => reasons.push(why) });
	writeFileSync(join(dir, "grow"), Buffer.alloc(1_000_000, 1));
	await sleep(400);
	await w.stop();
	assert.match(reasons[0] ?? "", /run disk budget/);
	const low: string[] = [];
	const w2 = await watchDisk({ key: "t2", dirs: [dir], capBytes: 100_000_000, intervalMs: 100, minFreeBytes: 5 * 1024 ** 3, freeBytes: () => 1024 ** 3, onOver: (why) => low.push(why) });
	await sleep(300);
	await w2.stop();
	assert.match(low[0] ?? "", /host free space/);
});

test("ISO-17: session export caps on files, one file's size and the total", () => {
	const dir = mkdtempSync(join(tempRoot, "s-"));
	writeFileSync(join(dir, "s.jsonl"), "{}\n");
	assert.equal(sessionOverCaps([dir], { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 2000 }), undefined);
	writeFileSync(join(dir, "big.jsonl"), Buffer.alloc(1500));
	assert.match(sessionOverCaps([dir], { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 20_000 }) ?? "", /file/);
	for (let i = 0; i < 12; i++) writeFileSync(join(dir, `x${i}`), "x");
	assert.match(sessionOverCaps([dir], { maxFiles: 10, maxFileBytes: 100_000, maxTotalBytes: 200_000 }) ?? "", /files/);
});

test("ISO-18: storage-opt size is used only where Docker takes it (the real-Docker probe checks it is enforced)", async () => {
	assert.equal(await detectStorageOpt(fakeDocker(mkdtempSync(join(tempRoot, "d-")), { noStorageOpt: true, quick: true }).bin, "img"), false);
	// Accepted with no quota error under the size: not enforced (the strict cases are in exp-sandbox-final).
	assert.equal(await detectStorageOpt(fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true, onRun: "echo rc=0; exit 0" }).bin, "img"), false);
});
