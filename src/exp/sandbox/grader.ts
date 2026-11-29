/**
 * Grading a sandboxed trial without running any of its code on the host.
 *
 * - The diff: once the runner is confirmed gone, a network-less runner container (as the host user, read-only root,
 *   no global git config, fsmonitor and hooks off) runs `git status`, `git add -A` and `git diff --cached --binary`
 *   in the work tree and writes the patch to a fresh out dir. The host only reads that regular file.
 * - The check: the task's `exec.check` script runs in a fresh container of the task's image, created with
 *   `--network none` (and refused if Docker reports any other network), with only the task's check/ and the patch
 *   mounted read-only. The work tree is not mounted. Artifacts come back by `docker cp`, minus anything not a regular
 *   file or directory.
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { GIT_HARDEN } from "../fixture.ts";
import { removeContainer } from "./container.ts";

export const GRADE = { check: "/exp/check", input: "/exp/in", artifacts: "/exp/artifacts" } as const;
export const PATCH_NAME = "diff.patch";

export interface GraderSpec {
	image: string;
	platform?: string;
	/** The image's work dir; the script starts there. */
	workdir?: string;
	/** Host path of the task's check/ dir. */
	checkDir: string;
	/** A file name in check/. */
	script: string;
	/** A host dir holding only diff.patch. */
	patchDir: string;
	memory?: string;
}

/** `docker create` for one grading run: everything here is pi-evals'; only the patch comes from the trial. */
export function graderCreateArgs(g: GraderSpec, name: string): string[] {
	return [
		"create", "--name", name,
		"--label", "pi-evals-trial=1", "--label", "pi-evals-grade=1", "--label", `pi-evals-pid=${process.pid}`,
		"--network", "none",
		"--platform", g.platform ?? "linux/amd64",
		"--memory", g.memory ?? "4g", "--pids-limit", "4096",
		"-v", `${g.checkDir}:${GRADE.check}:ro`,
		"-v", `${g.patchDir}:${GRADE.input}:ro`,
		"-e", `EXP_CHECK_DIR=${GRADE.check}`, "-e", `EXP_PATCH=${GRADE.input}/${PATCH_NAME}`, "-e", `EXP_ARTIFACT_DIR=${GRADE.artifacts}`, "-e", `EXP_WORKDIR=${g.workdir ?? "/app"}`,
		"--entrypoint", "bash",
		g.image,
		"-c", `mkdir -p ${GRADE.artifacts} && { cd -- "$1" 2>/dev/null || true; } && exec bash "${GRADE.check}/$2"`,
		"bash", g.workdir ?? "/app", g.script,
	];
}

/** Remove everything under `dir` that is not a regular file or a directory (symlinks, sockets, fifos). */
export function keepPlainFiles(dir: string) {
	if (!existsSync(dir)) return;
	for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
		const p = join(e.parentPath, e.name);
		let st;
		try {
			st = lstatSync(p);
		} catch {
			continue;
		}
		if (!st.isFile() && !st.isDirectory()) rmSync(p, { force: true });
	}
}

