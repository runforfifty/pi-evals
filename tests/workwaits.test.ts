import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { SessionSummary } from "../src/aggregate.ts";
import { SessionReader } from "../src/extract/session.ts";
import { buildModel, type Filter } from "../src/model.ts";
import { layout } from "../src/paths.ts";
import { renderHtml } from "../src/render.ts";
import { joinWork, loadWork, type ItemsFile } from "../src/work/join.ts";
import { workModel } from "../src/work/model.ts";
import { itemsFinding, itemsView } from "../src/work/query.ts";
import { assistant, call, customMessage, result, sessionLines, stop, todo, user } from "./fixtures.ts";

const HOME = "/home/tester";
const A = "01a20000-0000-7000-8000-0000000000a1";
const B = "01a20000-0000-7000-8000-0000000000b2";
const DAY_1 = "2026-11-25", DAY_2 = "2026-11-26";
const START = `${DAY_1}T23:55:00.000Z`;
const t = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();
const task = (id: number, status: string, more = {}) => ({ id, subject: `Task ${id}`, status, ...more });
const wake = (at: number) => customMessage(t(at), "intercom_message", "wake", { from: { id: A } });
const row = (at: number, kind: string, id: unknown, session: unknown = A, workspace: unknown = "workspace-a") =>
	({ v: 1, at: Date.parse(t(at)), kind, id, session, workspace });

function summary(id: string, entries: Record<string, unknown>[], project = "demo") {
	const reader = new SessionReader(`/s/${id}.jsonl`, HOME);
	for (const line of sessionLines({ id, start: START, cwd: join(HOME, "projects", project), entries: () => entries }).split("\n")) reader.feedLine(line);
	return { ...reader.finish().summary, project };
}

