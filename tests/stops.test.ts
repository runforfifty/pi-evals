import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SessionRow } from "../src/aggregate.ts";
import { ProcessTracker } from "../src/detectors.ts";
import { runExtract } from "../src/ops.ts";
import { setKnownProjects } from "../src/project.ts";
import { MAX_BYTES, query } from "../src/query.ts";
import { stopGroups, stopsView } from "../src/stops-model.ts";
import { isContinuePrompt, stopRow, StopTracker } from "../src/stops.ts";
import { assistant, call, custom, customMessage, result, stop, todo, user, writeAgentDir } from "./fixtures.ts";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
/** Seconds from T0, as an ISO timestamp. */
const t = (s: number) => new Date(T0 + s * 1000).toISOString();
const ended = (ts: string, stopReason: string) => ({ ...stop(ts), message: { ...stop(ts).message, stopReason } });
const reply = (ts: string, model: string) => ({ ...stop(ts), message: { ...stop(ts).message, model } });

function facts(entries: unknown[]) {
	const tracker = new StopTracker();
	for (const e of entries) tracker.feed(e);
	return tracker.result();
}

function verdicts(entries: unknown[], inScope = true) {
	const tracker = new ProcessTracker();
	for (const e of entries) tracker.feed(e);
	return Object.fromEntries(tracker.results(inScope).map((r) => [r.name, r]));
}

test("continue prompts: short requests to go on count, longer or new requests do not", () => {
	for (const s of ["continue", "Continue.", "keep going", "can you continue?", "ok, continue", "繼續", "好，繼續", "what are you waiting for?", "why did you stop?"]) assert.ok(isContinuePrompt(s), s);
	for (const s of ["continue with the login page next, then add tests", "fix the build", "ok", "done", "繼續寫第二章，記得加圖表和參考資料，然後把整份文件重新排版一次，最後寄給我"]) assert.equal(isContinuePrompt(s), false, s);
});

test("premature stop: a human continue or pi-goal's continuation after a stop fails, with the reason", () => {
	const human = verdicts([user(t(0), "do x"), stop(t(5)), user(t(60), "continue"), stop(t(70))]);
	assert.deepEqual(human.no_premature_stop, { name: "no_premature_stop", label: "fail", explanation: "user_continue" });
	const goal = facts([user(t(0), "Goal mode is active. Complete this goal fully:\n\nx"), stop(t(5)), user(t(6), "Continue the active /goal until it is complete:\n\nx"), stop(t(9))]);
	assert.deepEqual(goal.premature, { goal_continue: 1 });
	assert.equal(goal.stops, 2);
});

test("premature stop: a continue after an error or an interrupt is not a premature stop; an interrupt then a prompt is a restart", () => {
	const error = facts([user(t(0), "x"), ended(t(5), "error"), user(t(6), "continue")]);
	assert.deepEqual(error.premature, {});
	const aborted = facts([user(t(0), "x"), ended(t(5), "aborted"), user(t(30), "continue"), stop(t(40))]);
	assert.deepEqual(aborted.premature, {});
	assert.equal(aborted.interrupts, 1);
	assert.equal(aborted.restarts, 1);
	assert.equal(verdicts([user(t(0), "x"), ended(t(5), "error")]).no_premature_stop.explanation, "no_stop");
});

test("premature stop: the last stop with own todos open fails unless they wait on something", () => {
	const open = (task: Record<string, unknown>) => facts([user(t(0), "x"), todo(t(1), [task]), stop(t(5))]);
	assert.deepEqual(open({ id: 1, subject: "a", status: "pending" }).premature, { open_todos_at_end: 1 });
	assert.deepEqual(open({ id: 1, subject: "a", status: "in_progress" }).premature, { open_todos_at_end: 1 });
	assert.deepEqual(open({ id: 1, subject: "a", status: "pending", waitsOn: "CI" }).premature, {});
	assert.deepEqual(open({ id: 1, subject: "a", status: "completed" }).premature, {});
	// Open todos mid-session followed by a new request are not judged: the user moved on.
	assert.deepEqual(facts([user(t(0), "x"), todo(t(1), [{ id: 1, subject: "a", status: "pending" }]), stop(t(5)), user(t(9), "something else"), todo(t(10), []), stop(t(12))]).premature, {});
	assert.equal(verdicts([user(t(0), "x"), stop(t(5)), user(t(6), "thanks, new task")]).no_premature_stop.label, "pass");
});

