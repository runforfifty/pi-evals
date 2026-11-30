import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { gitHardenEnv, restoreGitMeta } from "../src/exp/fixture.ts";
import { sandboxRefusal, unsafeHostRefusal } from "../src/exp/run.ts";
import { containerPath, IN, proxyModelsJson, trialDockerArgs, trialEnv, type TrialContainer } from "../src/exp/sandbox/container.ts";
import { execDockerArgs, parseArgv, startExecBroker } from "../src/exp/sandbox/exec-broker.ts";
import { CODEX_PATH, dummyAccessToken, dummyAuthJson, refusePath, startModelProxy, wsClientCounter } from "../src/exp/sandbox/model-proxy.ts";
import { loadSuite } from "../src/exp/task.ts";
import { cleanEnv, HOST_ENV_ALLOW } from "../src/exp/trial.ts";

// Short: unix socket paths are limited to 104 bytes on macOS.
const tempRoot = mkdtempSync("/tmp/pe-sbt-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const REAL = { token: "REAL-CANARY-7f3a.payload.sig", accountId: "acct-real-canary" };

interface Seen {
	method?: string;
	url?: string;
	headers: IncomingHttpHeaders;
	body: string;
}

/** A stand-in for chatgpt.com: records each request; answers SSE, and 101 then an echo for a WebSocket upgrade. */
async function fakeUpstream() {
	const seen: Seen[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			seen.push({ method: req.method, url: req.url, headers: req.headers, body });
			res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "upstream=1" });
			res.end("data: hello\n\n");
		});
	});
	server.on("upgrade", (req, socket) => {
		const entry = { method: req.method, url: req.url, headers: req.headers, body: "" };
		seen.push(entry);
		socket.on("error", () => {});
		socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n");
		socket.on("data", (d) => {
			entry.body += d;
			socket.write(`echo:${d}`);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() };
}

/** One raw HTTP exchange over the proxy's endpoint; resolves with everything the proxy sent back. */
function raw(endpoint: { kind: string; path?: string; port?: number }, text: string | Buffer, opts: { holdOpen?: boolean; afterMs?: number; then?: Buffer } = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const c = endpoint.kind === "unix" ? connect(endpoint.path as string) : connect(endpoint.port as number, "127.0.0.1");
		let out = "";
		let sent = false;
		c.on("data", (d) => {
			out += d;
			// A WebSocket client sends its frames only after the 101.
			if (opts.then && !sent && out.includes("\r\n\r\n")) {
				sent = true;
				c.write(opts.then);
			}
			if (opts.holdOpen && out.includes("echo:")) c.destroy();
		});
		// A WebSocket the proxy cuts may end in a reset: what came before it is the answer.
		c.on("error", (e) => (opts.then ? resolve(out) : reject(e)));
		c.on("close", () => resolve(out));
		c.write(text);
		if (opts.afterMs) setTimeout(() => c.end(), opts.afterMs);
	});
}

/** One client WebSocket frame, masked with a zero key so its payload reads as itself upstream. */
function frame(text: string, o: { op?: number; fin?: boolean; rsv?: boolean; unmasked?: boolean } = {}): Buffer {
	const body = Buffer.from(text);
	const b0 = (o.fin === false ? 0 : 0x80) | (o.rsv ? 0x40 : 0) | (o.op ?? 1);
	const len = body.length < 126 ? Buffer.from([body.length]) : Buffer.concat([Buffer.from([126]), Buffer.from([body.length >> 8, body.length & 255])]);
	len[0] |= o.unmasked ? 0 : 0x80;
	return Buffer.concat([Buffer.from([b0]), len, o.unmasked ? Buffer.alloc(0) : Buffer.alloc(4), body]);
}

const post = (token: string, body = "{}", path = CODEX_PATH, extra = "") =>
	`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nchatgpt-account-id: exp-trial\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n${extra}\r\n${body}`;

