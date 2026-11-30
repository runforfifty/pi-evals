/**
 * A run: every chosen task × arm × k trials, interleaved per task (A1 B1 A2 B2 …) so a run stopped early stays paired,
 * at most `parallel` at once. A leaking trial is rerun once. The first quota refusal stops new trials.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { stateDir } from "../paths.ts";
import { buildFixture } from "./fixture.ts";
import { type HerdrLab, startHerdrLab, stopHerdrLab } from "./herdr-lab.ts";
import { summarize } from "./summary.ts";
import { loadSuite, type Suite, type Task } from "./task.ts";
import { DEFAULT_LIMITS, DEFAULT_MIN_FREE, DEFAULT_RUN_BUDGET, DiskBudget } from "./sandbox/budget.ts";
import { hostFreeBytes, watchDockerStorage } from "./sandbox/disk-watch.ts";
import { detectStorageOpt, imageId, type Relay, runnerImageTag, startRelay, sweepStale } from "./sandbox/container.ts";
import { type ExecBroker, startExecBroker } from "./sandbox/exec-broker.ts";
import { pinDockerEnv, type UserNamespace, type DaemonIdentity } from "./sandbox/daemon.ts";
import { dispatchSelfCheck } from "./sandbox/dispatch-check.ts";
import { detectSandboxIdentity } from "./sandbox/identity.ts";
import { defaultTransport, type Transport } from "./sandbox/listen.ts";
import { type ModelProxy, piCredentials, type RealCredential, startModelProxy } from "./sandbox/model-proxy.ts";
import { cleanEnv, gradeTrial, labEnv, runTrial, type TrialRecord, type TrialSandbox, trialDirOf } from "./trial.ts";

/** Bumped when what a sandboxed trial can reach changes; recorded in run.json. */
export const ISOLATION_REV = 8;
/** Lines each of proxy.jsonl and exec.jsonl keeps. */
const LOG_LINES = 20_000;

export const experimentsDir = (env: NodeJS.ProcessEnv = process.env) => join(stateDir(env), "experiments");
export const fixturesDir = (env: NodeJS.ProcessEnv = process.env) => join(stateDir(env), "fixtures");

export interface RunOptions {
	suiteDir: string;
	arms: string[];
	k: number;
	tasks?: string[];
	parallel?: number;
	runId?: string;
	piBin?: string;
	/** The herdr binary a dispatch suite's lab server runs (default `herdr` on PATH). */
	herdrBin?: string;
	/** Rerun the chosen tasks in an existing run, with this reason: their earlier trials are superseded, not deleted. */
	rerun?: string;
	/** Run each trial's pi on the host as the user (the pre-sandbox mode): macOS only, recorded in run.json. */
	unsafeHost?: boolean;
	/** The auth.json the model proxy (sandboxed) or the trial agent dir (unsafe host) uses; default pi's. */
	authFile?: string;
	/** Sandboxed runs: the runner image (default pi-evals-runner for the host pi's version). */
	runnerImage?: string;
	docker?: string;
	/** Sandboxed runs: unix sockets (Linux default) or loopback TCP plus a relay container (macOS default). */
	transport?: Transport;
	/** Tests: the model proxy's upstream instead of chatgpt.com. */
	proxyUpstream?: string;
	/** Sandboxed runs: host disk all trials together may fill through logs, patches and artifacts (default 4 GiB). */
	runDiskBytes?: number;
	onProgress?: (event: Record<string, unknown>) => void;
}

