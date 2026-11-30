/**
 * The per-trial runner container and the runner image. A trial's pi runs in a container with no network, no host
 * home, no docker.sock and an env pi-evals writes; it sees only its work tree, its agent and session dirs, the
 * suite's vendor/ and arms/ (read-only), and the two sandbox sockets. On macOS a per-run relay container puts those
 * sockets in a named volume, since a Docker VM cannot connect to a host unix socket.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Bumped when the runner image's files or Dockerfile change. */
export const RUNNER_REV = 2;
export const runnerImageTag = (piVersion: string) => `pi-evals-runner:${piVersion}-r${RUNNER_REV}`;

/** Paths inside the trial container. */
export const IN = {
	work: "/work",
	agent: "/exp/agent",
	session: "/exp/session",
	suite: "/exp/suite",
	sockets: "/run/exp",
	home: "/home/trial",
	pi: "/opt/pi-evals/bin/pi",
	entry: "/opt/pi-evals/entry.mjs",
	/** The dispatch entry: a headless Herdr in the container, then pi in its workspace. */
	dispatch: "/opt/pi-evals/dispatch.mjs",
	/** The experiment extension of a dispatch trial, read-only in the image. */
	expDispatch: "/opt/pi-evals/exp-dispatch.ts",
} as const;
/** The runner image's PATH (node's base image); a mounted --pi goes in front of it so children find it too. */
const IMAGE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** The loopback port the container's entry forwards to the model socket. */
export const MODEL_PORT = 18080;

/** The runner image's build context: next to this module in a checkout, under src/ from dist/. */
export function runnerContext(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const near = join(here, "runner");
	return existsSync(join(near, "Dockerfile")) ? near : resolve(here, "..", "..", "..", "src", "exp", "sandbox", "runner");
}

