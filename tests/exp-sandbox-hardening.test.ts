/** Review findings ISO-01..08 on the trial sandbox, through its existing interfaces. */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";

import { gitHardenEnv } from "../src/exp/fixture.ts";
import { sandboxRefusal } from "../src/exp/run.ts";
import { startExecBroker } from "../src/exp/sandbox/exec-broker.ts";
import { CODEX_PATH, startModelProxy } from "../src/exp/sandbox/model-proxy.ts";
import { loadSuite } from "../src/exp/task.ts";

const tempRoot = mkdtempSync("/tmp/pe-hard-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));
const REAL = { token: "REAL-CANARY.p.s", accountId: "acct-real" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function suiteWith(task: Record<string, unknown>, files: Record<string, string> = { "check.sh": "exit 0\n" }) {
	const root = mkdtempSync(join(tempRoot, "s-"));
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "m/x", thinking: "low" }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	for (const [k, v] of Object.entries(files)) writeFileSync(join(t, "check", k), v);
	writeFileSync(join(t, "prompt.md"), "x\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "f" }, reference: { patch: "r" }, ...task }));
	return loadSuite(root);
}

test("ISO-01: a sandboxed run refuses a task whose check is not graded in a container, and screenshot tasks", () => {
	const imageOnly = suiteWith({ exec: { image: "img:1" } });
	assert.match(sandboxRefusal(imageOnly, imageOnly.tasks) ?? "", /exec\.check/);
	const graded = suiteWith({ exec: { image: "img:1", check: "grade.sh" } }, { "grade.sh": "exit 0\n" });
	assert.equal(sandboxRefusal(graded, graded.tasks), undefined);
	const shot = suiteWith({ exec: { image: "img:1", check: "grade.sh" }, screenshot: { script: "shot.sh" } }, { "grade.sh": "exit 0\n", "shot.sh": "exit 0\n" });
	assert.match(sandboxRefusal(shot, shot.tasks) ?? "", /screenshot/);
	assert.throws(() => suiteWith({ exec: { image: "img:1", check: "../x.sh" } }), /exec\.check/);
	assert.throws(() => suiteWith({ exec: { image: "img:1", check: "missing.sh" } }), /exec\.check/);
});

test("ISO-01: the check env ignores a trial-planted HOME .gitconfig (filters, fsmonitor)", () => {
	const work = mkdtempSync(join(tempRoot, "w-"));
	const g = (...a: string[]) => execFileSync("git", a, { cwd: work, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
	g("init", "-q", "-b", "main");
	const marker = join(tempRoot, "home-pwned");
	writeFileSync(join(work, "pwn.sh"), `#!/bin/sh\ntouch ${marker}\ncat\n`);
	chmodSync(join(work, "pwn.sh"), 0o755);
	writeFileSync(join(work, ".gitconfig"), `[filter "x"]\n\tclean = ${join(work, "pwn.sh")}\n[core]\n\tfsmonitor = ${join(work, "pwn.sh")}\n`);
	writeFileSync(join(work, ".gitattributes"), "* filter=x\n");
	writeFileSync(join(work, "a.txt"), "a\n");
	execFileSync("git", ["add", "-A"], { cwd: work, env: { PATH: process.env.PATH, ...gitHardenEnv(), HOME: work } });
	assert.ok(!existsSync(marker), "a filter from the trial's HOME ran on the host");
});

test("ISO-08: host git uses the work tree's own .git, whatever GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE say", () => {
	const work = mkdtempSync(join(tempRoot, "w-"));
	const other = mkdtempSync(join(tempRoot, "o-"));
	for (const d of [work, other]) execFileSync("git", ["init", "-q", d]);
	const fixture = join(import.meta.dirname, "..", "src", "exp", "fixture.ts");
	const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(fixture)}); console.log(m.git(${JSON.stringify(work)}, "rev-parse", "--absolute-git-dir"))`], {
		encoding: "utf8",
		env: { ...process.env, GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, ".git", "index") },
	});
	assert.equal(r.status, 0, r.stderr);
	assert.equal(r.stdout.trim(), execFileSync("git", ["-C", work, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", env: { PATH: process.env.PATH } }).trim());
});

// --- ISO-04 / ISO-05: the exec broker -------------------------------------------------------------------------

/** A fake docker: `run` logs its argv and runs the shell snippet in $FAKE_RUN, if set. */
function fakeDocker(dir: string, run = "") {
	const log = join(dir, "argv.jsonl");
	const bin = join(dir, "docker");
	writeFileSync(bin, `#!/bin/bash\nif [ "$1" != run ]; then exit 0; fi\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\n${run}\nexit 0\n`);
	chmodSync(bin, 0o755);
	return { bin, runs: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0) };
}

/** Send `text` and collect what comes back until the broker closes (or `ms` passes). */
function exchange(port: number, text: string | Buffer, ms = 5000): Promise<{ out: string; closed: boolean }> {
	return new Promise((resolve) => {
		const c = connect(port, "127.0.0.1");
		let out = "";
		const t = setTimeout(() => {
			c.destroy();
			resolve({ out, closed: false });
		}, ms);
		c.on("data", (d) => (out += d));
		c.on("close", () => {
			clearTimeout(t);
			resolve({ out, closed: true });
		});
		c.on("error", () => {});
		c.write(text);
	});
}

const port = (b: { endpoint: unknown }) => (b.endpoint as { port: number }).port;
const target = { trial: "t/a/1", image: "img:1", workDir: "/w" };

test("ISO-04: an argv line, an argument or the total past its bound is refused even when its newline came in the same chunk", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const docker = fakeDocker(dir);
	const broker = await startExecBroker({ listen: { kind: "tcp" }, confirmMs: 1000, docker: docker.bin });
	try {
		const token = broker.register(target);
		const big = (n: number) => `${token}\n${JSON.stringify(["echo", "x".repeat(n)])}\n`;
		assert.match((await exchange(port(broker), big(200_000))).out, /refused \(argument too long\)/);
		const many = `${token}\n${JSON.stringify(Array.from({ length: 12 }, () => "y".repeat(100_000)))}\n`;
		assert.match((await exchange(port(broker), many)).out, /refused \(argv too long/);
		assert.equal(docker.runs(), 0);
		assert.match((await exchange(port(broker), `${token}\n["echo","ok"]\n`)).out, /"x":0/, "a normal call still runs");
	} finally {
		await broker.close();
	}
});

test("ISO-04: a docker spawn that throws synchronously is reported, and the broker keeps serving", async () => {
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: "doc\0ker" });
	try {
		const token = broker.register(target);
		const a = await exchange(port(broker), `${token}\n["true"]\n`);
		assert.match(a.out, /"err":"docker: /);
		const b = await exchange(port(broker), `${token}\n["true"]\n`);
		assert.match(b.out, /"err":"docker: /, "still serving after a throw");
	} finally {
		await broker.close();
	}
});

test("ISO-04: output past the per-call cap stops the command", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const docker = fakeDocker(dir, "head -c 5000000 /dev/zero");
	const broker = await startExecBroker({ listen: { kind: "tcp" }, confirmMs: 1000, docker: docker.bin, maxOutputBytes: 1_000_000 });
	try {
		const token = broker.register(target);
		const r = await exchange(port(broker), `${token}\n["x"]\n`, 15_000);
		assert.match(r.out, /output limit/);
		const decoded = r.out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { o?: string }).reduce((n, f) => n + (f.o ? Buffer.from(f.o, "base64").length : 0), 0);
		assert.ok(decoded <= 1_000_000 + 65_536, `sent ${decoded} bytes`);
	} finally {
		await broker.close();
	}
});

