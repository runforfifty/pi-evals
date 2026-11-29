import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runGrader } from "../src/exp/sandbox/grader.ts";

function fixture(t: TestContext, script: string, gone = true) {
	const root = mkdtempSync(join(tmpdir(), "art-bind-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "docker");
	writeFileSync(bin, `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$R/calls"
case $1 in
create) for arg in "$@"; do case "$arg" in *:/exp/artifacts:rw) printf %s "\${arg%:/exp/artifacts:rw}" > "$R/stage";; esac; done; echo cid;;
inspect) if [ "$3" = '{{.HostConfig.NetworkMode}}' ]; then echo none; else echo '${gone ? "No such container" : "daemon unavailable"}' >&2; exit 1; fi;;
start) if [ -f "$R/stage" ]; then A=$(cat "$R/stage"); ${script}; fi;;
cp) if grep -q '/exp/check:ro' "$R/calls"; then echo 'remount-ro /exp/check: operation not permitted' >&2; exit 1; fi;;
esac\n`, { mode: 0o755 });
	const artifactDir = join(root, "published");
	const log = join(root, "check.log");
	const run = (bind = true, limits = {}, check: () => Promise<string | undefined> = async () => undefined) => runGrader({ image: "task", checkDir: root, patchDir: root, script: "grade.sh", artifactDir, timeoutS: 3, log, docker: bin, env: { PATH: process.env.PATH, R: root }, confirmMs: 50, limits, ...(bind ? { bindArtifacts: check } : {}) });
	return { root, artifactDir, log, run, calls: () => readFileSync(join(root, "calls"), "utf8"), stage: () => readFileSync(join(root, "stage"), "utf8") };
}

test("userns: ro inputs do not prevent artifact import; do not follow links, open FIFOs or trust modes", async t => {
	const f = fixture(t, `mkdir "$A/report"; echo evidence > "$A/report/out"; chmod 000 "$A/report/out" "$A/report"; ln -s "$R/outside" "$A/link"; mkfifo "$A/pipe"`);
	mkdirSync(join(f.root, "outside"));
	const r = await f.run();
	assert.equal(r.artifacts?.refused, undefined);
	assert.equal(readFileSync(join(f.artifactDir, "report/out"), "utf8"), "evidence\n");
	assert.equal(r.artifacts?.skipped, 2);
	assert.ok(!existsSync(join(f.artifactDir, "link")) && !existsSync(join(f.artifactDir, "pipe")));
	assert.match(f.calls(), /\/exp\/check:ro.*\/exp\/in:ro/);
	assert.doesNotMatch(f.calls(), /^cp /m);
	assert.equal(existsSync(f.stage()), false);
});

for (const [why, limits] of [["size", { artifactBytes: 4 }], ["entries", { artifactEntries: 1 }]] as const) {
	test(`userns: artifact ${why} cap publishes nothing`, async t => {
		const f = fixture(t, `echo hi > "$A/one"; echo there > "$A/two"`);
		const r = await f.run(true, limits);
		assert.match(r.artifacts?.refused ?? r.refused ?? "", /size|entries|disk cap/);
		assert.equal(existsSync(f.artifactDir), false);
		assert.equal(existsSync(f.stage()), false);
	});
}

test("userns: refuse invalid UTF-8 names but remove the staging tree by byte name", async t => {
	const f = fixture(t, `touch "$A/$(printf '\\377')"`);
	const r = await f.run();
	if (r.exit === 0) {
		assert.match(r.artifacts?.refused ?? "", /UTF-8/);
		assert.equal(existsSync(f.artifactDir), false);
	} else {
		// APFS rejects such names before they can appear in the mount.
		assert.match(readFileSync(f.log, "utf8"), /Illegal byte sequence|invalid argument/i);
	}
	assert.equal(existsSync(dirname(f.stage())), false);
});

test("userns: disk watch stops a running grader with an oversized artifact mount", async t => {
	const f = fixture(t, `dd if=/dev/zero of="$A/large" bs=65536 count=1 2>/dev/null; sleep 3`);
	const r = await f.run(true, { artifactBytes: 8192, diskPollMs: 50 });
	assert.match(r.refused ?? "", /disk cap/);
	assert.match(f.calls(), /^kill cid$/m);
	assert.equal(existsSync(f.artifactDir), false);
	assert.equal(existsSync(f.stage()), false);
});

test("userns: live unreadable subtree is unknown usage, never zero", async t => {
	// Write via an already-open file only after chmod: the watcher must never see a readable over-cap tree.
	const f = fixture(t, `mkdir "$A/private"; exec 3>"$A/private/full"; chmod 000 "$A/private"; dd if=/dev/zero bs=65536 count=1 >&3 2>/dev/null; exec 3>&-; sleep 2`);
	const r = await f.run(true, { artifactBytes: 32768, diskPollMs: 75 });
	assert.match(r.refused ?? "", /cannot measure|unreadable/);
	assert.match(f.calls(), /^kill cid$/m);
	assert.equal(r.exit, null);
	assert.equal(existsSync(f.artifactDir), false);
});

test("userns: a fast exit with hidden over-cap data fails the final measure", async t => {
	const f = fixture(t, `mkdir "$A/private"; dd if=/dev/zero of="$A/private/full" bs=65536 count=1 2>/dev/null; chmod 000 "$A/private"`);
	const r = await f.run(true, { artifactBytes: 32768, diskPollMs: 60000 });
	assert.match(r.refused ?? "", /disk cap/);
	assert.equal(r.exit, null);
	assert.equal(existsSync(f.artifactDir), false);
});

test("userns: count flood stops the live grader at the entry cap", async t => {
	const f = fixture(t, `i=0; while [ "$i" -lt 300 ]; do : > "$A/file-$i"; i=$((i+1)); done; sleep 2`);
	const r = await f.run(true, { artifactEntries: 10, diskPollMs: 75 });
	assert.match(r.refused ?? "", /disk cap: over 10/);
	assert.match(f.calls(), /^kill cid$/m);
	assert.equal(r.exit, null);
});

test("userns: a backend switch after grader create refuses start and removes by ID", async t => {
	const f = fixture(t, ":");
	let checks = 0;
	const r = await f.run(true, {}, async () => ++checks < 2 ? undefined : "Docker daemon identity changed");
	assert.doesNotMatch(f.calls(), /^start /m);
	assert.match(f.calls(), /^rm -f cid$/m);
	assert.match(r.refused ?? "", /daemon identity/);
	if (existsSync(dirname(f.stage()))) rmSync(dirname(f.stage()), { recursive: true });
});

test("userns: no-such-container from a replacement daemon proves nothing", async t => {
	const f = fixture(t, `echo retained > "$A/one"`);
	mkdirSync(f.artifactDir);
	writeFileSync(join(f.artifactDir, "previous"), "keep");
	const r = await f.run(true, {}, async () => existsSync(join(f.root, "calls")) && f.calls().includes("{{.State.Status}}") ? "Docker daemon identity changed" : undefined);
	try {
		assert.equal(r.leftover, "cid");
		assert.match(r.refused ?? "", /daemon identity/);
		assert.equal(r.artifacts, undefined);
		assert.equal(readFileSync(join(f.artifactDir, "previous"), "utf8"), "keep");
		assert.equal(readFileSync(join(f.stage(), "one"), "utf8"), "retained\n");
	} finally { rmSync(dirname(f.stage()), { recursive: true, force: true }); }
});

test("userns: unconfirmed grader removal leaves the private mount alone", async t => {
	const f = fixture(t, `echo untouched > "$A/one"`, false);
	const r = await f.run();
	assert.equal(r.leftover, "cid");
	assert.equal(r.artifacts, undefined);
	assert.equal(existsSync(f.artifactDir), false);
	assert.equal(readFileSync(join(f.stage(), "one"), "utf8"), "untouched\n");
	rmSync(dirname(f.stage()), { recursive: true }); // fake docker starts no writer
});

test("non-userns: no extra mount; keep cp and log the daemon's stderr", async t => {
	const f = fixture(t, ":");
	const r = await f.run(false);
	assert.ok(r.artifacts?.refused);
	assert.doesNotMatch(f.calls(), /:\/exp\/artifacts:rw/);
	assert.match(f.calls(), /^cp cid:\/exp\/artifacts\/\. -$/m);
	assert.match(readFileSync(f.log, "utf8"), /remount-ro \/exp\/check: operation not permitted/);
});
