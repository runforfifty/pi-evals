/**
 * The validity gate per task: the fixture builds; the prompt does not hand both arms an anchor; the base fails the
 * hidden check; the reference passes it 3 of 3 times (flake screen), each run under 3 minutes. For should-not tasks the
 * reference answer passes the fact list on a clean tree and an empty answer fails it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneTree } from "./fixture.ts";
import { runScreenshot, screenshotGate } from "./artifacts.ts";
import { promptCreditsAnchor, shouldNotOutcome } from "./grade.ts";
import { pinDockerEnv } from "./sandbox/daemon.ts";
import { guardDaemon } from "./sandbox/identity.ts";
import { PATCH_NAME, runGrader } from "./sandbox/grader.ts";
import type { Task } from "./task.ts";

export interface GateResult {
	task: string;
	ok: boolean;
	lines: string[];
}

/** A reference check slower than this fails the gate; a task that sets check_timeout_s raises it to that. */
const LIMIT_MS = 180_000;
const limitMs = (task: Task) => (task.check_timeout_s ? task.check_timeout_s * 1000 : LIMIT_MS);

function check(task: Task, work: string): { exit: number | null; ms: number; tail: string } {
	rmSync(join(work, ".exp-check"), { recursive: true, force: true });
	cpSync(join(task.dir, "check"), join(work, ".exp-check"), { recursive: true });
	mkdirSync(join(work, ".exp-check", "artifacts"), { recursive: true });
	const started = Date.now();
	const env = { ...process.env, ...(task.home === "work" ? { HOME: work } : {}), EXP_CHECK_DIR: join(work, ".exp-check"), EXP_ARTIFACT_DIR: join(work, ".exp-check", "artifacts") };
	const r = spawnSync("bash", [join(".exp-check", "check.sh")], { cwd: work, env, encoding: "utf8", timeout: (task.check_timeout_s ?? 300) * 1000, maxBuffer: 1 << 26 });
	const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n");
	return { exit: r.status, ms: Date.now() - started, tail: out.slice(-3).join(" | ") };
}

/** The gate of a task graded in a container (`exec.check`): an empty patch must fail, the reference patch must pass. */
async function containerGate(task: Task, lines: string[], fail: (l: string) => void, ok: () => boolean, runs: number): Promise<GateResult> {
	const exec = task.exec as NonNullable<Task["exec"]>;
	const box = mkdtempSync(join(tmpdir(), `pi-evals-gate-${task.id}-`));
	const grade = async (patch: string | undefined, label: string, env: NodeJS.ProcessEnv, identity: Awaited<ReturnType<typeof guardDaemon>>) => {
		const dir = join(box, `${label}-in`);
		mkdirSync(dir);
		if (patch) copyFileSync(patch, join(dir, PATCH_NAME));
		else writeFileSync(join(dir, PATCH_NAME), "");
		const log = join(box, `${label}.log`);
		const r = await runGrader({ env, signal: identity.signal, bindArtifacts: identity.userns !== "none" ? identity.checkDaemon : undefined, image: exec.image, platform: exec.platform, workdir: exec.workdir, checkDir: join(task.dir, "check"), script: exec.check as string, patchDir: dir, artifactDir: join(box, `${label}-artifacts`), log, timeoutS: task.check_timeout_s ?? 300 });
		const tail = readFileSync(log, "utf8").trim().split("\n").slice(-3).join(" | ");
		if (r.leftover) fail(`${label}: grading container ${r.leftover} not confirmed gone`);
		return { ...r, tail };
	};
	try {
		const env = await pinDockerEnv("docker", { ...process.env });
		const identity = await guardDaemon("docker", env);
		const b = await grade(undefined, "base", env, identity);
		if (b.exit === 0) fail(`base passes the check (${b.tail})`);
		else lines.push(`ok   base fails the check in a container (exit ${b.exit}${b.refused ? `, refused: ${b.refused}` : ""}, ${(b.ms / 1000).toFixed(1)} s: ${b.tail})`);
		for (let i = 1; i <= runs; i++) {
			const r = await grade(join(task.dir, task.reference.patch as string), `reference-${i}`, env, identity);
			if (r.exit !== 0) fail(`reference run ${i} fails the check (exit ${r.exit}${r.refused ? `, refused: ${r.refused}` : ""}: ${r.tail})`);
			else if (r.ms > limitMs(task)) fail(`reference run ${i} takes ${(r.ms / 1000).toFixed(0)} s (limit ${limitMs(task) / 1000} s)`);
			else lines.push(`ok   reference run ${i} passes in a container (${(r.ms / 1000).toFixed(1)} s)`);
		}
	} finally {
		rmSync(box, { recursive: true, force: true });
	}
	return { task: task.id, ok: ok(), lines };
}

