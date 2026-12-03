/**
 * Plain-language metadata for every metric and detector, for a reader who is not an evals expert.
 * Data, not markup: the report renderer and `evals_query` both read it. English and Traditional Chinese.
 */
export interface Text {
	en: string;
	zh: string;
}

export interface MetricMeta {
	label: Text;
	/** One sentence: what the number says about the agents' work. */
	meaning: Text;
	goodDirection: "higher" | "lower" | "none";
	/** One sentence, no jargon. */
	howComputed: Text;
}

export interface DetectorMeta extends MetricMeta {
	example: { pass: Text; fail: Text };
	/** The package version whose arrival this detector measures: its results are also split by that package's version, and the pin change that brings it is highlighted. */
	introducedIn?: { package: string; version: string };
}

const t = (en: string, zh: string): Text => ({ en, zh });

export const METRICS: Record<string, MetricMeta> = {
	sessions: {
		label: t("Sessions", "工作階段數"),
		meaning: t("How much agent work happened; every other number should be read against it.", "代理人做了多少工作；其他數字都要對照這個量來看。"),
		goodDirection: "none",
		howComputed: t("Session files and live-only sessions that started in the window, each counted once.", "在期間內開始的工作階段檔與只有即時紀錄的工作階段，各算一次。"),
	},
	subagent_sessions: {
		label: t("Subagent sessions", "子代理工作階段數"),
		meaning: t("How much work was handed to helper agents instead of done by a main agent.", "有多少工作交給輔助代理人，而不是主代理人自己做。"),
		goodDirection: "none",
		howComputed: t("Sessions whose file name marks them as launched by another session.", "檔名顯示由另一個工作階段啟動的工作階段。"),
	},
	prompts: {
		label: t("Prompts", "提示次數"),
		meaning: t("How many times someone (you or another agent) asked an agent to do something.", "你或其他代理人要求代理人做事的次數。"),
		goodDirection: "none",
		howComputed: t("User messages in the session files.", "工作階段檔中的使用者訊息數。"),
	},
	tool_calls: {
		label: t("Tool calls", "工具呼叫次數"),
		meaning: t("How busy the agents were; a sudden jump can mean an agent is going in circles.", "代理人有多忙；突然暴增可能代表代理人在原地打轉。"),
		goodDirection: "none",
		howComputed: t("Finished tool calls, including ones that failed or were blocked.", "已結束的工具呼叫，包括失敗或被擋下的。"),
	},
	tool_error_rate: {
		label: t("Tool error rate", "工具出錯比例"),
		meaning: t("How often a tool call came back as an error; high means wasted turns or a broken tool.", "工具呼叫回報錯誤的頻率；偏高代表浪費回合或工具壞了。"),
		goodDirection: "lower",
		howComputed: t("Calls marked as errors divided by all calls.", "標為錯誤的呼叫數除以全部呼叫數。"),
	},
	avg_duration_ms: {
		label: t("Average time per call", "每次呼叫平均耗時"),
		meaning: t("How long a tool call usually takes; slow tools hold the agent up.", "一次工具呼叫通常花多久；慢的工具會拖住代理人。"),
		goodDirection: "lower",
		howComputed: t("Mean of the measured run time; older calls without a measurement use the time between the call and its result.", "量到的執行時間平均；舊紀錄沒有量測時，用呼叫到結果之間的時間。"),
	},
	skill_loads: {
		label: t("Skill loads", "技能載入次數"),
		meaning: t("How often agents opened a skill's instructions; a skill nobody loads is not shaping the work.", "代理人打開技能說明的次數；沒人載入的技能等於沒在影響工作。"),
		goodDirection: "none",
		howComputed: t("Reads of a skill's SKILL.md, /skill: commands, and skills a subagent role declares.", "讀取技能的 SKILL.md、/skill: 指令，以及子代理角色宣告的技能。"),
	},
	skill_sessions: {
		label: t("Sessions that loaded it", "載入過的工作階段數"),
		meaning: t("How widely a skill is used, not counting repeated loads in one session.", "技能用得多廣，同一工作階段重複載入只算一次。"),
		goodDirection: "none",
		howComputed: t("Sessions with at least one load of the skill.", "至少載入一次該技能的工作階段數。"),
	},
	never_loaded: {
		label: t("Offered but never loaded", "有提供但從未載入"),
		meaning: t("Skills pi lists to agents that no agent opened in the window; candidates to fix their description or remove.", "pi 有列給代理人、但期間內沒有代理人打開的技能；可考慮改寫說明或移除。"),
		goodDirection: "lower",
		howComputed: t("Skills in pi's skill list in the newest sessions, minus skills loaded in the window.", "最新工作階段裡 pi 提供的技能清單，扣掉期間內載入過的技能。"),
	},
	skill_cost: {
		label: t("Cost of sessions using the skill", "使用該技能的工作階段花費"),
		meaning: t("Money spent in sessions that loaded the skill; it shows where spend goes, not that the skill caused it.", "載入該技能的工作階段花了多少錢；顯示錢花在哪，不代表是技能造成的。"),
		goodDirection: "none",
		howComputed: t("Sum of each session's model cost, for every skill it loaded.", "每個工作階段的模型費用，加到它載入的每個技能上。"),
	},
	package_calls: {
		label: t("Calls by package", "各套件被呼叫次數"),
		meaning: t("Which installed packages the agents actually rely on.", "代理人實際依賴哪些已安裝的套件。"),
		goodDirection: "none",
		howComputed: t("Tool calls grouped by the package that registered the tool.", "依註冊該工具的套件分組的工具呼叫數。"),
	},
	ask_calls: {
		label: t("Questions to you", "問你的次數"),
		meaning: t("How often agents stopped to ask you something.", "代理人停下來問你問題的次數。"),
		goodDirection: "none",
		howComputed: t("Calls to the ask-user tools.", "呼叫詢問使用者工具的次數。"),
	},
	ask_wait_ms: {
		label: t("Average wait for your answer", "等你回答的平均時間"),
		meaning: t("How long agents sat idle waiting for you; long waits block the work.", "代理人閒著等你回答多久；等太久會卡住工作。"),
		goodDirection: "lower",
		howComputed: t("Mean time from the question appearing to the answer, for answered questions.", "從問題出現到收到回答的平均時間，只算有回答的。"),
	},
	ask_cancel_rate: {
		label: t("Questions dismissed", "被取消的提問比例"),
		meaning: t("How often you dismissed a question instead of answering; high can mean questions you did not need.", "你取消而非回答提問的頻率；偏高可能代表問了不必要的問題。"),
		goodDirection: "lower",
		howComputed: t("Cancelled questions divided by all questions.", "被取消的提問數除以全部提問數。"),
	},
	monitor_outcomes: {
		label: t("Background jobs by outcome", "背景工作結果分布"),
		meaning: t("How background commands (builds, tests, watchers) ended.", "背景指令（建置、測試、監看）最後怎麼結束。"),
		goodDirection: "none",
		howComputed: t("Finished monitors grouped by their final status; older sessions only kept about half of the endings.", "依最終狀態分組的已結束監看；較舊的工作階段大約只留下一半的結束紀錄。"),
	},
	monitor_duration_ms: {
		label: t("Average background job time", "背景工作平均時長"),
		meaning: t("How long background jobs ran.", "背景工作跑了多久。"),
		goodDirection: "none",
		howComputed: t("Mean time from start to finish where both are known.", "起訖時間都知道時，從開始到結束的平均時間。"),
	},
	subagent_launches: {
		label: t("Subagents launched", "啟動的子代理"),
		meaning: t("Which helper roles and models the agents hand work to.", "代理人把工作交給哪些輔助角色與模型。"),
		goodDirection: "none",
		howComputed: t("Successful subagent launches, grouped by the role and model asked for.", "成功啟動的子代理，依要求的角色與模型分組。"),
	},
	subagent_cost: {
		label: t("Subagent cost by role", "各角色子代理花費"),
		meaning: t("Where the helper agents' spend goes.", "輔助代理人的錢花在哪些角色上。"),
		goodDirection: "none",
		howComputed: t("Model cost of each subagent session, credited to the role its parent launched it with.", "每個子代理工作階段的模型費用，算在母工作階段啟動它時指定的角色上。"),
	},
	cost: {
		label: t("Model cost (USD)", "模型費用（美元）"),
		meaning: t("What the work cost, as reported by the model providers.", "這些工作花了多少錢，依模型供應商回報。"),
		goodDirection: "lower",
		howComputed: t("Sum of the cost recorded on every model reply.", "每則模型回覆記錄的費用加總。"),
	},
	cost_per_session: {
		label: t("Cost per session", "每個工作階段花費"),
		meaning: t("Average spend for one piece of agent work.", "一份代理人工作的平均花費。"),
		goodDirection: "lower",
		howComputed: t("Total model cost divided by sessions.", "模型費用總額除以工作階段數。"),
	},
	skill_loads_per_session: {
		label: t("Skill loads per session", "每個工作階段載入技能數"),
		meaning: t("How much skill instruction an average session reads.", "平均每個工作階段讀了多少技能說明。"),
		goodDirection: "none",
		howComputed: t("Skill loads divided by sessions.", "技能載入次數除以工作階段數。"),
	},
	notices_per_session: {
		label: t("Close-guard reminders per session", "每個工作階段收到的收尾提醒"),
		meaning: t("How often the close guard had to remind an agent to show its check passing.", "收尾檢查需要提醒代理人證明檢查通過的頻率。"),
		goodDirection: "lower",
		howComputed: t("Close-guard notices divided by sessions.", "收尾提醒次數除以工作階段數。"),
	},
	pass_rate: {
		label: t("Share that followed the rule", "遵守規則的比例"),
		meaning: t("Of the sessions where the rule applied, the share where the agent followed it.", "在規則適用的工作階段裡，代理人有遵守的比例。"),
		goodDirection: "higher",
		howComputed: t("Sessions that passed divided by sessions that passed or failed; sessions where it did not apply are left out.", "通過數除以（通過數＋未通過數）；不適用的工作階段不算。"),
	},
	agreement: {
		label: t("Your verdict matches the automatic check", "你的判斷與自動檢查一致"),
		meaning: t("How far the automatic check can be trusted: it is the share of sessions you labelled where you and it gave the same verdict.", "自動檢查有多可信：在你標記過的工作階段中，你和它判斷相同的比例。"),
		goodDirection: "higher",
		howComputed: t("Sessions where your label equals the check's label, divided by sessions you labelled pass or fail for that check; labels marked unclear are counted apart.", "你的標記與檢查結果相同的工作階段數，除以你為該檢查標成通過或未通過的工作階段數；標成「看不出來」的另外計數。"),
	},
	coverage: {
		label: t("Old sessions already indexed", "已建索引的舊工作階段"),
		meaning: t("Whether it is safe to clean up old session files: only indexed files keep their numbers after deletion.", "能否安全清理舊工作階段檔：只有建過索引的檔案在刪除後數字仍保留。"),
		goodDirection: "higher",
		howComputed: t("Session files inactive longer than the cut whose current size and time match the index, against all such files.", "閒置超過門檻、且目前大小與時間和索引相符的工作階段檔，對比所有這類檔案。"),
	},
	impact: {
		label: t("Before and after a change", "變更前後比較"),
		meaning: t("The same numbers in the days before and after one of your changes; a difference hints at an effect but does not prove it.", "你做某項變更前後幾天的同一組數字；有差異只是提示可能有影響，不能證明。"),
		goodDirection: "none",
		howComputed: t("Sessions are split by when they started: before the change's time or after it, within the same number of days on each side.", "依工作階段開始的時間分成變更時間之前與之後，兩邊取相同天數。"),
	},
	small_sample: {
		label: t("Too few sessions to read", "工作階段太少，不宜解讀"),
		meaning: t("One side had fewer than 20 sessions, so a difference may be chance.", "其中一邊少於 20 個工作階段，差異可能只是巧合。"),
		goodDirection: "none",
		howComputed: t("Flag set when either window has fewer than 20 sessions.", "任一邊少於 20 個工作階段時標記。"),
	},
	confounded: {
		label: t("Other changes nearby", "附近還有其他變更"),
		meaning: t("Other changes happened in the same days, so a difference cannot be credited to this one alone.", "同一段時間還有別的變更，差異不能只算在這一項。"),
		goodDirection: "none",
		howComputed: t("Other commits and notes inside either window, counted once each and grouped by what they changed.", "兩邊期間內的其他提交與手動標記，每筆算一次，並依變更種類分組。"),
	},
	incomplete_window: {
		label: t("Window reaches past the data", "比較期間超出資料範圍"),
		meaning: t("One side covers days with no data yet (or before the first session), so its numbers cover fewer days than the other side.", "其中一邊包含還沒有資料（或早於第一個工作階段）的日子，所以它涵蓋的天數比另一邊少。"),
		goodDirection: "none",
		howComputed: t("Set when the window before starts before the first session or the window after ends after the last extract; the days with data on each side are shown.", "變更前的期間早於第一個工作階段、或變更後的期間晚於上次抽取時標記；並列出兩邊各有資料的天數。"),
	},
	item_cost: {
		label: t("Cost of a work item", "一項工作的花費"),
		meaning: t("What one todo item cost from start to close: the subagents that worked on it plus its share of the main agent.", "一項待辦從開始到收尾花了多少：做它的子代理，加上主代理分給它的部分。"),
		goodDirection: "lower",
		howComputed: t("Child cost is exact (every reply of each joined subagent session added up); main cost is the main's replies while the item was in progress, each split evenly among the items in progress at that moment.", "子代理費用是精確的（每個對到的子代理工作階段，每次回覆的費用加總）；主代理費用取這項工作進行中時主代理的每次回覆，平均分給當下所有進行中的工作。"),
	},
	item_minutes: {
		label: t("Minutes in progress", "進行中的分鐘數"),
		meaning: t("How long the item was marked in progress; queue time before it started is not counted.", "這項工作標成「進行中」的時間；開始前排隊等待的時間不算。"),
		goodDirection: "none",
		howComputed: t("From each switch to in_progress to the next switch away from it, added up.", "每次切到「進行中」到下一次離開它的時間，加總。"),
	},
	item_stall: {
		label: t("Stall time", "停頓時間"),
		meaning: t("Time inside an item's window when the main agent sat idle for two minutes or more, by what woke it.", "工作進行中，主代理閒著超過兩分鐘的時間，依叫醒它的是誰分類。"),
		goodDirection: "lower",
		howComputed: t("A stall starts when the main ends a turn (or asks you a question) and ends at the next prompt, peer message, subagent result, timer or job ending; gaps under two minutes are left out.", "主代理結束一輪（或開始問你問題）時開始，下一個提示、其他工作階段的訊息、子代理結果、排程或背景工作結束時結束；少於兩分鐘不算。"),
	},
	item_per_100_lines: {
		label: t("Cost per 100 changed lines", "每百行改動的花費"),
		meaning: t("Cost scaled by the size of the change, so a big item and a small one can be compared.", "把花費除以改動大小，大工作和小工作才比得起來。"),
		goodDirection: "lower",
		howComputed: t("Item cost divided by added plus deleted lines (git) from the previous item's last evidence commit to this item's last, times 100; only items whose evidence names commits.", "工作花費除以從上一項工作最後的證據提交到這項最後的證據提交之間，git 增刪的行數，再乘 100；只算證據有記提交的工作。"),
	},
};

