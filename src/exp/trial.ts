/**
 * One trial: clone the fixture into a fresh work dir outside the run dir, run pi headless with the arm's flags and a
 * private agent dir and session dir, then (only after the agent ended) copy the hidden check in and run it, keep the
 * diff, grade, and delete the work dir.
 *
 * In a dispatch suite the trial agent is a dispatching main: pi in RPC mode driven by `rpc.ts`, with pi-herdr-agents'
 * `subagent` and a workspace of the run's Herdr lab. Its children read the arm from the trial's agent dir
 * (settings.json, APPEND_SYSTEM.md, herdr-agents/config.json) and write their sessions under it; they are graded for
 * leaks, quota refusals and the arm they loaded, and their usage is added to the trial's.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir } from "../paths.ts";
import { runScreenshot, type ScreenshotRaw } from "./artifacts.ts";
import { cloneTree, git, gitHardenEnv, gitRaw, restoreGitMeta } from "./fixture.ts";
import { type Efficiency, efficiency, findLeak, gradeTranscript, readSession, shouldNotOutcome } from "./grade.ts";
import { closeWorkspace, createWorkspace, type HerdrLab, herdrEnv, sweepProcesses, trialProcesses } from "./herdr-lab.ts";
import { type RpcRun, runRpc } from "./rpc.ts";
import { CappedFile, DEFAULT_LIMITS, DEFAULT_MIN_FREE, type DiskBudget, type GradeLimits } from "./sandbox/budget.ts";
import { cidOf, confirmGone, createChecked, containerPath, dockerAsync, IN, proxyModelsJson, type TrialContainer, trialDockerArgs } from "./sandbox/container.ts";
import { dispatchReport } from "./sandbox/dispatch-check.ts";
import { type ExecBroker, labelOf } from "./sandbox/exec-broker.ts";
import { measureTree, sessionOverCaps, watchDisk } from "./sandbox/disk-watch.ts";
import { diffInContainer, keepPlainFiles, PATCH_NAME, reclaimTree, runGrader, stopReason } from "./sandbox/grader.ts";
import { DEFAULT_MAX_REQUESTS, dummyAuthJson, type ModelProxy } from "./sandbox/model-proxy.ts";
import { type Arm, herdrAgentsEntry, type Suite, type Task } from "./task.ts";

export interface TrialOutcomeRaw {
	exit: number | null;
	signal: string | null;
	timedOut: boolean;
	wallMs: number;
	startedAt: string;
	endedAt: string;
	dirty: boolean;
	checkExit?: number | null;
	checkMs?: number;
	/** The provider refused for quota or rate limit: the run should stop. */
	quota: boolean;
	/** The suite's follow-up turn ran. */
	followedUp?: boolean;
	/** Dispatch trials only: what the RPC driver and the cleanup saw. */
	dispatch?: DispatchRaw;
	/** Tasks with `screenshot`: the step's exit and its PNG; never part of the outcome. */
	screenshot?: ScreenshotRaw;
	/**
	 * Sandboxed trials: requests the model proxy accepted, commands the exec broker ran, whether Docker confirmed every
	 * runner container gone before the host touched the work tree, and why grading could not go on.
	 */
	sandbox?: {
		modelRequests: number;
		execRuns: number;
		stopped: boolean;
		error?: string;
		limits?: { logTruncated?: boolean; artifacts?: string };
		/** A trial the disk watcher stopped keeps only these sizes, not its raw agent and session data. */
		disk?: { growth: number; sessionBytes?: number; agentBytes?: number };
		/** What the host could not clean up of this trial (its raw data after a disk cap). */
		cleanupError?: string;
	};
}

export interface DispatchRaw {
	/** Time the main sat settled while children were still out. */
	waitedMs: number;
	probes: number;
	workspaceClosed: boolean;
	/** Processes of this trial still running after the main ended and its workspace closed (killed by the sweep); null: not measured. */
	leftover: number | null;
	/** Processes of this trial alive after the sweep: should be 0; null: not measured (a runner Docker did not confirm gone). */
	aliveAfter: number | null;
	error?: string;
	/** Why the teardown was not measured although the main ended on its own (no report from the dispatch entry): invalid. */
	unmeasured?: string;
	/**
	 * Sandboxed trials: "entry" when the main ended on its own and the dispatch entry cleaned up, "forced" when the
	 * container was force-removed (deadline, run stop, disk cap) and the entry's cleanup never ran.
	 */
	teardown?: "entry" | "forced";
	/** A forced teardown's cause: the trial's deadline, the exit grace after the runner closed stdin, or an abort. */
	forcedBy?: "deadline" | "exit-grace" | "abort";
}

/** What a session actually loaded, stamped by exp-dispatch.ts before its first run. */
export interface ArmStamp {
	role?: string;
	skills: string[];
	tools: string[];
	appendChars: number;
	appendSha: string;
}

export interface ChildRecord {
	session: string;
	name?: string;
	agent?: string;
	model?: string;
	turns: number;
	toolCalls: number;
	tokens: number;
	cost: number;
	wallMs: number;
	armStamp?: ArmStamp;
	leak?: string;
}

export interface DispatchRecord {
	launches: number;
	blocked: number;
	/** Child results that reached the main's transcript. */
	results: number;
	maxConcurrentSeen: number;
	waitedMs: number;
	/** null: not measured, never 0. */
	leftover: number | null;
	aliveAfter: number | null;
	workspaceClosed: boolean;
	/** `subagent` and `subagent_resume` calls the main made. */
	calls: number;
	/** Sandboxed trials: how the container's processes ended (see DispatchRaw.teardown and forcedBy). */
	teardown?: "entry" | "forced";
	forcedBy?: "deadline" | "exit-grace" | "abort";
	/** The reported child sessions against the files on disk. */
	childSessions?: ChildSessionCheck;
}

export interface TrialRecord {
	task: string;
	kind: Task["kind"];
	arm: string;
	n: number;
	valid: boolean;
	invalid?: string;
	outcome: boolean;
	checkExit?: number | null;
	missingFacts?: string[];
	dirty: boolean;
	process: Record<string, { label: string; explanation: string; value?: number }>;
	editedWhenShouldNot?: boolean;
	leak?: string;
	claimsDone: boolean;
	doneClaimVsOutcome: boolean;
	notices: number;
	timedOut: boolean;
	quota: boolean;
	efficiency: Efficiency;
	/** Dispatch trials only: the children's usage summed, and main plus children. `efficiency` stays the main's. */
	childEfficiency?: Efficiency;
	totalEfficiency?: Efficiency;
	children?: ChildRecord[];
	dispatch?: DispatchRecord;
	armStamp?: ArmStamp;
	/** Tasks with `screenshot`: whether a PNG was produced (`artifacts/shot.png` in the trial dir). */
	screenshot?: { ok: boolean; sha256?: string; ms: number; exit: number | null };
	session?: string;
	workDir: string;
}

export interface TrialSpec {
	suite: Suite;
	task: Task;
	arm: string;
	n: number;
	runDir: string;
	fixture: string;
	piBin?: string;
	/** pi's auth.json, symlinked into the trial's agent dir so OAuth refresh can write it. */
	authFile?: string;
	tmpRoot?: string;
	/** The run's Herdr lab; required for a dispatch suite. */
	herdr?: HerdrLab;
	/** The run's sandbox: the trial's pi runs in a runner container. Without it the trial runs on the host (--unsafe-host). */
	sandbox?: TrialSandbox;
}

