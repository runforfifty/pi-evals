/**
 * Where a host service of the trial sandbox listens: a unix socket that is mounted into the trial containers (Linux),
 * or a random loopback TCP port that a per-run relay container exposes as a socket in a volume (macOS, where Docker
 * VMs cannot connect to a host unix socket).
 */
import { existsSync, rmSync } from "node:fs";
import type { Server } from "node:net";

export type Endpoint = { kind: "unix"; path: string } | { kind: "tcp"; host: "127.0.0.1"; port: number };

/** The transport the host runs: unix sockets on Linux, loopback TCP plus a relay on macOS. */
export type Transport = "unix" | "tcp";

export const defaultTransport = (platform: NodeJS.Platform = process.platform): Transport => (platform === "linux" ? "unix" : "tcp");

/** Listen on a unix socket at `path` (mode 0600 by umask of the owner) or on 127.0.0.1 at a random port. */
export function listen(server: Server, where: { kind: "unix"; path: string } | { kind: "tcp" }): Promise<Endpoint> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		const done = () => {
			server.off("error", reject);
			const a = server.address();
			if (where.kind === "unix") resolve({ kind: "unix", path: where.path });
			else if (a && typeof a === "object") resolve({ kind: "tcp", host: "127.0.0.1", port: a.port });
			else reject(new Error("listen: no address"));
		};
		if (where.kind === "unix") {
			if (existsSync(where.path)) rmSync(where.path, { force: true });
			server.listen(where.path, done);
		} else server.listen(0, "127.0.0.1", done);
	});
}

export const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
