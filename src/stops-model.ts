/**
 * Premature stop and stall analytics over session rows, by session kind and main model: the numbers for choosing a
 * model (the `stops` section of the report model and the `evals_query` view `stops`).
 */
import type { SessionRow } from "./aggregate.ts";
import type { Rate } from "./model.ts";
import { PREMATURE_REASONS, type PrematureReason, SILENCE_KINDS, type SilenceKind } from "./stops.ts";

const rate = (num: number, den: number): Rate => ({ value: den > 0 ? num / den : null, n: den });
/** Fewer sessions than this in a row: its rates may be chance (the report's small-sample bound). */
export const MIN_SESSIONS = 20;

export interface StopGroup {
	kind: "main" | "subagent";
	model: string;
	sessions: number;
	/** Sessions with a premature stop, over sessions with a stop. */
	prematureStop: Rate;
	/** Premature stops over stops. */
	prematurePerStop: Rate;
	/** Sessions with a silent stall, over sessions with a turn. */
	silentStall: Rate;
	stallsPerHour: number | null;
	meanStallMs: number | null;
	maxStallMs: number;
	/** Stall time over time inside turns. */
	stallTime: number | null;
	/** Sessions with an unproductive loop, and with a manual restart, over all sessions. */
	loop: Rate;
	restart: Rate;
	reasons: Partial<Record<PrematureReason, number>>;
	kinds: Partial<Record<SilenceKind, number>>;
	small: boolean;
}

const sum = (map: Partial<Record<string, number>>) => Object.values(map).reduce<number>((s, v) => s + (v ?? 0), 0);

/** One group per session kind and model, most sessions first; rows without stop facts (older extracts, live-only) are left out. */
export function stopGroups(rows: SessionRow[]): StopGroup[] {
	const acc = new Map<string, { kind: "main" | "subagent"; model: string; sessions: number; withStop: number; premature: number; stops: number; prematureStops: number; withTurn: number; stalled: number; stalls: number; stallMs: number; maxStallMs: number; busyMs: number; loops: number; restarts: number; reasons: Partial<Record<PrematureReason, number>>; kinds: Partial<Record<SilenceKind, number>> }>();
	for (const r of rows) {
		const f = r.sf;
		if (!f) continue;
		const kind = r.k ? "subagent" : "main";
		const model = r.m ?? "unknown";
		const key = `${kind}|${model}`;
		const g = acc.get(key) ?? { kind, model, sessions: 0, withStop: 0, premature: 0, stops: 0, prematureStops: 0, withTurn: 0, stalled: 0, stalls: 0, stallMs: 0, maxStallMs: 0, busyMs: 0, loops: 0, restarts: 0, reasons: {}, kinds: {} };
		const premature = sum(f.p), stalls = sum(f.s);
		g.sessions += 1;
		if (f.n) g.withStop += 1;
		if (f.n && premature) g.premature += 1;
		g.stops += f.n;
		g.prematureStops += premature;
		if (f.b || stalls) g.withTurn += 1;
		if (stalls) g.stalled += 1;
		g.stalls += stalls;
		g.stallMs += f.ms;
		g.maxStallMs = Math.max(g.maxStallMs, f.mx);
		g.busyMs += f.b;
		if (f.l) g.loops += 1;
		if (f.r) g.restarts += 1;
		for (const k of PREMATURE_REASONS) if (f.p[k]) g.reasons[k] = (g.reasons[k] ?? 0) + f.p[k]!;
		for (const k of SILENCE_KINDS) if (f.s[k]) g.kinds[k] = (g.kinds[k] ?? 0) + f.s[k]!;
		acc.set(key, g);
	}
	return [...acc.values()]
		.sort((a, b) => b.sessions - a.sessions || a.kind.localeCompare(b.kind) || a.model.localeCompare(b.model))
		.map((g) => ({
			kind: g.kind,
			model: g.model,
			sessions: g.sessions,
			prematureStop: rate(g.premature, g.withStop),
			prematurePerStop: rate(g.prematureStops, g.stops),
			silentStall: rate(g.stalled, g.withTurn),
			stallsPerHour: g.busyMs ? g.stalls / (g.busyMs / 3_600_000) : null,
			meanStallMs: g.stalls ? Math.round(g.stallMs / g.stalls) : null,
			maxStallMs: g.maxStallMs,
			stallTime: g.busyMs ? g.stallMs / g.busyMs : null,
			loop: rate(g.loops, g.sessions),
			restart: rate(g.restarts, g.sessions),
			reasons: g.reasons,
			kinds: g.kinds,
			small: g.sessions < MIN_SESSIONS,
		}));
}

const pc = (r: Rate) => (r.value === null ? "n/a" : `${(r.value * 100).toFixed(1)}%`);
const mins = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 60_000).toFixed(1)}m`);
const list = (map: Partial<Record<string, number>>) => Object.entries(map).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

/** The `stops` view's lines: one per kind and model (at most eight), then the reasons and the definitions. */
export function stopsView(groups: StopGroup[], minSessions = MIN_SESSIONS): string[] {
	if (!groups.length) return ["no stop facts in this range: run /evals extract (extractor 8 or later)"];
	const reasons: Partial<Record<string, number>> = {}, kinds: Partial<Record<string, number>> = {};
	for (const g of groups) {
		for (const [k, v] of Object.entries(g.reasons)) reasons[k] = (reasons[k] ?? 0) + (v ?? 0);
		for (const [k, v] of Object.entries(g.kinds)) kinds[k] = (kinds[k] ?? 0) + (v ?? 0);
	}
	return [
		`kind model n: premature stop (per stop), silent stall, stalls/h, stall avg/max, stall share of turn time, loop, restart; * = under ${minSessions} sessions, may be chance`,
		...groups.slice(0, 8).map((g) => `${g.kind} ${g.model} n=${g.sessions}${g.small ? "*" : ""}: ${pc(g.prematureStop)} (${pc(g.prematurePerStop)}), ${pc(g.silentStall)}, ${g.stallsPerHour === null ? "n/a" : g.stallsPerHour.toFixed(2)}/h, ${mins(g.meanStallMs)}/${mins(g.maxStallMs)}, ${g.stallTime === null ? "n/a" : `${(g.stallTime * 100).toFixed(1)}%`}, ${pc(g.loop)}, ${pc(g.restart)}`),
		`premature stops: ${list(reasons)}; stalls: ${list(kinds)}`,
		"premature = the next prompt only says continue (or pi-goal continues), or the last stop leaves own todos open; stall = no session entry >=2m before a reply or >=10m in a tool that does not wait by design; loop = 3 identical tool calls in a row; restart = interrupted, then prompted again",
	];
}
