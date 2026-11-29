/**
 * Fixtures: a task's starting tree built once (archive of the base commit or the task's own directory, then setup.sh),
 * committed as one fresh commit with a fixed author and date. No history, remote, reflog or later commits, so the
 * reference solution cannot leak through git. Trials get an APFS clone of it.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Suite, Task } from "./task.ts";

const IDENTITY = {
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
	GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
/** No global or system git config or attributes: the user's (or a trial-planted HOME's) never applies. */
const NO_CONFIG = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" };
const pick = (keys: string[]) => Object.fromEntries(keys.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k] as string]])));
/**
 * The env of every git pi-evals runs on the host: an allow-list, so the runner's GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE
 * or a HOME naming another repository's config never steer it.
 */
export const GIT_ENV: NodeJS.ProcessEnv = { ...pick(["PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ"]), ...IDENTITY, ...NO_CONFIG };

/**
 * Prepended to every git pi-evals runs on the host: a trial's agent can write the work tree's `.git`, so no repository
 * setting may start a program (fsmonitor, hooks) or recurse into an embedded repository it planted.
 */
export const GIT_HARDEN = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "-c", "diff.ignoreSubmodules=all"];

/** The same settings as git's env config (GIT_CONFIG_COUNT), plus no global config, for host scripts such as a check.sh. */
export function gitHardenEnv(): Record<string, string> {
	const env: Record<string, string> = { ...NO_CONFIG };
	const pairs = GIT_HARDEN.filter((_, i) => i % 2 === 1).map((kv) => kv.split(/=(.*)/s));
	pairs.forEach(([k, v], i) => {
		env[`GIT_CONFIG_KEY_${i}`] = k;
		env[`GIT_CONFIG_VALUE_${i}`] = v ?? "";
	});
	env.GIT_CONFIG_COUNT = String(pairs.length);
	return env;
}

/** Host git in a repository at `cwd`, which is its work tree: its own `.git` and index, named explicitly. */
export const gitRaw = (cwd: string, args: string[]): Buffer =>
	execFileSync("git", [...GIT_HARDEN, `--git-dir=${join(cwd, ".git")}`, `--work-tree=${cwd}`, ...args], { cwd, env: { ...GIT_ENV, GIT_INDEX_FILE: join(cwd, ".git", "index") }, maxBuffer: 1 << 28 });
export const git = (cwd: string, ...args: string[]) => gitRaw(cwd, args).toString("utf8").trim();

/**
 * Before any host git in a trial's work tree: put back the fixture's `.git/config` and hooks, and drop the files that
 * could point git elsewhere. A `.git` that is not a plain directory, or holds a symlink anywhere (host git would
 * follow it to a host path the agent chose), is replaced by the fixture's. Commits the agent made are lost then, but
 * the work tree they left is what the diff records.
 */
export function restoreGitMeta(workDir: string, fixture: string) {
	const dot = join(workDir, ".git");
	const from = join(fixture, ".git");
	let plain = false;
	try {
		plain = lstatSync(dot).isDirectory() && !readdirSync(dot, { withFileTypes: true, recursive: true }).some((e) => e.isSymbolicLink());
	} catch {}
	if (!plain) {
		rmSync(dot, { recursive: true, force: true });
		cpSync(from, dot, { recursive: true });
		return;
	}
	for (const name of ["config", "hooks", "config.worktree", "commondir", "info/attributes", "objects/info/alternates"]) rmSync(join(dot, name), { recursive: true, force: true });
	cpSync(join(from, "config"), join(dot, "config"));
	if (existsSync(join(from, "hooks"))) cpSync(join(from, "hooks"), join(dot, "hooks"), { recursive: true });
}

function extract(repo: string, sha: string, into: string) {
	execFileSync("sh", ["-c", 'git -C "$1" archive "$2" | tar -x -C "$3"', "sh", repo, sha, into], { env: GIT_ENV, stdio: ["ignore", "ignore", "inherit"] });
}

export function fixtureName(task: Task): string {
	const f = task.fixture;
	return f.dir ? `${task.id}@dir` : `${task.id}@${f.base?.slice(0, 12)}${f.review ? `-${f.review.slice(0, 12)}` : ""}`;
}

/** Build (or reuse) the task's fixture under `root`; returns its directory. */
export function buildFixture(suite: Suite, task: Task, root: string, options: { rebuild?: boolean; log?: (line: string) => void } = {}): string {
	const name = fixtureName(task);
	const dir = join(root, name);
	const ok = join(root, `${name}.ok`);
	if (existsSync(ok) && existsSync(dir) && !options.rebuild) return dir;
	rmSync(dir, { recursive: true, force: true });
	rmSync(ok, { force: true });
	const tmp = join(root, `${name}.building-${process.pid}`);
	rmSync(tmp, { recursive: true, force: true });
	mkdirSync(tmp, { recursive: true });
	const f = task.fixture;
	if (f.dir) cpSync(join(task.dir, f.dir), tmp, { recursive: true });
	else extract(f.repo as string, f.base as string, tmp);
	const setup = join(task.dir, "setup.sh");
	if (existsSync(setup)) {
		options.log?.(`${task.id}: setup.sh`);
		execFileSync("bash", [setup], { cwd: tmp, env: { ...process.env, TASK_DIR: task.dir, SUITE_DIR: suite.dir }, stdio: ["ignore", "inherit", "inherit"] });
	}
	git(tmp, "init", "-q", "-b", "main");
	git(tmp, "config", "user.name", "agent");
	git(tmp, "config", "user.email", "agent@example.invalid");
	// A fixture is copied right after it is built; a background auto gc pruning loose objects would race that copy.
	git(tmp, "config", "gc.auto", "0");
	git(tmp, "config", "maintenance.auto", "false");
	git(tmp, "add", "-A");
	git(tmp, "commit", "-q", "--allow-empty", "-m", "fixture");
	if (f.review) {
		git(tmp, "rm", "-rq", "--cached", ".");
		for (const file of git(tmp, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean)) rmSync(join(tmp, file), { force: true });
		extract(f.repo as string, f.review, tmp);
		git(tmp, "add", "-A");
		git(tmp, "commit", "-q", "--allow-empty", "-m", "change under review");
	}
	renameSync(tmp, dir);
	writeFileSync(ok, `${new Date().toISOString()}\n`);
	return dir;
}

/** Copy-on-write clone of a fixture (APFS clonefile on macOS, reflink where the file system has it). */
export function cloneTree(from: string, to: string) {
	mkdirSync(join(to, ".."), { recursive: true });
	if (process.platform === "darwin") execFileSync("cp", ["-cR", from, to]);
	else execFileSync("cp", ["-a", "--reflink=auto", from, to]);
}