export function imageId(tag: string, docker = "docker", env?: NodeJS.ProcessEnv): string | undefined {
	const r = spawnSync(docker, ["image", "inspect", "-f", "{{.Id}}", tag], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

/**
 * `docker build` the runner image for a pi version; returns its tag. The build context is the runner dir plus
 * exp-dispatch.ts, labelled with its hash so a run can tell an image built from another pi-evals.
 */
export function buildRunnerImage(options: { piVersion: string; tag?: string; docker?: string; nodeImage?: string }): string {
	const tag = options.tag ?? runnerImageTag(options.piVersion);
	const ext = join(runnerContext(), "..", "..", "dispatch-ext", "exp-dispatch.ts");
	const sha = createHash("sha256").update(readFileSync(ext)).digest("hex");
	const args = ["build", "-t", tag, "--build-arg", `PI_VERSION=${options.piVersion}`, "--build-arg", `RUNNER_REV=${RUNNER_REV}`, "--build-arg", `EXP_DISPATCH_SHA256=${sha}`];
	if (options.nodeImage) args.push("--build-arg", `NODE_IMAGE=${options.nodeImage}`);
	const context = mkdtempSync(join(tmpdir(), "pi-evals-runner-"));
	try {
		cpSync(runnerContext(), context, { recursive: true });
		copyFileSync(ext, join(context, "exp-dispatch.ts"));
		const r = spawnSync(options.docker ?? "docker", [...args, context], { stdio: ["ignore", "inherit", "inherit"] });
		if (r.status !== 0) throw new Error(`docker build ${tag} failed (exit ${r.status})`);
	} finally {
		rmSync(context, { recursive: true, force: true });
	}
	return tag;
}

export interface TrialContainer {
	name: string;
	image: string;
	runId: string;
	/** Container `uid:gid` that writes as the host user on the trial's bind mounts. */
	user: string;
	workDir: string;
	agentDir: string;
	sessionDir: string;
	suiteDir: string;
	/** Where the model and exec sockets are: a host dir (Linux) or the relay's named volume (macOS). */
	sockets: { kind: "dir"; path: string } | { kind: "volume"; name: string };
	/** HOME is the work tree (tasks with home "work"). */
	homeIsWork?: boolean;
	/** A host executable mounted as the container's pi (the probe); default the image's pi. */
	piBin?: string;
	/** Passed by name only, so it is in neither the args nor command.json. */
	execToken?: string;
	/** A host file mounted as /etc/passwd, naming the trial's uid. */
	passwd?: string;
	/** A host path (not yet existing) Docker writes the container id to, so it is stopped by id. */
	cidfile?: string;
	memory?: string;
	/** A dispatch trial: the main runs under the dispatch entry with stdin open, its children in the container's Herdr. */
	dispatch?: { maxConcurrent: number; maxLaunches: number };
}

/** A dispatch trial's memory: 3 GiB for each pi that can run at once (the main and its children). */
export const dispatchMemory = (maxConcurrent: number) => `${3 * (1 + maxConcurrent)}g`;

/** The suite paths a trial may load, and where they appear in the container. */
export const suiteMounts = (suiteDir: string) => ["vendor", "arms"].filter((d) => existsSync(join(suiteDir, d)));

/** A host path's container form: under the work tree, session dir, agent dir, or the suite's vendor/ or arms/. */
export function containerPath(host: string, c: Pick<TrialContainer, "workDir" | "agentDir" | "sessionDir" | "suiteDir">): string {
	const within = (root: string, to: string) => {
		const rel = relative(root, host);
		return rel === "" ? to : !rel.startsWith("..") && !rel.startsWith(sep) ? `${to}/${rel.split(sep).join("/")}` : undefined;
	};
	const hit =
		within(c.sessionDir, IN.session) ??
		within(c.agentDir, IN.agent) ??
		within(c.workDir, IN.work) ??
		suiteMounts(c.suiteDir).map((d) => within(join(c.suiteDir, d), `${IN.suite}/${d}`)).find(Boolean);
	if (!hit) throw new Error(`${host} is not visible in the trial container: arm and suite resources must live under the suite's vendor/ or arms/`);
	return hit;
}

/**
 * What isolates a trial container: no network, no Docker log of its output (it reaches pi-evals over attach), the
 * verified uid:gid, no capabilities, bounded processes and memory, a read-only root with tmpfs /tmp and HOME. The
 * dispatch self-check runs under the same flags.
 */
export function isolationArgs(o: { user: string; memory: string }): string[] {
	const [uid, gid] = o.user.split(":");
	return [
		"--network", "none",
		"--log-driver", "none",
		"--user", o.user,
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--pids-limit", "4096", "--memory", o.memory,
		"--read-only",
		"--tmpfs", "/tmp:rw,exec,size=2g",
		"--tmpfs", `${IN.home}:rw,exec,size=512m,uid=${uid},gid=${gid},mode=0700`,
	];
}

/** The env of the trial container: written here, nothing taken from the host. */
export function trialEnv(c: Pick<TrialContainer, "homeIsWork" | "dispatch" | "piBin">): Record<string, string> {
	return {
		HOME: c.homeIsWork ? IN.work : IN.home,
		PI_OFFLINE: "1",
		PI_CODING_AGENT_DIR: IN.agent,
		EXP_MODEL_SOCK: `${IN.sockets}/model.sock`,
		EXP_MODEL_PORT: String(MODEL_PORT),
		EXP_EXEC_SOCK: `${IN.sockets}/exec.sock`,
		...(c.dispatch ? { EXP_DISPATCH_MAX_CONCURRENT: String(c.dispatch.maxConcurrent), EXP_DISPATCH_MAX_LAUNCHES: String(c.dispatch.maxLaunches), ...(c.piBin ? { PATH: `${IN.pi.slice(0, IN.pi.lastIndexOf("/"))}:${IMAGE_PATH}` } : {}) } : {}),
	};
}

/** `docker run` for one pi invocation in the trial container; `env` holds the values passed by name. */
export function trialDockerArgs(c: TrialContainer, piArgv: string[]): { args: string[]; env: Record<string, string> } {
	const args = [
		"run", "--rm", "--init", ...(c.dispatch ? ["-i"] : []), "--name", c.name,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-run=${c.runId}`, "--label", `pi-evals-owner=${ownerId()}`,
		...(c.cidfile ? ["--cidfile", c.cidfile] : []),
		...isolationArgs({ user: c.user, memory: c.memory ?? (c.dispatch ? dispatchMemory(c.dispatch.maxConcurrent) : "6g") }),
		"-v", `${c.workDir}:${IN.work}`,
		"-v", `${c.agentDir}:${IN.agent}`,
		"-v", `${c.sessionDir}:${IN.session}`,
		...suiteMounts(c.suiteDir).flatMap((d) => ["-v", `${join(c.suiteDir, d)}:${IN.suite}/${d}:ro`]),
		"-v", `${c.sockets.kind === "dir" ? c.sockets.path : c.sockets.name}:${IN.sockets}:ro`,
		...(c.piBin ? ["-v", `${resolve(c.piBin)}:${IN.pi}:ro`] : []),
		...(c.passwd ? ["-v", `${c.passwd}:/etc/passwd:ro`] : []),
		"-w", IN.work,
	];
	for (const [k, v] of Object.entries(trialEnv(c))) args.push("-e", `${k}=${v}`);
	const env: Record<string, string> = {};
	if (c.execToken) {
		args.push("-e", "EXP_EXEC_TOKEN");
		env.EXP_EXEC_TOKEN = c.execToken;
	}
	args.push(c.image, "node", IN.entry, ...(c.dispatch ? ["node", IN.dispatch] : []), c.piBin ? IN.pi : "pi", ...piArgv);
	return { args, env };
}

/** The trial agent dir's models.json: openai-codex through the container's forwarder to the model proxy. */
export const proxyModelsJson = () => `${JSON.stringify({ providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${MODEL_PORT}/backend-api` } } }, null, 2)}\n`;

export const removeContainer = (name: string, docker = "docker", env?: NodeJS.ProcessEnv) => spawnSync(docker, ["rm", "-f", name], { env, stdio: "ignore", timeout: 60_000 });

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface DockerResult {
	status: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

/** The Docker CLI without blocking the event loop: other trials' timers and the broker keep running meanwhile. */
export function dockerAsync(docker: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<DockerResult> {
	return new Promise((resolve) => {
		if (opts.signal?.aborted) {
			resolve({ status: null, stdout: "", stderr: "aborted", timedOut: false });
			return;
		}
		let child;
		try {
			child = spawn(docker, args, { env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
		} catch (error) {
			resolve({ status: null, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false });
			return;
		}
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const cap = (s: string, d: Buffer) => (s.length < 1 << 20 ? s + d.toString("utf8") : s);
		child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d)));
		child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d)));
		let killed = false;
		// A call pi-evals ends (timeout, abort) is killed, its pipes destroyed, and settled on the process's exit: a
		// helper the CLI left holding its pipes must not hold the caller. Otherwise it settles on close, with all output.
		const end = () => {
			if (killed) return;
			killed = true;
			child.kill("SIGKILL");
			child.stdout.destroy();
			child.stderr.destroy();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			end();
		}, opts.timeoutMs ?? 60_000);
		// An aborted call's result still arrives, and the caller drops it.
		opts.signal?.addEventListener("abort", end, { once: true });
		const settle = (status: number | null) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", end);
			resolve({ status, stdout, stderr, timedOut });
		};
		child.on("error", (error) => {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", end);
			resolve({ status: null, stdout, stderr: stderr || error.message, timedOut });
		});
		child.on("exit", (status) => {
			if (killed) settle(status);
		});
		child.on("close", (status) => settle(status));
	});
}

export type CheckDaemon = () => Promise<string | undefined>;

/** A userns create does not execute image code. Check the daemon again before attaching by the returned ID. */
export async function createChecked(docker: string, args: string[], check: CheckDaemon, opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number }) {
	const r = await dockerAsync(docker, ["create", ...args.slice(1)], opts);
	const id = r.stdout.trim();
	const why = await check();
	if (r.status !== 0 || !/^[a-zA-Z0-9]+$/.test(id)) return { refused: why ?? `docker create failed: ${r.stderr.trim() || "no container ID"}` };
	return { id, refused: why };
}

const NO_SUCH = /no such (container|object)/i;

/**
 * Remove a container by id or name and confirm with Docker that it no longer exists. A CLI that exited (or was killed)
 * says nothing about the container: until Docker answers "no such container", it may still run. False when that
 * answer does not come within `waitMs` (Docker down, the container stuck).
 */
export async function confirmGone(ref: string, docker = "docker", env?: NodeJS.ProcessEnv, waitMs = 60_000, verifyGone?: CheckDaemon): Promise<boolean> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const left = Math.max(1000, deadline - Date.now());
		await dockerAsync(docker, ["rm", "-f", ref], { env, timeoutMs: Math.min(30_000, left) });
		const r = await dockerAsync(docker, ["inspect", "-f", "{{.State.Status}}", ref], { env, timeoutMs: Math.min(30_000, left) });
		if (r.status !== 0 && NO_SUCH.test(r.stderr)) return !(await verifyGone?.());
		if (Date.now() >= deadline) return false;
		await sleep(Math.min(500, Math.max(0, deadline - Date.now())));
	}
}

