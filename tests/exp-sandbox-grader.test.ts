/** Grading of sandboxed trials in containers (ISO-01, ISO-02), and the runner-stopped gate before grading (ISO-03). */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildFixture } from "../src/exp/fixture.ts";
import { settleAll } from "../src/exp/run.ts";
import { confirmGone } from "../src/exp/sandbox/container.ts";
import { diffDockerArgs, graderCreateArgs, runGrader } from "../src/exp/sandbox/grader.ts";
import { loadSuite } from "../src/exp/task.ts";
import { runTrial, type TrialSandbox } from "../src/exp/trial.ts";

const tempRoot = mkdtempSync("/tmp/pe-grd-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));

/** A fake docker CLI: logs each call; `inspect` and `create`/`start` answer from env-free files it is written with. */
function fakeDocker(dir: string, opts: { network?: string; inspectGone?: boolean; sessionOnRun?: boolean } = {}) {
	const log = join(dir, "calls.log");
	const bin = join(dir, "docker");
	const network = opts.network ?? "none";
	writeFileSync(
		bin,
		`#!/bin/bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
case "$1" in
  inspect)
    if [ "$3" = "{{.HostConfig.NetworkMode}}" ]; then echo ${network}; exit 0; fi
    ${opts.inspectGone ? 'echo "Error: No such object: $4" >&2; exit 1' : 'echo "Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?" >&2; exit 1'} ;;
  run)
    ${opts.sessionOnRun ? `for a in "$@"; do case "$a" in *:/exp/session) d="\${a%%:/exp/session}"; mkdir -p "$d"; printf '%s\\n' '{"type":"session","version":3,"id":"s","cwd":"/work"}' '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"x"}],"usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"cost":{"total":0}}}}' > "$d/s.jsonl";; esac; done` : ""}
    exit 0 ;;
  create) echo cid; exit 0 ;;
  start) echo "graded"; exit 0 ;;
  *) exit 0 ;;
esac
`,
	);
	chmodSync(bin, 0o755);
	return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []) };
}

const grader = { image: "task:img", platform: "linux/amd64", workdir: "/app", checkDir: "/suite/tasks/t/check", script: "grade.sh", patchDir: "/tmp/box/grade-in" };

test("ISO-01/02: the grader container gets the patch and the check read-only, no work tree, no host home, no network", () => {
	const args = graderCreateArgs(grader, "pi-evals-grade-x");
	const at = (f: string) => args[args.indexOf(f) + 1];
	assert.equal(args[0], "create");
	assert.equal(at("--network"), "none");
	const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
	assert.deepEqual(mounts.sort(), ["/suite/tasks/t/check:/exp/check:ro", "/tmp/box/grade-in:/exp/in:ro"]);
	assert.ok(!args.some((a) => a.includes(homedir()) || a.includes("docker.sock")));
	assert.deepEqual(args.slice(-3), ["bash", "/app", "grade.sh"]);
});

test("ISO-02: grading is refused when the grader container would have a network", async () => {
	const dir = mkdtempSync(join(tempRoot, "d-"));
	const docker = fakeDocker(dir, { network: "bridge" });
	mkdirSync(join(dir, "art"));
	const r = await runGrader({ ...grader, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: docker.bin, confirmMs: 500 });
	assert.equal(r.exit, null);
	assert.match(r.refused ?? "", /network/);
	assert.ok(!docker.calls().some((c) => c.startsWith("start")), "never started");
	assert.ok(docker.calls().some((c) => c.startsWith("rm -f")), "the created container is removed");
	const ok = await runGrader({ ...grader, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: fakeDocker(mkdtempSync(join(tempRoot, "d-")), { inspectGone: true }).bin });
	assert.equal(ok.exit, 0);
	assert.match(readFileSync(join(dir, "check.log"), "utf8"), /graded/);
});

test("ISO-01: the diff runs in a network-less runner container with git config and hooks off", () => {
	const args = diffDockerArgs({ image: "runner:1", user: "501:20", workDir: "/tmp/box/work", outDir: "/tmp/box/out", fixtureHead: "abc", name: "n" });
	const at = (f: string) => args[args.indexOf(f) + 1];
	assert.equal(at("--network"), "none");
	assert.equal(at("--user"), "501:20");
	assert.ok(args.includes("--read-only"));
	assert.ok(args.includes("GIT_CONFIG_GLOBAL=/dev/null") && args.includes("GIT_CONFIG_NOSYSTEM=1"));
	const script = args[args.indexOf("-c") + 1] ?? "";
	assert.match(script, /core\.fsmonitor= /);
	assert.match(script, /core\.hooksPath=\/dev\/null/);
	assert.equal(args.at(-2), "abc");
});

test("ISO-03: confirmGone only when Docker says the container does not exist", async () => {
	const gone = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { inspectGone: true });
	assert.equal(await confirmGone("n", gone.bin, undefined, 1000), true);
	const down = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	assert.equal(await confirmGone("n", down.bin, undefined, 600), false);
});

test("ISO-03: a runner Docker cannot confirm stopped makes the trial invalid; nothing reads or grades its work tree", async () => {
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
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "r" }, timeout_min: 1, exec: { image: "img:1", check: "grade.sh" } }));
	const suite = loadSuite(root);
	const fixture = buildFixture(suite, suite.tasks[0]!, mkdtempSync(join(tempRoot, "fx-")));
	const docker = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { sessionOnRun: true });
	const sandbox: TrialSandbox = {
		runId: "r",
		user: "501:20", env: { PATH: process.env.PATH }, checkDaemon: async () => undefined,
		image: "runner:1",
		docker: docker.bin,
		confirmMs: 500,
		sockets: { kind: "volume", name: "v" },
		proxy: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "m", unregister() {}, requests: () => 0, close: async () => {} },
		broker: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "e", unregister: async () => ({ confirmed: true, leftovers: [] }), runs: () => 0, close: async () => {} },
	};
	const runDir = mkdtempSync(join(tempRoot, "run-"));
	const r = await runTrial({ tmpRoot: tempRoot, suite, task: suite.tasks[0]!, arm: "bare", n: 1, runDir, fixture, sandbox });
	assert.equal(r.valid, false);
	assert.match(r.invalid ?? "", /runner/);
	const calls = docker.calls();
	assert.ok(!calls.some((c) => /^(create|start|cp) /.test(c)), `graded anyway: ${calls.join(" | ")}`);
	assert.ok(!calls.some((c) => c.includes("diff --cached")), "no diff of an unconfirmed tree");
	const trialDir = join(runDir, "trials", "t1", "bare", "1");
	assert.ok(!existsSync(join(trialDir, "diff.patch")));
	assert.equal(JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8")).checkExit, undefined);
});

test("ISO-05: settleAll runs every cleanup step even when one throws, then reports the first error", async () => {
	const ran: string[] = [];
	await assert.rejects(
		settleAll([
			async () => {
				ran.push("proxy");
				throw new Error("proxy close hung up");
			},
			() => {
				ran.push("relay");
			},
		]),
		/proxy close/,
	);
	assert.deepEqual(ran, ["proxy", "relay"]);
});
