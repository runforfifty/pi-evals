#!/usr/bin/env node
// macOS relay: Docker VMs cannot connect to a host unix socket, so this container (on the default network) listens
// on unix sockets in a named volume and forwards each to the host's loopback port. Args: <socket>=<host>:<port>...
import { chmodSync, existsSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";

const pairs = process.argv.slice(2).map((a) => {
	const [path, target] = a.split("=");
	const i = target.lastIndexOf(":");
	return { path, host: target.slice(0, i), port: Number(target.slice(i + 1)) };
});
let ready = 0;
for (const p of pairs) {
	if (existsSync(p.path)) rmSync(p.path);
	createServer((c) => {
		const u = connect(p.port, p.host);
		c.pipe(u).pipe(c);
		u.on("error", () => c.destroy());
		c.on("error", () => u.destroy());
	}).listen(p.path, () => {
		// Trials run as the host user's uid; the sockets are the only files in the volume.
		chmodSync(p.path, 0o666);
		if (++ready === pairs.length) process.stdout.write("relay ready\n");
	});
}
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => process.exit(0));
