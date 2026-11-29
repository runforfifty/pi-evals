import { isAbsolute, join } from "node:path";
import { dockerAsync } from "./container.ts";

/** Resolve Docker's current context before opening the sandbox. Every subsequent CLI gets this same env. */
export async function pinDockerEnv(docker: string, env: NodeJS.ProcessEnv): Promise<Readonly<NodeJS.ProcessEnv>> {
	const pinned = { ...env };
	let host = env.DOCKER_HOST;
	if (env.DOCKER_CONTEXT || !host) {
		const c = await dockerAsync(docker, ["context", "inspect", "--format", "{{json .}}", ...(env.DOCKER_CONTEXT ? ["--", env.DOCKER_CONTEXT] : [])], { env });
		if (c.status !== 0) throw new Error(`cannot resolve Docker context: ${c.stderr.trim()}`);
		const context = JSON.parse(c.stdout);
		const endpoint = context?.Endpoints?.docker;
		host = endpoint?.Host;
		// A named TLS context keeps certificates outside DOCKER_CERT_PATH. Never silently downgrade its connection.
		if (context?.TLSMaterial?.docker?.length) {
			if (!isAbsolute(context.Storage?.TLSPath ?? "")) throw new Error("cannot pin TLS material for Docker context");
			pinned.DOCKER_CERT_PATH = join(context.Storage.TLSPath, "docker");
			pinned.DOCKER_TLS = "1";
			if (endpoint.SkipTLSVerify) delete pinned.DOCKER_TLS_VERIFY;
			else pinned.DOCKER_TLS_VERIFY = "1";
		} else if (endpoint?.SkipTLSVerify) throw new Error("cannot pin Docker context with unverified TLS and no TLS material");
	}
	if (typeof host !== "string" || !/^(?:unix:\/\/\/|(?:tcp|ssh|npipe):\/\/.+)/.test(host) || /\s/.test(host)) throw new Error("cannot pin Docker endpoint: expected an absolute Docker host");
	delete pinned.DOCKER_CONTEXT;
	return Object.freeze({ ...pinned, DOCKER_HOST: host });
}

export type UserNamespace = "rootless" | "remap" | "none";
export interface DaemonIdentity { id: string; securityOptions: string[] }

export async function readDaemon(docker: string, env: NodeJS.ProcessEnv): Promise<{ daemon: DaemonIdentity; userns: UserNamespace }> {
	const info = await dockerAsync(docker, ["info", "--format", '{{printf "[%s,%s]" (json .ID) (json .SecurityOptions)}}'], { env });
	const invalid = () => new Error("cannot read Docker SecurityOptions or daemon ID");
	if (info.status !== 0) throw invalid();
	let data: unknown;
	try { data = JSON.parse(info.stdout); } catch { throw invalid(); }
	if (!Array.isArray(data) || data.length !== 2) throw invalid();
	const [id, options] = data;
	if (typeof id !== "string" || !id.trim() || !Array.isArray(options)) throw invalid();
	const names = new Set<string>();
	const securityOptions: string[] = [];
	for (const opt of options) {
		if (typeof opt !== "string") throw invalid();
		const [primary, ...attrs] = opt.split(",");
		const name = /^name=([\w.-]+)$/.exec(primary!)?.[1];
		if (!name || names.has(name)) throw invalid();
		names.add(name);
		const keys = new Set(["name"]);
		for (const attr of attrs) {
			const key = /^([\w.-]+)=[^,\s].*$/.exec(attr)?.[1];
			if (!key || keys.has(key)) throw invalid();
			keys.add(key);
		}
		securityOptions.push(opt);
	}
	if (names.has("rootless") && names.has("userns")) throw invalid();
	return { daemon: { id, securityOptions: securityOptions.sort() }, userns: names.has("rootless") ? "rootless" : names.has("userns") ? "remap" : "none" };
}