test("silent stall: two minutes before a reply or ten inside an ordinary tool; waits and idle time between turns are not stalls", () => {
	const model = facts([user(t(0), "x"), assistant(t(1), [call("c1", "read", { path: "a" })]), result(t(2), "c1", "read"), stop(t(2 + 180))]);
	assert.deepEqual(model.stalls, { model_silence: 1 });
	assert.equal(model.stallMs, 180_000);
	assert.equal(model.busyMs, 182_000);
	const tool = facts([user(t(0), "x"), assistant(t(1), [call("c1", "bash", { command: "sleep 700" })]), result(t(701), "c1", "bash"), stop(t(702))]);
	assert.deepEqual(tool.stalls, { tool_silence: 1 });
	const asked = facts([user(t(0), "x"), assistant(t(1), [call("c1", "ask_user_question", {})]), result(t(1801), "c1", "ask_user_question"), stop(t(1805))]);
	assert.deepEqual(asked.stalls, {});
	assert.equal(asked.busyMs, 5_000, "waiting for an answer is not time inside the turn");
	const idle = facts([user(t(0), "x"), stop(t(5)), customMessage(t(60), "memory-observation", "noted"), user(t(3 * 3600), "y"), stop(t(3 * 3600 + 5))]);
	assert.deepEqual(idle.stalls, {});
	assert.equal(idle.busyMs, 10_000, "a display-only message does not turn idle time into turn time");
	const woken = facts([user(t(0), "x"), stop(t(5)), customMessage(t(600), "subagent_result", "r"), stop(t(600 + 150))]);
	assert.deepEqual(woken.stalls, { model_silence: 1 }, "a message that starts a turn starts the clock");
	assert.equal(verdicts([user(t(0), "x"), stop(t(5))]).no_silent_stall.label, "pass");
	assert.equal(verdicts([]).no_silent_stall.explanation, "no_turn");
});

test("turn time: idle before the newest of several messages, and after a turn-ending tool result, is left out", () => {
	// Review F1 repro A: stop, a display-only message at 10m, another at 130m, a reply at 131m.
	const messages = facts([user(t(0), "x"), stop(t(60)), customMessage(t(600), "memory-observation", "m"), customMessage(t(7800), "subagent_result", "r"), stop(t(7860))]);
	assert.equal(messages.busyMs, 120_000);
	// Review F1 repro B: goal_wait ends the turn after its result; the prompt an hour later starts a new one.
	const waited = facts([user(t(0), "x"), assistant(t(60), [call("g", "goal_wait", {})]), result(t(61), "g", "goal_wait"), custom(t(62), "goal-state", {}), user(t(3661), "y"), stop(t(3720))]);
	assert.equal(waited.busyMs, 60_000 + 59_000);
	assert.deepEqual(waited.stalls, {});
	// A steer right after a result keeps the turn going.
	assert.equal(facts([user(t(0), "x"), assistant(t(10), [call("r", "read", {})]), result(t(11), "r", "read"), user(t(12), "also y"), stop(t(20))]).busyMs, 19_000);
});

test("an interrupt or an error on a message with tool calls ends the turn (review F2)", () => {
	const interrupted = { ...assistant(t(60), [call("b", "bash", { command: "x" })]), message: { ...assistant(t(60), [call("b", "bash", { command: "x" })]).message, stopReason: "aborted" } };
	const f = facts([user(t(0), "x"), interrupted, user(t(3660), "try again"), stop(t(3720))]);
	assert.equal(f.interrupts, 1);
	assert.equal(f.restarts, 1);
	assert.equal(f.busyMs, 120_000);
});

test("a parallel batch holding a waiting tool is no stall, whichever result comes first (review F3)", () => {
	const f = facts([user(t(0), "x"), assistant(t(1), [call("a", "todo", {}), call("b", "subagent", {})]), result(t(1801), "a", "todo"), result(t(1801), "b", "subagent"), stop(t(1805))]);
	assert.deepEqual(f.stalls, {});
	assert.equal(f.busyMs, 5_000);
});

test("loops: three identical calls in a row count once per run; a new prompt starts over", () => {
	const same = (id: string, ts: number) => [assistant(t(ts), [call(id, "bash", { command: "gh pr checks 7" })]), result(t(ts + 1), id, "bash")];
	assert.equal(facts([user(t(0), "x"), ...same("a", 1), ...same("b", 3), ...same("c", 5), ...same("d", 7), stop(t(9))]).loops, 1);
	assert.equal(facts([user(t(0), "x"), ...same("a", 1), ...same("b", 3), stop(t(5)), user(t(6), "y"), ...same("c", 7), stop(t(9))]).loops, 0);
	const other = [assistant(t(4), [call("o", "bash", { command: "ls" })]), result(t(5), "o", "bash")];
	assert.equal(facts([user(t(0), "x"), ...same("a", 1), ...same("b", 2), ...other, ...same("c", 6), stop(t(9))]).loops, 0);
});

