#!/usr/bin/env node
// run-in-image client: send the trial token and this argv to the exec broker; relay its output and exit status.
import { connect } from "node:net";

const sock = process.env.EXP_EXEC_SOCK || "/run/exp/exec.sock";
const token = process.env.EXP_EXEC_TOKEN;
const argv = process.argv.slice(2);
if (!token) {
	process.stderr.write("run-in-image: EXP_EXEC_TOKEN is not set (not in a pi-evals sandbox)\n");
	process.exit(125);
}
if (!argv.length) {
	process.stderr.write("usage: run-in-image <command> [args...]\n");
	process.exit(2);
}
let code = 125;
let buf = "";
const c = connect(sock);
c.setEncoding("utf8");
c.write(`${token}\n${JSON.stringify(argv)}\n`);
c.on("data", (d) => {
	buf += d;
	for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
		const f = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		if (f.o) process.stdout.write(Buffer.from(f.o, "base64"));
		if (f.e) process.stderr.write(Buffer.from(f.e, "base64"));
		if (typeof f.x === "number") code = f.x;
		if (f.err) {
			process.stderr.write(`${f.err}\n`);
			code = 125;
		}
	}
});
c.on("error", (e) => {
	process.stderr.write(`run-in-image: ${e.message}\n`);
	process.exit(125);
});
c.on("close", () => process.exit(code));
