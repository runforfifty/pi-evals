import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Opt in with a locally built runner. No model call; the trial writes only a synthetic file and session.
const image = process.env.PI_EVALS_RUNNER_IMAGE;
test("real Docker: the runner can use its mounts and the diff can publish its patch", { skip: !image && "set PI_EVALS_RUNNER_IMAGE", timeout: 180_000 }, () => {
	const root = mkdtempSync(join(tmpdir(), "exp-ownership-"));
	try {
		const suite = join(root, "suite");
		const task = join(suite, "tasks", "owner");
		for (const d of [join(task, "fixture"), join(task, "check"), join(suite, "arms")]) mkdirSync(d, { recursive: true });
		writeFileSync(join(suite, "suite.json"), JSON.stringify({ model: "openai-codex/test", thinking: "low" }));
		writeFileSync(join(suite, "arms", "bare.json"), "{}");
		writeFileSync(join(task, "fixture", "file.txt"), "before\n");
		writeFileSync(join(task, "prompt.md"), "Write the fixture.\n");
		writeFileSync(join(task, "reference.patch"), "");
		writeFileSync(join(task, "check", "grade.sh"), `set -e\ngrep -qxF '+after' "$EXP_PATCH"\nprintf 'checked\\n' > "$EXP_ARTIFACT_DIR/result"\n`);
		writeFileSync(join(task, "task.json"), JSON.stringify({ id: "owner", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "reference.patch" }, timeout_min: 1, exec: { image, platform: arch() === "arm64" ? "linux/arm64" : "linux/amd64", workdir: "/tmp", check: "grade.sh" } }));
		const pi = join(root, "fixture-pi");
		writeFileSync(pi, `#!/bin/sh\nset -eu\ntest -r /exp/agent/auth.json\ntouch /exp/agent/owner-check\necho after > /work/file.txt\nprintf '%s\\n' '{"type":"session","version":3,"id":"s","cwd":"/work"}' '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"cost":{"total":0}}}}' > /exp/session/s.jsonl\necho '{"type":"agent_end"}'\n`, { mode: 0o755 });
		const auth = join(root, "auth.json");
		const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url");
		writeFileSync(auth, JSON.stringify({ "openai-codex": { type: "oauth", access: `e30.${payload}.AA`, refresh: "fixture", expires: Date.now() + 86400000, accountId: "fixture" } }), { mode: 0o600 });
		const state = join(root, "state");
		const runId = `ownership-${process.pid}`;
		const r = spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "exp", "run", suite, "--arms", "bare", "--k", "1", "--auth", auth, "--pi", pi, "--run-id", runId, "--runner-image", image!], { env: { ...process.env, PI_EVALS_STATE_DIR: state }, encoding: "utf8", timeout: 150000 });
		assert.equal(r.status, 0, r.stderr || r.stdout);
		const run = join(state, "experiments", runId);
		const trial = join(run, "trials/owner/bare/1");
		const grade = JSON.parse(readFileSync(join(trial, "grade.json"), "utf8"));
		assert.equal(grade.valid, true, grade.invalid);
		assert.equal(grade.outcome, true);
		assert.equal(readFileSync(join(trial, "artifacts/result"), "utf8"), "checked\n");
		assert.match(readFileSync(join(trial, "diff.patch"), "utf8"), /^\+after$/m);
		const opts: string[] = JSON.parse(execFileSync("docker", ["info", "-f", "{{json .SecurityOptions}}"], { encoding: "utf8" }));
		const mode = opts.includes("name=rootless") ? "rootless" : opts.includes("name=userns") ? "remap" : "none";
		const { isolation } = JSON.parse(readFileSync(join(run, "run.json"), "utf8"));
		assert.equal(isolation.userns, mode);
		assert.deepEqual(isolation.daemon, { id: execFileSync("docker", ["info", "-f", "{{.ID}}"], { encoding: "utf8" }).trim(), securityOptions: [...opts].sort() });
		const argv: string[] = JSON.parse(readFileSync(join(trial, "command.json"), "utf8")).args;
		assert.equal(argv[argv.indexOf("--user") + 1], mode === "none" ? `${process.getuid!()}:${process.getgid!()}` : "0:0");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
