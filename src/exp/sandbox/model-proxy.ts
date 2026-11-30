/**
 * The host model proxy: the only way a sandboxed trial reaches its model. One per run. It accepts exactly
 * `POST /backend-api/codex/responses` (SSE) and a WebSocket upgrade of the same path, each carrying a trial's own
 * dummy bearer token; anything else is refused before its body is read. An accepted request has its dummy
 * `Authorization` and `chatgpt-account-id` replaced by the real ones from pi's ModelRuntime (which refreshes OAuth
 * under pi's auth.json lock) and goes to chatgpt.com. The real token never reaches a trial: it is not echoed, logged,
 * or written anywhere by this module.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request as httpRequest, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { closeServer, type Endpoint, listen } from "./listen.ts";

export const CODEX_PATH = "/backend-api/codex/responses";
export const DEFAULT_UPSTREAM = "https://chatgpt.com";
/** Requests one trial may send through the proxy (Scale's turn cap is 250). */
export const DEFAULT_MAX_REQUESTS = 400;
const JWT_CLAIM = "https://api.openai.com/auth";
/** 2100-01-01: the dummy credential never looks due for a refresh, so a trial's pi never tries one. */
export const DUMMY_EXPIRES = 4_102_444_800_000;

export interface RealCredential {
	token: string;
	accountId: string;
}

/** One log line: the trial, transport and status, or the reason a request was refused; never a URL or a header value. */
export type ProxyEvent = { at: string; trial?: string; transport?: "sse" | "ws"; status: number; denied?: string };

export interface ModelProxy {
	endpoint: Endpoint;
	/** A new dummy access token for a trial; the trial's auth.json carries it. `maxRequests` overrides the proxy's cap. */
	register(trial: string, maxRequests?: number): string;
	unregister(token: string): void;
	/** Accepted requests per trial so far. */
	requests(trial: string): number;
	close(): Promise<void>;
}

const b64 = (s: string) => Buffer.from(s).toString("base64").replace(/=+$/, "");

/** A JWT-shaped dummy token pi can read an account id from; it authorizes nothing outside this proxy. */
export function dummyAccessToken(nonce = randomBytes(24).toString("hex")): string {
	const header = b64(JSON.stringify({ alg: "none", typ: "JWT" }));
	const payload = b64(JSON.stringify({ [JWT_CLAIM]: { chatgpt_account_id: "exp-trial" }, exp: DUMMY_EXPIRES / 1000, jti: nonce }));
	return `${header}.${payload}.${b64(nonce)}`;
}

/** The trial agent dir's auth.json: an openai-codex OAuth credential that only this proxy accepts. */
export function dummyAuthJson(token: string): string {
	return `${JSON.stringify({ "openai-codex": { type: "oauth", access: token, refresh: "exp-dummy-refresh", expires: DUMMY_EXPIRES, accountId: "exp-trial" } }, null, 2)}\n`;
}

/** The account id in a ChatGPT access token. */
export function accountIdOf(token: string): string {
	const part = token.split(".")[1];
	if (!part) throw new Error("access token is not a JWT");
	const payload = JSON.parse(Buffer.from(part, "base64").toString("utf8")) as Record<string, { chatgpt_account_id?: string } | undefined>;
	const id = payload[JWT_CLAIM]?.chatgpt_account_id;
	if (!id) throw new Error("access token has no account id");
	return id;
}

/** Real credentials from pi's ModelRuntime over `authPath`: refreshed when due, under pi's auth.json lock. */
export async function piCredentials(authPath: string): Promise<() => Promise<RealCredential>> {
	const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
	return async () => {
		const r = await runtime.getAuth("openai-codex");
		const token = r?.auth.apiKey;
		if (!token) throw new Error(`no openai-codex credential in ${authPath}`);
		return { token, accountId: accountIdOf(token) };
	};
}

