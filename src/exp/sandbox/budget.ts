/**
 * Host disk the sandbox lets trials fill: a budget per run, and files with their own cap that draw from it. A trial
 * controls what its check prints and what its patch and artifacts hold; none of it may grow without bound on the host.
 */
import { closeSync, openSync, writeSync } from "node:fs";

/** Bytes a run's trials may write to its run dir through capped files, patches and artifacts. */
export class DiskBudget {
	used = 0;
	exhausted = false;
	readonly max: number;
	constructor(max: number) {
		this.max = max;
	}
	private readonly holds = new Map<string, number>();
	/**
	 * Hold `n` bytes for `key` (a trial's mount growth), replacing what it held. False, and the budget exhausted, when
	 * the hold does not fit; the hold is kept at `n` either way, so later trials see the disk it took.
	 */
	hold(key: string, n: number): boolean {
		this.used += n - (this.holds.get(key) ?? 0);
		this.holds.set(key, n);
		if (this.used > this.max) {
			this.exhausted = true;
			return false;
		}
		return true;
	}
	/** Reserve up to `n` bytes; returns how many were granted. */
	take(n: number): number {
		const granted = Math.max(0, Math.min(n, this.max - this.used));
		this.used += granted;
		if (granted < n) this.exhausted = true;
		return granted;
	}
}

/** A file that keeps at most `max` bytes (and what the budget grants), then one line saying it was cut. */
export class CappedFile {
	written = 0;
	truncated = false;
	private readonly fd: number;
	readonly path: string;
	readonly max: number;
	readonly budget?: DiskBudget;
	constructor(path: string, max: number, budget?: DiskBudget) {
		this.path = path;
		this.max = max;
		this.budget = budget;
		this.fd = openSync(path, "w", 0o644);
	}
	write(data: Buffer | string): void {
		if (this.truncated) return;
		const b = typeof data === "string" ? Buffer.from(data) : data;
		let room = Math.min(b.length, this.max - this.written);
		if (this.budget) room = this.budget.take(room);
		if (room > 0) writeSync(this.fd, b, 0, room);
		this.written += room;
		if (room < b.length) {
			this.truncated = true;
			writeSync(this.fd, `\n[pi-evals: truncated at ${this.written} bytes${this.budget?.exhausted ? " (run disk budget exhausted)" : ""}]\n`);
		}
	}
	close(): void {
		closeSync(this.fd);
	}
}

/** Per-trial caps on what grading brings back to the host. */
export interface GradeLimits {
	logBytes: number;
	patchBytes: number;
	artifactBytes: number;
	artifactEntries: number;
	eventBytes: number;
	stderrBytes: number;
	/** Growth of the trial's writable mounts (work tree, agent and session dirs), polled every `diskPollMs`. */
	trialDiskBytes: number;
	diskPollMs: number;
	/** A grading or exec container's writable layer, polled every `layerPollMs` where no storage-opt size applies. */
	layerBytes: number;
	layerPollMs: number;
}

export const DEFAULT_LIMITS: GradeLimits = {
	logBytes: 8 << 20,
	patchBytes: 32 << 20,
	artifactBytes: 64 << 20,
	artifactEntries: 2000,
	eventBytes: 64 << 20,
	stderrBytes: 4 << 20,
	trialDiskBytes: 2 * 1024 ** 3,
	diskPollMs: 3000,
	layerBytes: 8 * 1024 ** 3,
	layerPollMs: 5000,
};

/** A run stops starting trials, and a running trial is stopped, below this much free host disk. */
export const DEFAULT_MIN_FREE = 5 * 1024 ** 3;

/** A run's trials together. */
export const DEFAULT_RUN_BUDGET = 4 * 1024 ** 3;
