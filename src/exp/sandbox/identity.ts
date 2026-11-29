import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dockerAsync } from "./container.ts";

export type UserNamespace = "rootless" | "remap" | "none";

/** Bind-mounted trial files must belong to the caller, regardless of their UID inside the container. */
export async function detectSandboxIdentity(docker: string, image: string, runDir: string, env: NodeJS.ProcessEnv) {
	const info = await dockerAsync(docker, ["info", "--format", "{{json .SecurityOptions}}"], { env });
	if (info.status !== 0) throw new Error(`cannot read Docker SecurityOptions: ${info.stderr.trim() || "docker info failed"}`);
	let opts: unknown;
	try { opts = JSON.parse(info.stdout); } catch { /* handled below */ }
	if (!Array.isArray(opts) || !opts.every((s: unknown) => typeof s === "string" && s.length > 0)) {
		throw new Error("cannot read Docker SecurityOptions: expected an array of option strings");
	}
	const names = new Set((opts as string[]).flatMap(s => s.split(",")));
	const userns: UserNamespace = names.has("name=rootless") ? "rootless" : names.has("name=userns") ? "remap" : "none";
	const uid = process.getuid?.();
	const gid = process.getgid?.();
	if (uid === undefined || gid === undefined || uid === 0) throw new Error("the trial sandbox requires a non-root host user with a known uid and gid");
	if (userns === "none") return { userns, user: `${uid}:${gid}` };

	// A rootful userns-remap daemon usually maps zero to a subordinate uid, NOT to its caller.
	// A private directory tests the actual bind mount without changing permissions or touching trial data.
	const dir = mkdtempSync(join(runDir, ".owner-"));
	try {
		const r = await dockerAsync(docker, ["run", "--rm", "--network", "none", "--log-driver", "none", "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--pids-limit", "16", "--memory", "64m", "-v", `${dir}:/probe`, "--entrypoint", "touch", image, "/probe/owner"], { env });
		const owner = lstatSync(join(dir, "owner"), { throwIfNoEntry: false });
		if (r.status !== 0 || !owner?.isFile() || owner.uid !== uid) {
			throw new Error(`Docker ${userns}: cannot verify that container 0:0 writes as host uid ${uid} (${r.stderr.trim() || (owner ? `file uid ${owner.uid}` : "no probe file")})`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	return { userns, user: "0:0" };
}
