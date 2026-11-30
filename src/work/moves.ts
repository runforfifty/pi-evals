/** Resolve ledger move receipts before filtering carried tasks or merging per-session work. */
import type { SessionSummary } from "../aggregate.ts";
import type { ItemRaw } from "./track.ts";

export interface MoveRecord {
	key: string;
	from: string;
	to: string;
	at: string;
	project: string;
	level: ItemRaw["level"];
	received: boolean;
}

export function linkMoves(summaries: SessionSummary[]) {
	const sessions = new Map(summaries.map(s => [s.sessionId, s.work?.items ?? []]));
	const previous = new Map<ItemRaw, ItemRaw>();
	const moves = new Map<ItemRaw, MoveRecord>();
	for (const s of summaries) for (const item of s.work?.items ?? []) {
		if (!item.handoff) continue;
		const { to, at, moveId } = item.handoff;
		const candidates = (sessions.get(to) ?? []).filter(t => item.uid ? t.uid === item.uid : t.origin === s.sessionId && t.originId === item.id);
		// After a clear, two legacy tasks can move from the same local id to the same destination.
		const target = candidates.find(t => moveId && t.receivedMove === moveId) ?? (candidates.length === 1 && (!moveId || !candidates[0].receivedMove) ? candidates[0] : undefined);
		if (target) previous.set(target, item);
		moves.set(item, { key: item.key, from: s.sessionId, to, at, project: s.project, level: item.level, received: !!target });
	}
	// For a legacy A#2 → B#9 → C#3 move, C's origin only names B#9. Keep the original item key.
	function keyOf(item: ItemRaw): string {
		if (item.uid || !previous.has(item)) return item.key;
		const seen = new Set<ItemRaw>();
		while (previous.has(item) && !seen.has(item)) {
			seen.add(item);
			item = previous.get(item)!;
		}
		return item.key;
	}
	for (const [item, move] of moves) move.key = keyOf(item);
	return { keyOf, moves, previous };
}
