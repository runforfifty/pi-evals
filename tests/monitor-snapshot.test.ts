import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildIndex } from "../src/build.ts";
import { extract } from "../src/extract/run.ts";
import { SessionReader } from "../src/extract/session.ts";
import type { Filter } from "../src/model.ts";
import { model, runReport } from "../src/ops.ts";
import { defaultSettings, layout } from "../src/paths.ts";
import { query } from "../src/query.ts";
import { NAMES, record } from "../src/schema.ts";
import { liveWriter } from "../src/store.ts";
import { assistant, call, result, SECRET, SECRET_TOKEN, writeAgentDir } from "./fixtures.ts";

const DAY = "2026-12-01", NEXT = "2026-12-02";
const start = `${DAY}T03:40:00.000Z`;
const snapshotAt = `${DAY}T03:42:17.123Z`;
const listDetails = (summary: unknown) => ({ kind: "monitor", action: "list", tone: "info", summary, expanded: [`${SECRET_TOKEN}\n8 monitors · 8 running`] });
const list = (ts: string, summary: string) => result(ts, `list-${ts}`, "MonitorList", { details: listDetails(summary), text: `${SECRET}\nNo monitors.\n9 monitors · 9 running` });
const create = (t: (n: number) => string) => [
	assistant(t(1), [call("create", "MonitorCreate", { command: SECRET })]),
	result(t(2), "create", "MonitorCreate", { details: { kind: "monitor", action: "create", summary: "Monitor #1 running" } }),
];

test("the latest observation comes from one session in the selected UTC days and project", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-evals-monitor-snapshot-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = writeAgentDir([
		{ dir: "alpha", file: "first.jsonl", spec: { id: "first", start, cwd: join(root, "projects/alpha"), entries: (at) => [
			...create(at),
			assistant(at(130), [call(`list-${snapshotAt}`, "MonitorList", {})]),
			list(snapshotAt, "3 monitors · 2 running"),
			list(`${NEXT}T03:42:17.123Z`, "4 monitors · 3 running"),
		] } },
		{ dir: "alpha", file: "second.jsonl", spec: { id: "second", start: `${NEXT}T00:00:00.000Z`, cwd: join(root, "projects/alpha"), entries: (at) => [list(at(3600), "1 monitor · 1 running")] } },
		{ dir: "beta", file: "third.jsonl", spec: { id: "third", start: `${NEXT}T03:59:00.000Z`, cwd: join(root, "projects/beta"), entries: (at) => [list(at(60), "No monitors")] } },
	], join(root, "agent"));
	const l = layout(join(root, "state"));
	const env = { HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_EVALS_STATE_DIR: l.state };
	const now = () => new Date(`${NEXT}T05:00:00.000Z`);
	liveWriter(l.events, assert.fail, () => now().getTime())([
		// Session observations survive a live join, but live tool spans provide no list counts on their own.
		record({ name: NAMES.session, kind: "event", source: "live", ts: start, attrs: { "session.id": "first", "pi.project": "alpha" } }),
		record({ name: NAMES.tool, kind: "span", source: "live", ts: now().toISOString(), attrs: { "session.id": "live", "pi.project": "live-only", "gen_ai.tool.name": "MonitorList" } }),
	]);
	const { stats, checkpoint } = await extract({ roots: [join(agentDir, "sessions")], layout: l, home: root, now });
	assert.equal(stats.files, 3);
	assert.equal(stats.failed, 0, stats.errors.join("\n"));
	const { errors, index } = buildIndex({ layout: l, checkpoint, now, agentDir, settings: { ...defaultSettings(env), changeRepos: [] } });
	assert.deepEqual(errors, []);
	assert.equal(index.sessions.both, 1);
	assert.equal(index.sessions.live, 1);

	const report = (filter: Filter) => {
		const paths = runReport({ env, filter, lang: "en" });
		assert.ok(paths);
		return readFileSync(paths.html, "utf8");
	};
	const older = { since: DAY, until: DAY, project: "alpha" };
	const oldModel = model(older, env, false);
	assert.equal(oldModel?.monitors.unknownOutcomes, 1);
	assert.deepEqual(oldModel?.monitors.snapshot, { at: snapshotAt, total: 3, running: 2 });
	const html = report(older);
	assert.match(html, /Latest MonitorList observation \(one session\): 2 running out of 3 at 2026-12-01T03:42:17\.123Z \(UTC\)\. This is not a live count\./);
	const alpha = query("monitors", { env, since: NEXT, project: "alpha" });
	assert.match(alpha, /Latest MonitorList observation \(one session\): 3 running out of 4 at 2026-12-02T03:42:17\.123Z \(UTC\)\. This is not a live count\./);
	const allProjects = query("monitors", { env, since: DAY });
	assert.match(allProjects, /0 running out of 0 at 2026-12-02T04:00:00\.000Z \(UTC\)/);
	assert.match(allProjects, /starts with outcome unknown 1/);
	assert.match(report({ since: DAY, project: "beta" }), /0 running out of 0 at 2026-12-02T04:00:00\.000Z \(UTC\)/);
	const unobserved = { since: NEXT, project: "live-only" };
	assert.equal(model(unobserved, env, false)?.monitors.snapshot, null);
	assert.match(query("monitors", { ...unobserved, env }), /No recorded MonitorList observation in this selection\./);
	assert.match(report(unobserved), /No recorded MonitorList observation in this selection\./);

	const recordFiles = readdirSync(l.records, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".jsonl"));
	assert.equal(recordFiles.length, 3);
	for (const output of [html, alpha, allProjects, readFileSync(l.checkpoint, "utf8"), readFileSync(l.days, "utf8"), ...recordFiles.map((path) => readFileSync(join(l.records, path), "utf8"))]) {
		assert.ok(!output.includes(SECRET) && !output.includes(SECRET_TOKEN));
		assert.ok(!output.includes("3 monitors · 2 running"), "retain numbers, not the raw summary");
	}
});