function fixture(test: TestContext, summaries: SessionSummary[], rows: ReturnType<typeof row>[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-waits-"));
	test.after(() => rmSync(dir, { recursive: true, force: true }));
	const ledger = join(dir, "ledger");
	if (rows.length) mkdirSync(ledger);
	for (const day of [DAY_1, DAY_2]) {
		const selected = rows.filter((r) => (Number.isFinite(r.at) && Math.abs(r.at) <= 8.64e15 ? new Date(r.at).toISOString().slice(0, 10) : DAY_1) === day);
		if (selected.length) writeFileSync(join(ledger, `${day}.jsonl`), selected.map((r) => JSON.stringify(r)).join("\n"));
	}
	const file = joinWork({ summaries, changes: [], sbDir: dir, repos: [], now: new Date(t(7200)) });
	return { dir, file };
}

function counts(file: ItemsFile, filter: Filter = {}) {
	return workModel(file, filter)!.waits;
}

function html(file: ItemsFile, dir: string, lang: "en" | "zh" = "en") {
	return renderHtml(buildModel({
		index: { v: 1, built: file.built, lastExtract: file.built, days: {}, range: { start: START, end: file.built }, sessions: { live: 0, both: 0, backfill: 0, linked: 0, subagent: 0 }, offeredSkills: [], owners: {} },
		rows: [], changes: [], filter: {}, windowDays: 7, labelsFile: join(dir, "labels.jsonl"), sessionEvalsFile: join(dir, "sessions.jsonl"), work: file, now: new Date(file.built),
	}), lang).match(/<section id="work".*?<\/section>/s)![0];
}

const done = (id = A) => summary(id, [todo(t(0), [task(1, "in_progress")]), todo(t(720), [task(1, "completed")])]);

function moved(project = "demo") {
	const uid = "t_aaaaaaaaaa", moveId = "11111111-1111-4111-8111-111111111111";
	const marker = { moveId, from: A, to: B, at: t(320), status: "in_progress" };
	const from = summary(A, [
		todo(t(1), [task(1, "in_progress", { uid })]), stop(t(60)),
		todo(t(120), [task(1, "in_progress", { uid }), task(2, "in_progress")]), user(t(300), "answer"),
		todo(t(320), [task(1, "deleted", { uid, moved: marker }), task(2, "completed")]),
	]);
	const receive = (status: string) => task(9, status, { uid, origin: { session: A, id: 1 } });
	const imported = todo(t(321), [receive("in_progress")]);
	const to = summary(B, [
		{ ...imported, data: { ...imported.data, receivedMoves: [moveId] } },
		stop(t(330)), wake(600), todo(t(620), [receive("completed")]),
	], project);
	return [from, to];
}

test("deduplicates a ledger start across concurrent todo clips and a real handoff", (test) => {
	const start = row(100, "wait_raised", "W1");
	const { file } = fixture(test, moved(), [start, start, { ...start, session: B }, row(300, "wait_answered", "W1"), row(325, "wait_returned", "W1", B)]);
	assert.equal(file.moves?.[0].received, true);
	assert.deepEqual(file.items.find((it) => it.session === B)?.sessions, [A, B]);
	assert.equal(workModel(file, {})!.stallMs.human, 420_000, "per-item durations remain clipped and may overlap");
	assert.equal(workModel(file, {})!.stallMs.peer, 270_000);
	assert.deepEqual(counts(file), { tower: 1, device: null, idle: 1 });
});

test("validates lifecycle starts and distinguishes kind, workspace and a reused id's start", (test) => {
	const { file } = fixture(test, [done()], [
		row(10, "wait_raised", "1"), row(10, "wait_raised", "W1"), row(20, "wait_closed", "W1"),
		row(30, "wait_raised", "W1"), row(30, "wait_raised", "W1", A, "workspace-b"),
		row(30, "link_wait_open", "L1"), row(40, "link_wait_done", "L1"),
		row(50, "thread_open", "T1"), row(60, "wait_answered", "W9"),
		row(70, "wait_raised", null), row(80, "wait_raised", "L1"), row(90, "wait_raised", "not a wait"),
		row(100, "wait_raised", "W7", null), row(110, "wait_raised", "W7", B), row(120, "wait_raised", "W7", "bad session"),
		row(130, "wait_raised", "W8", A, null), row(140, "wait_raised", "W8", A, "bad workspace"),
		{ ...row(145, "wait_raised", "W8"), at: 1e20 }, { ...row(150, "wait_raised", "W8"), v: 2 },
	]);
	assert.deepEqual(counts(file), { tower: 3, device: 1, idle: 0 });
});

test("uses inclusive UTC dates and recorded-session projects rather than the closing todo or terminal event", (test) => {
	const { file } = fixture(test, moved("receiver"), [row(299, "wait_raised", "W1"), row(300, "wait_answered", "W1"), row(300, "link_wait_open", "L1", B)]);
	assert.deepEqual(counts(file, { since: DAY_1, until: DAY_1 }), { tower: 1, device: null, idle: 0 });
	assert.deepEqual(counts(file, { since: DAY_2, until: DAY_2 }), { tower: 0, device: 1, idle: 1 });
	assert.deepEqual(counts(file, { project: "demo" }), { tower: 1, device: null, idle: 0 });
	assert.deepEqual(counts(file, { project: "receiver" }), { tower: null, device: 1, idle: 1 });
	assert.deepEqual(counts(file, { project: "no-match" }), { tower: null, device: null, idle: null });
	assert.deepEqual(counts(file, { since: "2026-11-27" }), { tower: null, device: null, idle: null });
});

test("anonymous idle uses raw session and gap boundaries, not wake identity or overlapping tasks", (test) => {
	const entries = [todo(t(0), [task(1, "in_progress"), task(2, "in_progress")]), stop(t(10)), wake(310), stop(t(320)), user(t(480), "prompt"),
		assistant(t(490), [call("q", "ask_user_question", {})]), result(t(630), "q", "ask_user_question"),
		todo(t(650), [task(1, "completed"), task(2, "completed")])];
	const { file } = fixture(test, [summary(A, entries), summary(B, entries)]);
	assert.deepEqual(counts(file, { until: DAY_1 }), { tower: null, device: null, idle: 2 }, "cross-midnight gaps count on their start day");
	assert.deepEqual(counts(file, { since: DAY_2 }), { tower: null, device: null, idle: 2 }, "question-tool spans do not count as idle");
	assert.equal(workModel(file, {})!.stallMs.human, (160_000 + 140_000) * 4, "both kinds still contribute to existing stall hours");
});

test("query and HTML show historical starts, anonymous gaps and unmeasured sources separately", (test) => {
	const main = summary(A, [todo(t(0), [task(1, "in_progress")]), stop(t(10)), wake(200), stop(t(210))]);
	const { file, dir } = fixture(test, [main], [row(205, "wait_raised", "W1"), row(206, "wait_closed", "W1"), row(208, "thread_open", "bad thread")]);
	const model = workModel(file, {})!;
	assert.deepEqual(counts(file), { tower: 1, device: null, idle: 1 });
	assert.equal(model.open[0].kind, "idle");
	assert.equal(itemsFinding(model), undefined, "anonymous idle is not a blocker finding");
	for (const report of [itemsView(model).join("\n"), html(file, dir)]) {
		assert.match(report, /observed wait starts/i);
		assert.match(report, /tower 1.*device unmeasured/i);
		assert.match(report, /anonymous idle gaps[^\n<]*1/i);
		assert.match(report, /UTC/);
		assert.match(report, /idle[^\n<]*reason unknown/i);
		assert.doesNotMatch(report, /waiting for you|you \(next prompt\)|waiting on you/i);
	}
	assert.match(html(file, dir, "zh"), /原因不明/);
});

test("a W row can name the target of an agent wait, not a person or the raiser", (test) => {
	const main = summary(B, [todo(t(0), [task(1, "in_progress")]), stop(t(30))], "target");
	// SB's agent waits and boss cards share this exact v1 payload. It has no `for` field.
	const { file, dir } = fixture(test, [main], [row(20, "wait_raised", "W3", B)]);
	const model = workModel(file, { project: "target" })!;
	assert.equal(model.open[0].kind, "tower");
	assert.equal(model.open[0].on, "W3");
	for (const report of [itemsView(model).join("\n"), html(file, dir)]) {
		assert.match(report, /tower 1.*device unmeasured/i);
		assert.match(report, /recorded session/i);
		assert.doesNotMatch(report, /human wait|waiting for you/i);
	}
	file.items[0].open!.kind = "human"; // Older extract used `human` for named W rows too.
	assert.equal(workModel(file, {})!.open[0].kind, "tower");
});

test("a duplicate start with conflicting recorded projects counts once without guessing the project", (test) => {
	const start = row(100, "wait_raised", "W1");
	const { file } = fixture(test, moved("receiver"), [row(10, "thread_open", "T1", B), start, { ...start, session: B }]);
	assert.equal(workModel(file, {})!.waits.tower, 1);
	assert.equal(workModel(file, { project: "demo" })!.waits.tower, null);
	assert.equal(workModel(file, { project: "receiver" })!.waits.tower, null);
});

test("reads an old cached items index without reporting verified zero or blaming the user", (test) => {
	const main = summary(A, [todo(t(0), [task(1, "in_progress")]), stop(t(10))]);
	const { file, dir } = fixture(test, [main]);
	const { waits, ...old } = file;
	old.items[0].open!.kind = "human";
	const state = layout(dir);
	mkdirSync(dirname(state.items), { recursive: true });
	writeFileSync(state.items, JSON.stringify(old));
	const cached = loadWork(state)!;
	assert.deepEqual(counts(cached), { tower: null, device: null, idle: null });
	const model = workModel(cached, {})!;
	assert.equal(model.open[0].kind, "idle");
	assert.equal(itemsFinding(model), undefined);
	for (const report of [itemsView(model).join("\n"), html(cached, dir)]) {
		assert.match(report, /tower unmeasured.*device unmeasured/i);
		assert.match(report, /anonymous idle gaps[^\n<]*unmeasured/i);
		assert.doesNotMatch(report, /waiting for you|you \(next prompt\)|waiting on you/i);
	}
});