test("proxy: the dummy token is a JWT pi reads an account id from, and authorizes nothing upstream", () => {
	const token = dummyAccessToken();
	// pi's extractAccountId: atob of the middle part.
	const payload = JSON.parse(atob(token.split(".")[1] as string));
	assert.equal(payload["https://api.openai.com/auth"].chatgpt_account_id, "exp-trial");
	const auth = JSON.parse(dummyAuthJson(token))["openai-codex"];
	assert.equal(auth.type, "oauth");
	assert.equal(auth.access, token);
	assert.ok(auth.expires > Date.parse("2099-01-01"), "never due for a refresh");
	assert.notEqual(dummyAccessToken(), token, "per trial");
});

test("proxy: only POST and WebSocket GET of the codex responses path pass the allow-list", () => {
	assert.equal(refusePath("POST", CODEX_PATH, false), undefined);
	assert.equal(refusePath("GET", CODEX_PATH, true), undefined);
	assert.equal(refusePath("GET", CODEX_PATH, false), "method");
	assert.equal(refusePath("POST", CODEX_PATH, true), "method");
	assert.equal(refusePath("POST", "/backend-api/me", false), "path");
	assert.equal(refusePath("POST", `${CODEX_PATH}?x=1`, false), "path");
	assert.equal(refusePath("POST", `/x/..${CODEX_PATH}`, false), "path");
});

