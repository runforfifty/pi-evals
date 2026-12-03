import assert from "node:assert/strict";
import { test } from "node:test";
import { liveSummary, overlayLive } from "../src/build.ts";
import { SessionReader } from "../src/extract/session.ts";
import { NAMES, record } from "../src/schema.ts";
import { assistant, call, customMessage, result, SECRET, SECRET_TOKEN } from "./fixtures.ts";

const DAY = "2026-11-26";
const at = (seconds: number) => new Date(Date.parse(`${DAY}T00:00:00Z`) + seconds * 1000).toISOString();
const attrs = { "session.id": "s", "pi.project": "p" };
const create = (t: number, id?: number) => [
	assistant(at(t), [call(`create-${t}`, "MonitorCreate", { command: SECRET })]),
	result(at(t + 1), `create-${t}`, "MonitorCreate", { details: { kind: "monitor", action: "create", tone: "success", summary: id == null ? SECRET : `Monitor #${id} running · ${SECRET}` } }),
];
const wake = (t: number, id?: number, status?: string, queuedAt?: number, exitCode?: number, loopId?: string) => customMessage(at(t), "pi-loop-monitor", SECRET, {
	deliveryGroup: "monitor-terminal",
	loopId,
	recurring: loopId === undefined ? undefined : false,
	trigger: { type: "event", source: status === "stopped" || !status ? "monitor:timeout" : "monitor:done" },
	timestamp: queuedAt === undefined ? undefined : Date.parse(at(queuedAt)),
	monitorOutcome: { monitorId: id, status, exitCode, reportedOutcome: { status: "completed", message: SECRET_TOKEN } },
});
const stop = (t: number, id: number, summary: string) => [
	assistant(at(t), [call(`stop-${t}`, "MonitorStop", { monitorId: String(id) })]),
	result(at(t + 1), `stop-${t}`, "MonitorStop", { details: { kind: "monitor", action: "stop", summary: `Monitor #${id} ${summary}`, expanded: [SECRET] } }),
];
const epoch = (t: number) => record({ name: NAMES.session, kind: "event", source: "live", ts: at(t), attrs });
const live = (t: number, id: number, status: string, start?: number) => record({
	name: NAMES.monitor, kind: "span", source: "live", ts: at(start ?? t), end_ts: at(t), duration_ms: start === undefined ? undefined : (t - start) * 1000,
	attrs: { ...attrs, "pi.monitor.id": String(id), "pi.monitor.status": status },
});

function transcript(...entries: Record<string, unknown>[]) {
	const reader = new SessionReader("/s/session.jsonl", "/home/tester");
	reader.feed({ type: "session", id: "s", timestamp: at(0), cwd: "/home/tester/projects/p" });
	for (const entry of entries) reader.feed(entry);
	return { summary: reader.finish().summary, records: reader.records };
}

test("a start without a terminal stays unknown, even when a terminal has no recorded create", () => {
	const { summary } = transcript(...create(1, 1), wake(8, 2, "completed", 6, 0));
	const { started, finished, unknownOutcomes, statuses } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses }, { started: 1, finished: 1, unknownOutcomes: 1, statuses: { completed: 1 } });
	assert.equal("running" in summary.days[DAY].monitors, false);
});

test("repeated deliveries and repeated live terminals are counted once per reliable identity", () => {
	const { summary, records } = transcript(...create(1, 1), wake(6, 1, "completed", 5, 0), wake(8, 1, "completed", 5, 0));
	assert.equal(summary.days[DAY].monitors.finished, 1);
	assert.equal(records.filter((r) => r.name === NAMES.monitor).length, 1);
	const repeated = live(5, 1, "completed", 1.5);
	const only = liveSummary([epoch(0), repeated, repeated, live(6, 1, "completed", 1.5)]).days[DAY].monitors;
	assert.equal(only.started, 0, "live spans do not stand in for create receipts");
	assert.equal(only.finished, 1);
	assert.equal(only.durN, 1);
});

test("partial live capture replaces only the joined wake, not another job's transcript ending", () => {
	const { summary } = transcript(...create(1, 1), ...create(3, 2), wake(10, 1, "completed", 5, 0), wake(11, 2, "error", 8, 1));
	// Exercise the same serialized summary shape buildIndex reads after a checkpoint reload.
	const cached = JSON.parse(JSON.stringify(summary)) as typeof summary;
	const { started, finished, unknownOutcomes, statuses, durN } = overlayLive(cached.days, [epoch(0), live(5, 1, "completed", 1.5)])[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses, durN }, { started: 2, finished: 2, unknownOutcomes: 0, statuses: { completed: 1, error: 1 }, durN: 2 });
	assert.doesNotMatch(JSON.stringify(cached), new RegExp(`${SECRET}|${SECRET_TOKEN}|Monitor #`));
});

