import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dockerAsync } from "./container.ts";
import { readDaemon } from "./daemon.ts";

/** Latch a stop if the verified backend behind a pinned endpoint changes. */
export async function guardDaemon(docker: string, env: NodeJS.ProcessEnv) {
	const { userns, daemon } = await readDaemon(docker, env);
	const stop = new AbortController();
	const checkDaemon = async (): Promise<string | undefined> => {
		if (userns === "none") return;
		if (!stop.signal.aborted) {
			try {
				const current = await readDaemon(docker, env);
				if (JSON.stringify(current.daemon) !== JSON.stringify(daemon)) stop.abort("Docker daemon identity changed; refusing container 0:0");
			} catch { stop.abort("cannot verify Docker daemon identity; refusing container 0:0"); }
		}
		return stop.signal.reason;
	};
	return { userns, daemon, checkDaemon, signal: stop.signal };
}

/** Bind-mounted trial files must belong to the caller, regardless of their UID inside the container. */
export async function detectSandboxIdentity(docker: string, image: string, runDir: string, env: NodeJS.ProcessEnv) {
	const verified = await guardDaemon(docker, env);
	const { userns, checkDaemon } = verified;
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid === undefined || gid === undefined || uid === 0) throw new Error("the trial sandbox requires a non-root host user with a known uid and gid");
	if (userns === "none") return { ...verified, user: `${uid}:${gid}` };

	// A rootful userns-remap daemon usually maps zero to a subordinate uid, NOT to its caller.
	// A private directory tests the actual bind mount without changing permissions or touching trial data.
	const dir = mkdtempSync(join(runDir, ".owner-"));
	try {
		const refusal = await checkDaemon();
		if (refusal) throw new Error(refusal);
		const r = await dockerAsync(docker, ["run", "--rm", "--network", "none", "--log-driver", "none", "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--pids-limit", "16", "--memory", "64m", "-v", `${dir}:/probe`, "--entrypoint", "touch", image, "/probe/owner"], { env });
		const owner = lstatSync(join(dir, "owner"), { throwIfNoEntry: false });
		if (r.status !== 0 || !owner?.isFile() || owner.uid !== uid) {
			throw new Error(`Docker ${userns}: cannot verify that container 0:0 writes as host uid ${uid} (${r.stderr.trim() || (owner ? `file uid ${owner.uid}` : "no probe file")})`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return { ...verified, user: "0:0" };
}
