/** The sandbox's new I/O pieces (ISO-11, ISO-13): the streamed artifact import, the disk budget, the owner identity. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";

import { DiskBudget, CappedFile } from "../src/exp/sandbox/budget.ts";
import { ownerAlive, ownerId, sweepStale } from "../src/exp/sandbox/container.ts";
import { importTar } from "../src/exp/sandbox/tar-import.ts";
import { fakeDocker, tarEnd, tarEntry } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-io-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));

/** The tar in 7-byte chunks, so headers and data straddle chunk boundaries. */
const chunked = (b: Buffer) => Readable.from((function* () {
	for (let i = 0; i < b.length; i += 7) yield b.subarray(i, i + 7);
})());

test("ISO-11: importTar writes regular files and dirs, skips links and devices, keeps PAX long names", async () => {
	const long = `./${"n".repeat(130)}.txt`;
	const tar = Buffer.concat([tarEntry("./", "5"), tarEntry("./a.txt", "0", Buffer.from("hi")), tarEntry("./link", "2", Buffer.alloc(0), "/etc/passwd"), tarEntry("./hard", "1", Buffer.alloc(0), "./a.txt"), tarEntry("./fifo", "6"), tarEntry("./d/", "5"), tarEntry("./d/b.txt", "0", Buffer.from("b")), tarEntry(long, "0", Buffer.from("L")), tarEnd()]);
	const dest = mkdtempSync(join(tempRoot, "t-"));
	const r = await importTar(chunked(tar), dest, { maxBytes: 1 << 20, maxEntries: 100 });
	assert.equal(r.refused, undefined);
	assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "hi");
	assert.equal(readFileSync(join(dest, "d", "b.txt"), "utf8"), "b");
	assert.equal(readFileSync(join(dest, long.slice(2)), "utf8"), "L");
	assert.deepEqual(readdirSync(dest).sort(), ["a.txt", "d", long.slice(2)].sort());
	assert.equal(r.skipped, 3);
	assert.equal(r.bytes, 4);
});

test("ISO-11: importTar refuses traversal, absolute paths, too many entries, and stops at the size cap before writing", async () => {
	for (const bad of ["../x.txt", "./a/../../x.txt", "/etc/x.txt"]) {
		const dest = mkdtempSync(join(tempRoot, "t-"));
		const r = await importTar(chunked(Buffer.concat([tarEntry(bad, "0", Buffer.from("x")), tarEnd()])), dest, { maxBytes: 1 << 20, maxEntries: 10 });
		assert.match(r.refused ?? "", /path/, bad);
		assert.deepEqual(readdirSync(dest), []);
		assert.ok(!existsSync(join(tempRoot, "x.txt")));
	}
	const many = Buffer.concat([...Array.from({ length: 6 }, (_, i) => tarEntry(`./f${i}`, "0", Buffer.from("x"))), tarEnd()]);
	assert.match((await importTar(chunked(many), mkdtempSync(join(tempRoot, "t-")), { maxBytes: 1 << 20, maxEntries: 5 })).refused ?? "", /entries/);
	const dest = mkdtempSync(join(tempRoot, "t-"));
	const big = Buffer.concat([tarEntry("./small", "0", Buffer.from("s")), tarEntry("./big", "0", Buffer.alloc(3000)), tarEnd()]);
	const r = await importTar(chunked(big), dest, { maxBytes: 2000, maxEntries: 10 });
	assert.match(r.refused ?? "", /size/);
	assert.ok(existsSync(join(dest, "small")) && !existsSync(join(dest, "big")), "a file over the cap was written");
	const budget = new DiskBudget(1500);
	const r2 = await importTar(chunked(big), mkdtempSync(join(tempRoot, "t-")), { maxBytes: 1 << 20, maxEntries: 10, budget });
	assert.match(r2.refused ?? "", /budget/);
	assert.ok(budget.exhausted);
});

test("ISO-11: a capped file stops at its own cap and at the run's budget, and says so", () => {
	const budget = new DiskBudget(1500);
	const a = new CappedFile(join(tempRoot, "a.log"), 1000, budget);
	a.write(Buffer.alloc(800, "a"));
	a.write(Buffer.alloc(800, "a"));
	a.close();
	assert.ok(a.truncated && !budget.exhausted);
	assert.ok(readFileSync(join(tempRoot, "a.log")).length < 1100);
	assert.match(readFileSync(join(tempRoot, "a.log"), "utf8"), /truncated/);
	const b = new CappedFile(join(tempRoot, "b.log"), 1000, budget);
	b.write(Buffer.alloc(800, "b"));
	b.close();
	assert.ok(b.truncated && budget.exhausted, "the run budget (1500) ran out on the second file");
});

test("ISO-13: the stale sweep tells a live owner from a reused pid, and reports what it could not remove", () => {
	const me = ownerId();
	assert.ok(ownerAlive(me));
	assert.ok(!ownerAlive(`${process.pid}@Mon_Jan_1_00:00:00_1990`), "same pid, other start time: not us");
	assert.ok(!ownerAlive("999999@x"));
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { owners: [`c1 ${process.pid}@Mon_Jan_1_00:00:00_1990`, `c2 ${me}`, "stuck 999999@x"], stuck: ["stuck"] });
	const r = sweepStale(d.bin);
	assert.equal(r.containers, 1);
	assert.deepEqual(r.leftovers, ["stuck"]);
	assert.ok(d.calls().some((c) => c === "rm -f c1"));
	assert.ok(!d.calls().some((c) => c === "rm -f c2"), "our own container was swept");
});