test("a queued old wake joins its old epoch, while a wake with no queue timestamp does not end the reused ID", () => {
	const { summary } = transcript(...create(1, 1), ...create(11, 1), wake(13, 1, "completed", 5, 0), wake(14, 1, "completed"));
	const { started, finished, unknownOutcomes, unresolvedRecords, statuses } = overlayLive(summary.days, [epoch(0), epoch(10), live(5, 1, "completed", 1.5)])[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords, statuses }, {
		started: 2, finished: 1, unknownOutcomes: 1, unresolvedRecords: 1, statuses: { completed: 1 },
	});
});

test("one observed restart boundary is enough to prevent a legacy wake from attaching to a post-restart create", () => {
	const { summary } = transcript(...create(1, 2), ...create(11, 1), wake(14, 1, "completed"));
	const { started, finished, unknownOutcomes, unresolvedRecords } = overlayLive(summary.days, [epoch(10)])[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords }, { started: 2, finished: 0, unknownOutcomes: 2, unresolvedRecords: 1 });
});

test("identical IDs in two observed epochs can both end", () => {
	const { summary } = transcript(...create(1, 1), wake(8, 1, "completed", 6, 0), ...create(11, 1), wake(18, 1, "error", 16, 1));
	const { finished, unknownOutcomes, statuses } = overlayLive(summary.days, [epoch(0), epoch(10), live(6, 1, "completed", 1.5), live(16, 1, "error", 11.5)])[DAY].monitors;
	assert.deepEqual({ finished, unknownOutcomes, statuses }, { finished: 2, unknownOutcomes: 0, statuses: { completed: 1, error: 1 } });
});

test("distinct terminal observations can resolve reused IDs even without live epochs", () => {
	const expected = { started: 2, finished: 2, unknownOutcomes: 0, unresolvedRecords: 0 };
	for (const entries of [
		[...create(1, 1), ...stop(4, 1, "stopped"), ...create(11, 1), ...stop(14, 1, "stopped")],
		[...create(1, 1), wake(6, 1, "completed", 5, 0), ...create(11, 1), wake(16, 1, "error", 15, 1)],
	]) {
		const { started, finished, unknownOutcomes, unresolvedRecords } = transcript(...entries).summary.days[DAY].monitors;
		assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords }, expected);
	}
});

test("distinct one-shot wakes can end two same-outcome reused IDs without a restart marker", () => {
	const { summary, records } = transcript(
		...create(1, 1), wake(6, 1, "completed", 5, 0, "17"),
		...create(11, 1), wake(16, 1, "completed", 15, 0, "18"),
		wake(17, 1, "completed", 15, 0, "18"),
		wake(18, 1, "completed", 5, 0, "17"),
	);
	assert.equal(records.filter((r) => r.name === NAMES.monitor).length, 2);
	for (const days of [summary.days, overlayLive(summary.days, [live(5, 1, "completed", 1.5)]), overlayLive(summary.days, [live(15, 1, "completed", 11.5)])]) {
		const { started, finished, unknownOutcomes, unresolvedRecords, statuses } = days[DAY].monitors;
		assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords, statuses }, { started: 2, finished: 2, unknownOutcomes: 0, unresolvedRecords: 0, statuses: { completed: 2 } });
	}
});

test("a matching loop ID or late first delivery does not prove a second same-outcome ending", () => {
	for (const [firstDelivery, secondLoopId] of [[6, "17"], [13, "18"]] as const) {
		const { summary } = transcript(
			...create(1, 1), ...create(11, 1),
			wake(firstDelivery, 1, "completed", 5, 0, "17"), wake(16, 1, "completed", 15, 0, secondLoopId),
		);
		const { started, finished, unknownOutcomes, unresolvedRecords } = summary.days[DAY].monitors;
		assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords }, { started: 2, finished: 1, unknownOutcomes: 1, unresolvedRecords: 1 });
	}
});

test("a valid create is not a rollback when its description contains failure wording", () => {
	const { summary } = transcript(
		assistant(at(1), [call("description", "MonitorCreate", { command: SECRET })]),
		result(at(2), "description", "MonitorCreate", { details: { kind: "monitor", action: "create", tone: "success", summary: "Monitor #1 running · Check why service was not started; setup rolled back previously" } }),
		assistant(at(3), [call("rollback", "MonitorCreate", { command: SECRET })]),
		result(at(4), "rollback", "MonitorCreate", { details: { kind: "monitor", action: "create", summary: "Monitor #2 setup rolled back" } }),
		wake(6, 1, "completed", 5, 0),
	);
	const { started, finished, unknownOutcomes } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes }, { started: 1, finished: 1, unknownOutcomes: 0 });
});

