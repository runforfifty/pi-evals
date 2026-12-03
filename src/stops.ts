/**
 * Premature stops and silent stalls of one session, fed entries in file order (0.14.0). Only counts, durations, the
 * main model's name and fixed reason codes leave this module; a user prompt is read only to recognise a short request
 * to continue, and tool arguments only to tell an identical repeated call.
 *
 * A turn ends at an assistant message with no tool call: `stop` (the agent stopped), `aborted` (interrupted) or
 * `error` (the provider failed). A stop is premature when the next prompt asks the agent to go on without new
 * information (a short human "continue", or pi-goal's automatic continuation), or when it is the session's last turn
 * end and the agent's own todos are still open without a wait. A silent stall is a gap with no session entry while a
 * turn is open: before a reply, or inside a tool that does not wait for someone by design.
 */
import { safeName } from "./schema.ts";

/** No entry this long before a reply is a model silence; the same bound as a main's idle stall (`STALL_MS`). */
export const MODEL_SILENCE_MS = 120_000;
/** No entry this long before a tool's result is a tool silence: tests and builds take minutes, so the bound is longer. */
export const TOOL_SILENCE_MS = 600_000;
/** This many identical tool calls in a row, within one turn, is an unproductive loop. */
export const LOOP_RUN = 3;

export const PREMATURE_REASONS = ["user_continue", "goal_continue", "open_todos_at_end"] as const;
export type PrematureReason = (typeof PREMATURE_REASONS)[number];
export const SILENCE_KINDS = ["model_silence", "tool_silence"] as const;
export type SilenceKind = (typeof SILENCE_KINDS)[number];

export interface StopFacts {
	/** The model with the most replies in the session. */
	model?: string;
	/** Turn ends with `stopReason: stop`. */
	stops: number;
	premature: Partial<Record<PrematureReason, number>>;
	stalls: Partial<Record<SilenceKind, number>>;
	stallMs: number;
	maxStallMs: number;
	/** Time with a turn open: from what started it (a prompt, a message, a result) to its end. */
	busyMs: number;
	/** Runs of `LOOP_RUN` or more identical tool calls in a row. */
	loops: number;
	/** Turns ended by an interrupt, and those followed by a new prompt (a manual restart). */
	interrupts: number;
	restarts: number;
}

/** Tools that wait for a person, another session or a timer by design: their silence is not a stall. */
const WAITING_TOOLS = new Set(["ask_user_question", "ask_user", "secret_drop", "robot_hand", "subagent", "subagent_resume", "intercom", "call_peer", "call_tower", "boss_wait_ask", "boss_watch", "goal_wait", "LoopCreate"]);
const waits = (tool: string) => WAITING_TOOLS.has(tool) || /(?:^|_)wait(?:_|$)/i.test(tool);

/** A short request to go on that adds nothing new: "continue", "keep going", "can you continue?", 「繼續」. */
const CONTINUE = new RegExp(
	String.raw`^(?:(?:ok(?:ay)?|yes|please|so|好|嗯)[\s,，.!、]+)*(?:(?:can|could|would) you |please )?(?:continue|keep going|go on|carry on|proceed|resume|keep working|` +
		String.raw`finish (?:it|the (?:rest|job|task|work))|do the rest|don'?t stop|why (?:did|do) you stop(?:ped)?|you stopped|what are you waiting for|` +
		String.raw`繼續|继续|請繼續|请继续|接著做|接着做|繼續做|继续做|繼續吧|继续吧|別停|别停|不要停|為什麼停|为什么停|還沒做完|还没做完)(?: please)?[\s.!?。！？,，]*$`,
	"i",
);
const CONTINUE_MAX = 80;
/** pi-goal's automatic continuation after a turn that ended without completing, waiting or blocking the goal. */
const GOAL_CONTINUE = "Continue the active /goal until it is complete:";

export function isContinuePrompt(text: string): boolean {
	const t = text.trim();
	return t.length <= CONTINUE_MAX && CONTINUE.test(t);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const textOf = (content: unknown) =>
	typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (obj(p).type === "text" ? String(obj(p).text ?? "") : "")).join("\n") : "";
