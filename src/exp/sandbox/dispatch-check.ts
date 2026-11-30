/**
 * The startup self-check of a sandboxed dispatch run (docs/specs/2026-11-30-dispatch-in-container.md §4): one
 * container of the runner image, under the trial container's flags and env, starts Herdr, launches a child pane and
 * probes what that pane sees. Only an image that passes runs dispatch trials. Also the reader of the dispatch entry's
 * report line.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Suite } from "../task.ts";
import { type CheckDaemon, confirmGone, createChecked, dispatchMemory, dockerAsync, IN, isolationArgs, MODEL_PORT, ownerId, runnerContext, runnerImageTag, trialEnv } from "./container.ts";

/** Image labels the runner Dockerfile sets. */
export const HERDR_LABEL = "pi-evals.herdr-version";
export const EXP_DISPATCH_LABEL = "pi-evals.exp-dispatch-sha256";
/** The dispatch entry's last stderr line starts with this. */
export const DISPATCH_REPORT_PREFIX = "pi-evals-dispatch ";

/** What the self-check's child pane saw. */
export interface ChildProbe {
	uid: number;
	env: Record<string, string | null>;
	interfaces: string[];
	egress: string;
}

export interface SelfCheckReport {
	ok: boolean;
	step?: string;
	error?: string;
	log?: string;
	herdr?: string;
	panes?: number;
	child?: ChildProbe;
	expDispatchSha?: string | null;
}

/** The dispatch entry's report: how the in-container teardown went. */
export interface DispatchReport {
	ok: boolean;
	step?: string;
	error?: string;
	log?: string;
	workspaceClosed?: boolean;
	leftover?: number;
	panes?: number;
	serverStopped?: boolean;
}

/** exp-dispatch.ts as this package ships it: the source the image build copies. */
export const expDispatchSource = () => join(runnerContext(), "..", "..", "dispatch-ext", "exp-dispatch.ts");
export const expDispatchSha = () => createHash("sha256").update(readFileSync(expDispatchSource())).digest("hex");

/** The env a child pane must inherit from the trial container. */
const CHILD_ENV: Record<string, string> = { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: IN.agent, EXP_MODEL_PORT: String(MODEL_PORT), HOME: IN.home };

/** Why a self-check report does not show a working, network-less Herdr with a child pane; undefined when it does. */
export function selfCheckRefusal(r: SelfCheckReport | undefined, want: { herdr: string; uid: number; expDispatchSha: string }): string | undefined {
	if (!r) return "no report";
	if (!r.ok) return `(${r.step ?? "unknown step"}): ${r.error ?? "failed"}${r.log ? ` (log: ${r.log.trim().slice(-600)})` : ""}`;
	if (r.herdr !== want.herdr) return `it ran ${r.herdr ?? "no herdr"}, but the image label says ${want.herdr}`;
	const c = r.child;
	if (!c) return "no child pane reported";
	if (c.uid !== want.uid) return `the child pane ran as uid ${c.uid}, not ${want.uid}`;
	const wrong = Object.entries(CHILD_ENV).filter(([k, v]) => c.env?.[k] !== v).map(([k]) => k);
	if (wrong.length) return `the child pane does not have the trial env (${wrong.join(", ")})`;
	const ifs = Array.isArray(c.interfaces) ? c.interfaces : [];
	if (ifs.length !== 1 || ifs[0] !== "lo") return `the child pane's network interfaces are [${ifs.join(", ")}], not exactly [lo]: the network policy would not hold for children`;
	if (!/^blocked/.test(c.egress ?? "")) return `the child pane reached the network (${c.egress})`;
	if (r.expDispatchSha !== want.expDispatchSha) return "the image's exp-dispatch.ts differs from this pi-evals': rebuild it with `pi-evals exp image build`";
	return undefined;
}

/**
 * The self-check container: the trial container's isolation flags, env and entry chain (model forwarder, then the
 * dispatch entry), assembled by the same code; it has no host mount and works in /tmp.
 */
export function selfCheckDockerArgs(o: { name: string; image: string; user: string; runId: string; dispatch: { maxConcurrent: number; maxLaunches: number } }): string[] {
	return [
		"run", "--rm", "--init", "--name", o.name,
		"--label", "pi-evals-trial=1", "--label", `pi-evals-run=${o.runId}`, "--label", `pi-evals-owner=${ownerId()}`,
		...isolationArgs({ user: o.user, memory: dispatchMemory(o.dispatch.maxConcurrent) }),
		"-w", "/tmp",
		...Object.entries(trialEnv({ dispatch: o.dispatch })).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
		o.image, "node", IN.entry, "node", IN.dispatch, "--self-check",
	];
}

