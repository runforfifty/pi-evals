/** Re-review findings ISO-09..14 on the trial sandbox: deadlines, ids, disk and process limits, the WS path. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, connect, createServer as createTcp } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";

import { buildFixture } from "../src/exp/fixture.ts";
import { execDockerArgs, startExecBroker } from "../src/exp/sandbox/exec-broker.ts";
import { diffDockerArgs, graderCreateArgs, runGrader } from "../src/exp/sandbox/grader.ts";
import { CODEX_PATH, startModelProxy } from "../src/exp/sandbox/model-proxy.ts";
import { loadSuite } from "../src/exp/task.ts";
import { runTrial, type TrialSandbox } from "../src/exp/trial.ts";
import { fakeDocker, tarEnd, tarEntry } from "./fake-docker.ts";

const tempRoot = mkdtempSync("/tmp/pe-lim-");
after(() => rmSync(tempRoot, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const port = (b: { endpoint: unknown }) => (b.endpoint as { port: number }).port;

function exchange(p: number, text: string, ms = 8000): Promise<{ out: string; closed: boolean }> {
	return new Promise((resolve) => {
		const c = connect(p, "127.0.0.1");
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

// --- ISO-09 ------------------------------------------------------------------------------------------------------

test("ISO-09: grading does not block the event loop (other trials' timers keep firing)", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { startSleep: 1.5 });
	const dir = mkdtempSync(join(tempRoot, "g-"));
	let ticks = 0;
	const iv = setInterval(() => ticks++, 50);
	try {
		const r = await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 2000 } as never);
		assert.equal((r as { exit: number }).exit, 0);
	} finally {
		clearInterval(iv);
	}
	assert.ok(ticks >= 15, `the event loop was blocked (${ticks} ticks in ~1.5 s)`);
});

test("ISO-09: an exec container that ignores SIGTERM is force-stopped at the trial's deadline, and confirmed gone", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const broker = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin });
	try {
		const token = broker.register({ trial: "t/a/1", image: "img", workDir: "/w", deadline: Date.now() + 800 } as never);
		const r = await exchange(port(broker), `${token}\n["pytest"]\n`, 8000);
		assert.ok(r.closed, "the call ended at the deadline");
		assert.match(r.out, /deadline/);
		assert.deepEqual(d.running(), [], "the container still runs after the deadline");
		assert.match((await exchange(port(broker), `${token}\n["true"]\n`, 3000)).out, /refused \(token\)/, "the token is revoked at the deadline");
		const u = (await broker.unregister(token)) as unknown as { confirmed: boolean; leftovers: string[] } | undefined;
		assert.equal(u?.confirmed, true);
		assert.deepEqual(u?.leftovers, []);
	} finally {
		await broker.close();
	}
});

test("ISO-09: a sandboxed trial gives its exec token the trial's absolute deadline", async () => {
	const root = mkdtempSync(join(tempRoot, "s-"));
	writeFileSync(join(root, "suite.json"), JSON.stringify({ model: "m/x", thinking: "low" }));
	mkdirSync(join(root, "arms"));
	writeFileSync(join(root, "arms", "bare.json"), "{}");
	const t = join(root, "tasks", "t1");
	mkdirSync(join(t, "check"), { recursive: true });
	mkdirSync(join(t, "fixture"));
	writeFileSync(join(t, "fixture", "a.txt"), "a\n");
	writeFileSync(join(t, "check", "grade.sh"), "exit 0\n");
	writeFileSync(join(t, "prompt.md"), "x\n");
	writeFileSync(join(t, "task.json"), JSON.stringify({ id: "t1", kind: "anchor", fixture: { dir: "fixture" }, reference: { patch: "r" }, timeout_min: 0.05, exec: { image: "img:1", check: "grade.sh" } }));
	const suite = loadSuite(root);
	const fixture = buildFixture(suite, suite.tasks[0]!, mkdtempSync(join(tempRoot, "fx-")));
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")), { quick: true });
	let target: { deadline?: number } | undefined;
	const sandbox = {
		runId: "r",
		user: "501:20", env: { PATH: process.env.PATH }, checkDaemon: async () => undefined,
		image: "runner:1",
		docker: d.bin,
		confirmMs: 1000,
		sockets: { kind: "volume", name: "v" },
		proxy: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: () => "m", unregister() {}, requests: () => 0, close: async () => {} },
		broker: { endpoint: { kind: "tcp", host: "127.0.0.1", port: 1 }, register: (x: { deadline?: number }) => ((target = x), "e"), unregister: async () => ({ confirmed: true, leftovers: [] }), runs: () => 0, close: async () => {} },
	} as unknown as TrialSandbox;
	const started = Date.now();
	await runTrial({ tmpRoot: tempRoot, suite, task: suite.tasks[0]!, arm: "bare", n: 1, runDir: mkdtempSync(join(tempRoot, "run-")), fixture, sandbox });
	assert.ok(target?.deadline, "no deadline on the exec token");
	assert.ok(Math.abs((target.deadline as number) - (started + 3000)) < 2000, `deadline ${target.deadline} vs ${started + 3000}`);
});

// --- ISO-10 ------------------------------------------------------------------------------------------------------

test("ISO-10: two runs' same task/arm/rep get different exec ids; revoking one never stops the other's container", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	const a = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin });
	const b = await startExecBroker({ listen: { kind: "tcp" }, docker: d.bin });
	try {
		const ta = a.register({ trial: "t/a/1", image: "img", workDir: "/w" });
		const tb = b.register({ trial: "t/a/1", image: "img", workDir: "/w" });
		const ca = connect(port(a), "127.0.0.1");
		const cb = connect(port(b), "127.0.0.1");
		for (const c of [ca, cb]) c.on("error", () => {});
		ca.write(`${ta}\n["sleep","600"]\n`);
		cb.write(`${tb}\n["sleep","600"]\n`);
		for (let i = 0; i < 40 && d.running().length < 2; i++) await sleep(100);
		const [x, y] = d.running();
		assert.ok(x && y, "both containers started");
		const exec = (id: string) => d.labelsOf(id).find((l) => l.startsWith("pi-evals-exec="));
		assert.notEqual(exec(x), exec(y), "exec labels collide across runs");
		await a.unregister(ta);
		await sleep(300);
		assert.equal(d.running().length, 1, "revoking run A's token stopped run B's container too");
		ca.destroy();
		cb.destroy();
	} finally {
		await a.close();
		await b.close();
	}
});

// --- ISO-11 ------------------------------------------------------------------------------------------------------

test("ISO-11: check.log stops at its cap", async () => {
	const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
	d.setStartOutput(Buffer.alloc(5_000_000, "x"));
	const dir = mkdtempSync(join(tempRoot, "g-"));
	await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: join(dir, "art"), log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 2000, limits: { logBytes: 1_000_000 } } as never);
	const size = statSync(join(dir, "check.log")).size;
	assert.ok(size < 1_100_000, `check.log is ${size} bytes`);
	assert.match(readFileSync(join(dir, "check.log"), "utf8").slice(-300), /truncated/);
});

test("ISO-11: artifacts come in as a checked tar stream: links skipped, the size cap stops the import", async () => {
	const grade = async (entries: Buffer[]) => {
		const d = fakeDocker(mkdtempSync(join(tempRoot, "d-")));
		d.setArtifacts(Buffer.concat([tarEntry("./", "5"), tarEntry("./ok.txt", "0", Buffer.from("ok")), tarEntry("./link", "2", Buffer.alloc(0), "/etc/passwd"), tarEntry("./sub/x.txt", "0", Buffer.from("x")), ...entries, tarEnd()]));
		const dir = mkdtempSync(join(tempRoot, "g-"));
		const art = join(dir, "art");
		const r = (await runGrader({ image: "img", checkDir: dir, script: "grade.sh", patchDir: dir, artifactDir: art, log: join(dir, "check.log"), timeoutS: 30, docker: d.bin, confirmMs: 2000, limits: { artifactBytes: 1_000_000 } } as never)) as unknown as { artifacts?: { refused?: string } };
		assert.ok(d.calls().some((c) => /^cp \S+:\/exp\/artifacts\/\. -$/.test(c)), "artifacts are streamed, not extracted onto the host");
		return { r, art };
	};
	const ok = await grade([]);
	assert.equal(ok.r.artifacts?.refused, undefined);
	assert.equal(readFileSync(join(ok.art, "ok.txt"), "utf8"), "ok");
	assert.equal(readFileSync(join(ok.art, "sub", "x.txt"), "utf8"), "x");
	assert.ok(!existsSync(join(ok.art, "link")), "a symlink was imported");
	// Past the size cap the import stops, and (ISO-19) a refused import leaves nothing behind.
	const big = await grade([tarEntry("./big.bin", "0", Buffer.alloc(2_000_000)), tarEntry("./after.txt", "0", Buffer.from("a"))]);
	assert.match(big.r.artifacts?.refused ?? "", /size/);
	assert.ok(!existsSync(big.art), "a refused import left artifacts");
});

// --- ISO-12 ------------------------------------------------------------------------------------------------------

test("ISO-12: exec, grader and diff containers have a pids limit, no capabilities and no-new-privileges", () => {
	const g = { image: "i", checkDir: "/c", script: "grade.sh", patchDir: "/p" };
	const all = {
		exec: execDockerArgs({ trial: "t", image: "i", workDir: "/w" }, ["x"], "n"),
		grader: graderCreateArgs(g, "n"),
		diff: diffDockerArgs({ image: "r", user: "1:1", workDir: "/w", outDir: "/o", fixtureHead: "h", name: "n" }),
	};
	for (const [k, args] of Object.entries(all)) {
		const at = (f: string) => args[args.indexOf(f) + 1];
		assert.ok(args.includes("--pids-limit") && Number(at("--pids-limit")) > 0, `${k}: --pids-limit`);
		assert.equal(at("--cap-drop"), "ALL", `${k}: --cap-drop ALL`);
		assert.ok(args.includes("--cap-add") === false, `${k}: no capabilities added back`);
		assert.equal(at("--security-opt"), "no-new-privileges", `${k}: no-new-privileges`);
	}
});

// --- ISO-14 ------------------------------------------------------------------------------------------------------

test("ISO-14: a WebSocket upgrade with Expect is refused before upstream; the 101 keeps only WebSocket headers", async () => {
	let upstreamHits = 0;
	const up = createTcp((s) => {
		upstreamHits++;
		s.once("data", () => s.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade, x-hop\r\nSec-WebSocket-Accept: abc\r\nx-hop: 1\r\nSet-Cookie: s=1\r\nx-upstream-secret: 1\r\n\r\n"));
	});
	await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
	const proxy = await startModelProxy({ listen: { kind: "tcp" }, credentials: async () => ({ token: "T.p.s", accountId: "a" }), upstream: `http://127.0.0.1:${(up.address() as AddressInfo).port}` });
	try {
		const token = proxy.register("t");
		const ws = (extra: string) => `GET ${CODEX_PATH} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`;
		const e = await exchange(port(proxy), ws("Expect: 100-continue\r\n"), 3000);
		assert.match(e.out, /^HTTP\/1\.1 417/);
		assert.equal(upstreamHits, 0, "an Expect upgrade reached upstream");
		const ok = await exchange(port(proxy), ws(""), 1500);
		assert.match(ok.out, /^HTTP\/1\.1 101/);
		assert.match(ok.out, /sec-websocket-accept: abc/i);
		assert.doesNotMatch(ok.out, /x-hop|set-cookie|x-upstream-secret/i);
	} finally {
		await proxy.close();
		up.close();
	}
});