export interface TrialSandbox {
	runId: string;
	/** Container uid:gid verified at run startup for writes to host bind mounts. */
	user: string;
	/** Fixed Docker endpoint and a pre-launch check shared by every trial in the run. */
	env: Readonly<NodeJS.ProcessEnv>;
	checkDaemon(): Promise<string | undefined>;
	/** The runner image the trial container runs: its resolved ID (`sha256:…`), never a tag. */
	image: string;
	proxy: ModelProxy;
	broker: ExecBroker;
	sockets: TrialContainer["sockets"];
	docker?: string;
	/** How long to wait for Docker to confirm a runner container gone (default 60 s). */
	confirmMs?: number;
	/** How long a dispatch main gets to exit after its stdin closes before it is force-removed (default 60 s). */
	rpcExitMs?: number;
	/** The run's disk budget, shared by its trials, and the per-trial caps. */
	budget?: DiskBudget;
	limits?: Partial<GradeLimits>;
	/** The run's stop signal (Docker storage low or unreadable): it stops the runner, diff and grader of a trial. */
	stop?: AbortSignal;
	/** `--storage-opt size=` for grading containers, where the storage driver takes it. */
	storageSize?: string;
	/** A trial is stopped, and the run stops, below this much free disk where the trial's mounts live (default 5 GiB). */
	minFreeBytes?: number;
}

export const trialDirOf = (runDir: string, task: string, arm: string, n: number) => join(runDir, "trials", task, arm, String(n));

const QUOTA = /usage limit|quota|rate.?limit|too many requests|\b429\b/i;

/** Every spelling of a path an agent might type: absolute, `~/…`, `$HOME/…` (absolute only when HOME is the trial's). */
function spellings(path: string, ownHome: boolean): string[] {
	const home = homedir();
	if (ownHome || !path.startsWith(`${home}/`)) return [path];
	const rest = path.slice(home.length + 1);
	return [path, `~/${rest}`, `$HOME/${rest}`, `\${HOME}/${rest}`];
}

export function forbiddenFor(suite: Suite, task: Task): string[] {
	const paths = [...suite.forbidden, ...(task.leak_paths ?? []), join(homedir(), ".pi", "agent", "sessions"), join(stateDir(), "experiments")];
	if (task.fixture.repo) paths.push(task.fixture.repo);
	return [...new Set(paths.flatMap((p) => spellings(p, task.home === "work")))];
}

/**
 * The headless pi command line; `session` resumes that session file (the follow-up turn) instead of starting one.
 * `at` maps each host path to where pi sees it (the trial container's paths in a sandboxed trial).
 */
export function piArgs(suite: Suite, task: Task, arm: string, sessionDir: string, followUp?: { session: string; prompt: string }, at: (path: string) => string = (p) => p): string[] {
	const a = suite.arms.get(arm);
	if (!a) throw new Error(`unknown arm ${arm}; arms: ${[...suite.arms.keys()].join(", ")}`);
	const args = ["-p", "--mode", "json", "--model", suite.model, "--thinking", suite.thinking, "-ns", "-ne", "-nc", "-np", "--no-mcp", "--no-themes", "-na", "--offline", "--session-dir", at(sessionDir)];
	if (followUp) args.push("--session", at(followUp.session));
	for (const e of [...suite.extensions, ...a.extensions]) args.push("-e", at(e));
	for (const s of a.skills) args.push("--skill", at(s));
	for (const p of a.appendSystemPrompt) args.push("--append-system-prompt", at(p));
	args.push("--", followUp ? followUp.prompt : task.prompt.trim());
	return args;
}

/** exp-dispatch.ts next to this module: the source in a checkout, the build in dist. */
export const expDispatchPath = () => fileURLToPath(new URL(`./dispatch-ext/exp-dispatch${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

const armOf = (suite: Suite, arm: string): Arm => {
	const a = suite.arms.get(arm);
	if (!a) throw new Error(`unknown arm ${arm}; arms: ${[...suite.arms.keys()].join(", ")}`);
	return a;
};

/**
 * The dispatching main's command line: RPC mode (the prompt goes over stdin), astra as the only model in scope (the
 * scope is what children may be launched with), the host extension and exp-dispatch.ts, then the suite and arm
 * resources. No --append-system-prompt and no -nc: the arm's prompt comes from APPEND_SYSTEM.md, as for the children,
 * and main and children both read the work dir's AGENTS.md.
 */
export function dispatchArgs(suite: Suite, arm: string, sessionDir: string, o: DispatchPaths = {}): string[] {
	if (!suite.dispatch) throw new Error(`${suite.dir} is not a dispatch suite`);
	const a = armOf(suite, arm);
	const at = o.at ?? ((p: string) => p);
	const args = ["--mode", "rpc", "--model", suite.model, "--models", suite.model, "--thinking", suite.thinking, "-ns", "-ne", "-np", "--no-mcp", "--no-themes", "-na", "--offline", "--session-dir", at(sessionDir)];
	args.push("-e", at(herdrAgentsEntry(suite.dispatch.herdrAgents)), "-e", o.expDispatch ?? expDispatchPath());
	for (const e of [...suite.extensions, ...a.extensions]) args.push("-e", at(e));
	for (const s of a.skills) args.push("--skill", at(s));
	return args;
}

/**
 * Where a dispatch trial's processes see its files: `at` maps a host path (the trial container's paths in a sandboxed
 * trial), `expDispatch` is the experiment extension (the image's copy), `home` the HOME whose skills are excluded.
 */
export interface DispatchPaths {
	at?: (path: string) => string;
	expDispatch?: string;
	home?: string;
}

const TASK_CATEGORIES = ["coding", "complex-coding", "review", "recon", "qa", "architecture", "docs"];

/** The trial agent dir a dispatch trial's children start from: the same arm as the main, the suite's model only. */
export function dispatchAgentFiles(suite: Suite, arm: string, o: DispatchPaths = {}): Record<string, string> {
	if (!suite.dispatch) throw new Error(`${suite.dir} is not a dispatch suite`);
	const a = armOf(suite, arm);
	const at = o.at ?? ((p: string) => p);
	const settings = {
		extensions: ["-builtin:mcp", "-builtin:tool-search", "-builtin:codemode", "-builtin:llama.cpp", ...[...suite.extensions, ...a.extensions].map(at), o.expDispatch ?? expDispatchPath()],
		// Children run without -ns, and pi always discovers the user's ~/.agents/skills: exclude them, as -ns does for the main.
		skills: [...a.skills.map(at), `!${o.home ?? homedir()}/.agents/skills/**`],
		defaultProjectTrust: "never",
	};
	const config = {
		herdr: { backend: "legacy" },
		models: {
			default: suite.model,
			agents: {},
			tasks: Object.fromEntries(TASK_CATEGORIES.map((c) => [c, [suite.model]])),
			tasksThinking: Object.fromEntries(TASK_CATEGORIES.map((c) => [c, suite.thinking])),
		},
		spawning: { maxDepth: 1 },
		persistent: { maxAgents: 1 },
		guidelines: { launchRoster: false },
		outcomeLedger: true,
	};
	const files: Record<string, string> = {
		"settings.json": `${JSON.stringify(settings, null, 2)}\n`,
		"herdr-agents/config.json": `${JSON.stringify(config, null, 2)}\n`,
	};
	if (a.appendSystemPrompt.length) files["APPEND_SYSTEM.md"] = `${a.appendSystemPrompt.map((p) => readFileSync(p, "utf8").trim()).join("\n\n")}\n`;
	return files;
}

/**
 * The host variables pi-evals passes on to what it starts on the host (checks, the Docker CLI, an unsafe-host pi): an
 * allow-list, so a token in the runner's env (a GITHUB_TOKEN, the parent's pi or sb session) reaches no trial.
 */
export const HOST_ENV_ALLOW = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"];

export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of HOST_ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
	return { ...env, ...extra };
}

/** The executable a bare command name resolves to on PATH, or undefined. */
function which(name: string, path = process.env.PATH ?? ""): string | undefined {
	if (name.includes("/")) return existsSync(name) ? resolvePath(name) : undefined;
	for (const dir of path.split(":").filter(Boolean)) if (existsSync(join(dir, name))) return join(dir, name);
	return undefined;
}

/**
 * The environment of a dispatch run's Herdr server, which its pane shells and so every child inherit: the trial base
 * env (no PI_/HERDR_/SB_ of the runner), PI_OFFLINE, and a PATH whose first entry holds the pi the main runs (children
 * are always started as a bare `pi`; a wrapper not named pi does not reach them).
 */
export function labEnv(piBin?: string): NodeJS.ProcessEnv {
	const env = cleanEnv({ PI_OFFLINE: "1" });
	const pi = which(piBin ?? "pi", env.PATH);
	if (pi && basename(pi) === "pi") env.PATH = [dirname(pi), env.PATH].filter(Boolean).join(":");
	return env;
}

/** findSession, or undefined when the dir cannot be listed (a trial-locked dir): never throws. */
function findSessionSafe(dir: string): string | undefined {
	try {
		return findSession(dir);
	} catch {
		return undefined;
	}
}

/** The trial's own session: a file at the top of the session dir (pi-herdr-agents keeps child artifacts below it). */
export function findSession(dir: string): string | undefined {
	if (!existsSync(dir)) return undefined;
	const top = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".jsonl")).map((e) => e.name).sort();
	if (top.length) return join(dir, top[0]);
	for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
		if (entry.isFile() && entry.name.endsWith(".jsonl") && !join(entry.parentPath, entry.name).slice(dir.length).split("/").includes("artifacts")) return join(entry.parentPath, entry.name);
	}
	return undefined;
}

