/**
 * Import a tar stream (from `docker cp <ctr>:<dir>/. -`) into a fresh host dir, checking every entry before anything
 * of it is written: only regular files and directories are created (links, devices and fifos are skipped), a path that
 * is absolute or climbs out is refused, and the entry count and the cumulative size stop the import at their caps (and
 * at the run's disk budget). The caller stops the producer when the import is refused.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import type { DiskBudget } from "./budget.ts";

export interface TarImport {
	files: number;
	bytes: number;
	entries: number;
	/** Links, devices and fifos left out. */
	skipped: number;
	refused?: string;
}

const str = (b: Buffer) => {
	const z = b.indexOf(0);
	return (z < 0 ? b : b.subarray(0, z)).toString("utf8");
};

function octal(b: Buffer): number | undefined {
	if (b[0]! & 0x80) return undefined; // base-256: far beyond any cap
	const s = str(b).trim();
	if (s === "") return 0;
	return /^[0-7]+$/.test(s) ? Number.parseInt(s, 8) : undefined;
}

/** `path` from PAX records ("<len> key=value\n"). */
function paxPath(b: Buffer): string | undefined {
	let path: string | undefined;
	let o = 0;
	while (o < b.length) {
		const sp = b.indexOf(32, o);
		if (sp < 0) break;
		const len = Number(b.subarray(o, sp).toString("ascii"));
		if (!Number.isInteger(len) || len <= 0 || o + len > b.length) break;
		const rec = b.subarray(sp + 1, o + len - 1).toString("utf8");
		const eq = rec.indexOf("=");
		if (eq > 0 && rec.slice(0, eq) === "path") path = rec.slice(eq + 1);
		o += len;
	}
	return path;
}

/** The entry's path under the import root, or undefined when it is not a safe relative path. */
export function safeRelative(name: string): string | undefined {
	if (name.includes("\0") || name.startsWith("/")) return undefined;
	const parts = name.split("/").filter((p) => p !== "" && p !== ".");
	if (parts.some((p) => p === "..")) return undefined;
	return parts.join("/");
}

const MAX_META = 64 << 10;

export function importTar(stream: Readable, dest: string, limits: { maxBytes: number; maxEntries: number; budget?: DiskBudget }): Promise<TarImport> {
	const root = resolve(dest);
	mkdirSync(root, { recursive: true });
	const r: TarImport = { files: 0, bytes: 0, entries: 0, skipped: 0 };
	return new Promise((done) => {
		let buf: Buffer = Buffer.alloc(0);
		// What the current entry's data goes to: a file, a metadata buffer, or nowhere (skipped).
		let state: { kind: "header" } | { kind: "data"; left: number; pad: number; fd?: number; meta?: Buffer[]; metaType?: string } = { kind: "header" };
		let nextName: string | undefined;
		let finished = false;
		const finish = (refused?: string) => {
			if (finished) return;
			finished = true;
			if (state.kind === "data" && state.fd !== undefined) closeSync(state.fd);
			if (refused) r.refused = refused;
			stream.removeListener("data", onData);
			// After a clean end the rest is drained, not cut, so the writer exits on its own; a refusal stops it.
			if (refused) stream.destroy();
			else stream.resume();
			done(r);
		};
		const header = (h: Buffer): string | undefined => {
			if (h.every((x) => x === 0)) return "end";
			const type = String.fromCharCode(h[156]!) || "0";
			const size = octal(h.subarray(124, 136));
			if (size === undefined) return "refuse:size field";
			const pad = (512 - (size % 512)) % 512;
			if (type === "x" || type === "L") {
				if (size > MAX_META) return "refuse:metadata too large";
				state = { kind: "data", left: size, pad, meta: [], metaType: type };
				return undefined;
			}
			if (type === "g") {
				state = { kind: "data", left: size, pad };
				return undefined;
			}
			const prefix = str(h.subarray(345, 500));
			const raw = nextName ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
			nextName = undefined;
			if (++r.entries > limits.maxEntries) return "refuse:too many entries";
			const rel = safeRelative(raw);
			if (rel === undefined) return `refuse:unsafe path ${JSON.stringify(raw.slice(0, 120))}`;
			const target = rel === "" ? root : join(root, rel);
			if (target !== root && !target.startsWith(root + sep)) return "refuse:unsafe path";
			if (type === "5") {
				mkdirSync(target, { recursive: true });
				state = { kind: "data", left: size, pad };
				return undefined;
			}
			if (type !== "0" && type !== "\0" && type !== "7") {
				r.skipped++;
				state = { kind: "data", left: size, pad };
				return undefined;
			}
			if (rel === "") return "refuse:unsafe path";
			if (r.bytes + size > limits.maxBytes) return `refuse:artifact size cap (${limits.maxBytes} bytes)`;
			if (limits.budget && limits.budget.take(size) < size) return "refuse:run disk budget exhausted";
			r.bytes += size;
			r.files++;
			mkdirSync(join(target, ".."), { recursive: true });
			// Fresh dir, no links ever created in it: "wx" only guards against a duplicate entry.
			const fd = openSync(target, "wx", 0o644);
			state = { kind: "data", left: size, pad, fd };
			return undefined;
		};
		const pump = () => {
			for (;;) {
				if (state.kind === "header") {
					if (buf.length < 512) return;
					const h = buf.subarray(0, 512);
					buf = buf.subarray(512);
					const v = header(h);
					if (v === "end") return finish();
					if (v?.startsWith("refuse:")) return finish(v.slice(7));
					continue;
				}
				const s = state;
				if (s.left > 0) {
					if (!buf.length) return;
					const take = buf.subarray(0, Math.min(buf.length, s.left));
					buf = buf.subarray(take.length);
					s.left -= take.length;
					if (s.fd !== undefined) writeSync(s.fd, take);
					else if (s.meta) s.meta.push(Buffer.from(take));
					if (s.left > 0) return;
				}
				if (buf.length < s.pad) return;
				buf = buf.subarray(s.pad);
				if (s.fd !== undefined) closeSync(s.fd);
				if (s.meta) {
					const m = Buffer.concat(s.meta);
					nextName = s.metaType === "L" ? str(m) : (paxPath(m) ?? nextName);
				}
				state = { kind: "header" };
			}
		};
		const onData = (d: Buffer) => {
			if (finished) return;
			buf = buf.length ? Buffer.concat([buf, d]) : d;
			try {
				pump();
			} catch (error) {
				finish(`write failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		};
		stream.on("data", onData);
		stream.on("error", () => finish("stream error"));
		// Destroyed before its end (the run stopped, the copy was killed): incomplete.
		stream.on("close", () => finish("stream closed before the tar's end"));
		// Only the end blocks finish an import: a stream that stops before them is incomplete, wherever it stops.
		stream.on("end", () => finish(state.kind === "data" && state.left > 0 ? "truncated tar" : "tar ended without its end blocks"));
	});
}