export interface RunMeta {
	id: string;
	suite: string;
	suiteSha?: string;
	arms: Record<string, { extensions: string[]; skills: string[]; appendSystemPrompt: string[] }>;
	extensions: string[];
	model: string;
	thinking: string;
	followUp?: string;
	/** Dispatch suites: the main's child caps and the pi-herdr-agents it loads. */
	dispatch?: { herdrAgents: string; maxConcurrent: number; maxLaunches: number; herdr?: string };
	pi?: string;
	k: number;
	tasks: string[];
	host: string;
	parallel: number;
	startedAt: string;
	endedAt?: string;
	stopped?: string;
	/** Tasks rerun in this run after a task fix; the superseded trials stay in results.jsonl and as `<n>.prev-*` dirs. */
	reruns?: { tasks: string[]; reason: string; at: string; suiteSha?: string; userns?: UserNamespace; daemon?: DaemonIdentity }[];
	/** How trials were isolated: in a runner container (sandbox) or on the host as the user (unsafe-host). */
	/** layer: how exec and grading containers' writable layers are bounded (a storage-opt size, or polled). */
	/** dispatch: the in-container Herdr the startup self-check found, and what its child pane saw. */
	isolation?: { mode: "container"; rev: number; image: string; imageId: string; transport: Transport; userns?: UserNamespace; daemon?: DaemonIdentity; layer?: "storage-opt" | "polled"; dispatch?: { herdr: string; selfCheck: "passed"; child: { interfaces: string[]; egress: string } } } | { mode: "unsafe-host" };
}

/** Why --unsafe-host is refused here, or undefined: it runs trials as the user on the host, so only on the Mac. */
export const unsafeHostRefusal = (platform: NodeJS.Platform = process.platform) => (platform === "darwin" ? undefined : `--unsafe-host runs trials on the host as you and is allowed only on macOS (this is ${platform})`);

/**
 * Why a suite cannot run sandboxed, or undefined. A dispatch suite is not refused here: its run opens only after the
 * runner image passes the Herdr self-check (`dispatchSelfCheck`).
 */
export function sandboxRefusal(suite: Suite, tasks: Task[]): string | undefined {
	const local = tasks.filter((t) => t.kind !== "should_not" && !(t.exec?.image && t.exec.check)).map((t) => t.id);
	if (local.length) return `tasks ${local.join(", ")} have no exec image and exec.check (a check graded in a container), so their check would run the agent's tree on the host: run them with --unsafe-host (macOS only)`;
	const shots = tasks.filter((t) => t.screenshot).map((t) => t.id);
	if (shots.length) return `tasks ${shots.join(", ")} take a screenshot, which is not graded in a container yet: run them with --unsafe-host (macOS only)`;
	return undefined;
}

/** Run every cleanup step, even after one throws; then throw the first error. */
export async function settleAll(steps: (() => unknown)[]): Promise<void> {
	let first: unknown;
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			first ??= error;
		}
	}
	if (first !== undefined) throw first;
}

export interface Sandbox {
	trial: TrialSandbox;
	isolation: NonNullable<RunMeta["isolation"]>;
	pi?: string;
	close(): Promise<void>;
}

