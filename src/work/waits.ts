import type { SessionSummary } from "../aggregate.ts";
import type { Filter } from "../model.ts";
import { type LedgerEvent, waitSignal } from "./sb.ts";

const KINDS = ["human", "device", "idle"] as const;
type Kind = typeof KINDS[number];

export interface WaitDay {
	day: string;
	project: string;
	/** Missing means no supporting observation, not zero. */
	counts: Partial<Record<Kind, number>>;
}

/** Count observations before any per-item clipping, copying or merging. The cache needs only daily counts. */
export function collectWaits(summaries: SessionSummary[], ledger: Map<string, LedgerEvent[]>): WaitDay[] {
	const byDay = new Map<string, WaitDay>();
	const row = (day: string, project: string) => {
		const key = JSON.stringify([day, project]);
		let r = byDay.get(key);
		if (!r) byDay.set(key, r = { day, project, counts: {} });
		return r.counts;
	};
	const main = new Map(summaries.filter((s) => s.kind === "interactive").map((s) => [s.sessionId, s]));
	const starts = new Set<string>();
	const noted = new Map<string, string[]>();
	for (const [session, events] of ledger) {
		const source = main.get(session);
		if (!source) continue;
		for (const e of events) {
			const signal = waitSignal(e);
			if (!signal) continue;
			const times = noted.get(session) ?? [];
			times.push(e.at);
			noted.set(session, times);
			// A repeated observation of the same start is still one wait, including across handoffs.
			const occurrence = JSON.stringify([signal.key, e.at]);
			if (signal.start && starts.has(occurrence)) continue;
			const counts = row(e.at.slice(0, 10), source.project);
			counts[signal.kind] ??= 0;
			if (signal.start) {
				starts.add(occurrence);
				counts[signal.kind] += 1;
			}
		}
	}
	for (const [session, s] of main) {
		if (!s.work) continue;
		for (const day of Object.keys(s.days)) row(day, s.project).idle ??= 0;
		const times = noted.get(session) ?? [];
		const questions = s.work.gaps.filter((g) => g.via === "ask");
		// A wake (even one naming a person or peer) doesn't identify a wait. Exclude gaps containing a
		// recorded wait event or overlapping a question, but don't try to attribute the gap to either.
		const gaps = new Set<string>();
		for (const g of s.work.gaps) {
			if (g.via !== "idle" || times.some((at) => at >= g.start && at <= g.end) || questions.some((q) => q.start < g.end && q.end > g.start)) continue;
			const key = JSON.stringify([g.start, g.end]);
			if (gaps.has(key)) continue;
			gaps.add(key); // Local to this raw session, not to each todo it intersects.
			const counts = row(g.start.slice(0, 10), s.project);
			counts.idle = (counts.idle ?? 0) + 1;
		}
	}
	return [...byDay.values()];
}

export function summarizeWaits(days: WaitDay[] | undefined, filter: Filter): Record<Kind, number | null> {
	const out: Record<Kind, number | null> = { human: null, device: null, idle: null };
	for (const { day, project, counts } of days ?? []) {
		if ((filter.project && project !== filter.project) || (filter.since && day < filter.since) || (filter.until && day > filter.until)) continue;
		for (const kind of KINDS) {
			const n = counts[kind];
			if (n !== undefined) out[kind] = (out[kind] ?? 0) + n;
		}
	}
	return out;
}
