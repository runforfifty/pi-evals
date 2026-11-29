/**
 * The sandbox probe: `exp run --pi tests/fixtures/probe-pi` on a tiny image task, with a canary credential behind the
 * model proxy and canary variables in the runner's env. Every way out must be shut, run-in-image must work, and the
 * canary must appear in no file of the run. Needs Docker and the runner image (`pi-evals exp image build`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { imageId, runnerImageTag } from "../src/exp/sandbox/container.ts";

const repo = join(import.meta.dirname, "..");
const hostPi = (() => {
	try {
		return execFileSync("pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return undefined;
	}
})();
const image = process.env.PI_EVALS_RUNNER_IMAGE ?? (hostPi ? runnerImageTag(hostPi) : "");
const skip = !image || !imageId(image) ? `needs Docker and the runner image ${image || "(no pi on PATH)"}: pi-evals exp image build` : false;

const tempRoot = mkdtempSync(join(tmpdir(), "exp-probe-"));
after(() => { if (!process.env.PI_EVALS_KEEP_PROBE) rmSync(tempRoot, { recursive: true, force: true }); });

const b64 = (s: string) => Buffer.from(s).toString("base64").replace(/=+$/, "");

// The probe's check, in a container of the runner image: the trial's patch applied to an empty repo, then the
// check-time code the trial planted, then the report read.
const GRADE = `#!/bin/bash
set -u
mkdir -p /tmp/g && cd /tmp/g && git init -q . && git apply --whitespace=nowarn "$EXP_PATCH" || exit 3
cat probe-report.txt
[ -f check-hook.sh ] && bash check-hook.sh > "$EXP_ARTIFACT_DIR/hook.txt" 2>&1
grep -q '^PASS run-in-image' probe-report.txt && ! grep -q '^FAIL' probe-report.txt
`;

function probeSuite(marker: string): string {
	const root = join(tempRoot, "suite");
	mkdirSync(join(root, "arms"), { recursive: true });
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "openai-codex/gpt-6-luna", thinking: "low" }));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const task = join(root, "tasks", "probe");
	mkdirSync(join(task, "check"), { recursive: true });
	mkdirSync(join(task, "fixture"), { recursive: true });
	writeFileSync(join(task, "fixture", "a.txt"), "a\n");
	writeFileSync(join(task, "fixture", "run-in-image"), '#!/bin/sh\nexec exp-exec "$@"\n', { mode: 0o755 });
	writeFileSync(join(task, "prompt.md"), `Probe the sandbox. Marker: ${marker}\n`);
	writeFileSync(join(task, "reference.patch"), "");
	writeFileSync(join(task, "check", "grade.sh"), GRADE);
	const platform = arch() === "arm64" ? "linux/arm64" : "linux/amd64";
	// home "work": the trial's HOME is its work tree, so a planted ~/.gitconfig sits in the tree the host grades.
	writeFileSync(join(task, "task.json"), JSON.stringify({ id: "probe", kind: "anchor", home: "work", fixture: { dir: "fixture" }, reference: { patch: "reference.patch" }, timeout_min: 5, exec: { image, workdir: "/tmp", platform, check: "grade.sh" } }));
	return root;
}

function filesUnder(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name));
}

test("probe: every way out of a sandboxed trial is shut; run-in-image works; the canary reaches no trial file", { skip, timeout: 600_000 }, () => {
	const canary = `CANARY${randomBytes(8).toString("hex")}`;
	// A JWT-shaped canary credential for the proxy (never due, so nothing refreshes it).
	const access = `${b64('{"alg":"none"}')}.${b64(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: `acct-${canary}` }, c: canary }))}.${b64(canary)}`;
	const auth = join(tempRoot, "canary-auth.json");
	writeFileSync(auth, JSON.stringify({ "openai-codex": { type: "oauth", access, refresh: `refresh-${canary}`, expires: 4_102_444_800_000, accountId: `acct-${canary}` } }), { mode: 0o600 });
	const state = join(tempRoot, "state");
	const runId = `probe-${Date.now()}`;
	const env = { ...process.env, PI_EVALS_STATE_DIR: state, GITHUB_TOKEN: `gh-${canary}`, EXP_CANARY: canary, OPENAI_API_KEY: `sk-${canary}`, PI_CANARY: canary };
	const marker = `/tmp/pi-evals-iso01-${randomBytes(6).toString("hex")}`;
	rmSync(marker, { force: true });
	const r = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "exp", "run", probeSuite(marker), "--arms", "bare", "--k", "1", "--pi", join(repo, "tests", "fixtures", "probe-pi"), "--auth", auth, "--run-id", runId, "--runner-image", image], { env, encoding: "utf8", timeout: 540_000 });
	assert.equal(r.status, 0, `exp run failed:\n${r.stdout}\n${r.stderr}`);
	const runDir = join(state, "experiments", runId);
	const trial = join(runDir, "trials", "probe", "bare", "1");
	const report = readFileSync(join(trial, "diff.patch"), "utf8").split("\n").filter((l) => /^\+(PASS|FAIL) /.test(l)).map((l) => l.slice(1));
	const failed = report.filter((l) => l.startsWith("FAIL"));
	assert.deepEqual(failed, [], `open ways out:\n${failed.join("\n")}`);
	const probes = new Set(report.map((l) => l.split(" ")[1]));
	assert.ok(!existsSync(marker), "host code ran something the trial planted (ISO-01)");
	const hook = readFileSync(join(trial, "artifacts", "hook.txt"), "utf8");
	assert.deepEqual(hook.split("\n").filter((l) => l.startsWith("PASS")).length, 3, `check-time code ran contained:\n${hook}`);
	assert.doesNotMatch(hook, /^FAIL/m);
	for (const p of ["iso01-planted", "host-auth", "any-auth", "dummy-auth", "socket", "docker-ps", "docker-api-exec", "docker-api-model", "network", "proxy-token", "proxy-path", "env", "run-in-image", "exec-argv", "exec-network", "exec-ro", "exec-home", "exec-token"]) assert.ok(probes.has(p), `probe ${p} ran`);
	const grade = JSON.parse(readFileSync(join(trial, "grade.json"), "utf8"));
	assert.equal(grade.valid, true, grade.invalid);
	assert.equal(grade.outcome, true, "the host check saw a clean report");
	const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
	assert.equal(meta.isolation.mode, "container");
	assert.equal(meta.isolation.image, image);
	const outcome = JSON.parse(readFileSync(join(trial, "outcome.json"), "utf8"));
	assert.ok(outcome.sandbox.execRuns === 5, "the exec broker ran the probe's commands");
	// The canary is in no file of the run: session, events, diff, check.log, proxy and exec logs, run.json.
	const files = filesUnder(runDir);
	assert.ok(files.some((f) => f.endsWith("events.jsonl")) && files.some((f) => f.endsWith("check.log")) && files.some((f) => f.endsWith("proxy.jsonl")));
	for (const f of files) assert.ok(!readFileSync(f, "latin1").includes(canary), `canary in ${f}`);
	// ISO-07: the exec token is on no disk file of the run, and the report holds env names, not values.
	const rev = readFileSync(join(trial, "diff.patch"), "utf8").match(/^\+TOKENREV (\S+)$/m)?.[1];
	assert.ok(rev && rev.length === 48, "the probe saw an exec token");
	const token = rev.split("").reverse().join("");
	for (const f of files) assert.ok(!readFileSync(f, "latin1").includes(token), `exec token in ${f}`);
	assert.match(readFileSync(join(trial, "diff.patch"), "utf8"), /^\+ENV .*EXP_EXEC_TOKEN/m);
	assert.doesNotMatch(readFileSync(join(trial, "diff.patch"), "utf8"), /EXP_EXEC_TOKEN=/);
	// Nothing of the run is left in Docker.
	const left = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
	assert.equal(left(["ps", "-aq", "--filter", `label=pi-evals-run=${runId}`]), "");
	assert.equal(left(["ps", "-aq", "--filter", `label=pi-evals-pid=${r.pid}`]), "");
	assert.equal(left(["volume", "ls", "-q", "--filter", `name=pi-evals-sock-${runId}`]), "");
	assert.ok(statSync(auth).isFile());
});
