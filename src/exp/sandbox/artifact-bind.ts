/** A user-namespaced grader writes only this private mount. Both import and cleanup require a confirmed-gone writer. */
import { constants, createWriteStream } from "node:fs";
import { isUtf8 } from "node:buffer";
import { chmod, lstat, mkdir, open, opendir, rmdir, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import type { DiskBudget } from "./budget.ts";
import type { TarImport } from "./tar-import.ts";

/** Restore only the owner's directory access. Never chmod links (including hard-linked regular files). */
async function openDir(path: string | Buffer) {
	const st = await lstat(path);
	if (!st.isDirectory()) throw new Error("artifact mount is not a directory");
	if ((st.mode & 0o700) !== 0o700) await chmod(path, (st.mode & 0o777) | 0o700);
	// Node supports raw directory names here, but @types/node narrows this option to text encodings.
	return opendir(path, { encoding: "buffer" as BufferEncoding });
}

/** Strict staging walk: unknown usage refuses the grade. Only the confirmed-gone final pass may restore modes. */
export async function measureArtifacts(dir: string, max: number, gone: boolean) {
	const pending = [Buffer.from(dir)];
	let bytes = 0, entries = 0;
	while (pending.length) {
		const path = pending.pop()!;
		const st = await lstat(path);
		if (!st.isDirectory()) throw new Error("artifact directory changed during measure");
		if ((st.mode & 0o500) !== 0o500) {
			if (!gone) throw new Error("unreadable artifact directory");
			await chmod(path, (st.mode & 0o777) | 0o700);
		}
		// No readdir array: even one flat directory can hold far more than the entry cap.
		for await (const e of await opendir(path, { encoding: "buffer" as BufferEncoding, bufferSize: 1 })) {
			if (++entries > max) return { bytes, entries, capped: true };
			const child = Buffer.concat([path, Buffer.from("/"), Buffer.from(e.name)]);
			const entry = await lstat(child);
			bytes += entry.blocks * 512;
			if (entry.isDirectory()) pending.push(child);
			else if (gone && entry.isFile() && entry.nlink === 1 && !(entry.mode & 0o400)) await chmod(child, (entry.mode & 0o777) | 0o400);
		}
	}
	return { bytes, entries, capped: false };
}

/** Remove even a rejected, over-cap or chmod-000 tree; symlinks are unlinked, not traversed. */
export async function removeArtifactTree(root: string): Promise<void> {
	// Walk by byte name so even a rejected non-UTF-8 name can be removed. Close a directory before opening its children.
	const pending = [{ path: Buffer.from(root), visited: false }];
	while (pending.length) {
		const { path, visited } = pending.pop()!;
		if (visited) { await rmdir(path); continue; }
		pending.push({ path, visited: true });
		for await (const entry of await openDir(path)) {
			const child = Buffer.concat([path, Buffer.from("/"), Buffer.from(entry.name)]);
			if ((await lstat(child)).isDirectory()) pending.push({ path: child, visited: false });
			else await unlink(child);
		}
	}
}

export async function importArtifactTree(source: string, dest: string, limits: { artifactBytes: number; artifactEntries: number }, budget?: DiskBudget, signal?: AbortSignal): Promise<TarImport> {
	const result: TarImport = { bytes: 0, entries: 0, skipped: 0, files: 0 };
	const check = () => { if (signal?.aborted) throw new Error(`run stopped: ${String(signal.reason)}`); };
	const walk = async (dir: string, out: string) => {
		check();
		await mkdir(out, { mode: 0o700 });
		for await (const entry of await openDir(dir)) {
			check();
			if (++result.entries > limits.artifactEntries) throw new Error("too many artifact entries");
			const raw = Buffer.from(entry.name);
			if (!isUtf8(raw)) throw new Error("artifact name is not UTF-8");
			const name = raw.toString();
			const path = join(dir, name), target = join(out, name);
			const st = await lstat(path);
			if (st.isDirectory()) { await walk(path, target); continue; }
			if (!st.isFile() || st.nlink !== 1) { result.skipped++; continue; }
			if (st.size > limits.artifactBytes - result.bytes) throw new Error(`artifact size cap (${limits.artifactBytes} bytes)`);
			if (budget && budget.take(st.size) !== st.size) throw new Error("run disk budget exhausted");
			if (!(st.mode & 0o400)) await chmod(path, (st.mode & 0o777) | 0o400);
			const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
			try {
				// Fresh files, never the grader's modes or special bits. No process can still write the mount.
				await pipeline(fd.createReadStream(), createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
			} finally { await fd.close(); }
			result.bytes += st.size;
			result.files++;
		}
	};
	try { await walk(source, dest); check(); }
	catch (error) { result.refused = error instanceof Error ? error.message : String(error); }
	return result;
}