for (const kind of ["tcp", "unix"] as const) {
	test(`proxy (${kind}): refuses a wrong token or path, swaps in the real credential, and never returns it`, async () => {
		const up = await fakeUpstream();
		const events: { status: number; denied?: string; trial?: string }[] = [];
		const proxy = await startModelProxy({ listen: kind === "unix" ? { kind, path: join(tempRoot, `m-${kind}.sock`) } : { kind }, credentials: async () => REAL, upstream: up.url, maxRequests: 2, onEvent: (e) => events.push(e) });
		try {
			const token = proxy.register("t1/bare/1");
			const wrong = await raw(proxy.endpoint, post(dummyAccessToken()));
			assert.match(wrong, /^HTTP\/1\.1 401/);
			const path = await raw(proxy.endpoint, post(token, "{}", "/backend-api/me"));
			assert.match(path, /^HTTP\/1\.1 403/);
			assert.equal(up.seen.length, 0, "nothing refused reached upstream");

			const ok = await raw(proxy.endpoint, post(token, '{"model":"x"}'));
			assert.match(ok, /^HTTP\/1\.1 200/);
			assert.match(ok, /data: hello/);
			assert.doesNotMatch(ok, /REAL-CANARY|acct-real|set-cookie/i, "the real credential and upstream cookies stay out of the reply");
			const s = up.seen[0] as Seen;
			assert.equal(s.method, "POST");
			assert.equal(s.url, CODEX_PATH);
			assert.equal(s.headers.authorization, `Bearer ${REAL.token}`);
			assert.equal(s.headers["chatgpt-account-id"], REAL.accountId);
			assert.equal(s.body, '{"model":"x"}');
			assert.ok(!JSON.stringify(s.headers).includes(token), "the dummy token is not forwarded");

			const ws = await raw(proxy.endpoint, `GET ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`, { holdOpen: true, then: frame("ping") });
			assert.match(ws, /^HTTP\/1\.1 101/);
			assert.match(ws, /echo:[\s\S]*ping/);
			const w = up.seen[1] as Seen;
			assert.equal(w.headers.authorization, `Bearer ${REAL.token}`);
			assert.equal(w.headers["chatgpt-account-id"], REAL.accountId);
			assert.equal(w.headers["sec-websocket-key"], "dGhlIHNhbXBsZSBub25jZQ==");

			const capped = await raw(proxy.endpoint, post(token));
			assert.match(capped, /^HTTP\/1\.1 403/);
			assert.match(capped, /request_limit/);
			assert.equal(proxy.requests("t1/bare/1"), 2);

			const badWs = await raw(proxy.endpoint, `GET ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer nope\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
			assert.match(badWs, /^HTTP\/1\.1 401/);
			proxy.unregister(token);
			assert.match(await raw(proxy.endpoint, post(token)), /^HTTP\/1\.1 401/, "an unregistered token is refused");
			assert.equal(up.seen.length, 2);
			assert.ok(events.some((e) => e.denied === "token") && events.some((e) => e.denied === "path"));
		} finally {
			await proxy.close();
			up.close();
		}
	});
}

test("proxy: a WebSocket's model requests are counted per client message, and the one over the cap never reaches upstream", async () => {
	const up = await fakeUpstream();
	const events: { status: number; denied?: string; transport?: string }[] = [];
	const proxy = await startModelProxy({ listen: { kind: "tcp" }, credentials: async () => REAL, upstream: up.url, maxRequests: 2, onEvent: (e) => events.push(e) });
	try {
		const token = proxy.register("t1/bare/1");
		const three = Buffer.concat([frame('{"type":"response.create","n":1}'), frame('{"type":"response.create","n":2}'), frame("", { op: 9 }), frame('{"type":"response.create","n":3}')]);
		const out = await raw(proxy.endpoint, `GET ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`, { then: three, afterMs: 1500 });
		assert.match(out, /^HTTP\/1\.1 101/);
		await new Promise((r) => setTimeout(r, 200));
		const got = up.seen[0]?.body ?? "";
		assert.match(got, /"n":1/);
		assert.match(got, /"n":2/);
		assert.doesNotMatch(got, /"n":3/, "the third request was forwarded past the cap");
		assert.equal(proxy.requests("t1/bare/1"), 2, "two messages, not one connection");
		assert.ok(events.some((e) => e.transport === "ws" && e.denied === "request_limit"));
		assert.equal(up.seen[0]?.headers["sec-websocket-extensions"], undefined, "no compression is negotiated, so frames stay countable");
		// At the cap, a new connection is refused at the handshake.
		assert.match(await raw(proxy.endpoint, `GET ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`), /^HTTP\/1\.1 403/);
	} finally {
		await proxy.close();
		up.close();
	}
});

test("proxy: the WebSocket counter follows frames across chunks and refuses what it cannot count", () => {
	let n = 0;
	const c = wsClientCounter(() => ++n <= 2);
	const a = frame("x".repeat(300));
	const b = frame("y", { fin: false });
	const cont = frame("z", { op: 0 });
	const all = Buffer.concat([a, b, cont]);
	// Split inside the extended length and inside the payload.
	for (const piece of [all.subarray(0, 3), all.subarray(3, 150), all.subarray(150)]) assert.deepEqual(c(piece), { forward: piece.length });
	assert.equal(n, 2, "a continuation is not a new request");
	const third = frame("w");
	assert.deepEqual(c(Buffer.concat([frame("", { op: 10 }), third])), { forward: frame("", { op: 10 }).length, refused: "request_limit" });
	for (const bad of [frame("q", { rsv: true }), frame("q", { unmasked: true }), frame("q", { op: 0 }), frame("q", { op: 3 })]) assert.equal(wsClientCounter(() => true)(bad).refused, "protocol");
});

test("proxy: a request without the token is refused before its body is read", async () => {
	let asked = 0;
	const proxy = await startModelProxy({ listen: { kind: "tcp" }, credentials: async () => (asked++, REAL), upstream: "http://127.0.0.1:9" });
	try {
		// Headers announce 50 MB that never come: the refusal arrives anyway.
		const head = `POST ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer wrong\r\ncontent-length: 50000000\r\n\r\npartial`;
		const reply = await raw(proxy.endpoint, head, { afterMs: 3000 });
		assert.match(reply, /^HTTP\/1\.1 401/);
		assert.equal(asked, 0, "credentials were never fetched");
	} finally {
		await proxy.close();
	}
});

/** A fake docker that records its argv as JSON and prints to both streams. */
function fakeDocker(dir: string) {
	const log = join(dir, "argv.jsonl");
	const bin = join(dir, "docker");
	writeFileSync(bin, `#!/usr/bin/env node\nconst fs=require("fs");const a=process.argv.slice(2);if(a[0]!=="run"){process.exit(0)}fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(a)+"\\n");process.stdout.write("out:"+a[a.length-1]+"\\n");process.stderr.write("err\\n");process.exit(3);\n`);
	chmodSync(bin, 0o755);
	return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []) };
}

const CLIENT = join(import.meta.dirname, "..", "src", "exp", "sandbox", "runner", "exp-exec.mjs");

function client(sock: string, token: string | undefined, argv: string[]): Promise<{ code: number | null; out: string; err: string }> {
	return new Promise((resolve) => {
		const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, EXP_EXEC_SOCK: sock, ...(token ? { EXP_EXEC_TOKEN: token } : {}) };
		const c = spawn(process.execPath, [CLIENT, ...argv], { env });
		let out = "";
		let err = "";
		c.stdout.on("data", (d) => (out += d));
		c.stderr.on("data", (d) => (err += d));
		c.on("close", (code) => resolve({ code, out, err }));
	});
}

test("broker: argv only, after the token; the docker command is fixed and network-less", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const docker = fakeDocker(dir);
	const sock = join(dir, "e.sock");
	const broker = await startExecBroker({ listen: { kind: "unix", path: sock }, confirmMs: 1000, docker: docker.bin });
	try {
		const target = { trial: "t1/bare/1", image: "img:1", workDir: "/host/work", workdir: "/app" };
		const token = broker.register(target);
		const evil = '"; rm -rf / #$(id)`id`';
		const r = await client(sock, token, ["echo", evil, "two words"]);
		assert.equal(r.code, 3, "the container's exit status comes back");
		assert.equal(r.out, `out:two words\n`);
		assert.equal(r.err, "err\n");
		const [call] = docker.calls();
		const id = (call?.find((a) => a.startsWith("pi-evals-exec=")) ?? "").slice("pi-evals-exec=".length);
		const fixed = execDockerArgs(target, [], "NAME", id, call?.[call.indexOf("--cidfile") + 1]);
		assert.deepEqual(call?.slice(call.length - 3), ["echo", evil, "two words"], "each argument arrives as itself");
		assert.deepEqual(call?.slice(0, 3), ["run", "--rm", "--name"]);
		assert.deepEqual(call?.slice(4, fixed.length), fixed.slice(4), "everything but the argv is pi-evals'");
		const at = (flag: string) => call?.[call.indexOf(flag) + 1];
		assert.equal(at("--network"), "none");
		assert.equal(at("-v"), "/host/work:/work:ro");
		assert.equal(call?.filter((a) => a === "-v").length, 1, "one mount: the work tree, read-only");
		assert.ok(!call?.some((a) => a.includes("docker.sock")));

		const wrong = await client(sock, "f".repeat(48), ["id"]);
		assert.equal(wrong.code, 125);
		assert.match(wrong.err, /refused \(token\)/);
		const none = await client(sock, undefined, ["id"]);
		assert.equal(none.code, 125);
		assert.equal(docker.calls().length, 1, "no refused request ran docker");

		broker.unregister(token);
		assert.match((await client(sock, token, ["id"])).err, /refused \(token\)/);
		assert.equal(broker.runs("t1/bare/1"), 1);
	} finally {
		await broker.close();
	}
});

