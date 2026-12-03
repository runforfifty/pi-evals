import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyDay, type SessionRow } from "../src/aggregate.ts";
import { type DaysIndex, liveSummary, overlayLive } from "../src/build.ts";
import type { Change } from "../src/changes.ts";
import { coverage } from "../src/coverage.ts";
import { extract } from "../src/extract/run.ts";
import { buildModel } from "../src/model.ts";
import { layout } from "../src/paths.ts";
import { record } from "../src/schema.ts";
import { richSession, sessionLines, writeAgentDir } from "./fixtures.ts";

/** An index and its session rows: `sessions` sessions per day, each starting at noon with 10 bash calls and 1 error. */
function index(days: Record<string, number>): { idx: DaysIndex; rows: SessionRow[] } {
	const cube: DaysIndex["days"] = {};
	const rows: SessionRow[] = [];
	for (const [day, sessions] of Object.entries(days)) {
		const agg = emptyDay();
		agg.sessions = sessions;
		agg.tools.bash = { calls: sessions * 10, errors: sessions, durSum: 0, durN: 0 };
		cube[day] = { p: agg };
		for (let i = 0; i < sessions; i++) rows.push({ s: `${day}T12:00:00.000Z`, p: "p", k: 0, c: 0, t: { bash: [10, 1] }, ac: 0, ax: 0, sl: 0, nt: 0, ev: {} });
	}
	const first = Object.keys(days).sort()[0];
	const idx: DaysIndex = { v: 1, built: "2026-11-26T00:00:00.000Z", lastExtract: "2026-11-26T00:00:00.000Z", days: cube, owners: {}, offeredSkills: [], sessions: { backfill: 0, live: 0, both: 0, subagent: 0, linked: 0 }, range: { start: `${first}T12:00:00.000Z`, end: "2026-11-26T00:00:00.000Z" } };
	return { idx, rows };
}

const model = (data: { idx: DaysIndex; rows: SessionRow[] }, changes: Change[], labels = "/nonexistent", evals = "/nonexistent") =>
	buildModel({ index: data.idx, rows: data.rows, changes, filter: {}, windowDays: 3, labelsFile: labels, sessionEvalsFile: evals, now: new Date("2026-11-26T01:00:00.000Z") });

test("a change compares the days before and after, flags small samples and nearby changes", () => {
	const data = index({ "2026-11-16": 1, "2026-11-17": 30, "2026-11-18": 30, "2026-11-19": 30, "2026-11-20": 5, "2026-11-21": 5, "2026-11-22": 5 });
	const change: Change = { at: "2026-11-20T08:00:00.000Z", kind: "pin", subject: "bump", package: "pi-x", from: "1", to: "2", source: "git", sha: "a" };
	const near: Change = { at: "2026-11-21T08:00:00.000Z", kind: "rule", subject: "rule", source: "git", sha: "b" };
	const same: Change = { at: "2026-11-20T08:00:00.000Z", kind: "rule", subject: "same commit", source: "git", sha: "a" };
	const m = model(data, [change, near, same]);
	const c = m.changes.find((x) => x.subject === "bump");
	assert.equal(c?.impact?.before.sessions, 90);
	assert.equal(c?.impact?.after.sessions, 15);
	assert.equal(c?.impact?.smallSample, true);
	assert.equal(c?.impact?.confounded, 1, "the same commit does not confound itself");
	assert.deepEqual(c?.impact?.confounders, { rule: 1 });
	assert.equal(c?.impact?.before.tool_error_rate.value, 0.1);
	assert.equal(c?.impact?.window.before.since, "2026-11-17T08:00:00.000Z");
	assert.equal(c?.impact?.incomplete, false);
	assert.deepEqual(c?.impact?.daysWithData, { before: 3, after: 3 });
});

test("every metric and detector carries plain-language metadata in both languages", () => {
	const m = model(index({ "2026-11-24": 1 }), []);
	for (const meta of [...Object.values(m.meta.metrics), ...Object.values(m.meta.detectors)]) {
		for (const field of [meta.label, meta.meaning, meta.howComputed]) {
			assert.ok(field.en.length > 3 && field.zh.length > 1);
			assert.doesNotMatch(field.en, /kappa|pass\^k|TPR|p-value/i);
		}
		assert.ok(["higher", "lower", "none"].includes(meta.goodDirection));
	}
	for (const d of Object.values(m.meta.detectors)) assert.ok(d.example.pass.en && d.example.fail.zh);
	assert.equal(m.freshness.stale, false);
	assert.equal(m.labels.present, false, "no labels file: empty state");
});