const bump = <K extends string>(map: Partial<Record<K, number>>, key: K) => void (map[key] = (map[key] ?? 0) + 1);

export class StopTracker {
	private last = Number.NaN;
	/** A turn is open: something started it and no turn end came yet. */
	private open = false;
	/** Opened by a message alone: its time counts only once the agent answers, since a display-only message starts no turn. */
	private tentative = false;
	private pendingMs = 0;
	private lastEnd: "stop" | "aborted" | "error" | undefined;
	private tasks: { status?: unknown; waitsOn?: unknown; until?: unknown }[] = [];
	private calls = new Map<string, string>();
	/** The current tool batch holds a waiting tool: pi writes a parallel batch's results together when all finish, so none of their gaps is work. */
	private batchWaits = false;
	/** The last message was a tool result: a prompt after it found the turn already over (a terminating tool such as goal_wait). */
	private afterResult = false;
	private sig: string | undefined;
	private run = 0;
	private models = new Map<string, number>();
	private facts: StopFacts = { stops: 0, premature: {}, stalls: {}, stallMs: 0, maxStallMs: 0, busyMs: 0, loops: 0, interrupts: 0, restarts: 0 };

	feed(raw: unknown): void {
		const entry = obj(raw);
		const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
		const gap = this.open && Number.isFinite(at) && Number.isFinite(this.last) ? Math.max(0, at - this.last) : 0;
		if (Number.isFinite(at)) this.last = at;
		const message = obj(entry.message);
		const role = entry.type === "message" ? message.role : undefined;
		if (role === "user") return this.prompt(textOf(message.content), gap);
		if (role === "toolResult") {
			const tool = this.calls.get(String(message.toolCallId)) ?? String(message.toolName ?? "");
			this.calls.delete(String(message.toolCallId));
			this.afterResult = true;
			// A question or a wait for another session (or a batch holding one) is time spent waiting, not working.
			if (this.batchWaits || waits(tool)) return;
			this.credit(gap);
			if (gap >= TOOL_SILENCE_MS) this.stall("tool_silence", gap);
			return;
		}
		if (role === "assistant") return this.reply(message, gap);
		if (entry.type === "custom_message") {
			// At idle, after a result that may have ended the turn, or before any answer: a tentative turn whose clock
			// starts at the newest message. Mid-turn, the gap since the result is seconds, so little is lost.
			if (!this.open || this.afterResult || this.tentative) {
				this.open = true;
				this.tentative = true;
				this.pendingMs = 0;
				this.afterResult = false;
				return;
			}
		}
		// Bookkeeping after a result that may have ended the turn is not work: it is written at once or after idle time.
		if (!this.afterResult) this.credit(gap);
		if (entry.type === "custom" && entry.customType === "todo/v1") {
			const tasks = obj(entry.data).tasks;
			if (Array.isArray(tasks)) this.tasks = tasks.map(obj);
		}
	}

	private credit(ms: number) {
		if (this.tentative) this.pendingMs += ms;
		else this.facts.busyMs += ms;
	}

	private reply(message: Obj, gap: number) {
		if (this.tentative) {
			this.facts.busyMs += this.pendingMs;
			this.tentative = false;
			this.pendingMs = 0;
		}
		this.credit(gap);
		const model = safeName(`${message.provider ?? "?"}/${message.model ?? "?"}`);
		this.models.set(model, (this.models.get(model) ?? 0) + 1);
		if (gap >= MODEL_SILENCE_MS) this.stall("model_silence", gap);
		this.afterResult = false;
		const reason = message.stopReason;
		// An interrupt or a provider error ends the turn without running the calls it carries.
		const ended = reason === "aborted" || reason === "error" || reason === "length";
		const calls = ended ? [] : Array.isArray(message.content) ? message.content.map(obj).filter((p) => p.type === "toolCall") : [];
		this.batchWaits = calls.some((call) => waits(String(call.name ?? "")));
		for (const call of calls) {
			const name = String(call.name ?? "");
			if (typeof call.id === "string") this.calls.set(call.id, name);
			const sig = `${name}\u0000${JSON.stringify(call.arguments ?? null)}`;
			this.run = sig === this.sig ? this.run + 1 : 1;
			this.sig = sig;
			if (this.run === LOOP_RUN) this.facts.loops += 1;
		}
		if (calls.length) {
			this.open = true;
			return;
		}
		this.open = false;
		this.lastEnd = reason === "aborted" ? "aborted" : reason === "error" || reason === "length" ? "error" : "stop";
		if (this.lastEnd === "stop") this.facts.stops += 1;
		if (this.lastEnd === "aborted") this.facts.interrupts += 1;
	}

