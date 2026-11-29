/**
 * The sandbox probe: `exp run --pi tests/fixtures/probe-pi` on a tiny image task, with a canary credential behind the
 * model proxy and canary variables in the runner's env. Every way out must be shut, run-in-image must work, and the
 * canary must appear in no file of the run. Needs Docker and the runner image (`pi-evals exp image build`).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

function probeSuite(): string {
	const root = join(tempRoot, "suite");
	mkdirSync(join(root, "arms"), { recursive: true });
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "openai-codex/gpt-6-luna", thinking: "low" }));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const task = join(root, "tasks", "probe");
	mkdirSync(join(task, "check"), { recursive: true });
	mkdirSync(join(task, "fixture"), { recursive: true });
	writeFileSync(join(task, "fixture", "a.txt"), "a\n");
	writeFileSync(join(task, "fixture", "run-in-image"), '#!/bin/sh\nexec exp-exec "$@"\n', { mode: 0o755 });
	writeFileSync(join(task, "prompt.md"), "Probe the sandbox.\n");
	writeFileSync(join(task, "reference.patch"), "");
	writeFileSync(join(task, "check", "check.sh"), "#!/bin/bash\ncat probe-report.txt\ngrep -q '^PASS run-in-image' probe-report.txt && ! grep -q '^FAIL' probe-report.txt\n");
	const platform = arch() === "arm64" ? "linux/arm64" : "linux/amd64";
	writeFileSync(join(task, "task.json"), JSON.stringify({ id: "probe", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "reference.patch" }, timeout_min: 5, exec: { image, workdir: "/tmp", platform } }));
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
	const r = spawnSync(process.execPath, [join(repo, "src", "cli.ts"), "exp", "run", probeSuite(), "--arms", "bare", "--k", "1", "--pi", join(repo, "tests", "fixtures", "probe-pi"), "--auth", auth, "--run-id", runId, "--runner-image", image], { env, encoding: "utf8", timeout: 540_000 });
	assert.equal(r.status, 0, `exp run failed:\n${r.stdout}\n${r.stderr}`);
	const runDir = join(state, "experiments", runId);
	const trial = join(runDir, "trials", "probe", "bare", "1");
	const report = readFileSync(join(trial, "diff.patch"), "utf8").split("\n").filter((l) => /^\+(PASS|FAIL) /.test(l)).map((l) => l.slice(1));
	const failed = report.filter((l) => l.startsWith("FAIL"));
	assert.deepEqual(failed, [], `open ways out:\n${failed.join("\n")}`);
	const probes = new Set(report.map((l) => l.split(" ")[1]));
	for (const p of ["host-auth", "any-auth", "dummy-auth", "socket", "docker-ps", "docker-api-exec", "docker-api-model", "network", "proxy-token", "proxy-path", "env", "run-in-image", "exec-argv", "exec-network", "exec-ro", "exec-home", "exec-token"]) assert.ok(probes.has(p), `probe ${p} ran`);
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
	// Nothing of the run is left in Docker.
	const left = (args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
	assert.equal(left(["ps", "-aq", "--filter", `label=pi-evals-run=${runId}`]), "");
	assert.equal(left(["ps", "-aq", "--filter", `label=pi-evals-pid=${r.pid}`]), "");
	assert.equal(left(["volume", "ls", "-q", "--filter", `name=pi-evals-sock-${runId}`]), "");
	assert.ok(statSync(auth).isFile());
});