test("human labels join with code results per session and detector", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-labels-"));
	const labels = join(dir, "labels.jsonl");
	const evals = join(dir, "session-evals.json");
	writeFileSync(evals, JSON.stringify({ s1: { anchor_before_first_edit: "pass" }, s2: { anchor_before_first_edit: "fail" } }));
	writeFileSync(labels, `${JSON.stringify({ session_id: "s1", evaluation_name: "anchor_before_first_edit", label: "pass" })}\n${JSON.stringify({ session_id: "s2", evaluation_name: "anchor_before_first_edit", label: "pass" })}\n`);
	const m = model(index({ "2026-11-24": 1 }), [], labels, evals);
	assert.deepEqual(m.labels.agreement.map(({ bySource: _, ...r }) => r), [{ detector: "anchor_before_first_edit", n: 2, agree: 1, rate: { value: 0.5, n: 2 }, unclear: 0 }]);
});

test("a human unclear label is left out of agreement and counted on its own", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-labels-"));
	const labels = join(dir, "labels.jsonl");
	const evals = join(dir, "session-evals.json");
	writeFileSync(evals, JSON.stringify({ s1: { anchor_before_first_edit: "pass" }, s2: { anchor_before_first_edit: "fail" }, s3: { anchor_before_first_edit: "pass" } }));
	const row = (s: string, label: string) => JSON.stringify({ session_id: s, evaluation_name: "anchor_before_first_edit", label });
	writeFileSync(labels, [row("s1", "pass"), row("s2", "unclear"), row("s3", "unclear")].join("\n") + "\n");
	const m = model(index({ "2026-11-24": 1 }), [], labels, evals);
	assert.deepEqual(m.labels.agreement.map(({ bySource: _, ...r }) => r), [{ detector: "anchor_before_first_edit", n: 1, agree: 1, rate: { value: 1, n: 1 }, unclear: 2 }]);
	assert.equal(m.labels.unclear, 2);
	assert.equal(m.labels.n, 3);
});

test("live records fill an uncovered session and join with a legacy monitor summary and answer sources", () => {
	const rec = (name: string, ts: string, attrs: Record<string, string | number | boolean>, duration?: number) => record({ name, kind: "span", ts, end_ts: ts, duration_ms: duration, source: "live", attrs: { "session.id": "s", "pi.project": "p", ...attrs } });
	const live = [
		rec("pi.session", "2026-11-26T00:00:00.000Z", {}),
		rec("execute_tool", "2026-11-26T00:00:01.000Z", { "gen_ai.tool.name": "ask_user_question", "pi.ask_user.source": "remote", "pi.ask_user.cancelled": false }, 5000),
		rec("pi.monitor", "2026-11-26T00:00:09.000Z", { "pi.monitor.id": "1", "pi.monitor.status": "error" }),
	];
	const alone = liveSummary(live);
	assert.equal(alone.days["2026-11-26"].sessions, 1);
	assert.deepEqual(alone.days["2026-11-26"].ask.sources, { remote: 1 });
	const backfill = emptyDay();
	backfill.ask.calls = 1;
	backfill.ask.sources = { unknown: 1 };
	// On-disk summary from the previous extractor: totals but no identity or reliable outcomes.
	// A previously serialized checkpoint lacks the new evidence counters.
	backfill.monitors = { started: 2, finished: 1, statuses: { completed: 1 }, durSum: 0, durN: 0 } as unknown as typeof backfill.monitors;
	const merged = overlayLive({ "2026-11-26": backfill }, live)["2026-11-26"];
	assert.deepEqual(merged.ask.sources, { unknown: 0, remote: 1 });
	assert.equal(merged.ask.calls, 1, "the call is not counted twice");
	assert.deepEqual(merged.monitors.statuses, { error: 1 });
	assert.equal(merged.monitors.started, 2);
	assert.equal(merged.monitors.finished, 1, "only the live ending is verified");
	assert.equal(merged.monitors.unknownOutcomes, 2, "cannot attribute it to either legacy start");
	assert.equal(merged.monitors.unresolvedRecords, 1, "keep the old ending tally as unverified");
});

test("extract is incremental and coverage counts old files by whether the index holds their current version", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-evals-inc-"));
	const agentDir = writeAgentDir([
		{ dir: "--a--", file: "2026-09-01T00-00-00-000Z_s-old.jsonl", spec: richSession(home, "s-old", "2026-09-01T00:00:00.000Z") },
		{ dir: "--a--", file: "2026-11-24T00-00-00-000Z_s-new.jsonl", spec: richSession(home, "s-new") },
	]);
	const roots = [join(agentDir, "sessions")];
	const oldFile = join(roots[0], "--a--", "2026-09-01T00-00-00-000Z_s-old.jsonl");
	const old = new Date("2026-09-01T00:00:00.000Z");
	utimesSync(oldFile, old, old);
	const lay = layout(join(home, "state"));
	const first = await extract({ roots, layout: lay, home, workers: 0 });
	assert.equal(first.stats.changed, 2);
	const second = await extract({ roots, layout: lay, home, workers: 0 });
	assert.equal(second.stats.changed, 0);
	const now = Date.parse("2026-11-26T00:00:00.000Z");
	assert.deepEqual(coverage(roots, second.checkpoint, 60, now).indexed.files, 1);
	writeFileSync(oldFile, sessionLines(richSession(home, "s-old", "2026-09-01T00:00:00.000Z")).repeat(1));
	utimesSync(oldFile, old, new Date("2026-09-02T00:00:00.000Z"));
	const cov = coverage(roots, second.checkpoint, 60, now);
	assert.equal(cov.notIndexed.files, 1, "a file changed since extraction is not covered");
	const third = await extract({ roots, layout: lay, home, workers: 2 });
	assert.equal(third.stats.changed, 1);
});

