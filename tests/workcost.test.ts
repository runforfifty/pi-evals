import assert from "node:assert/strict";
import { test } from "node:test";
import { words } from "../src/report/format.ts";
import type { WorkItem } from "../src/work/join.ts";
import { MIN_ITEMS, workModel } from "../src/work/model.ts";
import { comparisonText, verdictText } from "../src/work/wording.ts";

const AT = "2026-11-25T10:00:00.000Z";

function group(model: string, cost: number, lines?: number, n = MIN_ITEMS): WorkItem[] {
	return Array.from({ length: n }, (_, i): WorkItem => ({
		key: `${model}#${i}-${lines ?? "unsized"}`, title: model, project: "demo", session: model, sessions: [model],
		level: "top", status: "completed", created: AT, close: AT, activeMs: 60_000, closeKind: "evidence",
		evidence: 1, blockedBy: 0, mainCost: cost, childCost: 0, children: [], kind: "self", role: "main", model,
		lines, stalls: [], stallMs: {}, lastActivity: AT,
	}));
}

function byModel(...groups: WorkItem[][]) {
	const comparison = workModel({ v: 1, built: AT, items: groups.flat(), sessions: [] }, {})!.compare.find(c => c.dimension === "model");
	assert.ok(comparison);
	return comparison;
}

// Missing telemetry is already normalized to zero in the work index; zero isn't evidence of free work.
test("zero vs positive recorded cost gives no comparison at either denominator", () => {
	const c = byModel(group("unpriced", 0, 100), group("paid", 4, 100));
	const unavailable = { kind: "no-positive-cost", a: "unpriced", b: "paid" };
	assert.deepEqual(c.verdict, unavailable);
	assert.deepEqual(c.verdictLines, unavailable);
	const en = comparisonText(c, words("en"));
	assert.match(en, /per item: cannot compare recorded costs in USD/);
	assert.match(en, /per 100 changed lines: cannot compare recorded costs in USD/);
	assert.match(en, /unpriced vs paid: 5 vs 5 items; need a positive median in each group/);
	assert.doesNotMatch(en, /100%|about the same/);
	assert.match(comparisonText(c, words("zh")), /無法比較已記錄的美元花費/);
});

test("two groups without positive recorded cost do not tie", () => {
	const c = byModel(group("unpriced-a", 0, 100), group("unpriced-b", 0, 100));
	assert.equal(c.verdict.kind, "no-positive-cost");
	assert.equal(c.verdictLines.kind, "no-positive-cost");
});

test("unsized positive costs don't support a per-100-lines verdict", () => {
	const c = byModel(group("a", 0, 100), group("a", 1), group("b", 4, 100));
	assert.deepEqual(c.verdict, { kind: "cheaper", a: "a", b: "b", by: 0.875 });
	assert.deepEqual(c.verdictLines, { kind: "no-positive-cost", a: "a", b: "b" });
});

test("a zero per-item median doesn't suppress a positive per-100-lines comparison", () => {
	const c = byModel(group("a", 0, undefined, MIN_ITEMS + 1), group("a", 1, 100), group("b", 4, 100));
	assert.deepEqual(c.verdict, { kind: "no-positive-cost", a: "a", b: "b" });
	assert.deepEqual(c.verdictLines, { kind: "cheaper", a: "a", b: "b", by: 0.75 });
});

test("positive recorded medians below a displayed cent still compare", () => {
	const c = byModel(group("a", 0.001, 100), group("b", 0.004, 100));
	assert.deepEqual(c.groups.map(g => [g.median, g.per100]), [[0, 0], [0, 0]]);
	assert.deepEqual(c.verdict, { kind: "cheaper", a: "a", b: "b", by: 0.75 });
	assert.deepEqual(c.verdictLines, c.verdict);
	assert.match(verdictText(c, c.verdict, words("en")), /median recorded cost in USD is 75% lower/);
});

test("a positive median doesn't become exactly 100% lower in the wording", () => {
	const c = byModel(group("a", 0.0001, 100), group("b", 1, 100));
	assert.deepEqual(c.verdict, { kind: "cheaper", a: "a", b: "b", by: 0.9999 });
	assert.match(comparisonText(c, words("en")), /almost 100% lower/);
});

test("nearby positive medians still have no clear recorded cost difference", () => {
	const c = byModel(group("a", 9, 100), group("b", 10, 100));
	assert.deepEqual(c.verdict, { kind: "same", a: "a", b: "b", by: 0.1 });
	assert.deepEqual(c.verdictLines, c.verdict);
	assert.match(verdictText(c, c.verdict, words("en")), /about the same median recorded cost in USD/);
});

test("existing small-sample and missing-line-count checks take precedence", () => {
	const c = byModel(group("a", 1, 100), group("b", 0, undefined, MIN_ITEMS - 1));
	assert.deepEqual(c.verdict, { kind: "few", a: "a", b: "b" });
	assert.deepEqual(c.verdictLines, { kind: "single", a: "a" });
});