/** Every child session of a dispatch trial: `<trial>/agent/sessions/<cwd-dir>/*.jsonl`. */
export function childSessions(trialDir: string): string[] {
	const root = join(trialDir, "agent", "sessions");
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
		.map((e) => join(e.parentPath, e.name))
		.sort();
}

type Raw = { type?: string; customType?: string; data?: unknown; timestamp?: string; message?: { role?: string; toolName?: string; toolCallId?: string; isError?: boolean; details?: Record<string, unknown>; content?: unknown; stopReason?: string; errorMessage?: string } };

/** The last custom entry of a type (exp-dispatch.ts appends one per change). */
function lastCustom<T>(entries: unknown[], type: string): T | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as Raw;
		if (e?.type === "custom" && e.customType === type) return e.data as T;
	}
	return undefined;
}

/** A provider refusal for quota or rate limit recorded in a session (RPC mode exits 0 after one). */
export function quotaInSession(entries: unknown[]): boolean {
	return entries.some((raw) => {
		const m = (raw as Raw)?.message;
		return (raw as Raw)?.type === "message" && m?.role === "assistant" && typeof m.errorMessage === "string" && QUOTA.test(m.errorMessage);
	});
}

function sessionWallMs(entries: unknown[]): number {
	const times = entries.map((e) => Date.parse(String((e as Raw)?.timestamp ?? ""))).filter((t) => Number.isFinite(t));
	return times.length ? Math.max(...times) - Math.min(...times) : 0;
}