/** Run the check (or another script of check/) in a fresh, network-less container of the task's image. */
export function runGrader(g: GraderSpec & { artifactDir: string; log: string; timeoutS: number; docker?: string; env?: NodeJS.ProcessEnv }): { exit: number | null; ms: number; refused?: string } {
	const docker = g.docker ?? "docker";
	const name = `pi-evals-grade-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const started = Date.now();
	const run = (args: string[], timeout = 120_000) => spawnSync(docker, args, { env: g.env, encoding: "utf8", timeout, maxBuffer: 1 << 26 });
	const fd = openSync(g.log, "w");
	const note = (s: string) => writeSync(fd, s);
	try {
		const c = run(graderCreateArgs(g, name));
		if (c.status !== 0) {
			note(`docker create failed: ${c.stderr}\n`);
			return { exit: null, ms: Date.now() - started, refused: "create" };
		}
		const net = run(["inspect", "-f", "{{.HostConfig.NetworkMode}}", name]).stdout?.trim();
		if (net !== "none") {
			note(`refused: the grader container's network is ${net || "unknown"}, not none\n`);
			return { exit: null, ms: Date.now() - started, refused: `network ${net || "unknown"}` };
		}
		const r = spawnSync(docker, ["start", "-a", name], { env: g.env, stdio: ["ignore", fd, fd], timeout: g.timeoutS * 1000 });
		if (r.error) note(`\n${r.error.message}\n`);
		mkdirSync(g.artifactDir, { recursive: true });
		run(["cp", `${name}:${GRADE.artifacts}/.`, g.artifactDir]);
		keepPlainFiles(g.artifactDir);
		note(`\nexit ${r.status}\n`);
		return { exit: r.error ? null : r.status, ms: Date.now() - started };
	} finally {
		removeContainer(name, docker, g.env);
		closeSync(fd);
	}
}

const DIFF_SCRIPT = [
	"set -eu",
	`g() { git ${GIT_HARDEN.join(" ")} -c core.attributesFile=/dev/null -c 'safe.directory=*' --git-dir=/work/.git --work-tree=/work "$@"; }`,
	"cd /work",
	"export GIT_INDEX_FILE=/work/.git/index",
	"s=$(g status --porcelain --ignore-submodules=all | head -c 1 | wc -c)",
	"h=$(g rev-parse HEAD 2>/dev/null || echo none)",
	"g add -A",
	`g diff --cached --binary "$1" > /out/${PATCH_NAME}`,
	`printf '{"status":%s,"head":"%s"}\\n' "$s" "$h" > /out/state.json`,
].join("\n");

export interface DiffSpec {
	image: string;
	user: string;
	workDir: string;
	outDir: string;
	fixtureHead: string;
	name: string;
}

export function diffDockerArgs(d: DiffSpec): string[] {
	return [
		"run", "--rm", "--name", d.name,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-pid=${process.pid}`,
		"--network", "none", "--user", d.user, "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--tmpfs", "/tmp:rw,size=256m",
		"-e", "HOME=/tmp", "-e", "GIT_CONFIG_GLOBAL=/dev/null", "-e", "GIT_CONFIG_NOSYSTEM=1", "-e", "GIT_ATTR_NOSYSTEM=1",
		"-v", `${d.workDir}:/work`, "-v", `${d.outDir}:/out`,
		"--entrypoint", "bash", d.image, "-c", DIFF_SCRIPT, "bash", d.fixtureHead,
	];
}

/** The trial's patch and whether it changed anything, from a container; the patch lands in `outDir/diff.patch`. */
export function diffInContainer(d: Omit<DiffSpec, "name"> & { docker?: string; env?: NodeJS.ProcessEnv; timeoutS?: number }): { patch: string; dirty: boolean } | { error: string } {
	const docker = d.docker ?? "docker";
	const name = `pi-evals-diff-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	mkdirSync(d.outDir, { recursive: true });
	try {
		const r = spawnSync(docker, diffDockerArgs({ ...d, name }), { env: d.env, encoding: "utf8", timeout: (d.timeoutS ?? 600) * 1000, maxBuffer: 1 << 24 });
		if (r.status !== 0) return { error: `diff container exit ${r.status}: ${(r.stderr ?? "").trim().slice(-400)}` };
		const patch = join(d.outDir, PATCH_NAME);
		const state = join(d.outDir, "state.json");
		for (const f of [patch, state]) if (!existsSync(f) || !lstatSync(f).isFile()) return { error: `diff container left no regular ${f}` };
		const s = JSON.parse(readFileSync(state, "utf8")) as { status: number; head: string };
		return { patch, dirty: s.status > 0 || s.head !== d.fixtureHead };
	} finally {
		removeContainer(name, docker, d.env);
	}
}
