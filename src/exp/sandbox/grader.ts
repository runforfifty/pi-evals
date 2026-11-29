/**
 * Grading a sandboxed trial without running any of its code on the host, and without blocking the event loop (other
 * trials' deadlines and the exec broker keep running while one trial grades).
 *
 * - The diff: once the runner is confirmed gone, a network-less runner container (as the host user, read-only root,
 *   no capabilities, no global git config, fsmonitor and hooks off) runs `git status`, `git add -A` and
 *   `git diff --cached --binary` in the work tree and writes at most the patch cap to a fresh out dir.
 * - The check: the task's `exec.check` script runs in a fresh container of the task's image, created with
 *   `--network none` (refused if Docker reports any other network), no capabilities, no-new-privileges and a pids
 *   limit, with only the task's check/ and the patch mounted read-only. Its output goes to a capped check.log;
 *   artifacts come from a checked tar stream or, on a user-namespaced daemon, a watched bind mount.
 *
 * The grader runs as the image's default user (root for SWE-Bench Pro) with every capability dropped: root still owns
 * the image's work dir, so `git apply` and the tests need none back.
 */
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { importArtifactTree, measureArtifacts, removeArtifactTree } from "./artifact-bind.ts";
import { watchDisk, type DiskWatch } from "./disk-watch.ts";
import { GIT_HARDEN } from "../fixture.ts";
import { CappedFile, DEFAULT_LIMITS, DEFAULT_MIN_FREE, type DiskBudget, type GradeLimits } from "./budget.ts";
import { type CheckDaemon, confirmGone, createChecked, dockerAsync, ownerId } from "./container.ts";
import { importTar, type TarImport } from "./tar-import.ts";

export const GRADE = { check: "/exp/check", input: "/exp/in", artifacts: "/exp/artifacts" } as const;
export const PATCH_NAME = "diff.patch";
/** Processes a grading or exec container may run at once. */
export const PIDS_LIMIT = "2048";
const LOCKED = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges"];