/**
 * Whether this Docker enforces `--storage-opt size=` (overlay2 on xfs with pquota). Accepting the option is not
 * enough: OrbStack takes it and lets a container write past it. The probe writes 64 MiB twice: in a control container
 * without a size, which must succeed, and under a 32 MiB size, which must fail with the quota error itself (ENOSPC or
 * EDQUOT). Anything else (a full disk, another write error, the option refused) counts as not enforced, and exec and
 * grading layers are polled instead.
 */
export async function detectStorageOpt(docker: string, image: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
	const probe = 'dd if=/dev/zero of=/tmp/.pi-evals-size-probe bs=1M count=64 2>&1; echo "rc=$?"';
	const write = (sized: boolean) =>
		dockerAsync(docker, ["run", "--rm", "--network", "none", "--log-driver", "none", ...(sized ? ["--storage-opt", "size=32M"] : []), "--entrypoint", "sh", image, "-c", probe], { env, timeoutMs: 120_000 });
	const control = await write(false);
	if (control.status !== 0 || !/^rc=0$/m.test(control.stdout)) return false;
	const sized = await write(true);
	return sized.status === 0 && /^rc=[1-9]\d*$/m.test(sized.stdout) && QUOTA_ERROR.test(sized.stdout);
}

const QUOTA_ERROR = /No space left on device|Disk quota exceeded/;