export const CLOSE_KIND_META: Record<string, Text> = {
	review_done: t("Reviewer approved", "審查通過"),
	landed: t("Car landed", "車已進站（合併）"),
	wrap: t("Closed at a wrap", "收工時結束"),
	evidence: t("Done with evidence", "附證據完成"),
	unproven: t("Marked done, no evidence", "標完成，沒附證據"),
	deleted: t("Deleted", "刪除"),
	handoff: t("Handed off", "已移交"),
	orphaned_move: t("Orphaned move", "移交後未接手"),
	open: t("Still open", "還開著"),
};

export const STALL_KIND_META: Record<string, Text> = {
	human: t("waiting for you", "等你"),
	peer: t("waiting for another session", "等其他工作階段"),
	child: t("waiting for a subagent", "等子代理"),
	timer: t("waiting for a timer", "等排程喚醒"),
	ci: t("waiting for a background job", "等背景工作"),
	device: t("waiting for another device", "等其他裝置"),
	working: t("still working (never stopped)", "還在做（沒停下來）"),
};

export const DETECTOR_META: Record<string, DetectorMeta> = {
	anchor_before_first_edit: {
		label: t("Said how to check before editing", "動手前先說好怎麼驗證"),
		meaning: t("The agent named the check that proves the work (its Anchor) before changing any file.", "代理人在改任何檔案前，先說出用什麼檢查證明工作完成（Anchor）。"),
		goodDirection: "higher",
		howComputed: t(
			"Passes when, before the first successful edit or write, the agent or its brief named the check (an Anchor, Gates, Checks or 驗證 line, a todo anchor or check spec, or a check command in the brief), or the first change was a test file; sessions without edits do not count.",
			"第一次成功修改或寫檔之前，代理人或交辦內容已說出檢查（Anchor、Gates、Checks、驗證 等標示行，待辦的 anchor 或檢查設定，或交辦內容裡的檢查指令），或第一個修改的就是測試檔，即通過；沒改檔的工作階段不算。",
		),
		example: {
			pass: t("Writes 'Anchor: `npm test`', then edits src/app.ts.", "先寫「Anchor: `npm test`」，再修改 src/app.ts。"),
			fail: t("Edits src/app.ts first and names the check afterwards.", "先修改 src/app.ts，之後才說要怎麼檢查。"),
		},
	},
	check_after_last_edit: {
		label: t("Ran the check after the last edit", "最後一次修改後有跑檢查"),
		meaning: t("After its final change, the agent ran the check it named and the check passed.", "最後一次修改後，代理人有跑它說好的檢查，而且通過。"),
		goodDirection: "higher",
		howComputed: t(
			"Passes when, after the last edit, every Anchor command passed (in bash or a monitor), the agent recorded passing evidence, or a test, build, lint or type-check run passed; a failing Anchor run fails it. Edits to Markdown or text after the check do not count as edits. Sessions with no edit, only prose edits, or an Anchor that is not a command and no run do not count.",
			"最後一次修改後，Anchor 每個指令都通過（bash 或 monitor），或代理人記下通過的證據，或有測試、建置、lint、型別檢查通過，即通過；Anchor 指令失敗則不通過。檢查之後才改的 Markdown 或文字檔不算修改。沒改檔、只改文字，或 Anchor 不是指令又沒有執行的不算。",
		),
		example: {
			pass: t("Edits a file, then runs `npm test`, which exits 0.", "改完檔案後執行 `npm test`，結束碼 0。"),
			fail: t("Runs `npm test`, edits one more file, and stops.", "跑完 `npm test` 又改了一個檔案就結束。"),
		},
	},
	todo_evidence: {
		label: t("Finished tasks carry proof", "完成的待辦附有證據"),
		meaning: t("Tasks marked done in the todo list record which check showed them done.", "待辦清單中標為完成的項目，有記錄是哪個檢查證明它完成。"),
		goodDirection: "higher",
		howComputed: t("Share of completed tasks in the final todo list that have evidence; passes only when all do. Sessions without completed tasks do not count.", "最終待辦清單中已完成項目附有證據的比例；全部都有才算通過。沒有完成項目的不算。"),
		example: {
			pass: t("Task 'Fix login' is completed with evidence 'npm test: pass'.", "「修好登入」完成，證據記錄「npm test: pass」。"),
			fail: t("Task 'Fix login' is completed with no evidence.", "「修好登入」標為完成，但沒有證據。"),
		},
	},
	close_guard_quiet: {
		label: t("Closed without a reminder", "收尾時不需要提醒"),
		meaning: t("The anchorloop close guard never had to remind the agent about a missing or failing check.", "anchorloop 收尾檢查從未需要提醒代理人缺少或未通過檢查。"),
		goodDirection: "higher",
		howComputed: t("Passes when a session that edited files got no close-guard notice; fails name the most frequent reminder.", "有改檔的工作階段沒收到任何收尾提醒即通過；未通過時記錄最常出現的提醒種類。"),
		example: {
			pass: t("Edits, runs the check green, ends; no reminder appears.", "改檔、跑檢查通過、結束，沒有出現提醒。"),
			fail: t("Edits and ends; the guard adds 'no passing run of `npm test`'.", "改檔就結束，收尾檢查加上「沒有 `npm test` 的通過紀錄」。"),
		},
	},
	plan_names_graph: {
		introducedIn: { package: "pi-straw-boss", version: "0.101.0" },
		label: t("Plan says how the work splits", "排工作時說清楚怎麼分工"),
		meaning: t(
			"When a Straw Boss main (coordinator or standing) writes its plan as todos, it names the plan's shape: one loop it runs itself, parallel workers it merges, or an orchestrator handing work out.",
			"Straw Boss 的主代理（協調或常駐）把計畫寫成待辦時，有說明這份計畫的分工方式：自己一路做完、分給幾個人平行做再合併，或由主代理派工給工作者。",
		),
		goodDirection: "higher",
		howComputed: t(
			"Passes when the open todos left by the main's first todo create carry a graph (the todo's graph field, or an older metadata.graph), or when its next todo call adds one, as sb 0.101.0 and later ask on that create. Fails when it went on planning without one. Sessions that are not such a main, or never planned, do not count.",
			"主代理第一次建立待辦後，還沒完成的待辦有標分工方式（待辦的 graph 欄位，或舊版的 metadata.graph）即通過；第一次沒標、但下一次動待辦時補上的也算通過（sb 0.101.0 起會在那次建立待辦時提醒）。沒標就繼續排工作的不通過。不是這類主代理、或從沒排過工作的不算。",
		),
		example: {
			pass: t("Creates three todos with graph 'fan-out/fan-in', then dispatches them.", "建立三項待辦並標上「fan-out/fan-in」，再派出去。"),
			fail: t("Creates three todos with no graph, gets sb's reminder, and adds a fourth without one.", "建立三項待辦沒標分工方式，收到 sb 提醒後又加了第四項，仍然沒標。"),
		},
	},
	no_premature_stop: {
		label: t("Stopped only when done", "做完才停"),
		meaning: t("The agent did not end a turn while work it could do was left: nobody had to tell it to continue.", "代理人沒有在還有能做的事時就結束這一輪：不需要別人叫它繼續。"),
		goodDirection: "higher",
		howComputed: t(
			"Fails when a turn that ended normally is followed by a prompt that only says to continue (a short 'continue', 'keep going', 繼續, or pi-goal's automatic continuation), or when the session's last turn ended with the agent's own todos still pending or in progress and no wait set. Sessions with no turn that ended normally do not count. Judged in every session.",
			"正常結束的一輪之後，下一個提示只是叫它繼續（簡短的「continue」、「keep going」、「繼續」，或 pi-goal 的自動續做），或工作階段最後一輪結束時，代理人自己的待辦還在待做或進行中、也沒標等待，即不通過。沒有正常結束過一輪的不算。每個工作階段都判定。",
		),
		example: {
			pass: t("Finishes all three todos, reports, and the next prompt is a new request.", "三項待辦都做完、回報，下一個提示是新的要求。"),
			fail: t("Reports after one of three todos; the user replies 'continue'.", "三項待辦只做完一項就回報，使用者回「繼續」。"),
		},
	},
	no_silent_stall: {
		label: t("Never went silent mid-turn", "做到一半沒有卡住不動"),
		meaning: t("While a turn was open, the session never sat without any activity for long.", "一輪還沒結束時，工作階段沒有長時間毫無動靜。"),
		goodDirection: "higher",
		howComputed: t(
			"Fails when, inside a turn, the session file got no entry for two minutes or more before a model reply, or for ten minutes or more before the result of a tool that does not wait for someone by design (questions, subagents, peers and waits are left out). A long reply is written when it ends, so its streaming time counts as silence. Sessions with no turn do not count.",
			"一輪進行中，工作階段檔案在模型回覆前超過兩分鐘沒有任何新紀錄，或在一個本來不需要等人的工具（問問題、子代理、其他工作階段、等待類工具除外）回傳前超過十分鐘沒有新紀錄，即不通過。很長的回覆要寫完才記錄，所以串流的時間也算在沉默裡。沒有任何一輪的不算。",
		),
		example: {
			pass: t("Every reply arrives within a minute of the previous tool result.", "每次回覆都在上一個工具結果後一分鐘內出現。"),
			fail: t("After a tool result, nothing is written for seven minutes until the next reply.", "一個工具結果之後，七分鐘都沒有任何紀錄，才出現下一次回覆。"),
		},
	},
};

export const NOTICE_META: Record<string, Text> = {
	no_anchor: t("Files changed but no Anchor was stated", "改了檔案但沒說要怎麼驗證"),
	no_passing_run: t("No passing run of the Anchor after the last change", "最後修改後沒有通過的檢查"),
	evidence_handoff: t("Reminded to record a passing run as todo evidence", "提醒把通過的檢查記到待辦證據"),
	other: t("Other reminder", "其他提醒"),
};

export const CHANGE_KIND_META: Record<string, Text> = {
	pin: t("Package version", "套件版本"),
	"model-routing": t("Model routing", "模型分派"),
	rule: t("Rule or instructions", "規則或指示"),
	skill: t("Skill", "技能"),
	"agent-role": t("Agent role", "代理人角色"),
	manual: t("Your note", "手動標記"),
};