const uniq = (kind: string) => `pi-evals-${kind}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export interface GraderSpec {
	image: string;
	platform?: string;
	/** The image's work dir; the script starts there, and fails (exit 125) when it is missing. */
	workdir?: string;
	/** Host path of the task's check/ dir. */
	checkDir: string;
	/** A file name in check/. */
	script: string;
	/** A host dir holding only diff.patch. */
	patchDir: string;
	memory?: string;
	/** `--storage-opt size=` where the storage driver takes it; elsewhere the writable layer is polled. */
	storageSize?: string;
}

/** `docker create` for one grading run: everything here is pi-evals'; only the patch comes from the trial. */
export function graderCreateArgs(g: GraderSpec, name: string, artifactMount?: string): string[] {
	return [
		"create", "--name", name,
		"--label", "pi-evals-trial=1", "--label", "pi-evals-grade=1", "--label", `pi-evals-owner=${ownerId()}`,
		"--network", "none",
		// The check's output comes back over attach into a capped log; Docker keeps no copy of it.
		"--log-driver", "none",
		...(g.storageSize ? ["--storage-opt", `size=${g.storageSize}`] : []),
		...LOCKED,
		"--platform", g.platform ?? "linux/amd64",
		"--memory", g.memory ?? "4g", "--pids-limit", PIDS_LIMIT,
		"-v", `${g.checkDir}:${GRADE.check}:ro`,
		"-v", `${g.patchDir}:${GRADE.input}:ro`,
		...(artifactMount ? ["-v", `${artifactMount}:${GRADE.artifacts}:rw`] : []),
		"-e", `EXP_CHECK_DIR=${GRADE.check}`, "-e", `EXP_PATCH=${GRADE.input}/${PATCH_NAME}`, "-e", `EXP_ARTIFACT_DIR=${GRADE.artifacts}`, "-e", `EXP_WORKDIR=${g.workdir ?? "/app"}`,
		"--entrypoint", "bash",
		g.image,
		"-c", `mkdir -p ${GRADE.artifacts} && ${artifactMount ? `{ test -w ${GRADE.artifacts} || { echo 'grader user cannot write its private artifact mount' >&2; exit 125; }; } && ` : ""}{ cd -- "$1" || { echo "pi-evals: work dir $1 missing in the image" >&2; exit 125; }; } && exec bash "${GRADE.check}/$2"`,
		"bash", g.workdir ?? "/app", g.script,
	];
}

/**
 * Give the owner back read, write and search on every dir and file under `dir`. A trial runs as the host's uid and can
 * chmod its own mounts (000) to make the host's listing throw. lstat only: a link is never followed or changed. Call
 * it only once the runner is confirmed gone.
 */
export function reclaimTree(dir: string) {
	const stack = [dir];
	while (stack.length) {
		const d = stack.pop() as string;
		let st;
		try {
			st = lstatSync(d);
		} catch {
			continue;
		}
		if (!st.isDirectory()) continue;
		try {
			if ((st.mode & 0o700) !== 0o700) chmodSync(d, (st.mode & 0o7777) | 0o700);
		} catch {}
		let list;
		try {
			list = readdirSync(d, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of list) {
			const p = join(d, e.name);
			if (e.isDirectory()) stack.push(p);
			else if (e.isFile()) {
				try {
					const f = lstatSync(p);
					if ((f.mode & 0o600) !== 0o600) chmodSync(p, (f.mode & 0o7777) | 0o600);
				} catch {}
			}
		}
	}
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

export interface GradeResult {
	exit: number | null;
	ms: number;
	refused?: string;
	timedOut?: boolean;
	logTruncated?: boolean;
	artifacts?: TarImport;
	/** The grading container Docker did not confirm removed. */
	leftover?: string;
}

/** Run the check (or another script of check/) in a fresh, network-less container of the task's image. */
/** Why the run's stop signal stopped a stage, or undefined. */
export const stopReason = (signal?: AbortSignal) => (signal?.aborted ? `run stopped: ${String(signal.reason)}` : undefined);

export async function runGrader(
	g: GraderSpec & { bindArtifacts?: () => Promise<string | undefined>; artifactDir: string; log: string; timeoutS: number; docker?: string; env?: NodeJS.ProcessEnv; limits?: Partial<GradeLimits>; budget?: DiskBudget; confirmMs?: number; signal?: AbortSignal },
): Promise<GradeResult> {
	const docker = g.docker ?? "docker";
	const limits = { ...DEFAULT_LIMITS, ...g.limits };
	const name = uniq("grade");
	const started = Date.now();
	const log = new CappedFile(g.log, limits.logBytes, g.budget);
	const result: GradeResult = { exit: null, ms: 0 };
	let ref = name;
	let stageRoot: string | undefined;
	let stage: string | undefined;
	let disk: DiskWatch | undefined;
	let confirmed: boolean | undefined;
	const verifyRemoval = g.bindArtifacts && (async () => {
		const why = await g.bindArtifacts!();
		if (why) {
			result.exit = null;
			result.refused = `grader cleanup: ${why}`;
			log.write(`[pi-evals: ${result.refused}]\n`);
		}
		return why;
	});
	const diskStop = new AbortController();
	const signal = g.bindArtifacts ? AbortSignal.any([diskStop.signal, ...(g.signal ? [g.signal] : [])]) : g.signal;
	try {
		// The run stopped (Docker storage low): no grading container is created.
		const before = stopReason(g.signal);
		if (before) {
			log.write(`[pi-evals: ${before}]\n`);
			result.refused = before;
			return result;
		}
		// The stop kills a slow create; whatever the daemon still made is removed by name in the finally.
		if (g.bindArtifacts) {
			const reason = await g.bindArtifacts();
			if (reason) { result.refused = reason; log.write(`[pi-evals: ${reason}]\n`); return result; }
			// The grader may chmod its mount root. Keep the parent private and outside the container.
			stageRoot = mkdtempSync(join(tmpdir(), "pi-evals-grade-out-"));
			stage = join(stageRoot, "output");
			mkdirSync(stage, { mode: 0o700 });
			disk = await watchDisk({ key: name, dirs: [stage], measure: measureArtifacts, capBytes: limits.artifactBytes, maxEntries: limits.artifactEntries, intervalMs: limits.diskPollMs, budget: g.budget, minFreeBytes: DEFAULT_MIN_FREE, onOver: why => diskStop.abort(why) });
		}
		const c = await dockerAsync(docker, graderCreateArgs(g, name, stage), { env: g.env, timeoutMs: 300_000, signal });
		if (c.status === 0 && c.stdout.trim()) ref = c.stdout.trim().split("\n").pop()!;
		const stoppedCreate = (await g.bindArtifacts?.()) ?? stopReason(signal);
		if (stoppedCreate) {
			log.write(`[pi-evals: ${stoppedCreate}]\n`);
			result.refused = stoppedCreate;
			return result;
		}
		if (c.status !== 0) {
			log.write(`docker create failed: ${c.stderr}\n`);
			result.refused = "create";
			return result;
		}
		const net = (await dockerAsync(docker, ["inspect", "-f", "{{.HostConfig.NetworkMode}}", ref], { env: g.env })).stdout.trim();
		if (net !== "none") {
			log.write(`refused: the grader container's network is ${net || "unknown"}, not none\n`);
			result.refused = `network ${net || "unknown"}`;
			return result;
		}
		const late = stopReason(signal);
		if (late) {
			log.write(`[pi-evals: ${late}]\n`);
			result.refused = late;
			return result;
		}
		// The layer poller and grading share this end: once the check is over, an inspect in flight is killed and
		// awaited, and its answer dropped, before the result is published or the log closed.
		let ended = false;
		let inflight: Promise<void> | undefined;
		const polls = new AbortController();
		const run = await new Promise<{ status: number | null; timedOut: boolean }>((resolve) => {
			let child;
			try {
				child = spawn(docker, ["start", "-a", ref], { env: g.env, stdio: ["ignore", "pipe", "pipe"] });
			} catch (error) {
				log.write(`docker start: ${error instanceof Error ? error.message : String(error)}\n`);
				resolve({ status: null, timedOut: false });
				return;
			}
			let timedOut = false;
			// Once pi-evals kills the CLI, its exit ends the wait: a helper holding its pipes must not hold the trial.
			const killCli = () => {
				child.kill("SIGKILL");
				child.once("exit", () => {
					child.stdout.destroy();
					child.stderr.destroy();
					clearTimeout(timer);
					clearInterval(layer);
					resolve({ status: null, timedOut });
				});
			};
			child.stdout.on("data", (d: Buffer) => log.write(d));
			child.stderr.on("data", (d: Buffer) => log.write(d));
			// Without a hard layer size, the writable layer is polled and the check stopped past its cap.
			let polling = false;
			const layer =
				!g.storageSize && limits.layerBytes
					? setInterval(() => {
							if (ended || polling || result.refused) return;
							polling = true;
							inflight = dockerAsync(docker, ["inspect", "--size", "-f", "{{.SizeRw}}", ref], { env: g.env, timeoutMs: 30_000, signal: polls.signal }).then((r) => {
								polling = false;
								if (ended) return;
								const size = Number(r.stdout.trim());
								if (r.status !== 0 || !Number.isFinite(size) || size <= limits.layerBytes || result.refused) return;
								result.refused = `the grading container's writable layer grew past ${limits.layerBytes} bytes`;
								log.write(`\n[pi-evals: ${result.refused}; stopped]\n`);
								void dockerAsync(docker, ["kill", ref], { env: g.env, timeoutMs: 30_000 });
								killCli();
							});
						}, limits.layerPollMs)
					: undefined;
			// The run's stop: the check is stopped as at its timeout, and refused.
			const onStop = () => {
				if (ended || result.refused) return;
				result.refused = stopReason(signal);
				log.write(`\n[pi-evals: ${result.refused}; stopped]\n`);
				void dockerAsync(docker, ["kill", ref], { env: g.env, timeoutMs: 30_000 });
				killCli();
			};
			signal?.addEventListener("abort", onStop, { once: true });
			child.on("close", () => signal?.removeEventListener("abort", onStop));
			// `start -a` forwards signals and may not return on SIGTERM: stop the container by id, and kill the CLI.
			const timer = setTimeout(() => {
				timedOut = true;
				void dockerAsync(docker, ["kill", ref], { env: g.env, timeoutMs: 30_000 });
				killCli();
			}, g.timeoutS * 1000);
			child.on("error", () => {
				clearTimeout(timer);
				clearInterval(layer);
				resolve({ status: null, timedOut });
			});
			child.on("close", (status) => {
				clearTimeout(timer);
				clearInterval(layer);
				resolve({ status, timedOut });
			});
		});
		ended = true;
		polls.abort();
		await inflight;
		result.timedOut = run.timedOut;
		result.exit = run.timedOut || result.refused ? null : run.status;
		if (!stage) rmSync(g.artifactDir, { recursive: true, force: true });
		if (result.refused) return result;
		if (stage && disk) {
			confirmed = await confirmGone(ref, docker, g.env, g.confirmMs, verifyRemoval);
			if (!confirmed) return result;
			rmSync(g.artifactDir, { recursive: true, force: true });
			const last = await disk.finish();
			if (last.over) { result.exit = null; result.refused = last.over; log.write(`[pi-evals: ${last.over}]\n`); return result; }
			result.artifacts = await importArtifactTree(stage, g.artifactDir, limits, g.budget, signal);
			if (result.artifacts.refused) rmSync(g.artifactDir, { recursive: true, force: true });
		} else result.artifacts = await importArtifacts(docker, ref, g.artifactDir, limits, log, g.budget, g.env, signal);
		if (result.artifacts.refused) log.write(`\n[pi-evals: artifacts stopped: ${result.artifacts.refused}]\n`);
		log.write(`\n${run.timedOut ? `timed out after ${g.timeoutS} s\n` : ""}exit ${result.exit}\n`);
		return result;
	} finally {
		confirmed ??= await confirmGone(ref, docker, g.env, g.confirmMs, verifyRemoval);
		await disk?.stop();
		if (!confirmed) {
			result.leftover = ref;
			if (stage) log.write(`[pi-evals: unconfirmed grader; retained artifact mount ${stage}]\n`);
		} else if (stageRoot) {
			try { await removeArtifactTree(stageRoot); g.budget?.hold(name, 0); }
			catch (error) { result.exit = null; result.refused = `artifact cleanup failed: ${error}`; log.write(`[pi-evals: ${result.refused}]\n`); }
		}
		result.logTruncated = log.truncated;
		log.close();
		result.ms = Date.now() - started;
	}
}