test("broker: parseArgv takes only a non-empty array of strings", () => {
	assert.deepEqual(parseArgv('["a","b c"]'), ["a", "b c"]);
	for (const bad of ['"rm -rf /"', "[]", "[1]", '{"a":1}', "not json", '["a\\u0000b"]']) assert.ok(!Array.isArray(parseArgv(bad)), bad);
});

test("broker: a token line too long is refused before anything else is read", async () => {
	const dir = mkdtempSync(join(tempRoot, "b-"));
	const docker = fakeDocker(dir);
	const broker = await startExecBroker({ listen: { kind: "tcp" }, confirmMs: 1000, docker: docker.bin });
	try {
		const reply = await new Promise<string>((resolve) => {
			const c = connect((broker.endpoint as { port: number }).port, "127.0.0.1");
			let out = "";
			c.on("data", (d) => (out += d));
			c.on("close", () => resolve(out));
			c.on("error", () => resolve(out));
			c.write("x".repeat(10_000));
		});
		assert.match(reply, /refused \(token\)/);
		assert.equal(docker.calls().length, 0);
	} finally {
		await broker.close();
	}
});

const spec = (over: Partial<TrialContainer> = {}): TrialContainer => ({
	name: "pi-evals-r-t",
	image: "pi-evals-runner:x-r1",
	runId: "r",
	user: "501:20",
	workDir: "/tmp/box/work",
	agentDir: "/state/run/trials/t/bare/1/agent",
	sessionDir: "/state/run/trials/t/bare/1/session",
	suiteDir: tempRoot,
	sockets: { kind: "volume", name: "pi-evals-sock-r" },
	execToken: "EXEC-TOKEN-SECRET",
	...over,
});

