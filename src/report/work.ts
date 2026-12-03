import { comparisonText } from "../work/wording.ts";
/** The 「工作」 section: one row per work item, a like-with-like comparison, and the items still open. */
import type { ReportModel } from "../model.ts";
import type { WorkModel } from "../work/model.ts";
import { esc, type Lang, num, usd, type Words, words } from "./format.ts";

const SHOWN = 15;

export function span(minutes: number, L: Words) {
	if (minutes < 90) return L(`${Math.round(minutes)} min`, `${Math.round(minutes)} 分`);
	if (minutes < 48 * 60) return L(`${(minutes / 60).toFixed(1)} h`, `${(minutes / 60).toFixed(1)} 小時`);
	return L(`${(minutes / 1440).toFixed(1)} days`, `${(minutes / 1440).toFixed(1)} 天`);
}

function stallText(stalls: Record<string, number>, L: Words) {
	const labels: Record<string, string> = {
		human: L("prompt or tower signal", "提示或塔台訊號"), peer: L("peer signal", "其他工作階段訊號"), child: L("subagent signal", "子代理訊號"),
		timer: L("timer", "排程"), ci: L("background job", "背景工作"), device: L("device signal", "裝置訊號"),
	};
	const parts = Object.entries(stalls)
		.sort((a, b) => b[1] - a[1])
		.map(([k, v]) => `${labels[k] ?? k} ${span(v, L)}`);
	return parts.join(L(", ", "、")) || "—";
}