test("an exact live ending can distinguish the old create from a later incompatible queued wake", () => {
	const { summary } = transcript(...create(1, 1), ...create(11, 1), wake(16, 1, "error", 15, 1));
	const { started, finished, unknownOutcomes, statuses } = overlayLive(summary.days, [live(5, 1, "completed", 1.5)])[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses }, { started: 2, finished: 2, unknownOutcomes: 0, statuses: { completed: 1, error: 1 } });
});

test("non-overlapping successful stops are distinct even without recorded creates", () => {
	const { summary } = transcript(...stop(4, 1, "stopped"), ...stop(14, 1, "stopped"));
	const { started, finished, unknownOutcomes, statuses } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses }, { started: 0, finished: 2, unknownOutcomes: 0, statuses: { stopped: 2 } });
});

test("a successful stop cannot join the only candidate when it was already terminal before the call", () => {
	const cases = [
		{ monitorRecords: [live(5, 1, "completed", 1.5)], entries: [...stop(14, 1, "stopped")], started: 0, statuses: { completed: 1, stopped: 1 } },
		{ monitorRecords: [live(5, 1, "completed", 1.5)], entries: [...create(1, 1), ...stop(14, 1, "stopped")], started: 1, statuses: { completed: 1, stopped: 1 } },
		{ monitorRecords: [], entries: [...create(1, 1), ...stop(4, 1, "stopped"), ...stop(14, 1, "stopped")], started: 1, statuses: { stopped: 2 } },
	];
	for (const item of cases) {
		const { summary } = transcript(...item.entries);
		const { started, finished, unknownOutcomes, statuses } = overlayLive(summary.days, item.monitorRecords)[DAY].monitors;
		assert.deepEqual({ started, finished, unknownOutcomes, statuses }, { started: item.started, finished: 2, unknownOutcomes: 0, statuses: item.statuses });
	}
	const overlap = transcript(...create(1, 1), ...stop(4, 1, "stopped"), ...stop(4.5, 1, "stopped")).summary.days[DAY].monitors;
	assert.equal(overlap.finished, 1, "overlapping stop calls do not prove a second lifecycle");
});

test("a legacy delivery cannot close a later create when an older orphan could have produced it", () => {
	const { summary } = transcript(wake(6, 1, "completed", 5, 0), ...create(11, 1), wake(15, 1, "completed"), wake(16, 1, "completed", 5, 0));
	const { started, finished, unknownOutcomes, unresolvedRecords } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords }, { started: 1, finished: 1, unknownOutcomes: 1, unresolvedRecords: 1 });
});

test("an ID-less outcome or a wake after ambiguous ID reuse does not invent a lifecycle", () => {
	const { summary } = transcript(...create(1), ...create(3, 2), ...create(5, 2), wake(8, undefined, "completed"), wake(9, 2, "completed", 8));
	const { started, finished, unknownOutcomes, unresolvedRecords } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, unresolvedRecords }, { started: 3, finished: 0, unknownOutcomes: 3, unresolvedRecords: 2 });
});

test("timeout delivery metadata is not terminal; explicit exit and stopped timeout evidence are", () => {
	const { summary } = transcript(...create(1, 1), ...create(3, 2), ...create(5, 3), wake(8, 1, undefined, 7), wake(9, 2, undefined, 8, 7), wake(10, 3, "stopped", 9));
	const { started, finished, unknownOutcomes, statuses } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses }, { started: 3, finished: 2, unknownOutcomes: 1, statuses: { error: 1, stopped: 1 } });
});

test("MonitorStop records a stop or an existing outcome; absent dismissal is not terminal", () => {
	const { summary, records } = transcript(
		...create(1, 1), ...create(3, 2), ...create(5, 3), ...create(7, 4),
		...stop(10, 1, "stopped"), ...stop(12, 1, "already stopped · no pending wake"),
		...stop(14, 2, "already completed · pending wakes dismissed"), ...stop(16, 3, "absent · pending wake dismissed"),
		...stop(18, 4, "already error · pending wakes dismissed"),
	);
	const { started, finished, unknownOutcomes, statuses, durN } = summary.days[DAY].monitors;
	assert.deepEqual({ started, finished, unknownOutcomes, statuses, durN }, { started: 4, finished: 3, unknownOutcomes: 1, statuses: { stopped: 1, completed: 1, error: 1 }, durN: 0 });
	assert.ok(records.filter((r) => r.name === NAMES.monitor).every((r) => r.duration_ms === undefined));
	const withLive = overlayLive(summary.days, [epoch(0), live(10.5, 1, "stopped", 1.5), live(9, 2, "completed", 3.5)])[DAY].monitors;
	assert.equal(withLive.finished, 3);
	assert.equal(withLive.durN, 2);
});