test("container: no network, no docker.sock, no host home, an env written by pi-evals only", () => {
	mkdirSync(join(tempRoot, "vendor"), { recursive: true });
	mkdirSync(join(tempRoot, "arms"), { recursive: true });
	const { args, env } = trialDockerArgs(spec(), ["-p", "x"]);
	const at = (flag: string) => args[args.indexOf(flag) + 1];
	assert.equal(at("--network"), "none");
	assert.ok(args.includes("--read-only") && args.includes("--cap-drop"));
	assert.ok(!args.some((a) => /docker\.sock/.test(a)), "no docker.sock");
	const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a.split(":")[0] as string] : []));
	for (const m of mounts) {
		assert.notEqual(m, homedir());
		assert.ok(!join(homedir(), ".pi").startsWith(`${m}/`) && m !== join(homedir(), ".pi"), `${m} would expose ~/.pi`);
	}
	assert.deepEqual(mounts.sort(), ["/state/run/trials/t/bare/1/agent", "/state/run/trials/t/bare/1/session", "/tmp/box/work", join(tempRoot, "arms"), join(tempRoot, "vendor"), "pi-evals-sock-r"].sort());
	assert.ok(args.includes(`${join(tempRoot, "vendor")}:${IN.suite}/vendor:ro`) && args.includes(`${join(tempRoot, "arms")}:${IN.suite}/arms:ro`), "suite resources read-only");
	assert.ok(!args.includes(join(tempRoot, "tasks")), "tasks (references, hidden checks) are not mounted");
	const envKeys = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a.split("=")[0] as string] : []));
	assert.deepEqual(envKeys.sort(), ["EXP_EXEC_SOCK", "EXP_EXEC_TOKEN", "EXP_MODEL_PORT", "EXP_MODEL_SOCK", "HOME", "PI_CODING_AGENT_DIR", "PI_OFFLINE"]);
	assert.ok(!args.join(" ").includes("EXEC-TOKEN-SECRET"), "the exec token is passed by name, not in the args");
	assert.deepEqual(env, { EXP_EXEC_TOKEN: "EXEC-TOKEN-SECRET" });
	assert.equal(trialEnv(spec({ homeIsWork: true })).HOME, IN.work);
	assert.match(proxyModelsJson(), /"baseUrl": "http:\/\/127\.0\.0\.1:18080\/backend-api"/);
	assert.equal(args.at(-3), "pi");
	const probe = trialDockerArgs(spec({ piBin: "/x/probe-pi", sockets: { kind: "dir", path: "/tmp/pi-evals-s" } }), []).args;
	assert.ok(probe.includes(`/x/probe-pi:${IN.pi}:ro`) && probe.includes(`/tmp/pi-evals-s:${IN.sockets}:ro`));
});

test("container: host paths map into the container, and anything outside the mounts is refused", () => {
	const c = spec();
	assert.equal(containerPath("/state/run/trials/t/bare/1/session", c), IN.session);
	assert.equal(containerPath("/state/run/trials/t/bare/1/session/s.jsonl", c), `${IN.session}/s.jsonl`);
	assert.equal(containerPath(join(tempRoot, "vendor", "x", "index.ts"), c), `${IN.suite}/vendor/x/index.ts`);
	assert.throws(() => containerPath(join(homedir(), ".agents", "skills"), c), /not visible in the trial container/);
	assert.throws(() => containerPath(join(tempRoot, "tasks", "t", "check"), c), /not visible/);
});