export async function openSandbox(options: RunOptions, suite: Suite, id: string, runDir: string): Promise<Sandbox> {
	const docker = options.docker ?? "docker";
	const dockerEnv = cleanEnv();
	for (const key of ["DOCKER_TLS", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
		if (process.env[key] !== undefined) dockerEnv[key] = process.env[key];
	}
	const env = await pinDockerEnv(docker, dockerEnv);
	const hostPi = safe(() => execFileSync("pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
	const image = options.runnerImage ?? (hostPi ? runnerImageTag(hostPi) : undefined);
	if (!image) throw new Error("no runner image: pass --runner-image, or install pi so its version names one");
	const imgId = imageId(image, docker, env);
	if (!imgId) throw new Error(`runner image ${image} is missing: build it with \`pi-evals exp image build${options.runnerImage ? ` --tag ${image}` : ""}\``);
	// The tag is resolved once: identity, the self-check and every container of the run use this ID, so a tag rebuilt or
	// moved meanwhile never puts an unchecked image under a trial. The tag is kept for display only.
	const ref = imgId;
	const { userns, user, daemon, checkDaemon, signal } = await detectSandboxIdentity(docker, ref, runDir, env);
	const pi = safe(() => execFileSync(docker, ["image", "inspect", "-f", '{{index .Config.Labels "pi-evals.pi-version"}}', ref], { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim());
	// A dispatch suite runs only in an image whose Herdr starts headless and gives a child pane no network.
	let dispatch: NonNullable<Extract<RunMeta["isolation"], { mode: "container" }>["dispatch"]> | undefined;
	if (suite.dispatch) {
		try {
			const ok = await dispatchSelfCheck({ docker, image: ref, display: image, user, env, runId: id, dispatch: suite.dispatch, checkDaemon });
			dispatch = { herdr: ok.herdr, selfCheck: "passed", child: { interfaces: ok.child.interfaces, egress: ok.child.egress } };
			options.onProgress?.({ dispatchSelfCheck: dispatch });
		} catch (error) {
			throw new Error(`${suite.dir} is a dispatch suite, and ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	// What a crashed pi-evals left: each removal is checked, and anything Docker kept is reported.
	const swept = sweepStale(docker, env);
	if (swept.containers || swept.volumes || swept.leftovers.length) options.onProgress?.({ sweep: swept });
	if (swept.leftovers.length) options.onProgress?.({ monitorOutcome: { status: "warning", message: `stale sandbox resources Docker did not remove: ${swept.leftovers.join(", ")}` } });
	const creds = await piCredentials(options.authFile ?? join(homedir(), ".pi", "agent", "auth.json"));
	// Fail before any trial when the proxy could never authorize one.
	await creds();
	const credentials: () => Promise<RealCredential> = creds;
	const transport = options.transport ?? defaultTransport();
	// A hard writable-layer size where the storage driver takes one (overlay2 on xfs with pquota); else it is polled.
	const storageSize = (await detectStorageOpt(docker, ref, env)) ? String(DEFAULT_LIMITS.layerBytes) : undefined;
	// Docker's own storage (the VM disk on macOS) is shared by every container. Below the floor, or unreadable, it is
	// the run's stop signal: the run does not start, or every running runner, exec command, diff and grader is stopped
	// and no further trial starts. Best effort: it is seen within one interval, and Docker takes its time to stop.
	const storage = await watchDockerStorage({ docker, image: ref, floorBytes: DEFAULT_MIN_FREE, env });
	const stop = AbortSignal.any([storage.signal, signal]);
	const refused = storage.reason();
	if (refused) {
		await storage.stop();
		throw new Error(`${refused}: free Docker storage (docker system df, docker image prune) and retry`);
	}
	// A trial can make the proxy and broker refuse it over and over: each log keeps its first lines only.
	const log = (file: string) => {
		let lines = 0;
		return (e: Record<string, unknown>) => {
			if (++lines > LOG_LINES) return;
			appendFileSync(join(runDir, file), `${JSON.stringify(lines === LOG_LINES ? { at: e.at, capped: `${LOG_LINES} lines; later events not logged` } : e)}\n`);
		};
	};
	// Socket paths stay short (sun_path is 104 bytes on macOS).
	const sockDir = transport === "unix" ? mkdtempSync("/tmp/pi-evals-") : undefined;
	let proxy: ModelProxy | undefined;
	let broker: ExecBroker | undefined;
	let relay: Relay | undefined;
	// The relay and its volume go whatever the proxy or broker do on close.
	const close = () => settleAll([() => storage.stop(), () => proxy?.close(), () => broker?.close(), () => relay?.stop(), () => sockDir && rmSync(sockDir, { recursive: true, force: true })]);
	try {
		proxy = await startModelProxy({ listen: sockDir ? { kind: "unix", path: join(sockDir, "model.sock") } : { kind: "tcp" }, credentials, upstream: options.proxyUpstream, onEvent: log("proxy.jsonl") });
		broker = await startExecBroker({ listen: sockDir ? { kind: "unix", path: join(sockDir, "exec.sock") } : { kind: "tcp" }, docker, env, onEvent: log("exec.jsonl"), storageSize, layerBytes: DEFAULT_LIMITS.layerBytes, layerPollMs: DEFAULT_LIMITS.layerPollMs, stop });
		let sockets: TrialSandbox["sockets"];
		if (sockDir) sockets = { kind: "dir", path: sockDir };
		else {
			const port = (e: { kind: string; port?: number }) => e.port as number;
			relay = await startRelay({ runId: id, image: ref, modelPort: port(proxy.endpoint), execPort: port(broker.endpoint), docker, env });
			sockets = { kind: "volume", name: relay.volume };
		}
		return {
			trial: { runId: id, image: ref, user, env, checkDaemon, proxy, broker, sockets, docker, budget: new DiskBudget(options.runDiskBytes ?? DEFAULT_RUN_BUDGET), storageSize, minFreeBytes: DEFAULT_MIN_FREE, stop },
			isolation: { mode: "container", rev: ISOLATION_REV, image, imageId: imgId, transport, userns, daemon, layer: storageSize ? "storage-opt" : "polled", ...(dispatch ? { dispatch } : {}) },
			...(pi ? { pi } : {}),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

const safe = (f: () => string) => {
	try {
		return f();
	} catch {
		return undefined;
	}
};

export function selectTasks(suite: Suite, ids?: string[]): Task[] {
	if (!ids?.length) return suite.tasks;
	const unknown = ids.filter((id) => !suite.tasks.some((t) => t.id === id));
	if (unknown.length) throw new Error(`unknown task ${unknown.join(", ")}; tasks: ${suite.tasks.map((t) => t.id).join(", ")}`);
	return suite.tasks.filter((t) => ids.includes(t.id));
}

export function readResults(runDir: string): TrialRecord[] {
	const file = join(runDir, "results.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
}

export function readRun(runDir: string): RunMeta {
	return JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunMeta;
}

export function writeSummary(runDir: string, meta: RunMeta) {
	const summary = summarize(readResults(runDir), Object.keys(meta.arms), { k: meta.k });
	writeFileSync(join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
	return summary;
}

export async function runExperiment(options: RunOptions): Promise<{ runDir: string; records: TrialRecord[]; stopped?: string }> {
	const suite = loadSuite(options.suiteDir);
	for (const arm of options.arms) if (!suite.arms.has(arm)) throw new Error(`unknown arm ${arm}; arms: ${[...suite.arms.keys()].join(", ")}`);
	const tasks = selectTasks(suite, options.tasks);
	if (options.unsafeHost) {
		const why = unsafeHostRefusal();
		if (why) throw new Error(why);
	} else {
		const why = sandboxRefusal(suite, tasks);
		if (why) throw new Error(why);
	}
	const id = options.runId ?? new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
	const runDir = join(experimentsDir(), id);
	mkdirSync(runDir, { recursive: true });
	const parallel = Math.max(1, options.parallel ?? 3);
	const sandbox = options.unsafeHost ? undefined : await openSandbox(options, suite, id, runDir);
	try {
		return await runWith(options, suite, tasks, id, runDir, parallel, sandbox);
	} finally {
		await sandbox?.close();
	}
}

async function runWith(options: RunOptions, suite: Suite, tasks: Task[], id: string, runDir: string, parallel: number, sandbox: Sandbox | undefined): Promise<{ runDir: string; records: TrialRecord[]; stopped?: string }> {
	const meta: RunMeta = {
		id,
		suite: suite.dir,
		suiteSha: safe(() => execFileSync("git", ["-C", suite.dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()),
		arms: Object.fromEntries(options.arms.map((a) => {
			const arm = suite.arms.get(a)!;
			return [a, { extensions: arm.extensions, skills: arm.skills, appendSystemPrompt: arm.appendSystemPrompt }];
		})),
		extensions: suite.extensions,
		model: suite.model,
		thinking: suite.thinking,
		...(suite.followUp ? { followUp: suite.followUp } : {}),
		// A sandboxed run's Herdr is the image's, as its self-check found it; the host's herdr is not run.
		...(suite.dispatch ? { dispatch: { ...suite.dispatch, herdr: sandbox ? (sandbox.isolation.mode === "container" ? sandbox.isolation.dispatch?.herdr : undefined) : safe(() => execFileSync(options.herdrBin ?? "herdr", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()) } } : {}),
		// A sandboxed run never executes --pi on the host: it is the container's pi.
		pi: sandbox ? (options.piBin ? `${options.piBin} (mounted)` : sandbox.pi) : safe(() => execFileSync(options.piBin ?? "pi", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()),
		k: options.k,
		tasks: tasks.map((t) => t.id),
		host: hostname(),
		parallel,
		startedAt: new Date().toISOString(),
		isolation: sandbox ? sandbox.isolation : { mode: "unsafe-host" },
	};
	let record = meta;
	if (options.rerun !== undefined) {
		if (!existsSync(join(runDir, "run.json"))) throw new Error(`no run ${id} to rerun tasks in`);
		const old = readRun(runDir);
		const same = old.model === meta.model && old.thinking === meta.thinking && old.k === meta.k && Object.keys(old.arms).join() === Object.keys(meta.arms).join();
		if (!same) throw new Error(`rerun must match run ${id}: model ${old.model}/${old.thinking}, arms ${Object.keys(old.arms).join(",")}, k ${old.k}; got k ${meta.k}`);
		// Runs from before the sandbox recorded no isolation: they ran on the host.
		const mode = (m: RunMeta) => m.isolation?.mode ?? "unsafe-host";
		if (mode(old) !== mode(meta)) throw new Error(`rerun must match run ${id}: it ran ${mode(old)}, this would run ${mode(meta)}`);
		record = { ...old, tasks: [...new Set([...old.tasks, ...meta.tasks])], reruns: [...(old.reruns ?? []), { tasks: meta.tasks, reason: options.rerun, at: meta.startedAt, ...(meta.isolation?.mode === "container" ? { userns: meta.isolation.userns, daemon: meta.isolation.daemon } : {}), ...(meta.suiteSha ? { suiteSha: meta.suiteSha } : {}) }] };
	}
	writeFileSync(join(runDir, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
	const progress = options.onProgress ?? (() => {});
	const fixtures = new Map<string, string>();
	for (const task of tasks) {
		progress({ fixture: task.id });
		fixtures.set(task.id, buildFixture(suite, task, fixturesDir(), { log: (line) => progress({ log: line }) }));
	}
	const jobs: { task: Task; arm: string; n: number }[] = [];
	for (const task of tasks) for (let n = 1; n <= options.k; n++) for (const arm of options.arms) jobs.push({ task, arm, n });
	const done = new Set(options.rerun === undefined ? readResults(runDir).filter((r) => r.valid).map((r) => `${r.task}\0${r.arm}\0${r.n}`) : []);
	const queue = jobs.filter((j) => !done.has(`${j.task.id}\0${j.arm}\0${j.n}`));
	const total = jobs.length;
	let finished = jobs.length - queue.length;
	let stopped: string | undefined;
	const records: TrialRecord[] = [];
	const authFile = options.authFile ?? join(homedir(), ".pi", "agent", "auth.json");
	// One Herdr server per run for a dispatch suite; each trial gets a workspace in it.
	let herdr: HerdrLab | undefined;
	// A sandboxed trial starts its own Herdr inside its container.
	if (suite.dispatch && queue.length && !sandbox) {
		herdr = await startHerdrLab({ id, serverEnv: labEnv(options.piBin), bin: options.herdrBin });
		progress({ herdr: { session: herdr.session, socket: herdr.socket, pid: herdr.pid } });
	}
	// Below the free-space floor where trials write, no further trial starts.
	const lowDisk = () => {
		if (!sandbox) return undefined;
		const signal = sandbox.trial.stop;
		if (signal?.aborted) return String(signal.reason);
		const floor = sandbox.trial.minFreeBytes ?? DEFAULT_MIN_FREE;
		for (const p of [runDir, tmpdir()]) {
			const free = hostFreeBytes(p);
			if (free < floor) return `host free space below the floor (${free} bytes free on ${p}, floor ${floor})`;
		}
		return undefined;
	};
	const one = async (job: (typeof jobs)[number]) => {
		const low = lowDisk();
		if (low) {
			stopped ??= low;
			return;
		}
		const spec = { suite, task: job.task, arm: job.arm, n: job.n, runDir, fixture: fixtures.get(job.task.id)!, piBin: options.piBin, authFile, herdr, ...(sandbox ? { sandbox: sandbox.trial } : {}) };
		let record = await runTrial(spec);
		if (!record.valid && record.leak && !stopped) {
			progress({ rerun: `${job.task.id}/${job.arm}/${job.n}`, reason: record.invalid });
			appendFileSync(join(runDir, "results.jsonl"), `${JSON.stringify(record)}\n`);
			record = await runTrial(spec);
		}
		if (record.quota) stopped = `quota refusal in ${job.task.id}/${job.arm}/${job.n}`;
		else if (sandbox?.trial.stop?.aborted) stopped = `${String(sandbox.trial.stop.reason)} (during ${job.task.id}/${job.arm}/${job.n})`;
		else if (record.invalid?.includes("host free space below the floor")) stopped = `host free space below the floor in ${job.task.id}/${job.arm}/${job.n}`;
		else if (record.invalid?.includes("run disk budget exhausted")) stopped = `run disk budget exhausted in ${job.task.id}/${job.arm}/${job.n}`;
		// pi that wrote no session did not start (a bad flag, a missing extension file): every later trial would fail too.
		else if (record.invalid === "no_session") stopped = `pi wrote no session in ${job.task.id}/${job.arm}/${job.n}; see its stderr.txt`;
		appendFileSync(join(runDir, "results.jsonl"), `${JSON.stringify(record)}\n`);
		records.push(record);
		finished++;
		progress({ progress: { done: finished, total }, trial: `${job.task.id}/${job.arm}/${job.n}`, outcome: record.outcome, valid: record.valid, cost: (record.totalEfficiency ?? record.efficiency).cost, minutes: Math.round(record.efficiency.wallMs / 6000) / 10, ...(record.children ? { children: record.children.length } : {}) });
	};
	const workers = Array.from({ length: Math.min(parallel, queue.length) }, async () => {
		while (queue.length && !stopped) await one(queue.shift()!);
	});
	try {
		await Promise.all(workers);
	} finally {
		if (herdr) progress({ herdrStopped: await stopHerdrLab(herdr) });
	}
	if (options.rerun === undefined) record.endedAt = new Date().toISOString();
	// A run stop seen after the last trial (or between trials) is the run's outcome too.
	if (!stopped && sandbox?.trial.stop?.aborted) stopped = String(sandbox.trial.stop.reason);
	if (stopped) record.stopped = stopped;
	writeFileSync(join(runDir, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
	writeSummary(runDir, record);
	if (stopped) progress({ monitorOutcome: { status: "blocked", message: stopped } });
	return { runDir, records, stopped };
}

/** Regrade every stored trial of a run (after a grader fix); rewrites results.jsonl and summary.json. */
export function regradeRun(runDir: string): TrialRecord[] {
	const meta = readRun(runDir);
	const suite = loadSuite(meta.suite);
	const records: TrialRecord[] = [];
	for (const task of selectTasks(suite, meta.tasks)) {
		for (const arm of Object.keys(meta.arms)) {
			for (let n = 1; n <= meta.k; n++) {
				const trialDir = trialDirOf(runDir, task.id, arm, n);
				if (existsSync(join(trialDir, "outcome.json"))) records.push(gradeTrial({ suite, task, arm, n, trialDir }));
			}
		}
	}
	writeFileSync(join(runDir, "results.jsonl"), records.map((r) => `${JSON.stringify(r)}\n`).join(""));
	writeSummary(runDir, meta);
	return records;
}