	private prompt(text: string, gap: number) {
		// A prompt inside a turn (a steer) keeps its time; one after a message alone, or after a tool result that ended
		// the turn (goal_wait and other terminating tools), drops the idle time before it.
		if (!this.tentative && !this.afterResult) this.facts.busyMs += gap;
		this.afterResult = false;
		this.tentative = false;
		this.pendingMs = 0;
		if (this.lastEnd === "stop") {
			if (text.trimStart().startsWith(GOAL_CONTINUE)) bump(this.facts.premature, "goal_continue");
			else if (isContinuePrompt(text)) bump(this.facts.premature, "user_continue");
		} else if (this.lastEnd === "aborted") this.facts.restarts += 1;
		this.lastEnd = undefined;
		this.open = true;
		this.sig = undefined;
		this.run = 0;
	}

	private stall(kind: SilenceKind, ms: number) {
		bump(this.facts.stalls, kind);
		this.facts.stallMs += ms;
		this.facts.maxStallMs = Math.max(this.facts.maxStallMs, ms);
	}

	/** The session's facts so far, with the last turn end judged against the todos still open. */
	result(): StopFacts {
		const facts: StopFacts = { ...this.facts, premature: { ...this.facts.premature }, stalls: { ...this.facts.stalls } };
		const openTodos = this.tasks.some((t) => (t.status === "pending" || t.status === "in_progress") && !t.waitsOn && !t.until);
		if (this.lastEnd === "stop" && openTodos) bump(facts.premature, "open_todos_at_end");
		const top = [...this.models].sort((a, b) => b[1] - a[1])[0];
		if (top) facts.model = top[0];
		return facts;
	}
}

const total = (map: Partial<Record<string, number>>) => Object.values(map).reduce<number>((s, v) => s + (v ?? 0), 0);
/** The key with the highest count; ties go to the earlier name in `order`. */
const topOf = <K extends string>(map: Partial<Record<K, number>>, order: readonly K[]) => order.reduce<K | undefined>((best, k) => ((map[k] ?? 0) > (best ? (map[best] ?? 0) : 0) ? k : best), undefined);

export function prematureResult(f: StopFacts): { label: "pass" | "fail" | "na"; explanation: string } {
	if (!f.stops) return { label: "na", explanation: "no_stop" };
	const top = topOf(f.premature, PREMATURE_REASONS);
	return top ? { label: "fail", explanation: top } : { label: "pass", explanation: "no_continue_needed" };
}

export function stallResult(f: StopFacts): { label: "pass" | "fail" | "na"; explanation: string } {
	if (!f.busyMs && !total(f.stalls)) return { label: "na", explanation: "no_turn" };
	const top = topOf(f.stalls, SILENCE_KINDS);
	return top ? { label: "fail", explanation: top } : { label: "pass", explanation: "no_silence" };
}

/** A session's stop facts in a session row: n stops, p premature by reason, s stalls by kind, ms stall time, mx longest, b busy time, l loops, r restarts. */
export interface StopRow {
	n: number;
	p: Partial<Record<PrematureReason, number>>;
	s: Partial<Record<SilenceKind, number>>;
	ms: number;
	mx: number;
	b: number;
	l: number;
	r: number;
}

export const stopRow = (f: StopFacts): StopRow => ({ n: f.stops, p: f.premature, s: f.stalls, ms: f.stallMs, mx: f.maxStallMs, b: f.busyMs, l: f.loops, r: f.restarts });