// Never forwarded: hop-by-hop, the trial's own auth, and anything naming the client.
const DROP = new Set(["sec-websocket-extensions", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade", "host", "authorization", "chatgpt-account-id", "cookie", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);
/** Headers of a 101 handshake reply passed back to the trial (Upgrade and Connection are written fresh). */
/** No sec-websocket-extensions: compression is never negotiated, so every client frame stays countable. */
const WS_KEEP = new Set(["sec-websocket-accept", "sec-websocket-protocol"]);
const DROP_BACK = new Set(["connection", "keep-alive", "transfer-encoding", "set-cookie", "upgrade"]);

/** The headers sent upstream: the trial's, minus DROP, plus the real credential. */
/** The header names a Connection header lists: hop-by-hop for this connection only (RFC 9110 7.6.1). */
export function connectionNamed(value: string | string[] | undefined): Set<string> {
	return new Set((Array.isArray(value) ? value.join(",") : value ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
}

export function upstreamHeaders(raw: IncomingHttpHeaders, cred: RealCredential, host: string, ws: boolean): Record<string, string | string[]> {
	const out: Record<string, string | string[]> = {};
	const named = connectionNamed(raw.connection);
	for (const [k, v] of Object.entries(raw)) if (v !== undefined && !DROP.has(k.toLowerCase()) && !named.has(k.toLowerCase())) out[k] = v;
	out.host = host;
	out.authorization = `Bearer ${cred.token}`;
	out["chatgpt-account-id"] = cred.accountId;
	if (ws) {
		out.connection = "Upgrade";
		out.upgrade = "websocket";
	}
	return out;
}

/** Why a request is refused, or undefined when its method, path and upgrade fit the allow-list. */
export function refusePath(method: string | undefined, url: string | undefined, upgrade: boolean): string | undefined {
	if (url !== CODEX_PATH) return "path";
	if (upgrade ? method !== "GET" : method !== "POST") return "method";
	return undefined;
}

const bearer = (h: IncomingHttpHeaders) => {
	const m = /^Bearer (\S+)$/.exec(h.authorization ?? "");
	return m?.[1];
};

export async function startModelProxy(options: {
	listen: { kind: "unix"; path: string } | { kind: "tcp" };
	credentials: () => Promise<RealCredential>;
	upstream?: string;
	maxRequests?: number;
	onEvent?: (e: ProxyEvent) => void;
}): Promise<ModelProxy> {
	const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
	const request = upstream.protocol === "https:" ? httpsRequest : httpRequest;
	const max = options.maxRequests ?? DEFAULT_MAX_REQUESTS;
	const trials = new Map<string, string>();
	const counts = new Map<string, number>();
	const caps = new Map<string, number>();
	const sockets = new Set<Duplex>();
	const emit = (e: Omit<ProxyEvent, "at">) => options.onEvent?.({ at: new Date().toISOString(), ...e });

	/** The trial a request belongs to, or a refusal (status and reason) decided from its headers alone. */
	/** Count one model request against the trial's cap; false once the cap is reached. */
	const take = (trial: string) => {
		const n = (counts.get(trial) ?? 0) + 1;
		if (n > (caps.get(trial) ?? max)) return false;
		counts.set(trial, n);
		return true;
	};
	/**
	 * The trial a request belongs to, or a refusal (status and reason) decided from its headers alone. A POST is one
	 * request; a WebSocket upgrade is admitted below the cap and each of its client messages is a request (wsClientCounter).
	 */
	const admit = (req: IncomingMessage, upgrade: boolean): { trial: string } | { status: number; reason: string } => {
		const path = refusePath(req.method, req.url, upgrade);
		if (path) return { status: 403, reason: path };
		const token = bearer(req.headers);
		const trial = token ? trials.get(token) : undefined;
		if (!trial) return { status: 401, reason: "token" };
		if (upgrade ? (counts.get(trial) ?? 0) >= (caps.get(trial) ?? max) : !take(trial)) return { status: 403, reason: "request_limit" };
		return { trial };
	};

	const deny = (res: ServerResponse, status: number, reason: string) => {
		res.writeHead(status, { "content-type": "application/json", connection: "close" });
		res.end(`${JSON.stringify({ error: { message: `pi-evals model proxy: refused (${reason})` } })}\n`);
		// The body was never read: drop the connection rather than drain it.
		res.once("finish", () => res.socket?.destroy());
	};

	const server = createServer((req, res) => {
		const a = admit(req, false);
		if ("status" in a) {
			emit({ status: a.status, denied: a.reason });
			return deny(res, a.status, a.reason);
		}
		options.credentials().then(
			(cred) => {
				const up = request({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method: "POST", path: CODEX_PATH, headers: upstreamHeaders(req.headers, cred, upstream.host, false) }, (ur) => {
					const headers: Record<string, string | string[]> = {};
					const named = connectionNamed(ur.headers.connection);
					for (const [k, v] of Object.entries(ur.headers)) if (v !== undefined && !DROP_BACK.has(k) && !named.has(k)) headers[k] = v;
					res.writeHead(ur.statusCode ?? 502, headers);
					ur.pipe(res);
					emit({ trial: a.trial, transport: "sse", status: ur.statusCode ?? 502 });
				});
				up.on("error", () => {
					if (!res.headersSent) deny(res, 502, "upstream");
					else res.destroy();
					emit({ trial: a.trial, transport: "sse", status: 502, denied: "upstream" });
				});
				req.pipe(up);
				res.on("close", () => up.destroy());
			},
			() => {
				deny(res, 502, "credential");
				emit({ trial: a.trial, transport: "sse", status: 502, denied: "credential" });
			},
		);
	});

	// No "100 Continue" goes out on Node's own before the token is checked: an Expect header is refused outright.
	const refuseExpect = (_req: IncomingMessage, res: ServerResponse) => {
		emit({ status: 417, denied: "expect" });
		deny(res, 417, "expect");
	};
	server.on("checkContinue", refuseExpect);
	server.on("checkExpectation", refuseExpect);
	const conns = new Set<Duplex>();
	server.on("connection", (c: Duplex) => {
		conns.add(c);
		c.on("close", () => conns.delete(c));
	});

	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		const refuse = (status: number, reason: string) => {
			socket.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify({ error: { message: `pi-evals model proxy: refused (${reason})` } })}\n`);
		};
		const isWs = String(req.headers.upgrade ?? "").toLowerCase() === "websocket";
		// As for plain HTTP: an Expect header is refused before the token is looked at.
		const a = req.headers.expect !== undefined ? { status: 417, reason: "expect" } : isWs ? admit(req, true) : { status: 403, reason: "upgrade" };
		if ("status" in a) {
			emit({ status: a.status, denied: a.reason });
			return refuse(a.status, a.reason);
		}
		options.credentials().then(
			(cred) => {
				const up = request({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method: "GET", path: CODEX_PATH, headers: upstreamHeaders(req.headers, cred, upstream.host, true) });
				up.on("upgrade", (ur, upSocket, upHead) => {
					sockets.add(upSocket);
					upSocket.on("close", () => sockets.delete(upSocket));
					// The handshake reply carries the WebSocket headers only; upstream's others stay here.
					const lines = [`HTTP/1.1 ${ur.statusCode ?? 101} ${ur.statusMessage ?? "Switching Protocols"}`, "Upgrade: websocket", "Connection: Upgrade"];
					for (let i = 0; i < ur.rawHeaders.length; i += 2) if (WS_KEEP.has(ur.rawHeaders[i].toLowerCase())) lines.push(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}`);
					socket.write(`${lines.join("\r\n")}\r\n\r\n`);
					if (upHead.length) socket.write(upHead);
					// Client to upstream goes through the counter: each message is a model request, and the one past the cap
					// (or a frame it cannot count) ends the connection before its header is complete upstream.
					const count = wsClientCounter(() => take(a.trial));
					const feed = (d: Buffer) => {
						const r = count(d);
						if (r.forward) upSocket.write(r.forward === d.length ? d : d.subarray(0, r.forward));
						if (!r.refused) return true;
						emit({ trial: a.trial, transport: "ws", status: 403, denied: r.refused });
						socket.destroy();
						upSocket.destroy();
						return false;
					};
					if (head.length && !feed(head)) return;
					upSocket.pipe(socket);
					socket.on("data", (d: Buffer) => {
						if (feed(d) && upSocket.writableNeedDrain) {
							socket.pause();
							upSocket.once("drain", () => socket.resume());
						}
					});
					upSocket.on("error", () => socket.destroy());
					upSocket.on("close", () => socket.destroy());
					socket.on("close", () => upSocket.destroy());
					emit({ trial: a.trial, transport: "ws", status: ur.statusCode ?? 101 });
				});
				up.on("response", (ur) => {
					const lines = [`HTTP/1.1 ${ur.statusCode} ${ur.statusMessage ?? ""}`];
					const named = connectionNamed(ur.headers.connection);
					for (let i = 0; i < ur.rawHeaders.length; i += 2) {
						const k = ur.rawHeaders[i].toLowerCase();
						if (!DROP_BACK.has(k) && !named.has(k) && k !== "content-length") lines.push(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}`);
					}
					socket.write(`${lines.join("\r\n")}\r\nconnection: close\r\n\r\n`);
					ur.pipe(socket);
					emit({ trial: a.trial, transport: "ws", status: ur.statusCode ?? 502 });
				});
				up.on("error", () => {
					refuse(502, "upstream");
					emit({ trial: a.trial, transport: "ws", status: 502, denied: "upstream" });
				});
				up.end();
			},
			() => {
				refuse(502, "credential");
				emit({ trial: a.trial, transport: "ws", status: 502, denied: "credential" });
			},
		);
	});

	const endpoint = await listen(server, options.listen);
	return {
		endpoint,
		register(trial, maxRequests) {
			const token = dummyAccessToken();
			trials.set(token, trial);
			if (maxRequests !== undefined) caps.set(trial, maxRequests);
			else caps.delete(trial);
			return token;
		},
		unregister(token) {
			trials.delete(token);
		},
		requests: (trial) => counts.get(trial) ?? 0,
		async close() {
			for (const s of sockets) s.destroy();
			for (const c of conns) c.destroy();
			server.closeAllConnections();
			await closeServer(server);
		},
	};
}

/**
 * Counts a WebSocket client's messages (RFC 6455) as the bytes stream past: each text or binary frame that starts a
 * message calls `take()` once; continuations and control frames do not. Returns how many bytes of the chunk may go
 * upstream: all of them, or those before the header of a message `take()` refused (`request_limit`) or of a frame it
 * cannot count (`protocol`: unmasked, RSV bits from an extension, a reserved opcode, a stray continuation).
 */
export function wsClientCounter(take: () => boolean): (chunk: Buffer) => { forward: number; refused?: "request_limit" | "protocol" } {
	let hdr = Buffer.alloc(0);
	let skip = 0;
	let fragmented = false;
	let dead: "request_limit" | "protocol" | undefined;
	const headerLength = (h: Buffer) => {
		if (h.length < 2) return undefined;
		const len7 = (h[1] as number) & 0x7f;
		return 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + ((h[1] as number) & 0x80 ? 4 : 0);
	};
	return (chunk) => {
		if (dead) return { forward: 0, refused: dead };
		let start = hdr.length ? 0 : -1;
		let i = 0;
		const stop = (why: "request_limit" | "protocol") => {
			dead = why;
			return { forward: Math.max(0, start), refused: why };
		};
		while (i < chunk.length) {
			if (skip > 0) {
				const n = Math.min(skip, chunk.length - i);
				skip -= n;
				i += n;
				continue;
			}
			if (!hdr.length) start = i;
			hdr = Buffer.concat([hdr, chunk.subarray(i, i + 1)]);
			i++;
			const need = headerLength(hdr);
			if (need === undefined || hdr.length < need) continue;
			const b0 = hdr[0] as number;
			const b1 = hdr[1] as number;
			const op = b0 & 0x0f;
			const fin = (b0 & 0x80) !== 0;
			if (b0 & 0x70 || !(b1 & 0x80)) return stop("protocol");
			if (op === 1 || op === 2) {
				if (fragmented) return stop("protocol");
				if (!take()) return stop("request_limit");
				fragmented = !fin;
			} else if (op === 0) {
				if (!fragmented) return stop("protocol");
				if (fin) fragmented = false;
			} else if (op < 8 || op > 10) return stop("protocol");
			const len7 = b1 & 0x7f;
			const len = len7 === 126 ? hdr.readUInt16BE(2) : len7 === 127 ? hdr.readBigUInt64BE(2) : BigInt(len7);
			if (BigInt(len) > BigInt(Number.MAX_SAFE_INTEGER)) return stop("protocol");
			skip = Number(len);
			hdr = Buffer.alloc(0);
		}
		return { forward: chunk.length };
	};
}