/**
 * `docker cp <ref>:/exp/artifacts/. -` into `dest`, entry by entry, stopping the copy at the first refusal. The import
 * counts only with the tar's end blocks and docker cp's exit 0; a refused import leaves no artifacts at all.
 */
async function importArtifacts(docker: string, ref: string, dest: string, limits: GradeLimits, log: CappedFile, budget: DiskBudget | undefined, env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<TarImport> {
	const before = stopReason(signal);
	if (before) return { files: 0, bytes: 0, entries: 0, skipped: 0, refused: before };
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(docker, ["cp", `${ref}:${GRADE.artifacts}/.`, "-"], { env, stdio: ["ignore", "pipe", "pipe"] });
		child.stderr?.on("data", (d: Buffer) => log.write(d));
	} catch {
		return { files: 0, bytes: 0, entries: 0, skipped: 0, refused: "docker cp did not start" };
	}
	// Drain the daemon diagnostic even if the process exit arrives before the pipe closes.
	const stderr = child.stderr!;
	const drained = new Promise<void>(resolve => { stderr.once("close", resolve); stderr.once("end", resolve); });
	const exited = new Promise<number | null>((resolve) => {
		child.on("error", () => resolve(null));
		// exit, not close: a helper still holding the pipe must not hold the import.
		child.on("exit", (code) => resolve(code));
	});
	const timer = setTimeout(() => child.kill("SIGKILL"), 300_000);
	// The run's stop ends the copy: the CLI is killed, its stream ends early, and the import is refused.
	const onStop = () => {
		child.kill("SIGKILL");
		child.stdout?.destroy();
	};
	signal?.addEventListener("abort", onStop, { once: true });
	const r = await importTar(child.stdout as NonNullable<typeof child.stdout>, dest, { maxBytes: limits.artifactBytes, maxEntries: limits.artifactEntries, budget });
	if (r.refused) child.kill("SIGKILL");
	const code = await exited;
	const drainLimit = setTimeout(() => stderr.destroy(), 250); // a helper may have inherited the pipe
	await drained;
	clearTimeout(drainLimit);
	clearTimeout(timer);
	signal?.removeEventListener("abort", onStop);
	const stopped = stopReason(signal);
	if (stopped) r.refused = stopped;
	else if (!r.refused && code !== 0) r.refused = `docker cp exit ${code}`;
	if (r.refused) rmSync(dest, { recursive: true, force: true });
	return r;
}