test("the main model is the one with the most replies", () => {
	assert.equal(facts([user(t(0), "x"), reply(t(1), "gpt-6-sol"), user(t(2), "y"), reply(t(3), "gpt-6-sol"), user(t(4), "z"), reply(t(5), "claude-sonnet-5")]).model, "claude-bridge/gpt-6-sol");
});

test("stop detectors are judged in every session, not only in the anchorloop era", () => {
	const r = verdicts([user(t(0), "x"), stop(t(5)), user(t(6), "continue")], false);
	assert.equal(r.no_premature_stop.label, "fail");
	assert.equal(r.anchor_before_first_edit.explanation, "out_of_scope_pre_3.0");
});

test("stop groups: rates by session kind and model, small groups flagged, the view stays within its byte bound", () => {
	const row = (k: 0 | 1, m: string, f: Parameters<typeof stopRow>[0]): SessionRow => ({ s: t(0), p: "p", k, c: 0, t: {}, ac: 0, ax: 0, sl: 0, nt: 0, ev: {}, m, sf: stopRow(f) });
	const base = { stops: 2, premature: {}, stalls: {}, stallMs: 0, maxStallMs: 0, busyMs: 3_600_000, loops: 0, interrupts: 0, restarts: 0 };
	const rows = [
		...Array.from({ length: 19 }, () => row(1, "x/sol", base)),
		row(1, "x/sol", { ...base, premature: { open_todos_at_end: 1 }, stalls: { model_silence: 2 }, stallMs: 360_000, maxStallMs: 240_000, loops: 1 }),
		row(1, "x/sonnet", { ...base, stops: 0, busyMs: 0 }),
		row(0, "x/sol", { ...base, restarts: 1 }),
		{ s: t(0), p: "p", k: 1, c: 0, t: {}, ac: 0, ax: 0, sl: 0, nt: 0, ev: {} } as SessionRow,
	];
	const [sol, ...rest] = stopGroups(rows);
	assert.equal(sol.kind, "subagent");
	assert.equal(sol.sessions, 20);
	assert.equal(sol.small, false);
	assert.deepEqual(sol.prematureStop, { value: 1 / 20, n: 20 });
	assert.deepEqual(sol.prematurePerStop, { value: 1 / 40, n: 40 });
	assert.deepEqual(sol.silentStall, { value: 1 / 20, n: 20 });
	assert.equal(sol.stallsPerHour, 2 / 20);
	assert.equal(sol.meanStallMs, 180_000);
	assert.equal(sol.maxStallMs, 240_000);
	assert.equal(sol.stallTime, 360_000 / (20 * 3_600_000));
	assert.deepEqual(sol.loop, { value: 1 / 20, n: 20 });
	const sonnet = rest.find((g) => g.model === "x/sonnet")!;
	assert.equal(sonnet.small, true);
	assert.equal(sonnet.prematureStop.value, null, "no stop: not judged");
	assert.equal(rest.find((g) => g.kind === "main")!.restart.value, 1);
	assert.equal(rest.length, 2, "a row without stop facts is left out");
	const many = Array.from({ length: 12 }, (_, i) => row(1, `provider-with-a-long-name/model-number-${i}-with-suffix`, base));
	const lines = stopsView(stopGroups(many)).join("\n");
	assert.ok(Buffer.byteLength(lines) < MAX_BYTES - 300, `${Buffer.byteLength(lines)} bytes`);
	assert.match(stopsView([])[0], /run \/evals extract/);
});

test("extract to query: the stops view reads the session's stop facts by kind and model", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-evals-stops-"));
	setKnownProjects(["demo-repo"]);
	const spec = {
		id: "01a20000-0000-7000-8000-0000000000s1",
		cwd: join(home, "demo-repo"),
		start: "2026-12-01T10:00:00.000Z",
		entries: (at: (s: number) => string) => [user(at(1), "do it"), assistant(at(2), [call("c1", "read", { path: "a" })]), result(at(3), "c1", "read"), stop(at(3 + 200)), user(at(300), "continue"), stop(at(305))],
	};
	const agentDir = writeAgentDir([{ dir: "--demo--", file: "2026-12-01T10-00-00-000Z_01a20000-0000-7000-8000-0000000000s1.jsonl", spec }]);
	const env = { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_EVALS_STATE_DIR: join(home, "state"), XDG_CONFIG_HOME: join(home, "config") };
	await runExtract({ env, workers: 0 });
	const view = query("stops", { env, since: "2026-12-01" });
	assert.match(view, /main claude-bridge\/claude-opus-5-5 n=1\*: 100\.0% \(50\.0%\), 100\.0%/);
	assert.match(view, /premature stops: user_continue 1; stalls: model_silence 1/);
	assert.match(query("process", { env, since: "2026-12-01" }), /no_premature_stop \(Stopped only when done\): 0\.0% \(n=1\)/);
});
