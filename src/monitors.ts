/** Reconcile monitor evidence within one session, before aggregating by day or project. */
import { type EvalRecord, NAMES } from "./schema.ts";

type Status = "completed" | "error" | "stopped" | "finished";

interface Create {
	kind: "create";
	id?: string;
	at: number;
	from?: number;
	key?: string;
}

interface Terminal {
	kind: "live" | "wake" | "stop" | "prior";
	id?: string;
	at: number;
	status: Status;
	from?: number;
	queuedAt?: number;
	wakeLoopId?: string;
	duration?: number;
	exit?: number;
	outputLines?: number;
	trace?: string;
}

export type MonitorFact = Create | Terminal;

export interface RecordedEnding {
	fact: Terminal;
	status: Status | "unknown";
	duration?: number;
}

export function monitorId(value: unknown): string | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
	return typeof value === "string" && /^\d{1,16}$/.test(value) ? value : undefined;
}

export function monitorTime(value: unknown): number | undefined {
	const ms = typeof value === "string" ? Date.parse(value) : value;
	return typeof ms === "number" && Number.isSafeInteger(ms) && Math.abs(ms) <= 8.64e15 ? ms : undefined;
}

export function monitorStatus(status: unknown, exit?: number): Status | undefined {
	if (status === "completed" || status === "error" || status === "stopped") return status;
	if (status !== "running" && exit !== undefined) return exit === 0 ? "completed" : "error";
	if (status === "finished") return status;
}

export const monitorExit = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;

export function liveMonitorFacts(records: EvalRecord[]) {
	const facts: Terminal[] = [];
	const epochs: number[] = [];
	for (const r of records) {
		if (r.source !== "live") continue;
		if (r.name === NAMES.session) {
			const at = monitorTime(r.ts);
			if (at !== undefined) epochs.push(at);
		} else if (r.name === NAMES.monitor) {
			const at = monitorTime(r.end_ts ?? r.ts);
			const exit = monitorExit(r.attrs["pi.monitor.exit_code"]);
			const status = monitorStatus(r.attrs["pi.monitor.status"], exit);
			if (at === undefined || !status) continue;
			const from = monitorTime(r.ts);
			const duration = r.duration_ms;
			const measured = from !== undefined && from <= at && duration === at - from;
			facts.push({ kind: "live", id: monitorId(r.attrs["pi.monitor.id"]), at, status, exit, from: measured ? from : undefined, duration: measured ? duration : undefined });
		}
	}
	return { facts, epochs };
}

const when = (t: Terminal) => t.queuedAt ?? t.at;
const rank = { live: 0, wake: 1, stop: 2, prior: 3 };

interface Lifecycle {
	create?: Create;
	runtimeStart?: number;
	terminals: Terminal[];
}

const startsAt = (lifecycle: Lifecycle) => lifecycle.runtimeStart ?? lifecycle.create?.from ?? lifecycle.create?.at;
// A successful stop observed a running monitor when its call began.
const stoppedAfter = (terminal: Terminal, old: Terminal) => terminal.kind === "stop" && terminal.from !== undefined && when(old) < terminal.from;
const timedOutcome = (t: Terminal) => t.kind === "live" || (t.kind === "wake" && t.queuedAt !== undefined);

function excludesClosed(candidate: Lifecycle, others: Lifecycle[], terminal: Terminal): boolean {
	return candidate.terminals.some((old) => {
		// Distinct one-shot wakes queued on either side of a new create can both
		// prove an ending even if the statuses match. Use actual queue timestamps,
		// and require the first wake to have been delivered before the new create.
		const queuedAt = terminal.queuedAt;
		if (old.wakeLoopId && terminal.wakeLoopId && old.wakeLoopId !== terminal.wakeLoopId && old.queuedAt !== undefined && queuedAt !== undefined
			&& others.some((lifecycle) => {
				const start = startsAt(lifecycle);
				return lifecycle.create !== undefined && start !== undefined && old.at < start && start <= queuedAt;
			})) return true;
		const closedAt = when(old);
		// There must be positive evidence that a separate candidate could have started after this one ended.
		if (!others.some((lifecycle) => (startsAt(lifecycle) ?? -Infinity) > closedAt)) return false;
		// Two timed observations with mutually exclusive outcomes are not repeats of the same terminal.
		return timedOutcome(terminal) && timedOutcome(old)
			&& old.status !== "finished" && terminal.status !== "finished" && old.status !== terminal.status
			&& candidate.terminals.every((previous) => previous.status === "finished" || previous.status === old.status);
	});
}

