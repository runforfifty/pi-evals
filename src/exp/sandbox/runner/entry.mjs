#!/usr/bin/env node
// Trial container entry: forward 127.0.0.1:$EXP_MODEL_PORT to the model socket, then run the command (pi) and exit
// with its status. pi's openai-codex baseUrl points at that port.
import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";

const sock = process.env.EXP_MODEL_SOCK || "/run/exp/model.sock";
const port = Number(process.env.EXP_MODEL_PORT || 18080);
const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
	process.stderr.write("usage: entry.mjs <command> [args...]\n");
	process.exit(2);
}
const server = createServer((c) => {
	const u = connect(sock);
	c.pipe(u).pipe(c);
	u.on("error", () => c.destroy());
	c.on("error", () => u.destroy());
});
server.listen(port, "127.0.0.1", () => {
	const child = spawn(cmd, args, { stdio: "inherit" });
	for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => child.kill(s));
	child.on("error", (e) => {
		process.stderr.write(`entry: ${e.message}\n`);
		process.exit(127);
	});
	child.on("close", (code, signal) => process.exit(code ?? (signal ? 128 + 15 : 1)));
});