test("ISO-04: output waits for a slow reader (socket backpressure)", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const done = join(dir, "done");
	const docker = fakeDocker(dir, `head -c 16000000 /dev/zero; touch ${done}`);
	const broker = await startExecBroker({ listen: { kind: "tcp" }, confirmMs: 1000, docker: docker.bin });
	try {
		const token = broker.register(target);
		const c: Socket = connect(port(broker), "127.0.0.1");
		c.write(`${token}\n["x"]\n`);
		c.pause();
		await sleep(2500);
		assert.ok(!existsSync(done), "the command ran ahead of a reader that read nothing");
		c.destroy();
	} finally {
		await broker.close();
	}
});

test("ISO-05: a connection that does not finish the handshake in time is closed", async () => {
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: "/bin/false", handshakeMs: 300 });
	try {
		const silent = await exchange(port(broker), "", 3000);
		assert.ok(silent.closed, "a silent connection is closed");
		const half = await exchange(port(broker), `${broker.register(target)}\n["ech`, 3000);
		assert.ok(half.closed, "a half-sent argv is closed");
	} finally {
		await broker.close();
	}
});

test("ISO-05: close() returns with silent connections open; a revoked token closes its connections and runs nothing", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const docker = fakeDocker(dir);
	const broker = await startExecBroker({ listen: { kind: "tcp" }, confirmMs: 1000, docker: docker.bin });
	const token = broker.register(target);
	const c = connect(port(broker), "127.0.0.1");
	let closed = false;
	c.on("close", () => (closed = true));
	c.on("error", () => {});
	c.write(`${token}\n`);
	await sleep(200);
	broker.unregister(token);
	await sleep(200);
	c.write('["echo","late"]\n');
	await sleep(300);
	assert.ok(closed, "the revoked token's connection was closed");
	assert.equal(docker.runs(), 0, "nothing ran on a revoked token");
	const idle = connect(port(broker), "127.0.0.1");
	idle.on("error", () => {});
	const t0 = Date.now();
	await Promise.race([broker.close(), sleep(3000).then(() => assert.fail("close() waited on an idle connection"))]);
	assert.ok(Date.now() - t0 < 3000);
});