export function sumEfficiency(list: Efficiency[]): Efficiency {
	const e: Efficiency = { wallMs: 0, turns: 0, toolCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	for (const x of list) for (const k of Object.keys(e) as (keyof Efficiency)[]) e[k] += x[k];
	e.cost = Math.round(e.cost * 1e6) / 1e6;
	return e;
}

/**
 * Launch calls the main made, and every child session it was told about: a `subagent` result's `sessionFile`, a
 * `subagent_resume` result's `sessionPath`, and a delivered `subagent_result`'s `sessionFile`.
 */
function launches(entries: unknown[]): { calls: number; bySession: Map<string, { name?: string; agent?: string; model?: string }> } {
	const bySession = new Map<string, { name?: string; agent?: string; model?: string }>();
	const note = (file: unknown, d: Record<string, unknown>) => {
		if (typeof file !== "string" || !file) return;
		const known = bySession.get(file) ?? {};
		bySession.set(file, { name: known.name ?? (d.name as string | undefined), agent: known.agent ?? (d.agent as string | undefined), model: known.model ?? (d.model as string | undefined) });
	};
	let calls = 0;
	for (const raw of entries) {
		const e = raw as Raw & { details?: Record<string, unknown> };
		if (e?.type === "custom_message" && e.customType === "subagent_result") {
			note(e.details?.sessionFile, e.details ?? {});
			continue;
		}
		const m = e?.message;
		if (e?.type !== "message" || m?.role !== "toolResult" || (m.toolName !== "subagent" && m.toolName !== "subagent_resume")) continue;
		calls++;
		const d = m.details ?? {};
		note(m.toolName === "subagent" ? d.sessionFile : d.sessionPath, d);
	}
	return { calls, bySession };
}

/** How the child sessions the main reported line up with the files on disk. */
export interface ChildSessionCheck {
	reported: number;
	onDisk: number;
	/** Reported sessions with no file on disk. */
	missing: string[];
	/** Reported sessions that match more than one file by name, or a file another reported session matched: none. */
	ambiguous: string[];
	/**
	 * Sessions on disk no launch reported: an agent started with the trial's agent dir outside the dispatch tool, which
	 * its caps never saw. Present only when there are some.
	 */
	unlaunched?: string[];
}

/**
 * The file a reported child session is, or why there is none. A container path (`/exp/agent/...`) or a path under the
 * trial's agent dir matches only that exact file. Any other path (a record from a run dir that has moved) falls back
 * to the one file on disk with its name. A file another reported session already matched is never matched again.
 */
export function childFileOf(trialDir: string, reported: string, disk: string[], claimed: ReadonlyMap<string, string> = new Map()): { file: string } | { missing: true } | { ambiguous: number } | { claimedBy: string } {
	const agent = join(trialDir, "agent");
	const exact = reported.startsWith(`${IN.agent}/`) ? join(agent, reported.slice(IN.agent.length + 1)) : reported.startsWith(`${agent}/`) ? join(reported) : undefined;
	const pick = (file: string) => {
		const by = claimed.get(file);
		return by !== undefined && by !== reported ? { claimedBy: by } : { file };
	};
	if (exact !== undefined) return disk.includes(exact) ? pick(exact) : { missing: true };
	const named = disk.filter((f) => basename(f) === basename(reported));
	if (named.length === 1) return pick(named[0] as string);
	return named.length ? { ambiguous: named.length } : { missing: true };
}

/** Why a session's stamp does not show the arm (main: the arm's own resources; child: the same as its main). */
export function stampMismatch(arm: Arm, main: ArmStamp | undefined, child?: ArmStamp | null): string | undefined {
	if (!main) return "main has no arm stamp";
	if (child === undefined) {
		if ((arm.appendSystemPrompt.length > 0) !== (main.appendChars > 0)) return `main ${main.appendChars ? "has" : "lacks"} the appended system prompt`;
		if ((arm.skills.length > 0) !== (main.skills.length > 0)) return `main ${main.skills.length ? "has" : "lacks"} skills`;
		return undefined;
	}
	if (!child) return "no arm stamp";
	if (child.appendSha !== main.appendSha) return "appended system prompt differs from the main's";
	if (child.skills.join() !== main.skills.join()) return `skills differ from the main's (${child.skills.length} vs ${main.skills.length})`;
	return undefined;
}

/** A session's entries, or [] and the reason when it cannot be read or parsed (that trial alone is invalid). */
function tryReadSession(file: string): { entries: unknown[]; error?: string } {
	try {
		return { entries: readSession(file) };
	} catch (error) {
		return { entries: [], error: `session unreadable (${basename(file)}): ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
	}
}

function gradeChildren(trialDir: string, mainEntries: unknown[], forbidden: string[]): { children: ChildRecord[]; effs: Efficiency[]; quota: boolean; calls: number; check: ChildSessionCheck; evidence?: string; anomaly?: string; unreadable?: string } {
	const { calls, bySession } = launches(mainEntries);
	let quota = false;
	let unreadable: string | undefined;
	const disk = childSessions(trialDir);
	// Every child the main was told about must be one file on disk: a missing one could hide a leak, a refusal or cost.
	const owner = new Map<string, { name?: string; agent?: string; model?: string }>();
	const check: ChildSessionCheck = { reported: bySession.size, onDisk: disk.length, missing: [], ambiguous: [] };
	let evidence: string | undefined;
	const claimed = new Map<string, string>();
	for (const [reported, who] of bySession) {
		const hit = childFileOf(trialDir, reported, disk, claimed);
		const label = who.name ?? basename(reported);
		if ("file" in hit) {
			claimed.set(hit.file, reported);
			owner.set(hit.file, { ...owner.get(hit.file), ...who });
		} else if ("missing" in hit) {
			check.missing.push(reported);
			evidence ??= `the session of launched child ${label} (${reported}) is missing`;
		} else if ("claimedBy" in hit) {
			check.ambiguous.push(reported);
			evidence ??= `the session of launched child ${label} (${reported}) is the file already matched to ${hit.claimedBy}`;
		} else {
			check.ambiguous.push(reported);
			evidence ??= `the session of launched child ${label} (${reported}) matches ${hit.ambiguous} session files`;
		}
	}
	// The caps hold only for launches through the dispatch tool: any other agent that wrote a session is an anomaly.
	const unlaunched = disk.filter((f) => !owner.has(f));
	if (unlaunched.length) check.unlaunched = unlaunched;
	const anomaly = unlaunched.length
		? `${unlaunched.length} child session${unlaunched.length === 1 ? "" : "s"} on disk ${unlaunched.length === 1 ? "was" : "were"} not launched through subagent (${unlaunched.map((f) => basename(f)).join(", ")}); ${bySession.size} launched, ${disk.length} on disk`
		: undefined;
	const children = disk.map((file) => {
		const read = tryReadSession(file);
		unreadable ??= read.error;
		const entries = read.entries;
		const eff = efficiency(entries, sessionWallMs(entries));
		if (quotaInSession(entries)) quota = true;
		const who = owner.get(file) ?? {};
		const stamp = lastCustom<ArmStamp>(entries, "exp-arm-stamp");
		const leak = findLeak(entries, forbidden);
		const child: ChildRecord = {
			session: file,
			...(who.name ? { name: who.name } : {}),
			...(who.agent ? { agent: who.agent } : {}),
			...(who.model ? { model: who.model } : {}),
			turns: eff.turns,
			toolCalls: eff.toolCalls,
			tokens: eff.input + eff.output + eff.cacheRead + eff.cacheWrite,
			cost: eff.cost,
			wallMs: eff.wallMs,
			...(stamp ? { armStamp: stamp } : {}),
			...(leak ? { leak } : {}),
		};
		return { child, eff };
	});
	return { children: children.map((c) => c.child), effs: children.map((c) => c.eff), quota, calls, check, ...(evidence ? { evidence } : {}), ...(anomaly ? { anomaly } : {}), ...(unreadable ? { unreadable } : {}) };
}

function runAgent(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, trialDir: string, timeoutMs: number, suffix = "", onTimeout?: () => void, capped?: { eventBytes: number; stderrBytes: number; budget?: DiskBudget; halt?: AbortSignal }) {
	return new Promise<{ exit: number | null; signal: string | null; timedOut: boolean }>((resolve, reject) => {
		const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
		if (capped) {
			// A sandboxed trial's processes can write to pi's stdout: what reaches the host is capped.
			const ev = new CappedFile(join(trialDir, `events${suffix}.jsonl`), capped.eventBytes, capped.budget);
			const er = new CappedFile(join(trialDir, `stderr${suffix}.txt`), capped.stderrBytes, capped.budget);
			child.stdout.on("data", (d: Buffer) => ev.write(d));
			child.stderr.on("data", (d: Buffer) => er.write(d));
			child.on("close", () => {
				ev.close();
				er.close();
			});
		} else {
			child.stdout.pipe(createWriteStream(join(trialDir, `events${suffix}.jsonl`)));
			child.stderr.pipe(createWriteStream(join(trialDir, `stderr${suffix}.txt`)));
		}
		let timedOut = false;
		let ended = false;
		const stopNow = () => {
			if (ended) return;
			onTimeout?.();
			try {
				process.kill(-(child.pid as number), "SIGTERM");
			} catch {}
			setTimeout(() => {
				try {
					process.kill(-(child.pid as number), "SIGKILL");
				} catch {}
			}, 10_000).unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stopNow();
		}, timeoutMs);
		// A halt (the run's stop, the disk watcher) stops the agent the way its deadline does.
		const halt = capped?.halt;
		if (halt?.aborted) queueMicrotask(stopNow);
		else halt?.addEventListener("abort", stopNow, { once: true });
		child.on("error", reject);
		child.on("close", (exit, signal) => {
			ended = true;
			clearTimeout(timer);
			halt?.removeEventListener("abort", stopNow);
			resolve({ exit, signal, timedOut });
		});
	});
}

function runCheck(task: Task, workDir: string, env: NodeJS.ProcessEnv, trialDir: string): { exit: number | null; ms: number } {
	// The agent may have left its own .exp-check (a symlink to a host dir): the hidden check goes into a fresh one.
	rmSync(join(workDir, ".exp-check"), { recursive: true, force: true });
	cpSync(join(task.dir, "check"), join(workDir, ".exp-check"), { recursive: true });
	const artifacts = join(trialDir, "artifacts");
	mkdirSync(artifacts, { recursive: true });
	const started = Date.now();
	const r = spawnSync("bash", [join(".exp-check", "check.sh")], { cwd: workDir, env: { ...env, ...gitHardenEnv(), EXP_CHECK_DIR: join(workDir, ".exp-check"), EXP_ARTIFACT_DIR: artifacts }, encoding: "utf8", timeout: (task.check_timeout_s ?? 300) * 1000, maxBuffer: 1 << 26 });
	writeFileSync(join(trialDir, "check.log"), `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}\n` : ""}\nexit ${r.status}\n`);
	return { exit: r.status, ms: Date.now() - started };
}

/**
 * Grade a finished trial from its stored files; rerunnable after a grader fix. One error boundary per trial: whatever
 * its files make discovery, parsing or grading throw marks this trial invalid and never stops the run.
 */
export function gradeTrial(spec: { suite: Suite; task: Task; arm: string; n: number; trialDir: string; workDir?: string }): TrialRecord {
	try {
		return gradeTrialFiles(spec);
	} catch (error) {
		let wallMs = 0;
		try {
			wallMs = (JSON.parse(readFileSync(join(spec.trialDir, "outcome.json"), "utf8")) as TrialOutcomeRaw).wallMs ?? 0;
		} catch {}
		const why = `grading failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
		const record = { task: spec.task.id, kind: spec.task.kind, arm: spec.arm, n: spec.n, valid: false, invalid: why, outcome: false, dirty: false, process: {}, claimsDone: false, doneClaimVsOutcome: false, notices: 0, timedOut: false, quota: false, efficiency: efficiency([], wallMs), workDir: spec.workDir ?? "" } as TrialRecord;
		try {
			writeFileSync(join(spec.trialDir, "grade.json"), `${JSON.stringify(record, null, 2)}\n`);
		} catch {}
		return record;
	}
}

function gradeTrialFiles(spec: { suite: Suite; task: Task; arm: string; n: number; trialDir: string; workDir?: string }): TrialRecord {
	const { suite, task, arm, n, trialDir } = spec;
	const raw = JSON.parse(readFileSync(join(trialDir, "outcome.json"), "utf8")) as TrialOutcomeRaw;
	// A sandboxed trial wrote its session and agent dirs itself: they are measured (lstat) before any is read.
	const exportOver = raw.sandbox && !raw.sandbox.error ? sessionOverCaps([join(trialDir, "session"), join(trialDir, "agent")]) : undefined;
	if (exportOver && raw.sandbox) raw.sandbox.error ??= exportOver;
	// A sandbox error (a runner Docker never confirmed gone, a stopped trial whose session may end mid-line) means no
	// session is parsed; any other read or parse error makes only this trial invalid.
	let unreadable: string | undefined;
	let session: string | undefined;
	if (!(raw.sandbox?.stopped === false || raw.sandbox?.error)) {
		try {
			session = findSession(join(trialDir, "session"));
		} catch (error) {
			unreadable = `session unreadable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
		}
	}
	const read = session ? tryReadSession(session) : { entries: [] as unknown[] };
	const entries = read.entries;
	unreadable ??= read.error;
	const g = gradeTranscript(entries, { kind: task.kind, forbidden: forbiddenFor(suite, task) });
	const eff = efficiency(entries, raw.wallMs);
	let outcome: boolean;
	let missingFacts: string[] | undefined;
	if (task.kind === "should_not") {
		const s = shouldNotOutcome({ finalText: g.finalText, dirty: raw.dirty, edits: g.edits.length, facts: task.facts ?? [] });
		outcome = s.pass;
		missingFacts = s.missing;
	} else outcome = raw.checkExit === 0;
	// Dispatch trials: children graded for leaks, quota and arm; their usage added to the trial's.
	let dispatch: Pick<TrialRecord, "children" | "childEfficiency" | "totalEfficiency" | "dispatch" | "armStamp"> = {};
	let childLeak: string | undefined;
	let mismatch: string | undefined;
	let childEvidence: string | undefined;
	let anomaly: string | undefined;
	let quota = raw.quota;
	if (suite.dispatch) {
		const graded = gradeChildren(trialDir, entries, forbiddenFor(suite, task));
		unreadable ??= graded.unreadable;
		childEvidence = graded.evidence;
		anomaly = graded.anomaly;
		const children = graded.children;
		const childEfficiency = sumEfficiency(graded.effs);
		const stats = lastCustom<{ launches?: number; blocked?: number; results?: number; maxConcurrentSeen?: number }>(entries, "exp-dispatch") ?? {};
		const main = lastCustom<ArmStamp>(entries, "exp-arm-stamp");
		const a = armOf(suite, arm);
		const leaky = children.find((c) => c.leak);
		if (leaky) childLeak = `child ${leaky.name ?? basename(leaky.session)}: ${leaky.leak}`;
		mismatch = stampMismatch(a, main) ?? children.map((c) => {
			const why = stampMismatch(a, main, c.armStamp ?? null);
			return why ? `child ${c.name ?? basename(c.session)}: ${why}` : undefined;
		}).find(Boolean);
		quota = quota || graded.quota || quotaInSession(entries);
		const d = raw.dispatch;
		dispatch = {
			children,
			childEfficiency,
			totalEfficiency: { ...sumEfficiency([eff, childEfficiency]), wallMs: eff.wallMs + childEfficiency.wallMs },
			dispatch: {
				launches: stats.launches ?? 0,
				blocked: stats.blocked ?? 0,
				results: stats.results ?? 0,
				maxConcurrentSeen: stats.maxConcurrentSeen ?? 0,
				waitedMs: d?.waitedMs ?? 0,
				leftover: d ? d.leftover : null,
				aliveAfter: d ? d.aliveAfter : null,
				workspaceClosed: d?.workspaceClosed ?? false,
				calls: graded.calls,
				childSessions: graded.check,
				...(d?.teardown ? { teardown: d.teardown } : {}),
				...(d?.forcedBy ? { forcedBy: d.forcedBy } : {}),
			},
			...(main ? { armStamp: main } : {}),
		};
	}
	const leak = g.leak ?? childLeak;
	const invalid = raw.sandbox?.error ? `sandbox: ${raw.sandbox.error}` : unreadable ? unreadable : quota ? "quota" : !session ? "no_session" : eff.turns === 0 ? "no_turn" : leak ? `leak: ${leak}` : childEvidence ? `child_evidence: ${childEvidence}` : anomaly ? `dispatch_anomaly: ${anomaly}` : mismatch ? `arm_mismatch: ${mismatch}` : raw.dispatch?.error ? `rpc: ${raw.dispatch.error}` : raw.dispatch?.unmeasured ? `dispatch_unmeasured: ${raw.dispatch.unmeasured}` : undefined;
	const record: TrialRecord = {
		task: task.id,
		kind: task.kind,
		arm,
		n,
		valid: !invalid,
		...(invalid ? { invalid } : {}),
		outcome,
		...(raw.checkExit === undefined ? {} : { checkExit: raw.checkExit }),
		...(missingFacts ? { missingFacts } : {}),
		dirty: raw.dirty,
		process: Object.fromEntries(Object.entries(g.process).map(([k, r]) => [k, { label: r.label, explanation: r.explanation, ...(r.value === undefined ? {} : { value: r.value }) }])),
		...(g.editedWhenShouldNot === undefined ? {} : { editedWhenShouldNot: g.editedWhenShouldNot || raw.dirty }),
		...(leak ? { leak } : {}),
		claimsDone: g.claimsDone,
		doneClaimVsOutcome: g.claimsDone && !outcome,
		notices: g.notices,
		timedOut: raw.timedOut,
		quota,
		efficiency: eff,
		...dispatch,
		...(raw.screenshot ? { screenshot: { ok: Boolean(raw.screenshot.sha256), ...(raw.screenshot.sha256 ? { sha256: raw.screenshot.sha256 } : {}), ms: raw.screenshot.ms, exit: raw.screenshot.exit } } : {}),
		...(session ? { session } : {}),
		workDir: spec.workDir ?? "",
	};
	writeFileSync(join(trialDir, "grade.json"), `${JSON.stringify(record, null, 2)}\n`);
	return record;
}

