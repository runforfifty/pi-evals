import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel } from "../src/model.ts";
import { words } from "../src/report/format.ts";
import { workSection } from "../src/report/work.ts";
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

function comparisonFor(dimension: "model" | "role" | "anchorloop", ...groups: WorkItem[][]) {
	const comparison = workModel({ v: 1, built: AT, items: groups.flat(), sessions: [] }, {})!.compare.find(c => c.dimension === dimension);
	assert.ok(comparison);
	return comparison;
}

const byModel = (...groups: WorkItem[][]) => comparisonFor("model", ...groups);
const noBasis = (a: string, b: string) => ({ kind: "no-comparable-cost-basis", a, b });

function delegated(items: WorkItem[], role: string): WorkItem[] {
	return items.map(it => ({ ...it, kind: "delegated", role, mainCost: 0.5, childCost: it.mainCost - 0.5, children: ["worker"] }));
}

function renderWork(items: WorkItem[], lang: "en" | "zh") {
	const m = buildModel({
		index: { v: 1, built: AT, lastExtract: AT, days: {}, range: { start: "2026-11-25", end: "2026-11-25" },
			sessions: { live: 0, both: 0, backfill: 0, linked: 0, subagent: 0 }, offeredSkills: [], owners: {} },
		work: { v: 1, built: AT, items, sessions: [] }, rows: [], changes: [], filter: {}, windowDays: 7,
		labelsFile: "/nonexistent", sessionEvalsFile: "/nonexistent", now: new Date(AT),
	});
	return workSection(m, lang, { attribution: [], cheaper: [] }, () => "");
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

test("unsized positive costs don't hide the zero median for the sized group", () => {
	const c = byModel(group("a", 0, 100), group("a", 1), group("b", 4, 100));
	assert.deepEqual(c.verdict, noBasis("a", "b"));
	assert.deepEqual(c.verdictLines, { kind: "no-positive-cost", a: "a", b: "b" });
});

test("a zero per-item median doesn't hide the missing price basis for the sized group", () => {
	const c = byModel(group("a", 0, undefined, MIN_ITEMS + 1), group("a", 1, 100), group("b", 4, 100));
	assert.deepEqual(c.verdict, { kind: "no-positive-cost", a: "a", b: "b" });
	assert.deepEqual(c.verdictLines, noBasis("a", "b"));
});

test("positive self medians from the same provider are descriptive, not model ranks", () => {
	const a = "example/model-a", b = "example/model-b";
	const c = byModel(group(a, 1, 200), group(b, 4, 100));
	assert.deepEqual(c.groups, [
		{ value: a, n: 5, median: 1, nLines: 5, per100: 0.5 },
		{ value: b, n: 5, median: 4, nLines: 5, per100: 4 },
	]);
	assert.deepEqual(c.verdict, noBasis(a, b));
	assert.deepEqual(c.verdictLines, noBasis(a, b));
	const en = comparisonText(c, words("en"));
	assert.match(en, /per item: cannot rank model costs .*5 vs 5 items; no common pricing basis recorded/);
	assert.match(en, /per 100 changed lines: cannot rank model costs .*5 vs 5 items; no common pricing basis recorded/);
	assert.match(en, /recorded USD only, not invoice totals or a model ranking/);
	assert.doesNotMatch(en, /\d+%|about the same/);
	const zh = comparisonText(c, words("zh"));
	assert.match(zh, /未記錄共同的計價基準/);
	assert.match(zh, /不是帳單金額，也不能用來替模型排名/);
});

test("positive delegated totals under one model label still lack a common pricing basis", () => {
	const compare = [delegated(group("example/a", 9, 100), "worker"), delegated(group("example/b", 10, 100), "reviewer")];
	const model = byModel(...compare);
	assert.equal(model.kind, "delegated");
	assert.deepEqual(model.groups.map(g => [g.median, g.per100]), [[9, 9], [10, 10]]);
	assert.deepEqual(model.verdict, noBasis("example/a", "example/b"));
	assert.deepEqual(model.verdictLines, noBasis("example/a", "example/b"));
	const role = comparisonFor("role", ...compare);
	assert.deepEqual(role.verdict, { kind: "same", a: "worker", b: "reviewer", by: 0.1 });
	assert.deepEqual(role.verdictLines, role.verdict);
	assert.match(verdictText(role, role.verdict, words("en")), /about the same median recorded cost in USD/);
});

test("positive anchorloop medians below a displayed cent still compare without claiming exactly 100% lower", () => {
	const a = group("a", 0.000001, 100).map(it => ({ ...it, anchorloop: "0.1" }));
	const b = group("b", 0.004, 100).map(it => ({ ...it, anchorloop: "0.2" }));
	const c = comparisonFor("anchorloop", a, b);
	assert.deepEqual(c.groups.map(g => [g.median, g.per100]), [[0, 0], [0, 0]]);
	assert.deepEqual(c.verdict, { kind: "cheaper", a: "0.1", b: "0.2", by: (0.004 - 0.000001) / 0.004 });
	assert.deepEqual(c.verdictLines, c.verdict);
	assert.match(comparisonText(c, words("en")), /median recorded cost in USD is almost 100% lower/);
});

test("the HTML causation caveat requires an asserted cost difference", () => {
	const a = group("example/a", 1, 100).map(it => ({ ...it, anchorloop: "0.1" }));
	const b = group("example/b", 4).map(it => ({ ...it, anchorloop: "0.2" }));
	for (const lang of ["en", "zh"] as const) {
		const html = renderWork([...a, ...b], lang);
		const [model, anchorloop] = [...html.matchAll(/<p class="verdict">([^<]+)<\/p>/g)].map(m => m[1]);
		const caveat = lang === "en" ? /This is a difference, not its cause\./ : /這是差異，不是原因。/;
		assert.doesNotMatch(model, caveat);
		assert.match(anchorloop, caveat); // The per-item verdict alone asserts a difference.
		assert.match(html, lang === "en" ? /Median recorded USD per item/ : /每件記錄的美元花費中位數/);
	}
});

test("existing small-sample and missing-line-count checks take precedence", () => {
	const c = byModel(group("a", 1, 100), group("b", 0, undefined, MIN_ITEMS - 1));
	assert.deepEqual(c.verdict, { kind: "few", a: "a", b: "b" });
	assert.deepEqual(c.verdictLines, { kind: "single", a: "a" });
	const fewSized = byModel(group("a", 1, 100), group("b", 4, 100, MIN_ITEMS - 1), group("b", 4, undefined, 1));
	assert.deepEqual(fewSized.verdict, noBasis("a", "b"));
	assert.deepEqual(fewSized.verdictLines, { kind: "few", a: "a", b: "b" });
});