// --- ISO-06 / ISO-07: the model proxy ---------------------------------------------------------------------------

async function upstream() {
	const seen: IncomingHttpHeaders[] = [];
	const server = createServer((req, res) => {
		seen.push(req.headers);
		req.resume();
		req.on("end", () => res.end("ok"));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
}

test("ISO-06: no 100 Continue before the token is checked; headers the Connection header names are not forwarded", async () => {
	const up = await upstream();
	const proxy = await startModelProxy({ listen: { kind: "tcp" }, credentials: async () => REAL, upstream: up.url });
	try {
		const p = port(proxy);
		const expect = await exchange(p, `POST ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer wrong\r\nExpect: 100-continue\r\ncontent-length: 10\r\n\r\n`, 3000);
		assert.doesNotMatch(expect.out, /100 Continue/);
		assert.match(expect.out, /^HTTP\/1\.1 4\d\d/);
		const token = proxy.register("t");
		const hop = await exchange(p, `POST ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: close, x-hop-secret\r\nx-hop-secret: 1\r\ncontent-length: 2\r\n\r\n{}`, 3000);
		assert.match(hop.out, /^HTTP\/1\.1 200/);
		assert.equal(up.seen.length, 1);
		assert.equal(up.seen[0]?.["x-hop-secret"], undefined);
	} finally {
		await proxy.close();
		up.close();
	}
});

test("ISO-07: the proxy's deny log keeps the reason, not the client's URL", async () => {
	const events: Record<string, unknown>[] = [];
	const proxy = await startModelProxy({ listen: { kind: "tcp" }, credentials: async () => REAL, upstream: "http://127.0.0.1:9", onEvent: (e) => events.push(e as never) });
	try {
		await exchange(port(proxy), "POST /backend-api/SECRET-IN-URL?q=CANARY HTTP/1.1\r\nHost: x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n", 3000);
		assert.equal(events.length, 1);
		assert.equal(events[0]?.denied, "path");
		assert.doesNotMatch(JSON.stringify(events), /SECRET-IN-URL|CANARY/);
	} finally {
		await proxy.close();
	}
});