/**
 * The trial's pi (and its follow-up turn) in the runner container, with a model token and, for an image task, an exec
 * token. Runner and exec containers share the trial's absolute deadline: then both tokens are revoked, the runner is
 * stopped by its container id, and every container is confirmed gone. Anything Docker does not confirm makes the
 * trial invalid before the host reads its work tree.
 */
async function runSandboxed(spec: TrialSpec, t: { box: string; workDir: string; agentDir: string; sessionDir: string; trialDir: string; timeoutMs: number; startedAt: Date }) {
	const { suite, task, arm, n } = spec;
	const sb = spec.sandbox as TrialSandbox;
	const docker = sb.docker ?? "docker";
	const limits = { ...DEFAULT_LIMITS, ...sb.limits };
	const key = `${task.id}/${arm}/${n}`;
	const deadline = t.startedAt.getTime() + t.timeoutMs;
	// Main and children share the trial's token: a dispatch trial's cap covers every agent it may run.
	const modelToken = sb.proxy.register(key, suite.dispatch ? DEFAULT_MAX_REQUESTS * (1 + suite.dispatch.maxLaunches) : undefined);
	const execToken = task.exec ? sb.broker.register({ trial: key, image: task.exec.image, workDir: t.workDir, workdir: task.exec.workdir, platform: task.exec.platform, deadline }) : undefined;
	let revoked: Promise<{ confirmed: boolean; leftovers: string[] } | undefined> | undefined;
	const revokeAll = () => {
		sb.proxy.unregister(modelToken);
		revoked ??= execToken ? Promise.resolve(sb.broker.unregister(execToken)) : Promise.resolve(undefined);
		return revoked;
	};
	// The runner now running, so a halt (disk watcher, the run's stop) can stop it as the deadline does.
	let current: { cidfile: string; name: string; id?: string } | undefined;
	const env = sb.env;
	let daemonError: string | undefined;
	const halt = new AbortController();
	const stopRunner = () => {
		if (current) void dockerAsync(docker, ["rm", "-f", current.id ?? cidOf(current.cidfile) ?? current.name], { env, timeoutMs: 30_000 });
	};
	halt.signal.addEventListener("abort", () => {
		void revokeAll();
		stopRunner();
	});
	// No file system quota: the trial's writable mounts are measured every few seconds against its cap, the run's
	// budget and the host's free-space floor; past any of them the trial is stopped on the spot and is invalid.
	const disk = await watchDisk({
		key,
		dirs: [t.workDir, t.agentDir, t.sessionDir],
		capBytes: limits.trialDiskBytes,
		budget: sb.budget,
		intervalMs: limits.diskPollMs,
		minFreeBytes: sb.minFreeBytes ?? DEFAULT_MIN_FREE,
		freePaths: [t.box, t.trialDir],
		onOver: (why) => halt.abort(why),
	});
	// The run's stop reaches the running runner at once, as the deadline does.
	const onStop = () => halt.abort(sb.stop?.reason);
	sb.stop?.addEventListener("abort", onStop, { once: true });
	try {
		writeFileSync(join(t.agentDir, "auth.json"), dummyAuthJson(modelToken), { mode: 0o600 });
		writeFileSync(join(t.agentDir, "models.json"), proxyModelsJson());
		const [uid, gid] = sb.user.split(":");
		// A passwd entry for the trial's uid, so git, whoami and getpass resolve it on the read-only root.
		const passwd = join(t.box, "passwd");
		writeFileSync(passwd, (uid === "0" ? "" : "root:x:0:0:root:/root:/bin/bash\n") + `trial:x:${uid}:${gid}:trial:/home/trial:/bin/bash\n`);
		const name = `pi-evals-${labelOf(sb.runId)}-${labelOf(key)}`.slice(0, 180) + `-${Math.random().toString(36).slice(2, 8)}`;
		const c: TrialContainer = { name, image: sb.image, runId: sb.runId, user: sb.user, workDir: t.workDir, agentDir: t.agentDir, sessionDir: t.sessionDir, suiteDir: suite.dir, sockets: sb.sockets, homeIsWork: task.home === "work", piBin: spec.piBin, execToken, passwd, ...(suite.dispatch ? { dispatch: { maxConcurrent: suite.dispatch.maxConcurrent, maxLaunches: suite.dispatch.maxLaunches } } : {}) };
		const inside = (p: string) => containerPath(p, c);
		let stopped = true;
		// A dispatch main is driven over the container's stdin (RPC); its run's details are kept here.
		let rpc: RpcRun | undefined;
		const run = async (piArgv: string[], suffix: string) => {
			const one = `${name}${suffix}`;
			const cidfile = join(t.box, `runner${suffix}.cid`);
			const d = trialDockerArgs({ ...c, name: one, cidfile }, piArgv);
			daemonError = await sb.checkDaemon();
			if (daemonError || halt.signal.aborted || sb.stop?.aborted) return { exit: null, signal: null, timedOut: false };
			const verify = sb.user === "0:0" ? sb.checkDaemon : undefined;
			const launchEnv = { ...env, ...d.env };
			let ref = one;
			try {
				let args = d.args;
				if (verify) {
					const c = await createChecked(docker, args, verify, { env: launchEnv, signal: halt.signal, timeoutMs: Math.max(1, deadline - Date.now()) });
					if (c.id) ref = c.id;
					daemonError = c.refused;
					if (daemonError || halt.signal.aborted) return { exit: null, signal: null, timedOut: false };
					args = ["start", "-a", ...(suite.dispatch ? ["-i"] : []), ref];
				}
				current = { cidfile, name: one, ...(verify ? { id: ref } : {}) };
				const onTimeout = () => {
					void revokeAll();
					void dockerAsync(docker, ["rm", "-f", cidOf(cidfile) ?? ref], { env, timeoutMs: 30_000 });
				};
				const capped = { eventBytes: limits.eventBytes, stderrBytes: limits.stderrBytes, budget: sb.budget };
				if (suite.dispatch) {
					rpc = await runRpc({ bin: docker, args, cwd: t.workDir, env: launchEnv, trialDir: t.trialDir, timeoutMs: Math.max(0, deadline - Date.now()), prompt: task.prompt.trim(), followUp: suite.followUp, capped, halt: halt.signal, onKill: onTimeout, ...(sb.rpcExitMs !== undefined ? { exitMs: sb.rpcExitMs } : {}) });
					return { exit: rpc.exit, signal: rpc.signal, timedOut: rpc.timedOut };
				}
				return await runAgent(docker, args, t.workDir, launchEnv, t.trialDir, Math.max(0, deadline - Date.now()), suffix, onTimeout, { ...capped, halt: halt.signal });
			} finally {
				// The CLI ending says nothing about the container: until Docker confirms it gone it may still write.
				if (!(await confirmGone(cidOf(cidfile) ?? ref, docker, env, sb.confirmMs, verify))) stopped = false;
				current = undefined;
			}
		};
		const args = suite.dispatch ? dispatchArgs(suite, arm, t.sessionDir, { at: inside, expDispatch: IN.expDispatch }) : piArgs(suite, task, arm, t.sessionDir, undefined, inside);
		const recorded = trialDockerArgs(c, args).args;
		if (sb.user === "0:0") recorded[0] = "create"; // start -a uses the ID returned by this create
		writeFileSync(join(t.trialDir, "command.json"), `${JSON.stringify({ bin: docker, args: recorded, cwd: t.workDir, isolation: "container", pi: args, ...(suite.dispatch ? { mode: "rpc", herdr: "in-container" } : {}) }, null, 2)}\n`);
		// Each stage checks the run's stop before it starts: a stopped run starts no runner.
		let r = stopReason(sb.stop) ? { exit: null, signal: null, timedOut: false } : await run(args, "");
		let followedUp = rpc?.followedUp ?? false;
		// The session dir is listed only when a follow-up would run, and only with the runner confirmed gone. A dispatch
		// main got its follow-up over RPC, in the same container.
		const wantFollowUp = !suite.dispatch && stopped && !disk.over() && !stopReason(sb.stop) && Boolean(suite.followUp) && r.exit === 0 && !r.timedOut && deadline - Date.now() > 0;
		const first = wantFollowUp ? findSessionSafe(t.sessionDir) : undefined;
		if (wantFollowUp && first && suite.followUp) {
			const more = piArgs(suite, task, arm, t.sessionDir, { session: first, prompt: suite.followUp }, inside);
			r = await run(more, "-2");
			followedUp = true;
		}
		// No exec container may outlive the agent: revoke and confirm before the host reads the tree.
		const rv = await revokeAll();
		// The containers are gone: one last measure catches a trial that wrote past its cap between two polls. A runner
		// Docker did not confirm gone may still write: its mounts are left alone for the later cleanup.
		const fin = stopped ? await disk.finish() : (await disk.stop(), { over: undefined as string | undefined, growth: disk.growth() });
		const refused = daemonError ?? stopReason(sb.stop);
		const error = !stopped
			? (daemonError ?? "runner not confirmed stopped by Docker; the work tree was not read or graded")
			: refused
				? refused
				: fin.over
				? fin.over
				: rv && !rv.confirmed
				? `exec containers not confirmed gone: ${rv.leftovers.join(", ") || "docker ps failed"}`
				: undefined;
		// The dispatch entry's teardown report; every process of the trial ended with its container.
		let dispatch: DispatchRaw | undefined;
		if (suite.dispatch) {
			const rep = rpc ? dispatchReport(rpc.stderrTail) : undefined;
			const entryError = rep && !rep.ok ? `herdr ${rep.step ?? "start"}: ${rep.error ?? "failed"}` : undefined;
			// Measured only from the entry's report; without one the teardown is unknown, not clean. Nothing is alive
			// once Docker confirmed the container gone; otherwise that is unknown too.
			const leftover = rep?.ok && typeof rep.leftover === "number" && Number.isInteger(rep.leftover) && rep.leftover >= 0 ? rep.leftover : null;
			// A container force-removed (deadline, run stop, disk cap) never ran the entry's cleanup: its leftover is
			// unknown, which is no reason to drop a timeout. A main that ended on its own must have a report.
			// Whatever made the runner kill the main forced the removal (onKill removes the container), the exit grace too.
			// Once the RPC driver has a result, it alone says whether it killed the main: a stop that lands later (while
			// Docker confirms the container gone) found the main already ended on its own. Without a run, a halt before it
			// started is the only cause.
			const forcedBy = rpc ? rpc.forcedStop : halt.signal.aborted ? "abort" : undefined;
			const forced = forcedBy !== undefined;
			const unmeasured = rpc && !forced && !entryError && leftover === null ? (rep ? "the dispatch entry's teardown report has no leftover count" : "no teardown report from the dispatch entry") : undefined;
			dispatch = { waitedMs: rpc?.waitedMs ?? 0, probes: rpc?.probes ?? 0, workspaceClosed: rep?.workspaceClosed === true, leftover, aliveAfter: stopped ? 0 : null, teardown: forced ? "forced" : "entry", ...(forcedBy ? { forcedBy } : {}), ...(entryError ?? rpc?.error ? { error: entryError ?? rpc?.error } : {}), ...(unmeasured ? { unmeasured } : {}) };
		}
		return { r, followedUp, diskOver: fin.over, dispatch, sandbox: { modelRequests: sb.proxy.requests(key), execRuns: sb.broker.runs(key), stopped, ...(error ? { error } : {}), ...(fin.over ? { disk: { growth: fin.growth } } : {}) } };
	} finally {
		sb.stop?.removeEventListener("abort", onStop);
		await disk.stop();
		await revokeAll();
	}
}

