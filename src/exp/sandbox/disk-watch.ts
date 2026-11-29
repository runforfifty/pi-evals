/**
 * Host disk a sandboxed trial fills through its writable mounts (the work tree, its agent and session dirs). There is
 * no filesystem quota across OrbStack and rootless Docker, so a watcher measures those dirs every few seconds (a
 * bounded walk that never follows a link) and calls `onOver` when their growth since the trial started passes the
 * trial's cap, when the run's disk budget cannot hold it, or when the host's free space drops below a floor. The
 * caller stops the trial's containers on the spot, as at its deadline.
 *
 * Residual: a burst written between two polls is caught at the next poll, not prevented.
 */
import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DiskBudget } from "./budget.ts";

/** Allocated bytes under `dir` (lstat: links are counted as themselves, never followed); `capped` past `maxEntries`. */
export async function measureTree(dir: string, maxEntries: number): Promise<{ bytes: number; entries: number; capped: boolean }> {
	let bytes = 0;
	let entries = 0;
	const stack = [dir];
	while (stack.length) {
		const d = stack.pop() as string;
		let list;
		try {
			list = await readdir(d, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of list) {
			if (++entries > maxEntries) return { bytes, entries, capped: true };
			const p = join(d, e.name);
			try {
				const st = await lstat(p);
				bytes += st.blocks * 512;
				if (st.isDirectory()) stack.push(p);
			} catch {}
		}
	}
	return { bytes, entries, capped: false };
}

/** Free bytes for unprivileged users on the file system holding `path`. */
export const hostFreeBytes = (path: string) => {
	const s = statfsSync(path);
	return Number(s.bavail) * Number(s.bsize);
};

export interface DiskWatch {
	/** Growth at the last poll. */
	growth(): number;
	/** Why the watcher called over, if it did. */
	over(): string | undefined;
	stop(): Promise<void>;
}

export async function watchDisk(o: {
	key: string;
	dirs: string[];
	capBytes: number;
	budget?: DiskBudget;
	intervalMs?: number;
	maxEntries?: number;
	minFreeBytes?: number;
	/** Paths whose file systems must keep `minFreeBytes` free (default the watched dirs). */
	freePaths?: string[];
	freeBytes?: (path: string) => number;
	onOver: (why: string) => void;
}): Promise<DiskWatch> {
	const maxEntries = o.maxEntries ?? 500_000;
	const total = async () => {
		let bytes = 0;
		for (const d of o.dirs) {
			const m = await measureTree(d, maxEntries);
			if (m.capped) return { bytes, capped: true };
			bytes += m.bytes;
		}
		return { bytes, capped: false };
	};
	const baseline = (await total()).bytes;
	let growth = 0;
	let over: string | undefined;
	let stopped = false;
	const call = (why: string) => {
		if (over) return;
		over = why;
		o.onOver(why);
	};
	const check = async () => {
		const t = await total();
		if (stopped) return;
		growth = Math.max(0, t.bytes - baseline);
		// The run's budget always holds what the trial took, whatever else is wrong.
		const fits = o.budget ? o.budget.hold(o.key, growth) : true;
		if (t.capped) call(`disk cap: over ${maxEntries} files in the trial's mounts`);
		else if (growth > o.capBytes) call(`disk cap: the trial's mounts grew ${growth} bytes (cap ${o.capBytes})`);
		else if (!fits) call(`run disk budget exhausted (the trial's mounts grew ${growth} bytes)`);
		if (o.minFreeBytes !== undefined) {
			const free = o.freeBytes ?? hostFreeBytes;
			for (const p of o.freePaths ?? o.dirs) {
				const f = free(p);
				if (f < o.minFreeBytes) call(`host free space below the floor (${f} bytes free on ${p}, floor ${o.minFreeBytes})`);
			}
		}
	};
	const loop = (async () => {
		while (!stopped) {
			await new Promise((r) => setTimeout(r, o.intervalMs ?? 3000));
			if (stopped) break;
			await check();
		}
	})();
	return {
		growth: () => growth,
		over: () => over,
		async stop() {
			stopped = true;
			await loop;
		},
	};
}

export interface SessionCaps {
	maxFiles: number;
	maxFileBytes: number;
	maxTotalBytes: number;
}

export const DEFAULT_SESSION_CAPS: SessionCaps = { maxFiles: 2000, maxFileBytes: 64 << 20, maxTotalBytes: 256 << 20 };

/**
 * Why the trial's session and agent dirs are too big to read on the host, or undefined. Checked by lstat before any
 * file is read, so grading reads at most the caps.
 */
export function sessionOverCaps(dirs: string[], caps: SessionCaps = DEFAULT_SESSION_CAPS): string | undefined {
	let files = 0;
	let total = 0;
	for (const root of dirs) {
		const stack = [root];
		while (stack.length) {
			const d = stack.pop() as string;
			let list;
			try {
				list = readdirSync(d, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const e of list) {
				const p = join(d, e.name);
				let st;
				try {
					st = lstatSync(p);
				} catch {
					continue;
				}
				if (st.isDirectory()) {
					stack.push(p);
					continue;
				}
				if (++files > caps.maxFiles) return `session export: over ${caps.maxFiles} files`;
				if (st.size > caps.maxFileBytes) return `session export: a file of ${st.size} bytes (cap ${caps.maxFileBytes})`;
				total += st.size;
				if (total > caps.maxTotalBytes) return `session export: over ${caps.maxTotalBytes} bytes`;
			}
		}
	}
	return undefined;
}