export function reconcileMonitors(facts: MonitorFact[], boundaries: number[] = []) {
	const epochs = [...new Set(boundaries)].sort((a, b) => a - b);
	const epochOf = (at: number) => epochs.findLastIndex((e) => e <= at);
	const earlierEvidence = epochs.length > 0 && facts.some((f) => (f.from ?? (f.kind === "create" ? f.at : when(f))) < epochs[0]);
	const creates: { fact: Create; outcomeKnown: boolean }[] = [];
	const endings: RecordedEnding[] = [];
	const unresolved: Terminal[] = [];
	const byId = new Map<string, { creates: Create[]; terminals: Terminal[] }>();
	const handles = new Map<Create, { fact: Create; outcomeKnown: boolean }>();
	const seenCreates = new Set<string>();
	for (const fact of facts) {
		if (fact.kind === "create") {
			if (fact.key && seenCreates.has(fact.key)) continue;
			if (fact.key) seenCreates.add(fact.key);
			const handle = { fact, outcomeKnown: false };
			creates.push(handle);
			handles.set(fact, handle);
		}
		if (!fact.id) {
			if (fact.kind !== "create") unresolved.push(fact);
			continue;
		}
		const group = byId.get(fact.id) ?? { creates: [], terminals: [] };
		byId.set(fact.id, group);
		if (fact.kind === "create") group.creates.push(fact);
		else group.terminals.push(fact);
	}

	for (const group of byId.values()) {
		const lifecycles: Lifecycle[] = group.creates.map((create) => ({ create, terminals: [] }));
		const measured = new Map<number, Terminal[]>();
		const other: Terminal[] = [];
		const seenTerminals = new Set<string>();
		for (const t of group.terminals.sort((a, b) => when(a) - when(b) || a.at - b.at)) {
			const key = JSON.stringify([t.kind, when(t), t.from, t.status, t.exit]);
			if (seenTerminals.has(key)) continue;
			seenTerminals.add(key);
			if (t.from !== undefined && epochOf(t.from) !== epochOf(when(t))) {
				unresolved.push(t);
			} else if (t.kind === "live" && t.from !== undefined) {
				const observations = measured.get(t.from) ?? [];
				observations.push(t);
				measured.set(t.from, observations);
			} else other.push(t);
		}

		// A native start may precede the tool result, but must lie inside that call's window.
		// Require unique matches in both directions; never choose the nearest timestamp.
		const possibleCreates = new Map<number, Lifecycle[]>();
		const possibleStarts = new Map<Lifecycle, number>();
		for (const at of measured.keys()) {
			const matches = lifecycles.filter(({ create: c }) => c && c.from !== undefined && c.from <= at && at <= c.at && epochOf(c.from) === epochOf(c.at));
			possibleCreates.set(at, matches);
			for (const m of matches) possibleStarts.set(m, (possibleStarts.get(m) ?? 0) + 1);
		}
		for (const [runtimeStart, terminals] of measured) {
			const matches = possibleCreates.get(runtimeStart) ?? [];
			if (matches.length === 1 && possibleStarts.get(matches[0]) === 1) {
				matches[0].runtimeStart = runtimeStart;
				matches[0].terminals.push(...terminals);
			} else lifecycles.push({ runtimeStart, terminals });
		}

		const orphans = new Map<number, Lifecycle[]>();
		for (const t of other) {
			const at = when(t);
			const epoch = epochOf(at);
			// Delivery time is not an occurrence time. An old wake cannot attach to a reused ID.
			if (t.kind === "wake" && t.queuedAt === undefined && (lifecycles.length > 1 || orphans.size > 0 || epoch > 0 || (epoch === 0 && earlierEvidence))) {
				unresolved.push(t);
				continue;
			}
			const lanes = orphans.get(epoch) ?? [];
			const started = lifecycles.filter((lifecycle) => {
				const start = startsAt(lifecycle);
				const c = lifecycle.create;
				return start !== undefined && start <= at && epochOf(start) === epoch && (!c || epochOf(c.at) === epoch);
			});
			// A successful stop after a known closure is independently observed evidence
			// for another lifecycle, even when no create for that later job was recorded.
			const candidates = [...started, ...lanes].filter(({ terminals }) => !terminals.some((old) => stoppedAfter(t, old)));
			if (candidates.length === 0) {
				lanes.push({ terminals: [t] });
				orphans.set(epoch, lanes);
				continue;
			}
			const matches = candidates.length === 1 ? candidates : candidates.filter((lifecycle) => !excludesClosed(lifecycle, candidates, t));
			const match = matches[0];
			// Without an epoch or a start, different times alone prove neither reuse nor duplication.
			if (matches.length === 1 && (!lanes.includes(match) || epoch >= 0 || when(match.terminals[0]) === at)) match.terminals.push(t);
			else unresolved.push(t);
		}

		for (const { create, terminals } of lifecycles.concat([...orphans.values()].flat())) {
			if (!terminals.length) continue;
			const fact = terminals.sort((a, b) => rank[a.kind] - rank[b.kind] || when(a) - when(b))[0];
			const statuses = new Set(terminals.map((t) => t.status).filter((s) => s !== "finished"));
			const status = statuses.size > 1 ? "unknown" : statuses.values().next().value ?? "finished";
			if (create && status !== "unknown" && status !== "finished") handles.get(create)!.outcomeKnown = true;
			// Older backfills used receipt-to-wake time; it is not native runtime duration.
			const duration = fact.duration ?? (fact.kind === "wake" && create && when(fact) >= create.at ? when(fact) - create.at : undefined);
			endings.push({ fact, status, duration });
		}
	}
	return { creates, endings, unresolved };
}