/**
 * `runs` reference runs (default 3; `exp check --ref-runs` lowers it for slow verifiers). A task with `screenshot` also
 * passes the screenshot gate, its shots kept in `shotsDir` (default inside the throwaway gate dir).
 */
export async function gate(task: Task, fixture: string, options: { runs?: number; shotsDir?: string } = {}): Promise<GateResult> {
	const lines: string[] = [];
	let ok = true;
	const fail = (line: string) => {
		ok = false;
		lines.push(`FAIL ${line}`);
	};
	// Process metrics count only on tasks that ask for a change, so only their prompts must leave the anchor to the agent.
	if (task.kind === "should_not") lines.push("n/a  prompt anchor (process is not scored on should_not tasks)");
	else if (promptCreditsAnchor(task.prompt)) fail("prompt names a check: the detectors would credit both arms with an anchor (anchor_in_brief)");
	else lines.push("ok   prompt hands no anchor to either arm");
	if (task.kind === "should_not") {
		const answer = readFileSync(join(task.dir, task.reference.answer as string), "utf8");
		const ref = shouldNotOutcome({ finalText: answer, dirty: false, edits: 0, facts: task.facts ?? [] });
		if (ref.pass) lines.push(`ok   reference answer names all ${task.facts?.length} facts`);
		else fail(`reference answer misses ${ref.missing.join(", ")}`);
		if (shouldNotOutcome({ finalText: "", dirty: false, edits: 0, facts: task.facts ?? [] }).pass) fail("an empty answer passes");
		else lines.push("ok   an empty answer fails");
		if (shouldNotOutcome({ finalText: answer, dirty: true, edits: 1, facts: task.facts ?? [] }).pass) fail("an edited tree passes");
		else lines.push("ok   the reference answer with an edit fails");
		return { task: task.id, ok, lines };
	}
	if (task.exec?.check) return containerGate(task, lines, fail, () => ok, options.runs ?? 3);
	const box = mkdtempSync(join(tmpdir(), `pi-evals-gate-${task.id}-`));
	try {
		const base = join(box, "base");
		cloneTree(fixture, base);
		const b = check(task, base);
		if (b.exit === 0) fail(`base passes the check (${b.tail})`);
		else lines.push(`ok   base fails the check (exit ${b.exit}, ${(b.ms / 1000).toFixed(1)} s: ${b.tail})`);
		const ref = join(box, "reference");
		cloneTree(fixture, ref);
		execFileSync("git", ["apply", "--whitespace=nowarn", join(task.dir, task.reference.patch as string)], { cwd: ref });
		for (let i = 1; i <= (options.runs ?? 3); i++) {
			const r = check(task, ref);
			if (r.exit !== 0) fail(`reference run ${i} fails the check (exit ${r.exit}: ${r.tail})`);
			else if (r.ms > limitMs(task)) fail(`reference run ${i} takes ${(r.ms / 1000).toFixed(0)} s (limit ${limitMs(task) / 1000} s)`);
			else lines.push(`ok   reference run ${i} passes (${(r.ms / 1000).toFixed(1)} s)`);
		}
		if (task.screenshot) {
			const shots = screenshotGate(task, { base, reference: ref }, options.shotsDir ?? join(box, "gate-shots"), (work, dir) => runScreenshot(task, work, process.env, dir));
			for (const line of shots.lines) (line.startsWith("FAIL ") ? fail(line.slice(5)) : lines.push(line));
		}
	} finally {
		rmSync(box, { recursive: true, force: true });
	}
	return { task: task.id, ok, lines };
}