/** The last report line in a stream (the dispatch entry's stderr), or undefined. */
export function dispatchReport(text: string): DispatchReport | undefined {
	const lines = text.split("\n").filter((l) => l.startsWith(DISPATCH_REPORT_PREFIX));
	try {
		return lines.length ? (JSON.parse((lines.at(-1) as string).slice(DISPATCH_REPORT_PREFIX.length)) as DispatchReport) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * `exp check`'s dispatch line and whether it passes. A sandboxed run's Herdr is the runner image's: the image must carry
 * the Herdr label (an r2 image), and the host's herdr is never run. Only `--unsafe-host` needs a host herdr. Both need
 * the vendored pi-herdr-agents with its dependencies.
 */
export function dispatchPreflight(suite: Suite, o: { unsafeHost?: boolean; herdrBin?: string; image?: string; docker?: string; env?: NodeJS.ProcessEnv } = {}): { ok: boolean; line: string } {
	if (!suite.dispatch) return { ok: true, line: "" };
	const quiet = (bin: string, args: string[]) => {
		try {
			return execFileSync(bin, args, { encoding: "utf8", env: o.env, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim();
		} catch {
			return "";
		}
	};
	let herdr: string;
	let herdrOk: boolean;
	if (o.unsafeHost) {
		const v = quiet(o.herdrBin ?? "herdr", ["--version"]);
		herdrOk = Boolean(v);
		herdr = v ? `${v} (host)` : "herdr NOT FOUND";
	} else {
		const hostPi = o.image ? "" : quiet("pi", ["--version"]);
		const image = o.image ?? (hostPi ? runnerImageTag(hostPi) : undefined);
		if (!image) {
			herdrOk = false;
			herdr = "no runner image (pass --runner-image, or install pi so its version names one)";
		} else {
			const r = spawnSync(o.docker ?? "docker", ["image", "inspect", "-f", `{{index .Config.Labels "${HERDR_LABEL}"}}`, image], { encoding: "utf8", env: o.env, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
			const v = (r.stdout ?? "").trim();
			herdrOk = r.status === 0 && Boolean(v) && v !== "<no value>";
			herdr = r.status !== 0 ? `runner image ${image} NOT FOUND (pi-evals exp image build)` : herdrOk ? `herdr ${v} in ${image}` : `runner image ${image} has NO Herdr (no ${HERDR_LABEL} label): rebuild it with pi-evals exp image build`;
		}
	}
	const root = suite.dispatch.herdrAgents;
	const pkg = join(root, "package.json");
	let version: string | undefined;
	try {
		version = existsSync(pkg) ? (JSON.parse(readFileSync(pkg, "utf8")) as { version?: string }).version : undefined;
	} catch {}
	const deps = existsSync(join(root, "node_modules", "@nubl", "maestro"));
	return { ok: herdrOk && deps, line: `dispatch: ${herdr} · pi-herdr-agents ${version ?? "?"}${deps ? "" : " WITHOUT node_modules"} · max ${suite.dispatch.maxConcurrent} at once, ${suite.dispatch.maxLaunches} launches` };
}

const label = async (docker: string, image: string, key: string, env?: NodeJS.ProcessEnv) => {
	const r = await dockerAsync(docker, ["image", "inspect", "-f", `{{index .Config.Labels "${key}"}}`, image], { env, timeoutMs: 60_000 });
	const v = r.stdout.trim();
	return r.status === 0 && v && v !== "<no value>" ? v : undefined;
};

/**
 * Run the self-check; resolves with the in-container Herdr version and the child pane's probe, or throws with the
 * reason. For `0:0` the container is created, the daemon checked again, and only then started.
 */
export async function dispatchSelfCheck(o: { docker?: string; image: string; display?: string; user: string; dispatch: { maxConcurrent: number; maxLaunches: number }; env?: NodeJS.ProcessEnv; runId: string; checkDaemon: CheckDaemon; timeoutMs?: number; confirmMs?: number }): Promise<{ herdr: string; child: ChildProbe }> {
	const docker = o.docker ?? "docker";
	const shown = o.display && o.display !== o.image ? `${o.display} (${o.image})` : o.image;
	const failed = (why: string) => new Error(`the runner image ${shown} failed the Herdr self-check${why.startsWith("(") ? " " : ": "}${why}`);
	const version = await label(docker, o.image, HERDR_LABEL, o.env);
	if (!version) throw new Error(`the runner image ${shown} has no Herdr (no ${HERDR_LABEL} label): build a current one with \`pi-evals exp image build\``);
	const name = `pi-evals-selfcheck-${o.runId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(-40)}-${Math.random().toString(36).slice(2, 8)}`;
	let args = selfCheckDockerArgs({ name, image: o.image, user: o.user, runId: o.runId, dispatch: o.dispatch });
	const opts = { env: o.env, timeoutMs: o.timeoutMs ?? 120_000 };
	let ref = name;
	const verify = o.user === "0:0" ? o.checkDaemon : undefined;
	let r: { status: number | null; stdout: string; stderr: string; timedOut: boolean };
	try {
		const refused = await o.checkDaemon();
		if (refused) throw failed(refused);
		if (verify) {
			const c = await createChecked(docker, args, verify, opts);
			if (c.id) ref = c.id;
			if (c.refused) throw failed(c.refused);
			args = ["start", "-a", ref];
		}
		r = await dockerAsync(docker, args, opts);
	} finally {
		if (!(await confirmGone(ref, docker, o.env, o.confirmMs, verify))) throw failed(`its container ${ref} was not confirmed gone`);
	}
	const last = r.stdout.trim().split("\n").at(-1) ?? "";
	let report: SelfCheckReport | undefined;
	try {
		report = last ? (JSON.parse(last) as SelfCheckReport) : undefined;
	} catch {}
	if (!report) throw failed(`no report (exit ${r.status}${r.timedOut ? ", timed out" : ""})${r.stderr.trim() ? `: ${r.stderr.trim().slice(-400)}` : ""}`);
	if (report.ok && r.status !== 0) throw failed(`its container exited ${r.status} after reporting ok`);
	const why = selfCheckRefusal(report, { herdr: `herdr ${version}`, uid: Number(o.user.split(":")[0]), expDispatchSha: expDispatchSha() });
	if (why) throw failed(why);
	return { herdr: report.herdr as string, child: report.child as ChildProbe };
}
