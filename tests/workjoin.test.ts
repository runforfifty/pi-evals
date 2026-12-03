import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionSummary } from "../src/aggregate.ts";
import { SessionReader } from "../src/extract/session.ts";
import { setKnownProjects } from "../src/project.ts";
import { joinWork, workRecords } from "../src/work/join.ts";
import { workModel } from "../src/work/model.ts";
import { itemsView } from "../src/work/query.ts";
import { assistant, call, customMessage, result, type SessionSpec, sessionLines, stop, todo, user } from "./fixtures.ts";

const HOME = "/home/tester";
setKnownProjects(["demo-repo"]);
const MAIN = "01a20000-0000-7000-8000-0000000000b1";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";
const START = "2026-11-25T10:00:00.000Z";
const t = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();

function summarize(path: string, spec: SessionSpec): SessionSummary {
	const reader = new SessionReader(path, HOME);
	for (const line of sessionLines(spec).split("\n")) reader.feedLine(line);
	return reader.finish().summary;
}
const brief = (name: string) => user(t(0), `Read ${HOME}/.pi/agent/sessions/x/artifacts/${MAIN}/context/${name}-2026-11-25T10-00-00.md`);
const child = (id: string, name: string, cost: number) =>
	summarize(`/s/--c--/2026-11-25T10-00-00-000Z_${id}-0a5f8613-374f083b-30bc.jsonl`, { id: `${id.slice(0, 8)}-0000-7000-8000-000000000000`, cwd: `${HOME}/projects/demo-repo`, start: START, entries: () => [brief(name), assistant(t(5), [], cost)] });
const launch = (callId: string, id: string, name: string, agent: string, s: number, item?: string) => [
	assistant(t(s), [call(callId, "subagent", { agent, task: "x" })]),
	result(t(s + 1), callId, "subagent", { details: { id, name, agent, model: "openai-codex/gpt-6.2-astra", ...(item ? { item } : {}) } }),
];
const task = (id: number, subject: string, status: string, more: Record<string, unknown> = {}) => ({ id, subject, status, ...more });