/**
 * Free bytes on Docker's storage, from `df -Pk /` in a tiny network-less container: its root is an overlay on the data
 * root, which on macOS is the Docker VM's disk. Undefined when it cannot be read.
 */
export async function dockerFreeBytes(docker: string, image: string, env?: NodeJS.ProcessEnv): Promise<number | undefined> {
	const r = await dockerAsync(docker, ["run", "--rm", "--network", "none", "--log-driver", "none", "--memory", "64m", "--pids-limit", "16", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "sh", image, "-c", "df -Pk /"], { env, timeoutMs: 60_000 });
	if (r.status !== 0) return undefined;
	const row = r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/)).find((f) => f.length >= 6 && f[f.length - 1] === "/");
	const kb = row ? Number(row[3]) : Number.NaN;
	return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : undefined;
}

/** The id Docker wrote to a cidfile, or undefined before the container was created. */
export function cidOf(cidfile: string): string | undefined {
	try {
		const id = readFileSync(cidfile, "utf8").trim();
		return /^[0-9a-zA-Z_.-]+$/.test(id) ? id : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A process's start time as ps prints it (whitespace folded), or undefined when it is not running. With the pid it
 * identifies a pi-evals process: a reused pid has another start time.
 */
export function startStamp(pid: number): string | undefined {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" }, timeout: 10_000 });
	const v = (r.stdout ?? "").trim().replace(/\s+/g, "_");
	return r.status === 0 && v ? v : undefined;
}

let self: string | undefined;
/** This process's owner label: pid@start-time. Containers and volumes carry it; the stale sweep checks both parts. */
export const ownerId = () => (self ??= `${process.pid}@${startStamp(process.pid) ?? "unknown"}`);

export function ownerAlive(owner: string): boolean {
	const at = owner.indexOf("@");
	if (at <= 0) return false;
	const stamp = startStamp(Number(owner.slice(0, at)));
	return stamp !== undefined && stamp === owner.slice(at + 1);
}

const legacyAlive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/**
 * Remove containers and socket volumes a crashed pi-evals left behind: their owner label names a process that is gone
 * (or a pid now reused by another process). Each removal is checked; what Docker still has is returned as leftovers.
 */
export function sweepStale(docker = "docker", env?: NodeJS.ProcessEnv): { containers: number; volumes: number; leftovers: string[] } {
	const run = (args: string[]) => spawnSync(docker, args, { env, encoding: "utf8", timeout: 60_000 });
	const list = (args: string[]) => (run(args).stdout ?? "").split("\n").filter(Boolean);
	let containers = 0;
	let volumes = 0;
	const leftovers: string[] = [];
	const removeChecked = (id: string) => {
		run(["rm", "-f", id]);
		const r = run(["inspect", "-f", "{{.State.Status}}", id]);
		if (r.status !== 0 && NO_SUCH.test(r.stderr ?? "")) containers++;
		else leftovers.push(id);
	};
	for (const line of list(["ps", "-a", "--filter", "label=pi-evals-owner", "--format", '{{.ID}} {{.Label "pi-evals-owner"}}'])) {
		const [id, owner = ""] = line.split(" ");
		if (id && !ownerAlive(owner)) removeChecked(id);
	}
	// Containers of pi-evals before the owner label (pid only).
	for (const line of list(["ps", "-a", "--filter", "label=pi-evals-pid", "--format", '{{.ID}} {{.Label "pi-evals-pid"}}'])) {
		const [id, pid] = line.split(" ");
		if (id && Number(pid) && !legacyAlive(Number(pid))) removeChecked(id);
	}
	for (const line of list(["volume", "ls", "--filter", "label=pi-evals-sock=1", "--format", "{{.Name}} {{.Labels}}"])) {
		const [name, labels = ""] = line.split(" ");
		if (!name) continue;
		const owner = /pi-evals-owner=([^,]+)/.exec(labels)?.[1];
		const pid = Number(/pi-evals-pid=(\d+)/.exec(labels)?.[1]);
		const stale = owner ? !ownerAlive(owner) : pid ? !legacyAlive(pid) : false;
		if (!stale) continue;
		run(["volume", "rm", "-f", name]);
		// Removed only when the query itself succeeded and no longer lists it.
		const q = run(["volume", "ls", "-q", "--filter", `name=^${name}$`]);
		if (q.status !== 0) leftovers.push(`volume ${name} (query failed)`);
		else if ((q.stdout ?? "").split("\n").includes(name)) leftovers.push(`volume ${name}`);
		else volumes++;
	}
	return { containers, volumes, leftovers };
}

export interface Relay {
	volume: string;
	container: string;
	stop(): void;
}

/** macOS: a relay container serving model.sock and exec.sock in a fresh named volume, each forwarded to a loopback port. */
export async function startRelay(options: { runId: string; image: string; modelPort: number; execPort: number; docker?: string; env?: NodeJS.ProcessEnv }): Promise<Relay> {
	const docker = options.docker ?? "docker";
	const id = options.runId.replace(/[^A-Za-z0-9_.-]/g, "_");
	const volume = `pi-evals-sock-${id}`;
	const container = `pi-evals-relay-${id}`;
	const run = (args: string[]) => spawnSync(docker, args, { env: options.env, encoding: "utf8", timeout: 120_000 });
	const pid = `pi-evals-owner=${ownerId()}`;
	const v = run(["volume", "create", "--label", "pi-evals-sock=1", "--label", pid, volume]);
	if (v.status !== 0) throw new Error(`docker volume create ${volume}: ${v.stderr}`);
	const stop = () => {
		removeContainer(container, docker, options.env);
		run(["volume", "rm", "-f", volume]);
	};
	const host = "host.docker.internal";
	const r = run([
		"run", "-d", "--rm", "--name", container, "--label", "pi-evals-relay=1", "--label", pid,
		...(process.platform === "linux" ? ["--add-host", `${host}:host-gateway`] : []),
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "256m", "--pids-limit", "64",
		// Readiness is read from its log, so the relay keeps one, rotated and bounded.
		"--log-driver", "json-file", "--log-opt", "max-size=1m", "--log-opt", "max-file=1",
		"-v", `${volume}:${IN.sockets}`,
		options.image, "node", "/opt/pi-evals/relay.mjs",
		`${IN.sockets}/model.sock=${host}:${options.modelPort}`, `${IN.sockets}/exec.sock=${host}:${options.execPort}`,
	]);
	if (r.status !== 0) {
		stop();
		throw new Error(`relay container failed to start: ${r.stderr}`);
	}
	for (let i = 0; i < 100; i++) {
		if (/relay ready/.test(run(["logs", container]).stdout ?? "")) return { volume, container, stop };
		await new Promise((res) => setTimeout(res, 150));
	}
	stop();
	throw new Error("relay container did not become ready in 15 s");
}