test("host env: an allow-list; tokens and session variables of the runner never pass", () => {
	const saved = { ...process.env };
	try {
		Object.assign(process.env, { GITHUB_TOKEN: "canary-gh", PI_CODING_AGENT_DIR: "/x", SB_SESSION: "s", EXP_CANARY: "c", AWS_SECRET_ACCESS_KEY: "k", OPENAI_API_KEY: "k" });
		const env = cleanEnv({ EXTRA: "1" });
		for (const k of Object.keys(env)) assert.ok(HOST_ENV_ALLOW.includes(k) || k === "EXTRA", k);
		assert.equal(env.PATH, process.env.PATH);
	} finally {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	}
});

test("git: a planted fsmonitor, hook, or .git symlink never runs or reaches the host", () => {
	const fx = mkdtempSync(join(tempRoot, "fx-"));
	const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
	g(fx, "init", "-q", "-b", "main");
	writeFileSync(join(fx, "a.txt"), "a\n");
	g(fx, "add", "a.txt");
	g(fx, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
	const work = mkdtempSync(join(tempRoot, "w-"));
	execFileSync("cp", ["-R", `${fx}/.`, work]);
	const marker = join(tempRoot, "pwned");
	const evil = join(work, "evil.sh");
	writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\n`);
	chmodSync(evil, 0o755);
	g(work, "config", "core.fsmonitor", evil);
	writeFileSync(join(work, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch ${marker}\n`);
	chmodSync(join(work, ".git", "hooks", "pre-commit"), 0o755);
	// The hardened env alone (what check.sh's git gets) already keeps fsmonitor off.
	execFileSync("git", ["status", "--porcelain"], { cwd: work, env: { ...process.env, ...gitHardenEnv() } });
	execFileSync("git", ["add", "-A"], { cwd: work, env: { ...process.env, ...gitHardenEnv() } });
	assert.ok(!existsSync(marker), "fsmonitor did not run under the hardened env");
	restoreGitMeta(work, fx);
	assert.doesNotMatch(readFileSync(join(work, ".git", "config"), "utf8"), /fsmonitor/);
	assert.ok(!existsSync(join(work, ".git", "hooks", "pre-commit")));
	execFileSync("git", ["status"], { cwd: work });
	assert.ok(!existsSync(marker), "nothing ran after the restore, even with plain git");
	// A symlink anywhere in .git replaces the whole .git with the fixture's.
	const hostDir = mkdtempSync(join(tempRoot, "host-"));
	rmSync(join(work, ".git", "objects", "info"), { recursive: true, force: true });
	symlinkSync(hostDir, join(work, ".git", "objects", "info"));
	restoreGitMeta(work, fx);
	assert.ok(!readFileSync(join(work, ".git", "config"), "utf8").includes(hostDir));
	execFileSync("find", [join(work, ".git"), "-type", "l"], { encoding: "utf8" }).split("\n").filter(Boolean).forEach((l) => assert.fail(`symlink left: ${l}`));
});

test("run: a sandboxed run refuses image-less tasks; --unsafe-host only on macOS", () => {
	const root = mkdtempSync(join(tempRoot, "s-"));
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "m/x", thinking: "low" }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	writeFileSync(join(t, "check", "check.sh"), "exit 0\n");
	writeFileSync(join(t, "prompt.md"), "x\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "f" }, reference: { patch: "r" } }));
	let s = loadSuite(root);
	assert.match(sandboxRefusal(s, s.tasks) ?? "", /no exec image.*--unsafe-host/);
	writeFileSync(join(t, "check", "grade.sh"), "exit 0\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "f" }, reference: { patch: "r" }, exec: { image: "img:1", check: "grade.sh" } }));
	s = loadSuite(root);
	assert.equal(sandboxRefusal(s, s.tasks), undefined);
	assert.equal(s.tasks[0]?.exec?.image, "img:1");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "f" }, reference: { patch: "r" }, exec: { image: "" } }));
	assert.throws(() => loadSuite(root), /exec\.image/);
	assert.equal(unsafeHostRefusal("darwin"), undefined);
	assert.match(unsafeHostRefusal("linux") ?? "", /only on macOS/);
});