function sbDir(threads: Record<string, { meta: Record<string, unknown>; posts: Record<string, unknown>[] }>, cars: Record<string, unknown>[] = [], ledger: Record<string, unknown>[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-sb-"));
	const tdir = join(dir, "threads", MAIN.slice(0, 8));
	mkdirSync(tdir, { recursive: true });
	for (const [id, th] of Object.entries(threads)) {
		writeFileSync(join(tdir, `${id}.json`), JSON.stringify({ version: 1, id, owner: MAIN, rounds: 3, ...th.meta }));
		writeFileSync(join(tdir, `${id}.jsonl`), th.posts.map((p) => JSON.stringify(p)).join("\n"));
	}
	mkdirSync(join(dir, "trainboard", "demo", "cars"), { recursive: true });
	cars.forEach((c, i) => writeFileSync(join(dir, "trainboard", "demo", "cars", `app-${i}.json`), JSON.stringify(c)));
	if (ledger.length) {
		mkdirSync(join(dir, "ledger"), { recursive: true });
		writeFileSync(join(dir, "ledger", "2026-11-25.jsonl"), ledger.map((l) => JSON.stringify(l)).join("\n"));
	}
	return dir;
}

function mainSession(extra: (s: number) => Record<string, unknown>[] = () => []) {
	return summarize(`/s/--m--/2026-11-25T10-00-00-000Z_${MAIN}.jsonl`, {
		id: MAIN,
		cwd: `${HOME}/projects/demo-repo`,
		start: START,
		entries: () => [
			user(t(0), "go"),
			todo(t(10), [task(1, "Build A", "in_progress", { owner: "a-build" }), task(2, "Ship MP-42 car", "pending"), task(3, "Tidy notes", "pending"), task(4, "Dropped", "pending")]),
			...launch("l1", A, "a-build", "worker", 20),
			...launch("l2", B, "a-review", "reviewer", 30),
			assistant(t(40), [], 2),
			stop(t(50)),
			customMessage(t(400), "subagent_result", "done", { name: "a-build" }),
			todo(t(600), [task(1, "Build A", "completed", { owner: "a-build", evidence: [{ command: "npm test", result: "pass", at: t(600) }] }), task(2, "Ship MP-42 car", "in_progress"), task(3, "Tidy notes", "pending"), task(4, "Dropped", "pending")]),
			...launch("l3", C, "helper", "scout", 610, "t_shipcar001"),
			todo(t(700), [task(1, "Build A", "completed", { owner: "a-build", evidence: [{ command: "npm test", result: "pass", at: t(600) }] }), task(2, "Ship MP-42 car", "completed", { uid: "t_shipcar001" }), task(3, "Tidy notes", "in_progress"), task(4, "Dropped", "deleted")]),
			todo(t(800), [task(1, "Build A", "completed", { owner: "a-build", evidence: [{ command: "npm test", result: "pass", at: t(600) }] }), task(2, "Ship MP-42 car", "completed", { uid: "t_shipcar001" }), task(3, "Tidy notes", "completed", { evidence: [{ command: "ls", result: "pass", at: t(800) }] }), task(4, "Dropped", "deleted"), task(5, "Still going", "in_progress", { owner: "e-build" })]),
			...launch("l4", "eeeeeeee-5555-4555-8555-555555555555", "e-build", "worker", 810),
			...extra(820),
			stop(t(900)),
		],
	});
}

const join_ = (summaries: SessionSummary[], dir: string) => joinWork({ summaries, changes: [], sbDir: dir, repos: [], now: new Date(t(5000)) });
const moveSession = (id: string, entries: Record<string, unknown>[]) => summarize(`/s/--m--/${id}.jsonl`, { id, cwd: `${HOME}/projects/demo-repo`, start: START, entries: () => entries });
const receipt = (at: number, tasks: Record<string, unknown>[], receivedMoves: string[]) => {
	const snapshot = todo(t(at), tasks);
	return { ...snapshot, data: { ...snapshot.data, receivedMoves } };
};
const moved = (from: string, to: string, at: number, status = "in_progress") => ({ moveId: `11111111-1111-4111-8111-${String(at).padStart(12, "0")}`, from, to, at: t(at), status });

for (const uid of ["t_aaaaaaaaaa", undefined]) test(`a move joins by ${uid ? "uid" : "legacy origin.id"} across renumbering and preserves the receiver's state`, () => {
	const marker = moved(MAIN, B, 10);
	const source = moveSession(MAIN, [todo(t(1), [task(2, "Original", "in_progress", { uid })]), assistant(t(5), [], 2), todo(t(10), [task(2, "Original", "deleted", { uid, moved: marker })]), stop(t(60))]);
	const receive = (status: string) => task(9, "Received", status, { uid, origin: { session: MAIN, id: 2 } });
	const entries = [receipt(11, [receive("in_progress")], [marker.moveId]), assistant(t(12), [], 1)];
	for (const complete of [false, true]) {
		const target = moveSession(B, complete ? [...entries, receipt(15, [receive("completed")], [marker.moveId])] : entries);
		const file = join_([{ ...target, project: "target" }, { ...source, project: "source" }], sbDir({}));
		assert.equal(file.items.length, 1);
		const [it] = file.items;
		assert.equal(it.key, uid ?? `${MAIN}#2`);
		assert.equal(it.session, B);
		assert.equal(it.status, complete ? "completed" : "in_progress");
		assert.equal(it.mainCost, 3);
		assert.deepEqual(new Set(it.sessions), new Set([MAIN, B]));
		const m = workModel(file, {})!;
		assert.deepEqual([m.completed, m.inProgress, m.deleted, m.handoffs, m.orphanedMoves], [Number(complete), Number(!complete), 0, 1, 0]);
		const from = workModel(file, { project: "source" })!, to = workModel(file, { project: "target" })!;
		assert.deepEqual([from.handoffs, from.deleted, from.completed, to.handoffs, to.completed], [1, 0, 0, 0, Number(complete)]);
	}
});

test("a move without its designated receiver is an orphan, not a deletion", () => {
	const marker = moved(MAIN, B, 10, "pending");
	const source = moveSession(MAIN, [todo(t(1), [task(1, "Moved", "pending"), task(2, "Dropped", "pending")]), todo(t(10), [task(1, "Moved", "deleted", { moved: marker }), task(2, "Dropped", "deleted")])]);
	const target = moveSession(B, [todo(t(11), [task(1, "Local task", "pending")])]);
	const file = join_([source, target], sbDir({}));
	const model = workModel(file, {})!;
	assert.deepEqual([model.completed, model.pending, model.deleted, model.orphanedMoves], [0, 1, 1, 1]);
	assert.match(itemsView(model).join("\n"), /orphaned moves?\s+1/i);
	assert.equal(workModel(file, { since: "2026-11-26" })!.orphanedMoves, 0);
});

for (const reversed of [false, true]) test(`legacy moves distinguish reused source ids (reverse receipt order: ${reversed})`, () => {
	const first = moved(MAIN, B, 2, "pending"), second = moved(MAIN, B, 5, "pending");
	const row = (title: string, status: string, marker?: typeof first) => task(1, title, status, { moved: marker });
	const src = moveSession(MAIN, [todo(t(1), [row("First", "pending")]), todo(t(2), [row("First", "deleted", first)]), todo(t(3), []), todo(t(4), [row("Second", "pending")]), todo(t(5), [row("Second", "deleted", second)])]);
	const incoming = (id: number, title: string, status: string) => task(id, title, status, { origin: { session: MAIN, id: 1 } });
	const [a, b] = reversed ? [second, first] : [first, second];
	const [titleA, titleB] = reversed ? ["Second", "First"] : ["First", "Second"];
	const dst = moveSession(B, [receipt(6, [incoming(1, titleA, "pending")], [a.moveId]), receipt(7, [incoming(1, titleA, "completed"), incoming(2, titleB, "pending")], [a.moveId, b.moveId])]);
	const items = join_([dst, src], sbDir({})).items;
	assert.deepEqual(items.map(i => [i.key, i.title, i.status]), [[`${MAIN}#1`, "First", reversed ? "pending" : "completed"], [`${MAIN}#1.2`, "Second", reversed ? "completed" : "pending"]]);
});

test("a second legacy move continues the original item even if the intermediate session is read last", () => {
	const initial = moveSession(MAIN, [todo(t(1), [task(1, "Start", "deleted", { moved: moved(MAIN, B, 1) })])]);
	const middle = moveSession(B, [todo(t(2), [task(9, "Middle", "pending", { origin: { session: MAIN, id: 1 } })]), todo(t(3), [task(9, "Middle", "deleted", { origin: { session: MAIN, id: 1 }, moved: moved(B, C, 3) })])]);
	const finish = moveSession(C, [todo(t(4), [task(4, "Finish", "in_progress", { origin: { session: B, id: 9 } })]), todo(t(5), [task(4, "Finish", "completed", { origin: { session: B, id: 9 } })])]);
	const file = join_([finish, initial, middle], sbDir({}));
	assert.deepEqual(file.items.map(i => [i.key, i.session, i.status]), [[`${MAIN}#1`, C, "completed"]]);
	const model = workModel(file, {})!;
	assert.deepEqual([model.handoffs, model.orphanedMoves, model.deleted, model.completed], [2, 0, 0, 1]);
});

test("moving a task already finished in the source does not transfer its completion credit", () => {
	const marker = moved(MAIN, B, 3, "completed");
	const initial = moveSession(MAIN, [todo(t(1), [task(1, "A", "in_progress")]), todo(t(2), [task(1, "A", "completed")]), todo(t(3), [task(1, "A", "deleted", { moved: marker })])]);
	const target = moveSession(B, [todo(t(4), [task(7, "A", "completed", { origin: { session: MAIN, id: 1 } })])]);
	const file = join_([initial, target], sbDir({}));
	assert.deepEqual(file.items.map(i => [i.session, i.close, i.status]), [[MAIN, t(2), "completed"]]);
	assert.equal(workModel(file, {})!.handoffs, 1);
});

test("an imported copy of the tombstone itself is not a receipt", () => {
	const marker = moved(MAIN, B, 3);
	const tombstone = task(1, "A", "deleted", { uid: "t_aaaaaaaaaa", moved: marker });
	const src = moveSession(MAIN, [todo(t(3), [tombstone])]);
	const copy = moveSession(B, [todo(t(4), [{ ...tombstone, origin: { session: MAIN } }])]);
	const file = join_([src, copy], sbDir({}));
	const m = workModel(file, {})!;
	assert.deepEqual([m.handoffs, m.orphanedMoves, m.deleted], [0, 1, 0]);
});

const byTitle = (file: ReturnType<typeof join_>) => Object.fromEntries(file.items.map((i) => [i.title, i]));

test("without producer fields: children join by owner name and reviewer prefix, close kinds come from thread, car and evidence", () => {
	const dir = sbDir(
		{ T1: { meta: { worker: "a-build", reviewer: "a-review", created: Date.parse(t(20)) }, posts: [{ n: 1, at: Date.parse(t(300)), from: "worker", tag: "review" }, { n: 2, at: Date.parse(t(590)), from: "reviewer", tag: "done" }] } },
		[{ coordinator: MAIN, car: { tickets: ["MP-42"] }, states: [{ state: "received", at: t(620) }, { state: "landed", at: t(690) }] }],
	);
	const file = join_([mainSession(), child(A, "a-build", 3), child(B, "a-review", 1), child(C, "helper", 0.5)], dir);
	const items = byTitle(file);
	assert.equal(items["Build A"].childCost, 4, "worker and reviewer, exact");
	assert.deepEqual(items["Build A"].children, ["a-build", "a-review"]);
	assert.equal(items["Build A"].kind, "delegated");
	assert.equal(items["Build A"].role, "worker");
	assert.equal(items["Build A"].closeKind, "review_done");
	assert.equal(items["Build A"].thread, "T1");
	assert.equal(items["Build A"].closeAt, t(590));
	assert.equal(items["Build A"].mainCost, 2.02, "its two launch replies and one reply alone");
	assert.deepEqual(items["Build A"].stallMs, { child: 350_000 });
	assert.equal(items["Ship MP-42 car"].closeKind, "landed");
	assert.equal(items["Ship MP-42 car"].key, "t_shipcar001");
	assert.equal(items["Ship MP-42 car"].childCost, 0.5, "launch item = the task uid");
	assert.equal(items["Tidy notes"].closeKind, "evidence");
	assert.equal(items["Tidy notes"].kind, "self");
	assert.equal(items.Dropped.closeKind, "deleted");
	const open = items["Still going"];
	assert.equal(open.closeKind, "open");
	assert.deepEqual(open.open, { since: t(900), kind: "child", on: "e-build" }, "launched, no result yet");
	const records = workRecords(file);
	assert.equal(records.filter((r) => r.name === "pi.workitem").length, 5);
	const stall = records.find((r) => r.name === "pi.stall");
	assert.equal(stall?.attrs["pi.stall.kind"], "child");
	assert.equal(stall?.attrs["pi.stall.on"], "a-build");
});

test("with producer fields: thread item and closed, and the sb ledger names the wait", () => {
	const dir = sbDir(
		{ T7: { meta: { worker: "someone-else", reviewer: "x-review", item: `${MAIN.slice(0, 8)}#3`, closed: Date.parse(t(790)) }, posts: [{ n: 1, at: Date.parse(t(750)), from: "worker", tag: "review" }] } },
		[],
		[
			{ v: 1, at: Date.parse(t(60)), kind: "wait_raised", id: "W12", session: MAIN, workspace: "w1" },
			{ v: 1, at: Date.parse(t(399)), kind: "thread_close", id: "T1", session: MAIN, workspace: "w1", why: "done" },
			{ v: 1, at: Date.parse(t(850)), kind: "link_wait_open", id: "L340", session: MAIN, workspace: "w1" },
		],
	);
	const file = join_([mainSession(), child(A, "a-build", 3)], dir);
	const items = byTitle(file);
	assert.equal(items["Tidy notes"].closeKind, "review_done", "thread.item names the task, closed set by sb");
	assert.equal(items["Tidy notes"].thread, "T7");
	assert.deepEqual(items["Build A"].stalls.map((s) => [s.kind, s.on]), [["child", "T1"]], "ledger names the thread");
	assert.equal(items["Build A"].closeKind, "evidence", "no thread for its owner here");
});

test("an open item waits on an open ledger wait when no child is running", () => {
	const dir = sbDir({}, [], [{ v: 1, at: Date.parse(t(850)), kind: "link_wait_open", id: "L340", session: MAIN, workspace: "w1" }]);
	const s = mainSession((at) => [customMessage(t(at), "subagent_result", "done", { name: "e-build" })]);
	const items = byTitle(join_([s], dir));
	assert.deepEqual(items["Still going"].open, { since: t(900), kind: "device", on: "L340" });
});

test("the comparison says plainly when there are too few items, and compares only like with like", async () => {
	const { workModel } = await import("../src/work/model.ts");
	const { verdictText } = await import("../src/work/wording.ts");
	const item = (i: number, model: string, cost: number, kind: "delegated" | "self" = "delegated") => ({
		key: `s#${i}`, title: `T${i}`, project: "p", session: "s", sessions: ["s"], level: "top" as const, status: "completed" as const, created: t(i), start: t(i), close: t(i + 1), activeMs: 60_000,
		closeKind: "evidence" as const, evidence: 1, blockedBy: 0, mainCost: 0, childCost: cost, children: kind === "delegated" ? ["w"] : [], kind, role: "worker", model, stalls: [], stallMs: {}, lastActivity: t(i + 1),
	});
	const few = [item(1, "a", 1), item(2, "a", 1), item(3, "b", 5), item(4, "b", 5), item(5, "self-model", 9, "self")];
	const m = workModel({ v: 1, built: t(100), items: few, sessions: [] }, {});
	const byModel = m!.compare.find((c) => c.kind === "delegated" && c.dimension === "model")!;
	assert.equal(byModel.verdict.kind, "few");
	assert.match(verdictText(byModel, byModel.verdict, (_en, zh) => zh), /^件數太少，還看不出來/);
	assert.ok(!byModel.groups.some((g) => g.value === "self-model"), "self items are compared only with self items");
	const many = [...Array(6).keys()].flatMap((i) => [
		{ ...item(10 + i, "a", 1), anchorloop: "v1", lines: i < 5 ? 25 : undefined },
		{ ...item(20 + i, "b", 4), anchorloop: "v2", lines: i < 5 ? 100 : undefined },
	]);
	const enough = workModel({ v: 1, built: t(100), items: many, sessions: [] }, {})!;
	const model = enough.compare.find((c) => c.dimension === "model")!;
	assert.deepEqual(model.verdict, { kind: "no-comparable-cost-basis", a: "a", b: "b" });
	assert.deepEqual(model.verdictLines, model.verdict);
	const { itemsFinding } = await import("../src/work/query.ts");
	assert.match(itemsFinding(enough)!, /by anchorloop:.*per item.*6 vs 6.*per 100 changed lines.*5 vs 5.*item sizes.*which is cheaper/i);
});

test("the items query view and its findings line stay small and say when items are too few", async () => {
	const { itemsView, itemsFinding } = await import("../src/work/query.ts");
	const { workModel } = await import("../src/work/model.ts");
	const dir = sbDir({ T1: { meta: { worker: "a-build", reviewer: "a-review" }, posts: [{ n: 1, at: Date.parse(t(590)), from: "reviewer", tag: "done" }] } });
	const m = workModel(join_([mainSession(), child(A, "a-build", 3), child(B, "a-review", 1)], dir), {});
	const text = itemsView(m).join("\n");
	assert.ok(Buffer.byteLength(text) < 1700, `${Buffer.byteLength(text)} bytes`);
	assert.match(text, /finished 3 \(handed to subagents 2\)/);
	assert.match(text, /- "Still going" child on e-build/);
	assert.match(text, /- "Build A" \$6\.02 \(main \$2\.02 \+ sub \$4\.00\)/);
	assert.equal(itemsFinding(m), "Work items: 1 open item(s) waiting over 1h, longest 68m on e-build → items", "a long wait on a subagent stands out; three items compare nothing");
});

test("a handover carries a completed uid task: the item keeps the close, kind and thread of the session that closed it", () => {
	const A2 = "01a20000-0000-7000-8000-0000000000c3";
	const B2 = "01a20000-0000-7000-8000-0000000000d4";
	const at = (s: number) => new Date(Date.parse(START) + s * 1000).toISOString();
	const session = (id: string, start: number, entries: Record<string, unknown>[]) => summarize(`/s/--m--/2026-11-25T10-00-00-000Z_${id}.jsonl`, { id, cwd: `${HOME}/projects/demo-repo`, start: at(start), entries: () => entries });
	const a = session(A2, 0, [user(at(0), "go"), todo(at(10), [{ id: 1, subject: "Build A", status: "in_progress", uid: "t_aaaaaaaaaa", owner: "a-build" }]), assistant(at(20), [], 1), todo(at(600), [{ id: 1, subject: "Build A", status: "completed", uid: "t_aaaaaaaaaa", owner: "a-build" }]), stop(at(610))]);
	const later = 86_400 * 3;
	const b = session(B2, later, [user(at(later), "resume"), todo(at(later + 5), [{ id: 1, subject: "Build A", status: "completed", uid: "t_aaaaaaaaaa", owner: "a-build", origin: { session: A2 } }, { id: 2, subject: "Old done", status: "completed" }]), stop(at(later + 10))]);
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-sb-"));
	mkdirSync(join(dir, "threads", A2.slice(0, 8)), { recursive: true });
	writeFileSync(join(dir, "threads", A2.slice(0, 8), "T1.json"), JSON.stringify({ id: "T1", owner: A2, worker: "a-build", reviewer: "a-review", item: "t_aaaaaaaaaa", closed: Date.parse(at(590)), closedAs: "done", created: Date.parse(at(15)) }));
	const file = joinWork({ summaries: [a, b], changes: [], sbDir: dir, repos: [], now: new Date(at(later + 86_400)) });
	const it = file.items.find((i) => i.key === "t_aaaaaaaaaa")!;
	assert.equal(it.close, at(600));
	assert.equal(it.closeKind, "review_done");
	assert.equal(it.thread, "T1");
	assert.equal(it.session, A2);
	assert.ok(!file.items.some((i) => i.title === "Old done"), "a task carried in already done is not an item of the new session");
});

test("a task carried in already done does not take a child by owner name from the session's own item", () => {
	const session = summarize(`/s/--m--/2026-11-25T10-00-00-000Z_${MAIN}.jsonl`, { id: MAIN, cwd: `${HOME}/projects/demo-repo`, start: START, entries: () => [
		user(t(0), "go"),
		todo(t(5), [task(1, "Old done", "completed", { owner: "x-build" })]),
		...launch("c1", A, "x-build", "worker", 6),
		todo(t(10), [task(1, "Old done", "completed", { owner: "x-build" }), task(2, "New work", "in_progress", { owner: "x-build" })]),
		assistant(t(30), [], 1),
		todo(t(900), [task(1, "Old done", "completed", { owner: "x-build" }), task(2, "New work", "completed", { owner: "x-build" })]),
		stop(t(910)),
	] });
	const file = join_([session, child(A, "x-build", 4)], mkdtempSync(join(tmpdir(), "pi-evals-sb-")));
	const items = byTitle(file);
	assert.equal(items["Old done"], undefined);
	assert.equal(items["New work"]?.childCost, 4);
});