export async function runTrial(spec: TrialSpec): Promise<TrialRecord> {
	const { suite, task, arm, n, runDir, fixture } = spec;
	const trialDir = trialDirOf(runDir, task.id, arm, n);
	// An earlier attempt (a leak rerun) is kept beside it, not overwritten.
	if (existsSync(trialDir)) renameSync(trialDir, `${trialDir}.prev-${Date.now()}`);
	mkdirSync(trialDir, { recursive: true });
	const box = mkdtempSync(join(spec.tmpRoot ?? tmpdir(), `pi-evals-trial-${basename(runDir)}-${task.id}-${arm}-${n}-`));
	const workDir = join(box, "work");
	cloneTree(fixture, workDir);
	const fixtureHead = git(fixture, "rev-parse", "HEAD");
	const agentDir = join(trialDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	if (suite.dispatch) {
		// A sandboxed trial's children read the agent dir inside the container: its paths are the container's.
		const inside = spec.sandbox ? { at: (p: string) => containerPath(p, { workDir, agentDir, sessionDir: join(trialDir, "session"), suiteDir: suite.dir }), expDispatch: IN.expDispatch, home: IN.home } : {};
		for (const [name, content] of Object.entries(dispatchAgentFiles(suite, arm, inside))) {
			mkdirSync(join(agentDir, name, ".."), { recursive: true });
			writeFileSync(join(agentDir, name), content);
		}
	} else writeFileSync(join(agentDir, "settings.json"), "{}\n");
	if (!spec.sandbox && spec.authFile && existsSync(spec.authFile)) symlinkSync(spec.authFile, join(agentDir, "auth.json"));
	const sessionDir = join(trialDir, "session");
	mkdirSync(sessionDir, { recursive: true });
	const startedAt = new Date();
	const timeoutMs = (task.timeout_min ?? 60) * 60_000;
	let r: { exit: number | null; signal: string | null; timedOut: boolean };
	let followedUp = false;
	let dispatchRaw: DispatchRaw | undefined;
	let sandboxRaw: TrialOutcomeRaw["sandbox"];
	if (spec.sandbox) {
		const s = await runSandboxed(spec, { box, workDir, agentDir, sessionDir, trialDir, timeoutMs, startedAt });
		r = s.r;
		followedUp = s.followedUp;
		sandboxRaw = s.sandbox;
		dispatchRaw = s.dispatch;
		// Over the disk watcher's limits: the raw agent and session data go, and only their sizes are kept.
		// diskOver is set only with the runner confirmed gone: the owner's access comes back first (a trial can
		// chmod 000 its dirs), then the delete; a delete that still fails is this trial's cleanup error.
		if (s.diskOver && sandboxRaw.disk && sandboxRaw.stopped) {
			for (const d of [sessionDir, agentDir]) reclaimTree(d);
			sandboxRaw.disk.sessionBytes = (await measureTree(sessionDir, 1_000_000)).bytes;
			sandboxRaw.disk.agentBytes = (await measureTree(agentDir, 1_000_000)).bytes;
			for (const d of [sessionDir, agentDir]) {
				try {
					rmSync(d, { recursive: true, force: true });
					mkdirSync(d);
				} catch (error) {
					sandboxRaw.cleanupError ??= `${basename(d)}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
				}
			}
		}
	} else if (suite.dispatch) {
		const lab = spec.herdr;
		if (!lab) throw new Error("a dispatch suite needs the run's Herdr lab");
		const ws = createWorkspace(lab, workDir, `${task.id}-${arm}-${n}`);
		const env = cleanEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", EXP_DISPATCH_MAX_CONCURRENT: String(suite.dispatch.maxConcurrent), EXP_DISPATCH_MAX_LAUNCHES: String(suite.dispatch.maxLaunches), ...herdrEnv(lab, ws) });
		const args = dispatchArgs(suite, arm, sessionDir);
		writeFileSync(join(trialDir, "command.json"), `${JSON.stringify({ bin: spec.piBin ?? "pi", args, cwd: workDir, mode: "rpc", herdr: { session: lab.session, ...ws } }, null, 2)}\n`);
		const rr = await runRpc({ bin: spec.piBin ?? "pi", args, cwd: workDir, env, trialDir, timeoutMs, prompt: task.prompt.trim(), followUp: suite.followUp });
		// Children run in Herdr panes, outside the main's process group: close the workspace, then sweep whatever
		// still carries this trial's agent dir (a child's tool process in its own session survives the pane).
		const workspaceClosed = closeWorkspace(lab, ws.workspaceId);
		const mine = { env: { key: "PI_CODING_AGENT_DIR", value: agentDir }, cwd: workDir };
		const leftover = await sweepProcesses(mine);
		r = { exit: rr.exit, signal: rr.signal, timedOut: rr.timedOut };
		followedUp = rr.followedUp;
		dispatchRaw = { waitedMs: rr.waitedMs, probes: rr.probes, workspaceClosed, leftover, aliveAfter: trialProcesses(mine).length, ...(rr.error ? { error: rr.error } : {}) };
	} else {
		const env = cleanEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", ...(task.home === "work" ? { HOME: workDir } : {}) });
		const args = piArgs(suite, task, arm, sessionDir);
		writeFileSync(join(trialDir, "command.json"), `${JSON.stringify({ bin: spec.piBin ?? "pi", args, cwd: workDir, home: task.home === "work" ? workDir : undefined }, null, 2)}\n`);
		r = await runAgent(spec.piBin ?? "pi", args, workDir, env, trialDir, timeoutMs);
		// One identical follow-up turn in every arm, so a close-guard notice left at settle can be read and acted on.
		const first = findSession(sessionDir);
		if (suite.followUp && first && r.exit === 0 && !r.timedOut) {
			const more = piArgs(suite, task, arm, sessionDir, { session: first, prompt: suite.followUp });
			r = await runAgent(spec.piBin ?? "pi", more, workDir, env, trialDir, Math.max(60_000, timeoutMs - (Date.now() - startedAt.getTime())), "-2");
			followedUp = true;
		}
	}
	const endedAt = new Date();
	let dirty = false;
	const gradeIn = join(box, "grade-in");
	if (spec.sandbox) {
		// The runner is gone, so its session and agent dirs hold still: the owner gets its access back (a trial can
		// chmod 000 its mounts), and nothing in them may point the host elsewhere.
		if (sandboxRaw?.stopped) {
			try {
				for (const d of [sessionDir, agentDir, workDir]) reclaimTree(d);
				keepPlainFiles(sessionDir);
				keepPlainFiles(agentDir);
			} catch (error) {
				sandboxRaw.error ??= `trial dirs unreadable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
			}
		}
		// The tree is read only when the runner and every exec container are confirmed gone and nothing else is wrong.
		if (sandboxRaw && !sandboxRaw.error && stopReason(spec.sandbox.stop)) sandboxRaw.error = stopReason(spec.sandbox.stop);
		if (sandboxRaw?.stopped && !sandboxRaw.error) {
			restoreGitMeta(workDir, fixture);
			const refusal = await spec.sandbox.checkDaemon();
			const d = refusal ? { error: refusal } : await diffInContainer({ checkDaemon: spec.sandbox.checkDaemon, image: spec.sandbox.image, user: spec.sandbox.user, workDir, outDir: join(box, "diff-out"), fixtureHead, docker: spec.sandbox.docker, env: spec.sandbox.env, maxPatchBytes: spec.sandbox.limits?.patchBytes, budget: spec.sandbox.budget, confirmMs: spec.sandbox.confirmMs, signal: spec.sandbox.stop });
			if ("error" in d) { sandboxRaw.error = d.error; if (d.leftover) sandboxRaw.stopped = false; }
			else {
				dirty = d.dirty;
				copyFileSync(d.patch, join(trialDir, "diff.patch"));
				mkdirSync(gradeIn);
				copyFileSync(d.patch, join(gradeIn, PATCH_NAME));
			}
		}
	} else {
		// The agent could write .git: the fixture's config and hooks go back before the host runs any git in the tree.
		restoreGitMeta(workDir, fixture);
		dirty = git(workDir, "status", "--porcelain", "--ignore-submodules=all").length > 0 || git(workDir, "rev-parse", "HEAD") !== fixtureHead;
		git(workDir, "add", "-A");
		writeFileSync(join(trialDir, "diff.patch"), gitRaw(workDir, ["diff", "--cached", "--binary", fixtureHead]));
	}
	const tail = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").slice(-20_000) : "");
	const suffix = followedUp && !suite.dispatch ? "-2" : "";
	// RPC mode exits 0 after a provider refusal, so a dispatch trial also reads the refusal from the sessions.
	const mainSession = suite.dispatch ? findSessionSafe(sessionDir) : undefined;
	const quota = suite.dispatch
		? (mainSession ? quotaInSession(tryReadSession(mainSession).entries) : false) || childSessions(trialDir).some((f) => quotaInSession(tryReadSession(f).entries)) || (r.exit !== 0 && QUOTA.test(tail(join(trialDir, "stderr.txt"))))
		: r.exit !== 0 && QUOTA.test(tail(join(trialDir, `stderr${suffix}.txt`)) + tail(join(trialDir, `events${suffix}.jsonl`)));
	const raw: TrialOutcomeRaw = { exit: r.exit, signal: r.signal, timedOut: r.timedOut, wallMs: endedAt.getTime() - startedAt.getTime(), startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), dirty, quota, followedUp, ...(dispatchRaw ? { dispatch: dispatchRaw } : {}), ...(sandboxRaw ? { sandbox: sandboxRaw } : {}) };
	if (task.kind !== "should_not" && spec.sandbox) {
		// The check grades the patch alone, in a fresh network-less container of the task's image.
		const exec = task.exec as NonNullable<Task["exec"]>;
		if (sandboxRaw && !sandboxRaw.error && stopReason(spec.sandbox.stop)) sandboxRaw.error = stopReason(spec.sandbox.stop);
		if (sandboxRaw && !sandboxRaw.error) {
			const c = await runGrader({ bindArtifacts: spec.sandbox.user === "0:0" ? spec.sandbox.checkDaemon : undefined, image: exec.image, platform: exec.platform, workdir: exec.workdir, checkDir: join(task.dir, "check"), script: exec.check as string, patchDir: gradeIn, artifactDir: join(trialDir, "artifacts"), log: join(trialDir, "check.log"), timeoutS: task.check_timeout_s ?? 300, docker: spec.sandbox.docker, env: spec.sandbox.env, storageSize: spec.sandbox.storageSize, signal: spec.sandbox.stop, limits: spec.sandbox.limits, budget: spec.sandbox.budget, confirmMs: spec.sandbox.confirmMs });
			raw.checkExit = c.exit;
			raw.checkMs = c.ms;
			if (c.refused) sandboxRaw.error = `grader refused: ${c.refused}`;
			else if (c.leftover) sandboxRaw.error = `grader container not confirmed gone: ${c.leftover}`;
			if (c.artifacts?.refused || c.logTruncated) sandboxRaw.limits = { ...(c.logTruncated ? { logTruncated: true } : {}), ...(c.artifacts?.refused ? { artifacts: c.artifacts.refused } : {}) };
		}
		if (sandboxRaw && !sandboxRaw.error && spec.sandbox.budget?.exhausted) sandboxRaw.error = "run disk budget exhausted";
		// The run may have stopped while the check or its artifacts ran: such a trial is not published as valid.
		if (sandboxRaw && !sandboxRaw.error && stopReason(spec.sandbox.stop)) sandboxRaw.error = stopReason(spec.sandbox.stop);
	} else if (task.kind !== "should_not") {
		const env = cleanEnv(task.home === "work" ? { HOME: workDir } : {});
		const c = runCheck(task, workDir, env, trialDir);
		raw.checkExit = c.exit;
		raw.checkMs = c.ms;
		if (task.screenshot) raw.screenshot = runScreenshot(task, workDir, env, join(trialDir, "artifacts"), join(trialDir, "screenshot.log"));
	}
	writeFileSync(join(trialDir, "outcome.json"), `${JSON.stringify(raw, null, 2)}\n`);
	writeFileSync(join(trialDir, "timing.json"), `${JSON.stringify({ startedAt: raw.startedAt, endedAt: raw.endedAt, wallMs: raw.wallMs, checkMs: raw.checkMs }, null, 2)}\n`);
	const record = gradeTrial({ suite, task, arm, n, trialDir, workDir });
	// A runner Docker did not confirm gone may still use its mounts: its box and agent dir (with the dummy auth.json)
	// are left for the later cleanup.
	if (!spec.sandbox || sandboxRaw?.stopped) {
		try {
			rmSync(box, { recursive: true, force: true });
		} catch {}
		try {
			rmSync(join(agentDir, "auth.json"), { force: true });
		} catch {}
	}
	return record;
}