const DIFF_SCRIPT = [
	"set -eu",
	`g() { git ${GIT_HARDEN.join(" ")} -c core.attributesFile=/dev/null -c 'safe.directory=*' --git-dir=/work/.git --work-tree=/work "$@"; }`,
	"cd /work",
	"export GIT_INDEX_FILE=/work/.git/index",
	"s=$(g status --porcelain --ignore-submodules=all | head -c 1 | wc -c)",
	"h=$(g rev-parse HEAD 2>/dev/null || echo none)",
	"g add -A",
	// At most the cap plus one byte reaches the host; the host refuses a patch over the cap.
	`( g diff --cached --binary "$1"; echo $? > /tmp/rc ) | head -c "$2" > /out/${PATCH_NAME}`,
	'rc=$(cat /tmp/rc); [ "$rc" = 0 ] || [ "$rc" = 141 ] || exit "$rc"',
	`printf '{"status":%s,"head":"%s"}\\n' "$s" "$h" > /out/state.json`,
].join("\n");

export interface DiffSpec {
	image: string;
	user: string;
	workDir: string;
	outDir: string;
	fixtureHead: string;
	name: string;
	maxPatchBytes?: number;
}

export function diffDockerArgs(d: DiffSpec): string[] {
	return [
		"run", "--rm", "--name", d.name,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-owner=${ownerId()}`,
		"--network", "none", "--log-driver", "none", "--user", d.user, "--read-only", ...LOCKED, "--pids-limit", "256",
		"--tmpfs", "/tmp:rw,size=256m",
		"-e", "HOME=/tmp", "-e", "GIT_CONFIG_GLOBAL=/dev/null", "-e", "GIT_CONFIG_NOSYSTEM=1", "-e", "GIT_ATTR_NOSYSTEM=1",
		"-v", `${d.workDir}:/work`, "-v", `${d.outDir}:/out`,
		"--entrypoint", "bash", d.image, "-c", DIFF_SCRIPT, "bash", d.fixtureHead, String((d.maxPatchBytes ?? DEFAULT_LIMITS.patchBytes) + 1),
	];
}

/** The trial's patch and whether it changed anything, from a container; the patch lands in `outDir/diff.patch`. */
export async function diffInContainer(d: Omit<DiffSpec, "name"> & { checkDaemon?: CheckDaemon; docker?: string; env?: NodeJS.ProcessEnv; timeoutS?: number; budget?: DiskBudget; confirmMs?: number; signal?: AbortSignal }): Promise<{ patch: string; dirty: boolean } | { error: string; leftover?: boolean }> {
	const docker = d.docker ?? "docker";
	const before = stopReason(d.signal);
	if (before) return { error: before };
	const name = uniq("diff");
	const max = d.maxPatchBytes ?? DEFAULT_LIMITS.patchBytes;
	mkdirSync(d.outDir, { recursive: true });
	let out: { patch: string; dirty: boolean } | { error: string };
	let ref = name;
	const verify = d.user === "0:0" ? d.checkDaemon : undefined;
	if (d.user === "0:0" && !verify) return { error: "no daemon guard for diff container 0:0" };
	// The run's stop removes the diff container by name; the CLI is killed with it.
	const onStop = () => void dockerAsync(docker, ["rm", "-f", ref], { env: d.env, timeoutMs: 30_000 });
	d.signal?.addEventListener("abort", onStop, { once: true });
	let args = diffDockerArgs({ ...d, name, maxPatchBytes: max });
	const opts = { env: d.env, timeoutMs: (d.timeoutS ?? 600) * 1000, signal: d.signal };
	const c = verify ? await createChecked(docker, args, verify, opts) : undefined;
	if (c?.id) { ref = c.id; args = ["start", "-a", ref]; }
	const r = c?.refused ? { status: null, timedOut: false, stderr: c.refused } : await dockerAsync(docker, args, opts);
	d.signal?.removeEventListener("abort", onStop);
	// Do not inspect the mounted output until removal is confirmed on the same backend.
	if (!(await confirmGone(ref, docker, d.env, d.confirmMs, verify))) return { error: c?.refused ?? "diff container not confirmed gone on the verified daemon", leftover: true };
	const patch = join(d.outDir, PATCH_NAME);
	const state = join(d.outDir, "state.json");
	const during = stopReason(d.signal);
	if (during) out = { error: during };
	else if (r.status !== 0) out = { error: `diff container ${r.timedOut ? "timed out" : `exit ${r.status}`}: ${r.stderr.trim().slice(-400)}` };
	else if (![patch, state].every((f) => existsSync(f) && lstatSync(f).isFile())) out = { error: "diff container left no regular patch" };
	else if (statSync(patch).size > max) out = { error: `patch over the cap (${max} bytes)` };
	else if (d.budget && d.budget.take(statSync(patch).size) < statSync(patch).size) out = { error: "run disk budget exhausted" };
	else {
		const s = JSON.parse(readFileSync(state, "utf8")) as { status: number; head: string };
		out = { patch, dirty: s.status > 0 || s.head !== d.fixtureHead };
	}
	return out;
}
