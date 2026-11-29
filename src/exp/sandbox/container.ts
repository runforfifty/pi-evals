/**
 * The per-trial runner container and the runner image. A trial's pi runs in a container with no network, no host
 * home, no docker.sock and an env pi-evals writes; it sees only its work tree, its agent and session dirs, the
 * suite's vendor/ and arms/ (read-only), and the two sandbox sockets. On macOS a per-run relay container puts those
 * sockets in a named volume, since a Docker VM cannot connect to a host unix socket.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Bumped when the runner image's files or Dockerfile change. */
export const RUNNER_REV = 1;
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
} as const;
/** The loopback port the container's entry forwards to the model socket. */
export const MODEL_PORT = 18080;

/** The runner image's build context: next to this module in a checkout, under src/ from dist/. */
export function runnerContext(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const near = join(here, "runner");
	return existsSync(join(near, "Dockerfile")) ? near : resolve(here, "..", "..", "..", "src", "exp", "sandbox", "runner");
}

export function imageId(tag: string, docker = "docker"): string | undefined {
	const r = spawnSync(docker, ["image", "inspect", "-f", "{{.Id}}", tag], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

/** `docker build` the runner image for a pi version; returns its tag. */
export function buildRunnerImage(options: { piVersion: string; tag?: string; docker?: string; nodeImage?: string }): string {
	const tag = options.tag ?? runnerImageTag(options.piVersion);
	const args = ["build", "-t", tag, "--build-arg", `PI_VERSION=${options.piVersion}`, "--build-arg", `RUNNER_REV=${RUNNER_REV}`];
	if (options.nodeImage) args.push("--build-arg", `NODE_IMAGE=${options.nodeImage}`);
	const r = spawnSync(options.docker ?? "docker", [...args, runnerContext()], { stdio: ["ignore", "inherit", "inherit"] });
	if (r.status !== 0) throw new Error(`docker build ${tag} failed (exit ${r.status})`);
	return tag;
}

export interface TrialContainer {
	name: string;
	image: string;
	runId: string;
	/** `uid:gid` the container runs as: the host user's, so the files it writes stay the user's. */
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
	memory?: string;
}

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

/** The env of the trial container: written here, nothing taken from the host. */
export function trialEnv(c: TrialContainer): Record<string, string> {
	return {
		HOME: c.homeIsWork ? IN.work : IN.home,
		PI_OFFLINE: "1",
		PI_CODING_AGENT_DIR: IN.agent,
		EXP_MODEL_SOCK: `${IN.sockets}/model.sock`,
		EXP_MODEL_PORT: String(MODEL_PORT),
		EXP_EXEC_SOCK: `${IN.sockets}/exec.sock`,
	};
}

/** `docker run` for one pi invocation in the trial container; `env` holds the values passed by name. */
export function trialDockerArgs(c: TrialContainer, piArgv: string[]): { args: string[]; env: Record<string, string> } {
	const [uid, gid] = c.user.split(":");
	const args = [
		"run", "--rm", "--init", "--name", c.name,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-run=${c.runId}`, "--label", `pi-evals-pid=${process.pid}`,
		"--network", "none",
		"--user", c.user,
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--pids-limit", "4096", "--memory", c.memory ?? "6g",
		"--read-only",
		"--tmpfs", "/tmp:rw,exec,size=2g",
		"--tmpfs", `${IN.home}:rw,exec,size=512m,uid=${uid},gid=${gid},mode=0700`,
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
	args.push(c.image, "node", IN.entry, c.piBin ? IN.pi : "pi", ...piArgv);
	return { args, env };
}

/** The trial agent dir's models.json: openai-codex through the container's forwarder to the model proxy. */
export const proxyModelsJson = () => `${JSON.stringify({ providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${MODEL_PORT}/backend-api` } } }, null, 2)}\n`;

export const removeContainer = (name: string, docker = "docker", env?: NodeJS.ProcessEnv) => spawnSync(docker, ["rm", "-f", name], { env, stdio: "ignore", timeout: 60_000 });

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Remove a container and confirm with Docker that it no longer exists. A CLI that exited (or was killed) says nothing
 * about the container; until Docker answers "no such container", the runner may still write the work tree. False when
 * that answer does not come within `waitMs` (Docker down, the container stuck).
 */
export function confirmGone(name: string, docker = "docker", env?: NodeJS.ProcessEnv, waitMs = 60_000): boolean {
	const deadline = Date.now() + waitMs;
	for (;;) {
		removeContainer(name, docker, env);
		const r = spawnSync(docker, ["inspect", "-f", "{{.State.Status}}", name], { env, encoding: "utf8", timeout: 30_000 });
		if (r.status !== 0 && /no such (container|object)/i.test(r.stderr ?? "")) return true;
		if (Date.now() >= deadline) return false;
		sleepSync(Math.min(500, Math.max(0, deadline - Date.now())));
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
};

/** Remove containers and socket volumes a crashed pi-evals left behind (their pid label names a dead process). */
export function sweepStale(docker = "docker", env?: NodeJS.ProcessEnv): { containers: number; volumes: number } {
	const list = (args: string[]) => (spawnSync(docker, args, { env, encoding: "utf8", timeout: 60_000 }).stdout ?? "").split("\n").filter(Boolean);
	let containers = 0;
	let volumes = 0;
	for (const line of list(["ps", "-a", "--filter", "label=pi-evals-pid", "--format", '{{.ID}} {{.Label "pi-evals-pid"}}'])) {
		const [id, pid] = line.split(" ");
		if (Number(pid) && !alive(Number(pid))) {
			removeContainer(id, docker, env);
			containers++;
		}
	}
	for (const line of list(["volume", "ls", "--filter", "label=pi-evals-sock=1", "--format", "{{.Name}} {{.Labels}}"])) {
		const [name, labels = ""] = line.split(" ");
		const pid = Number(/pi-evals-pid=(\d+)/.exec(labels)?.[1]);
		if (pid && !alive(pid)) {
			spawnSync(docker, ["volume", "rm", "-f", name], { env, stdio: "ignore", timeout: 60_000 });
			volumes++;
		}
	}
	return { containers, volumes };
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
	const pid = `pi-evals-pid=${process.pid}`;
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
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", "256m",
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
