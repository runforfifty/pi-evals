import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pinDockerEnv } from "../src/exp/sandbox/daemon.ts";
import { detectSandboxIdentity } from "../src/exp/sandbox/identity.ts";

const posix: { getuid(): number } = process as NodeJS.Process & { getuid(): number };

function setup(t: TestContext, options: string, extra: NodeJS.ProcessEnv = {}) {
	const root = mkdtempSync(join(tmpdir(), "identity-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const docker = join(root, "docker");
	const log = join(root, "calls");
	writeFileSync(docker, `#!/bin/sh
printf '%s\\n' "$*" >> "$LOG"
case "$1" in
 context) printf '%s\\n' '{"Endpoints":{"docker":{"Host":"unix:///verified.sock"}}}' ;;
 info) if [ -f "$LOG.next" ]; then cat "$LOG.next"; else printf '["first",%s]\\n' "$OPTIONS"; fi; exit "$INFO_STATUS";;
 create) for arg in "$@"; do case "$arg" in *:/probe) printf %s "\${arg%:/probe}" > "$LOG.mount";; esac; done
      if [ "$SWITCH_ON_CREATE" = yes ]; then echo '["second",[]]' > "$LOG.next"; fi; echo probeid;;
 rm) exit 0;;
 inspect) echo 'No such container' >&2; exit 1;;
 start) dir=$(cat "$LOG.mount")
      [ "$WRITE" = yes ] || exit 1
      touch "$dir/owner" || exit 1
      if [ "$(id -u)" = 0 ]; then chown 999 "$dir/owner"; fi;;
 *) exit 1;;
esac\n`, { mode: 0o755 });
	const uid = process.getuid!() || 999;
	t.mock.method(posix, "getuid", () => uid);
	const env = { ...process.env, OPTIONS: options, LOG: log, INFO_STATUS: "0", WRITE: "yes", ...extra };
	return { docker, env, switchDaemon: (id: string, options: string[]) => writeFileSync(`${log}.next`, JSON.stringify([id, options])), detect: () => detectSandboxIdentity(docker, "image", root, env), calls: () => readFileSync(log, "utf8").trim().split("\n"), probes: () => readdirSync(root).filter(s => s.startsWith(".owner-")), uid };
}

for (const [option, expected] of [["name=rootless", "rootless"], ["name=userns", "remap"]]) {
	test(`${expected}: root must write a file owned by the caller before it is selected`, async t => {
		const f = setup(t, JSON.stringify(["name=seccomp,profile=builtin", option]));
		const { userns, user } = await f.detect();
		assert.deepEqual({ userns, user }, { userns: expected, user: "0:0" });
		const [info, recheck, probe] = f.calls();
		assert.match(info!, /^info .*\.ID.*\.SecurityOptions/);
		assert.equal(recheck, info);
		assert.match(probe!, /--user 0:0 --cap-drop ALL --security-opt no-new-privileges --read-only/);
		assert.deepEqual(f.probes(), []);
	});
}

test("backend swap during ownership probe creation never starts it; cleanup uses the ID", async t => {
	const f = setup(t, '["name=rootless"]', { SWITCH_ON_CREATE: "yes" });
	await assert.rejects(f.detect(), /identity changed/);
	assert.ok(!f.calls().some(c => c.startsWith("start ")));
	assert.ok(f.calls().includes("rm -f probeid"));
	assert.equal(f.probes().length, 1, "staging retained when cleanup is unverified");
});

test("plain daemon selects the host uid:gid and never launches the root probe", async t => {
	const f = setup(t, '["name=seccomp,profile=rootless","name=cgroupns"]');
	const { userns, user } = await f.detect();
	assert.deepEqual({ userns, user }, { userns: "none", user: `${f.uid}:${process.getgid!()}` });
	assert.equal(f.calls().length, 1);
	t.mock.method(posix, "getuid", () => 0);
	await assert.rejects(f.detect(), /non-root host user/);
	assert.ok(f.calls().every(s => s.startsWith("info ")));
});

for (const [description, output, code] of [["CLI failure", "[]", "1"], ["not JSON", "", "0"], ["absent", "null", "0"], ["invalid item", "[2]", "0"], ["nested name", '["name=seccomp,profile=builtin,name=rootless"]', "0"], ["conflicting modes", '["name=rootless","name=userns"]', "0"], ["missing primary name", '["profile=builtin"]', "0"], ["malformed attribute", '["name=seccomp,profile"]', "0"]]) {
	test(`unreadable SecurityOptions (${description}) never starts a container`, async t => {
		const f = setup(t, output!, { INFO_STATUS: code });
		await assert.rejects(f.detect(), /cannot read Docker SecurityOptions/);
		assert.equal(f.calls().length, 1);
	});
}

test("a subordinate UID is not the caller; a successful docker exit alone is insufficient", async t => {
	const f = setup(t, '["name=userns"]');
	t.mock.method(posix, "getuid", () => f.uid + 1);
	await assert.rejects(f.detect(), /cannot verify.*file uid/);
	assert.deepEqual(f.probes(), []);
});

test("the pinned endpoint follows Docker context precedence, never a later context or host switch", async t => {
	const f = setup(t, "[]");
	const source = { ...f.env, DOCKER_CONTEXT: "selected", DOCKER_HOST: "unix:///ignored.sock" };
	const pinned = await pinDockerEnv(f.docker, source);
	source.DOCKER_CONTEXT = "elsewhere";
	source.DOCKER_HOST = "unix:///later.sock";
	assert.equal(pinned.DOCKER_CONTEXT, undefined);
	assert.equal(pinned.DOCKER_HOST, "unix:///verified.sock");
	assert.match(f.calls()[0]!, /context inspect .*selected$/);
	assert.equal((await pinDockerEnv(f.docker, { ...source, DOCKER_CONTEXT: "" })).DOCKER_HOST, source.DOCKER_HOST);
	assert.equal(f.calls().length, 1);
});

for (const [id, options] of [["second", ["name=rootless"]], ["first", ["name=cgroupns"]], ["first", ["name=rootless", "name=cgroupns"]]] as const) {
	test(`a verified endpoint changing to ${id}/${options} latches a stop before another root launch`, async t => {
		const f = setup(t, '["name=rootless"]');
		const identity = await f.detect();
		assert.deepEqual(identity.daemon, { id: "first", securityOptions: ["name=rootless"] });
		assert.equal(await identity.checkDaemon(), undefined);
		f.switchDaemon(id, [...options]);
		assert.match((await identity.checkDaemon())!, /identity changed/);
		assert.equal(identity.signal.aborted, true);
		f.switchDaemon("first", ["name=rootless"]);
		assert.match((await identity.checkDaemon())!, /identity changed/);
	});
}

test("an unwritable probe mount refuses the run and leaves no scratch directory", async t => {
	const f = setup(t, '["name=rootless"]', { WRITE: "no" });
	await assert.rejects(f.detect(), /cannot verify.*no probe file/);
	assert.deepEqual(f.probes(), []);
});