test("only a successful structured list result can replace an observation", () => {
	const reader = new SessionReader("/s/session.jsonl", "/home/tester");
	reader.feed({ type: "session", id: "test", timestamp: start, cwd: "/home/tester/projects/p" });
	reader.feed(list(snapshotAt, "1 monitor · 0 running"));
	const ts = `${DAY}T04:00:00.000Z`;
	const exact = listDetails("2 monitors · 1 running");
	for (const [i, details] of [
		undefined, { ...exact, summary: undefined }, { ...exact, kind: "loop" }, { ...exact, action: "create" }, { ...exact, tone: "error" },
		...[
			"2 monitors · 3 running", "1 monitor · -1 running", "0 monitors · 0 running", "1 monitors · 1 running", "2 monitor · 1 running",
			"2 monitors · 1 running\n", "No monitors.", "2 monitors · 1 running\nextra", "9007199254740992 monitors · 1 running", `${"9".repeat(100)} monitors · 1 running`,
		].map(listDetails),
	].entries()) {
		reader.feed(result(ts, `invalid-${i}`, "MonitorList", { details, text: "2 monitors · 1 running" }));
	}
	reader.feed(result(ts, "error", "MonitorList", { details: exact, isError: true }));
	reader.feed(result(ts, "wrong-tool", "not-MonitorList", { details: exact }));
	reader.feed(assistant(ts, [call("wrong-result", "MonitorList", {}), call("wrong-call", "not-MonitorList", {})]));
	reader.feed(result(ts, "wrong-result", "not-MonitorList", { details: exact }));
	reader.feed(result(ts, "wrong-call", "MonitorList", { details: exact }));
	reader.feed({ ...result(ts, "no-timestamp", "MonitorList", { details: exact }), timestamp: undefined });
	const { summary } = reader.finish();
	assert.deepEqual(summary.days[DAY].monitorSnapshot, { at: snapshotAt, total: 1, running: 0 });
});