export function workSection(m: ReportModel, lang: Lang, cards: { attribution: string[]; cheaper: string[] }, lesson: (c: string[], L: Words) => string) {
	const L = words(lang);
	const w = m.work;
	const head = `<section id="work" class="topic"><p class="eyebrow">PI-EVALS　／　${L("Work items", "工作")}</p><h2>${L("Work items: what each cost, where it closed, where it stalled", "工作：每一項花多少、在哪裡收尾、卡在哪裡")}</h2>`;
	if (!w) return `${head}<p class="intro">${L("Run /evals extract to build the work items.", "請執行 /evals extract 建立工作項目。")}</p></section>`;
	const meta = m.meta.metrics;
	const close = (k: string) => m.meta.closeKinds[k]?.[lang] ?? k;
	const dims: Record<string, string> = { role: L("role", "角色"), model: L("model", "模型"), anchorloop: L("anchorloop version", "anchorloop 版本") };
	const kinds: Record<string, string> = { delegated: L("Work handed to subagents", "交給子代理做的工作"), self: L("Work the main agent did itself", "主代理自己做的工作") };
	const stallTotal = Object.values(w.stallMs).reduce((s, v) => s + v, 0);
	const row = (r: WorkModel["list"][number]) =>
		`<tr><td class="item-title">${esc(r.title || r.key)}</td><td>${esc(r.owner ?? "—")}</td><td class="nowrap">${usd(r.main + r.child)}<small>${r.child > 0 ? `${L("main", "主")} ${usd(r.main)}＋${L("sub", "子")} ${usd(r.child)}` : L("main agent only", "只有主代理")}</small></td><td class="nowrap">${esc(span(r.minutes, L))}</td><td>${esc(close(r.closeKind))}${r.thread ? `<small>${esc(r.thread)}</small>` : ""}</td><td>${esc(stallText(r.stalls, L))}</td></tr>`;
	const listHead = `<thead><tr><th scope="col">${L("Item", "工作")}</th><th scope="col">${L("Owner", "誰做")}</th><th scope="col">${L("Cost (main + subagents)", "花費（主＋子）")}</th><th scope="col">${L("In progress", "進行")}</th><th scope="col">${L("Closed by", "收尾方式")}</th><th scope="col">${L("Stalls", "停頓")}</th></tr></thead>`;
	const list = w.list.length
		? `<div class="scroll"><table class="items">${listHead}<tbody>${w.list.slice(0, SHOWN).map(row).join("")}</tbody></table></div>${
			w.list.length > SHOWN ? `<details><summary>${L(`${w.list.length - SHOWN} more`, `再看 ${w.list.length - SHOWN} 項`)}</summary><div class="scroll"><table class="items">${listHead}<tbody>${w.list.slice(SHOWN).map(row).join("")}</tbody></table></div></details>` : ""
		}`
		: `<p class="muted">${L("No item closed in this period.", "這段期間沒有收尾的工作。")}</p>`;
	const compare = w.compare.length
		? w.compare
			.map(
				(c) =>
					`<article class="panel"><h3>${esc(kinds[c.kind])}　／　${L("by", "依")}${esc(dims[c.dimension])}</h3><div class="scroll"><table><thead><tr><th scope="col">${esc(dims[c.dimension])}</th><th scope="col">${L("Items", "件數")}</th><th scope="col">${L("Median per item", "每件中位數")}</th><th scope="col">${L("Per 100 lines (items)", "每百行（件數）")}</th></tr></thead><tbody>${
						c.groups.map((g) => `<tr><td>${esc(g.value)}</td><td>${num(g.n)}</td><td>${usd(g.median)}</td><td>${g.per100 === null ? "—" : `${usd(g.per100)}（${num(g.nLines)}）`}</td></tr>`).join("")
					}</tbody></table></div><p class="verdict">${esc(comparisonText(c, L))} ${L("This is a difference, not its cause.", "這是差異，不是原因。")}</p></article>`,
			)
			.join("")
		: `<p class="muted">${L("No finished items to compare.", "沒有可比較的已完成工作。")}</p>`;
	const count = (n: number | null) => n === null ? L("unmeasured", "未測量") : num(n);
	const { tower, device, idle } = w.waits;
	const waits = `<h3>${L("Observed wait starts", "記錄到的等待起點")}</h3><p>${L(`tower ${count(tower)} · device ${count(device)}`, `塔台 ${count(tower)} · 裝置 ${count(device)}`)}</p><p>${L(`Anonymous idle gaps: ${count(idle)}`, `原因不明的閒置區間：${count(idle)}`)}</p><p class="muted">${L(
		"Waits are counted by UTC start date and the recorded session’s project, which may not be the raiser’s. Conflicting projects count only without a project filter. The Straw Boss ledger cannot tell who a tower wait was for; these are observations, not live status. Anonymous idle counts completed gaps of at least 2 minutes in tracked main sessions without a recorded question or wait event; it does not count blockers.",
		"等待按開始時間的 UTC 日期和事件所記錄的工作階段專案計算，不一定是提出者的專案。如果專案記錄不一致，只在未篩選專案時列入。Straw Boss 事件無法判定塔台等待的對象，計數也不代表即時狀態。原因不明的閒置只計入有追蹤資料的主代理工作階段中，已結束且至少兩分鐘、沒有觀察到提問或等待事件的區間；這些區間不代表工作受阻。",
	)}</p>`;
	const openStates: Partial<Record<WorkModel["open"][number]["kind"], string>> = {
		idle: L("idle (reason unknown)", "閒置（原因不明）"), working: L("no recorded stop", "沒有停止的紀錄"),
		tower: L("tower wait signal", "塔台等待訊號"), device: L("device wait signal", "裝置等待訊號"), child: L("subagent or review signal", "子代理或審查訊號"),
	};
	const open = w.open.length
		? `<div class="scroll"><table class="items"><thead><tr><th scope="col">${L("Item", "工作")}</th><th scope="col">${L("Last observed state", "最後記錄到的狀態")}</th><th scope="col">${L("Wait reference", "等待對象或編號")}</th><th scope="col">${L("Elapsed at extract", "擷取時已過多久")}</th></tr></thead><tbody>${
			w.open
				.map((o) => `<tr><td class="item-title">${esc(o.title || o.key)}</td><td>${esc(openStates[o.kind] ?? L("signal observed", "有訊號紀錄"))}</td><td>${esc(o.on && o.kind !== "idle" ? o.on : "—")}${o.owner && o.owner !== o.on ? `<small>${esc(o.owner)}</small>` : ""}</td><td>${esc(span(o.waitMinutes, L))}<small>${L("since", "自")} ${esc(o.since.slice(5, 16).replace("T", " "))} UTC</small></td></tr>`)
				.join("")
		}</tbody></table></div>`
		: `<p class="muted">${L("Nothing open in this period.", "這段期間沒有還開著的工作。")}</p>`;
	const tile = (label: string, big: string, note: string) => `<article class="panel"><p class="eyebrow">${esc(label)}</p><p class="big">${big}</p><p class="muted">${note}</p></article>`;
	const kindRows = Object.entries(w.closeKinds).filter(([, n]) => n > 0).map(([k, n]) => `${esc(close(k))} ${num(n)}`).join(L(", ", "、"));
	return `${head}<p class="intro">${
		L(
			"A work item is one todo task, from the moment it was switched to in progress until it was marked done or deleted. Time spent waiting in the queue before that does not count.",
			"一項工作就是待辦清單上的一列：從它被切到「進行中」開始，到標成完成或刪除為止。開始前排隊的時間不算。",
		)
	}</p><div class="tiles">${
		tile(L("Items", "件數"), num(w.completed), L(`finished; ${num(w.inProgress)} in progress, ${num(w.pending)} not started, ${num(w.deleted)} deleted, ${num(w.handoffs)} handed off, ${num(w.orphanedMoves)} orphaned moves`, `件完成；進行中 ${num(w.inProgress)}、還沒開始 ${num(w.pending)}、刪掉 ${num(w.deleted)}；已移交 ${num(w.handoffs)}、未接手 ${num(w.orphanedMoves)}`))
	}${
		tile(L("Cost of finished items", "完成工作的總花費"), usd(w.cost.main + w.cost.child), L(`subagents ${usd(w.cost.child)} (exact) + main ${usd(w.cost.main)} (estimated)`, `子代理 ${usd(w.cost.child)}（精確）＋主代理 ${usd(w.cost.main)}（估算）`))
	}${
		tile(L("Median item", "每件中位數"), usd(w.cost.median), L(`${w.cost.medianMinutes === null ? "—" : span(w.cost.medianMinutes, L)} in progress`, `進行 ${w.cost.medianMinutes === null ? "—" : span(w.cost.medianMinutes, L)}`))
	}${
		tile(meta.item_stall.label[lang], span(stallTotal / 60_000, L), L(`of ${span(w.activeMs / 60_000, L)} in progress`, `占進行中 ${span(w.activeMs / 60_000, L)}`) + "<br>" + esc(stallText(Object.fromEntries(Object.entries(w.stallMs).filter(([, v]) => v > 0).map(([k, v]) => [k, v / 60_000])), L)))
	}</div><p class="muted">${L("How items closed", "收尾方式")}：${kindRows || "—"}</p>${waits}<h3>${L("Latest finished items", "最近完成的工作")}</h3>${list}<p class="muted">${esc(meta.item_stall.howComputed[lang])} ${L("Per-item stall durations can overlap and do not establish what caused the stall.", "各項工作停頓的時間可能重疊，也不能用來判定停頓原因。")}</p><div class="pair">${lesson(cards.attribution, L)}${lesson(cards.cheaper, L)}</div><h3>${L("Is one way cheaper?", "有沒有比較省？")}</h3><p class="intro">${
		L("Each panel compares only items of the same kind; a group needs at least 5 items.", "每一格只比同一類的工作；每組至少 5 件才下結論。")
	}</p><div class="pair">${compare}</div><h3>${L("Still in progress at extract", "擷取時仍在進行的工作")}</h3>${open}</section>`;
}