test("an extract killed after an extractor bump leaves the files it did not reach stale, and the next run re-reads them", async () => {
	const { EXTRACTOR_VERSION, loadCheckpoint, saveCheckpoint } = await import("../src/extract/run.ts");
	const home = mkdtempSync(join(tmpdir(), "pi-evals-kill-"));
	const ids = ["s-1", "s-2", "s-3", "s-4"];
	const agentDir = writeAgentDir(ids.map((id, i) => ({ dir: "--a--", file: `2026-11-24T0${i}-00-00-000Z_${id}.jsonl`, spec: richSession(home, id) })));
	const roots = [join(agentDir, "sessions")];
	const lay = layout(join(home, "state"));
	const evalsOf = (cp: { files: Record<string, { summary: { evals: unknown } }> }) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(cp.files).map(([p, f]) => [p, f.summary.evals]))));
	const clean = evalsOf((await extract({ roots, layout: lay, home, workers: 0 })).checkpoint);
	// The state an older extractor left: every summary from version N-1, with results the current one no longer gives.
	const old = loadCheckpoint(lay.checkpoint);
	old.extractor = EXTRACTOR_VERSION - 1;
	for (const f of Object.values(old.files)) {
		f.extractor = EXTRACTOR_VERSION - 1;
		f.summary.evals = { anchor_before_first_edit: { label: "fail", explanation: "stale" } };
	}
	saveCheckpoint(lay.checkpoint, old);
	const stop = new AbortController();
	const killed = await extract({ roots, layout: lay, home, workers: 0, signal: stop.signal, onProgress: (done) => void (done === 1 && stop.abort()) });
	assert.equal(killed.stats.changed, ids.length);
	const next = await extract({ roots, layout: lay, home, workers: 0 });
	assert.equal(next.stats.changed, ids.length - 1, "every file the killed run did not reach is read again");
	assert.deepEqual(evalsOf(next.checkpoint), clean, "the results equal a clean rebuild");
	assert.equal((await extract({ roots, layout: lay, home, workers: 0 })).stats.changed, 0);
});

test("F001: impact and version follow the session start against the change time, not the calendar day", async () => {
	const { impactFromRows } = await import("../src/model.ts");
	const { versionAt } = await import("../src/changes.ts");
	const row = (s: string, ok: boolean) => ({ s, p: "p", k: 0 as const, c: 1, t: { bash: [10, ok ? 0 : 5] as [number, number] }, ac: 0, ax: 0, sl: 0, nt: 0, ev: { anchor_before_first_edit: ok ? 1 : 0 } as Record<string, 0 | 1> });
	const rows = [row("2026-11-25T10:00:00.000Z", false), row("2026-11-25T20:00:00.000Z", true)];
	const change: Change = { at: "2026-11-25T16:00:00.000Z", kind: "pin", subject: "x", package: "pi-anchorloop", from: "3.2.0", to: "3.3.0", source: "git", sha: "s" };
	const impact = impactFromRows(rows, change, [change], 7, { start: "2026-11-20T00:00:00.000Z", end: "2026-11-26T00:00:00.000Z" }, () => "pi-x");
	assert.equal(impact.before.sessions, 1);
	assert.equal(impact.after.sessions, 1);
	assert.equal(impact.before.anchor_before_first_edit.value, 0);
	assert.equal(impact.after.anchor_before_first_edit.value, 1);
	assert.equal(impact.incomplete, true, "the after window runs past the data");
	assert.equal(versionAt([change], "pi-anchorloop", "2026-11-25T10:00:00.000Z"), undefined);
	assert.equal(versionAt([change], "pi-anchorloop", "2026-11-25T20:00:00.000Z"), "3.3.0");
});

test("F002: the anchorloop 3.x era starts at the 3.0.0 pin time, not at midnight", async () => {
	const { ERA_START } = await import("../src/detectors.ts");
	assert.ok("2026-11-23T09:00:00.000Z" < ERA_START && ERA_START <= "2026-11-23T10:51:07.000Z");
});
