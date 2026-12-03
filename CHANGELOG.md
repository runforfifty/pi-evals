# Changelog

## Unreleased

- Premature stop and stall analytics. Two detectors, `no_premature_stop` (the next prompt only said continue, or pi-goal continued, or the last stop left own todos open) and `no_silent_stall` (no session entry for two minutes before a reply, or ten inside a tool that does not wait by design), judged in every session. Per-session facts (main model, stops, stalls, stall time, turn time, loops, restarts) reach the summary, session rows and the report model's `stops`, and `evals_query` view `stops` prints premature stop, silent stall, stalls per hour, stall duration, stall time share, loop and restart rates by session kind and model. Extractor 8: the next extract reads every session again.

## 0.13.1

- A todo moved to another session with pi-todo-ledger `move` counts as a handoff, not a delete. Source and destination join by `uid`, legacy rows by `origin.session` and `origin.id`; a task completed after the move counts for the receiver. A move no session received is reported as `orphaned_move`. Neither counts as a deletion at the source.

## 0.13.0

- Dispatch suites run in the trial container. The runner image (`-r2`; rebuild with `pi-evals exp image build`) carries Herdr 0.9.5, pinned by checksum, a dispatch entry, and `exp-dispatch.ts`. Each trial's container starts a headless Herdr; the main runs in its workspace and children are its panes, so they share the trial's `--network none` namespace, mounts and env. A run opens only after a self-check container shows Herdr answering, a child pane with the trial uid and env, loopback only and no egress, and a matching `exp-dispatch.ts`; otherwise it is refused with the failed step. `--unsafe-host` stays macOS-only. Design: `docs/specs/2026-11-30-dispatch-in-container.md`.
- A dispatch trial's container gets `3 × (1 + maxConcurrent)` GiB, and its model token `400 × (1 + maxLaunches)` requests. `run.json` records `isolation.dispatch` (isolation rev 8), and the dispatch record's `leftover` counts processes left in the container.
- A dispatch trial is invalid when a child session on disk belongs to no launch the main reported (`dispatch_anomaly`), or a reported child's session is missing or ambiguous (`child_evidence`); `grade.json` records `dispatch.childSessions`. `maxConcurrent`, `maxLaunches` and depth limit the dispatch tool, in both modes; the container's process and memory limits and the per-request model cap are the hard backstops.
- The model proxy counts each WebSocket message as a request (it counted the connection), and never negotiates WebSocket compression.
- A dispatch trial's `leftover` and `aliveAfter` are `null` when not measured, never 0. `dispatch.teardown` says whether the entry cleaned up (`entry`) or the container was force-removed (`forced`, with `forcedBy` `deadline`, `exit-grace` or `abort`; still graded); a main that ended on its own without a teardown report makes the trial invalid (`dispatch_unmeasured`).
- Runs pin the runner image by its ID after resolving the tag once.
- `exp check` on a dispatch suite checks Herdr in the runner image (the `pi-evals.herdr-version` label, `--runner-image`), not on the host; a host `herdr` is required only with `exp check --unsafe-host`.

## 0.12.1

- Fix trials on rootless Docker: the runner can write its work tree and session, and the diff container can write `diff.patch`.
  The runner and diff containers use container root only if a bind-mount write confirms it maps to the non-root host user.
  Each run pins its Docker endpoint, records the daemon ID and security options, and rechecks them before launching either container as `0:0`.

- Fix missing grading artifacts on rootless Docker when the check and patch are mounted read-only. User-namespaced graders now write to a watched private mount, which is imported only after confirmed removal. Other daemons keep the existing tar import and report `docker cp` errors in `check.log`.

- Stop user-namespaced grading if staging usage cannot be measured. Check daemon identity after container creation and again when accepting removal, before reclaiming or importing files.

## 0.12.0

Trial isolation: experiment trials run in containers by default. Build the runner image once per pi version with `pi-evals exp image build`.

Known limits:

- No hard per-trial disk quota. The trial's writable mounts, Docker's storage and the host's free space are polled, and stopping on them is best effort. A trial can write a burst between two polls, and the stop is not guaranteed to land before the disk fills. In the worst case an eval fills the disk and the run stops.
- Credentials are not leaked: a trial only ever holds a dummy token. A disk that fills during an OAuth refresh can still break the login, because pi rewrites `auth.json`; log in again.
- `--unsafe-host`, the old host runner, works on macOS only. Dispatch suites, image-less tasks and screenshot tasks still need it.

Changes:

- Experiment trials run sandboxed by default. Each pi run gets a runner container (`pi-evals exp image build`) with no network, host home or `docker.sock`, and an env pi-evals writes. The trial's `auth.json` is a dummy. A host model proxy accepts only the codex responses path (SSE and WebSocket) with the trial's token, and swaps in the real credential from pi's ModelRuntime. An image task's `./run-in-image` goes through an exec broker that runs a fixed, network-less `docker run` of the task's `exec.image` on the argv. On macOS a relay container exposes the two loopback ports as sockets. `run.json` records `isolation`.
- Host git in a trial's work tree runs with the fixture's `.git/config` and hooks restored, and with fsmonitor and hooks off. A check's env gets the same settings. The host env passed to checks and the Docker CLI is now an allow-list.
- Sandboxed grading runs no trial code on the host. The patch is made in a network-less runner container once Docker confirms the runner gone (a runner it cannot confirm makes the trial invalid, ungraded). The check is the task's `exec.check`, run in a fresh `--network none` container of the task image with only `check/` and the patch. `exp check` gates such tasks the same way. Sandboxed runs refuse tasks without `exec.check` and screenshot tasks.
- The exec broker bounds request sizes, times out unfinished handshakes, caps output per call, respects backpressure, and closes a revoked token's connections. The model proxy refuses `Expect` before checking the token, drops headers its `Connection` header names, and logs refusals without the URL.
- One absolute deadline per trial covers the runner and its exec containers: at the deadline both tokens are revoked, every container is stopped by its id and confirmed gone, and an unconfirmed one makes the trial invalid. Grading and container cleanup are asynchronous. Exec labels are unique per registration, and cleanup goes by the registered container ids.
- Disk caps on check.log, the patch, events and stderr, a streamed and checked artifact import, capped proxy and exec logs, and a 4 GiB budget per run.
- Exec, grader and diff containers drop all capabilities and set `no-new-privileges` and a pids limit. Stale sandbox resources are owned by pid and start time; the sweep checks each removal and reports leftovers. The WebSocket path refuses `Expect` and passes back only WebSocket headers.
- A deadline cleanup that Docker did not confirm reaches the trial: the broker keeps the result until the trial collects it, and the work tree is read only when the runner and every exec container are confirmed gone.
- A per-trial disk watcher covers the writable mounts (2 GiB growth, inside the run budget, and a 5 GiB free-disk floor) and stops the trial at once when they are over. Session export has file-count and size caps. Docker keeps no logs of trial-controlled containers. Writable layers get a storage-opt size where the driver takes one and are polled elsewhere. An artifact import counts only with `docker cp` exit 0 and a complete tar, and a refused one leaves nothing behind. A failed volume query counts as a leftover.
- The disk watcher measures once more after the containers stop, and a trial it stopped keeps only the sizes of its agent and session dirs. Docker's storage free space is watched with a 5 GiB floor; an unreadable answer stops the run. The storage-opt probe needs the quota error itself and a clean control write. No session is parsed after a sandbox error, and an unreadable session makes only its trial invalid. The grader's layer poller ends with the check: an inspect in flight is killed and its answer dropped. The README names the missing hard per-trial quota as a known limit.
- Low or unreadable Docker storage is the run's stop signal, a best-effort one. It reaches the running agent, exec broker, diff and check, each stage checks it before it starts, and `run.json` records the reason. Session discovery, parsing and grading share one error boundary per trial, so a locked session dir (`chmod 000`) or a session with wrong field types makes only that trial invalid. The host gives itself back access to a trial's mounts once the runner is gone. With the runner not confirmed stopped, its mounts are neither measured nor deleted.
- The run's stop also reaches the grader's `docker create` and artifact import, and a trial is checked once more before its result is published. An over-cap trial's raw dirs are deleted only after the host gets its access back, and a delete that fails is recorded as that trial's cleanup error. A trial whose runner is not confirmed stopped keeps its agent dir untouched, `auth.json` included.
- `--unsafe-host` keeps the old host runner, for macOS only. Dispatch suites and image-less tasks need it until they are sandboxed.

## 0.11.1

- The experiment isolation tests now remove their temporary fixtures. Asking the test double for its version no longer leaves `marker.txt` in the checkout.

## 0.11.0

- Change alerts. After a setup change (a pin, a rules, skill, role or model-routing commit, or a mark), pi-evals compares each process check's pass rate in the sessions before and after it (`impactWindowDays` a side, as the changes view splits them). A check counts as dropped when both sides hold at least `alertMinSessions` (default 20) sessions it applies to, the after rate is 10+ percentage points lower, and a one-sided pooled two-proportion z-test gives z >= 3. Changes in one commit are one change point; nearby points for the same check fold into the strongest, so one drop warns once.
- A main session's start shows one line for the newest pending drop, in English or zh-TW (`locale` setting, else `LC_ALL`/`LC_MESSAGES`/`LANG`), and records it in `alerts.jsonl` so it is not shown again. Subagent sessions, stale data (last extract over 24 hours old), and `changeAlerts: false` show nothing. It reads the extracted index after the start returns; no model call, no extract.
- `/evals alerts` and `pi-evals alerts [--json]` list the rule, pending and shown alerts, and drops still short of sessions after the change.

## 0.10.1

- A built fixture turns off git's background gc and maintenance (`gc.auto=0`, `maintenance.auto=false`). A first `exp check` on a large repo could fail copying the fixture while an auto gc pruned loose objects under `.git/objects`.

## 0.10.0

- Per-trial artifacts: the check gets `EXP_ARTIFACT_DIR` (the trial's `artifacts/`). A task with `"screenshot": {"script", "timeout_s"}` runs that script from `check/` after the check; `artifacts/shot.png` and `screenshot: {ok, sha256, ms, exit}` are recorded in `grade.json`. The screenshot never changes the outcome.
- `exp check` gates screenshot tasks: the base and reference are shot twice each, the reference must be stable (same sha256, or ≤ 0.1% of pixels by the task's `compare.sh`) and differ from the base (≥ 0.5% of pixels, or by sha256). The shots are kept under `fixtures/gate-shots/<task>/`. `--ref-runs N` sets how many reference check runs the gate makes (default 3).
- `exp label <run> --ui` writes a blind review page of every trial's screenshot next to the issue, the base and the reference, under random file names in a seeded order; `--ui --answer` stores the picks as `ui_outcome` labels. `exp show` reports screenshots produced and the share judged right per arm, B − A with its CI, and agreement with the verifier.

## 0.9.0

- `pi-evals exp` can test a main agent that dispatches work. A suite with a `dispatch` block in `suite.json` (a vendored pi-herdr-agents checkout, `maxConcurrent`, `maxLaunches`) runs each trial's main as `pi --mode rpc`, with pi-herdr-agents' `subagent` and the suite's model as its only model. The runner waits while children are out, then sends the follow-up once. Children run in a Herdr server private to the run, one workspace per trial, and load the same arm as the main from the trial's agent dir (`settings.json`, `APPEND_SYSTEM.md`, `herdr-agents/config.json`). Suites without `dispatch` run as before.
- A small extension loaded into every session of a dispatch trial enforces the child limits (no worktrees, no persistent children, no cwd outside the work dir) and records which skills and system prompt each session loaded. A child whose arm differs from its main's makes the trial invalid (`arm_mismatch`). A leak or quota refusal in a child's transcript counts as one in the main's.
- Dispatch trials record `children`, `childEfficiency`, `totalEfficiency` and `dispatch` (launches, results, blocked launches, most children at once, time waited, processes left over). `exp show` reports cost and agent-minutes including children, and children per trial. When a trial ends or times out, its workspace is closed and its leftover processes are killed.
- The trial's own session is now read from the top of its session dir, so child artifacts below it are never taken for it.

## 0.8.1

- `exp check` lets a reference check run as long as the task's `check_timeout_s` (default limit stays 180 s), so tasks with slow verifiers, such as SWE-Bench Pro's Go and JS suites in Docker, can pass the gate.

## 0.8.0

- New CLI command `pi-evals exp` runs controlled, paired experiments: the same tasks under two arms (for example without and with anchorloop) with the same model, so a difference can be put down to the arm. `exp check` confirms a task's base fails its check and its reference passes it 3 of 3; `exp run` runs k trials per task and arm, each with one identical follow-up turn; `exp grade` regrades stored trials after a grader fix; `exp show` gives pass@1, pass^k, process rates, cost and minutes per trial, and B − A with a paired cluster-bootstrap 95% CI over tasks.
- `exp run --tasks` reruns chosen tasks inside an existing run; the replaced trials are kept, marked superseded.
- `exp label` writes a blind form page of the trials where the arms disagree; `--answer` stores your verdicts in `labels.jsonl` with `source: "experiment"`, and `exp show` compares them with the graders. The monitoring report leaves these labels out.
- Answers are graded on every turn's reply, and leaks are read only from paths the trial touched.

## 0.7.0

- The analysis scripts from labelling and error analysis ship in `scripts/`: `freshness` (is the index current; exits 1 when summaries come from mixed extractor versions), `disagree <rule>` (where the code and your labels disagree, session by session, and which way), `by-version <detector>` (pass rate per package version), `sample <n>` (a stratified, seeded sample of unlabelled sessions to label), `label-import <answers>` (a submitted label form into `labels.jsonl`), and `session-shape <id>` (the ordered events the detectors see, without message text). Output over 2,000 bytes goes to a file under `runs/` in the state dir.
- `/evals run` lists the scripts with what each is for; `/evals run <script> [args]` runs one and shows its output, with script names completed.
- The analyzing-evals skill names these scripts at the steps that use them: freshness first, disagree and session-shape when a number looks wrong, sample and label-import for hand labels.

## 0.6.1

- An extract stopped part-way after an extractor upgrade no longer passes off old results as current. Each session file's summary now records the extractor version that wrote it, and any other version is read again. Before, the first 0.6.0 extract was killed by a timeout and saved the new version mark while most summaries were still old, so the next run skipped them: check agreement read 11/20 instead of 23/24 until a full rebuild. Every session is read once more (extractor version 6).
- New check 「排工作時說清楚怎麼分工」 (`plan_names_graph`): whether a Straw Boss coordinator or standing main names its plan's graph (`single-loop`, `fan-out/fan-in`, `orchestrator-worker`; the todo's `graph` field or an older `metadata.graph`) when it first creates open todos. It also passes when the next todo call adds the graph after sb's planning reminder (sb 0.101.0 and later). It fails when the main keeps planning without one. Unlike the anchorloop checks, it is judged in sessions of any age, since sb mains live for weeks.
- The process view and report also split this check by pi-straw-boss version at session start, before and from 0.101.0. The change strip always highlights the sb pin that brings 0.101.0, including one that skips it (0.100.2 → 0.102.0, captioned 「含 0.101.0」).
- The analyzing-evals skill gains 「When a number looks wrong」: check freshness first, validate a detector against your labels, group misses by cause, keep a guard set, and treat hand labels as the reference.

## 0.6.0

- New command `/ask-ai <question>` has the agent answer you now instead of taking the question as a reproach and starting new work. The question goes in with a short instruction: answer first, in your language, change nothing, start no work, and end with at most one line of suggested next step. While that run lasts (until it ends or you send another message), `write`, `edit`, `subagent`, `boss_pair`, `MonitorCreate`, `LoopCreate`, `call_tower`, `todo` (except `list`/`get`) and `intercom` (`send`/`ask`/`handover`) are refused with a one-line reason; `bash`, `read` and other tools still run.
- Each ask is recorded in `asks.jsonl` (session, time, project, todo item; never the question or the answer). The report's 「你的標記」 section and the `labels` query view say how many times you asked and how many you followed with a label in the same session within 30 minutes.

## 0.5.2

- A later human label on the same session, rule and item replaces the earlier one in the report and agreement; `labels.jsonl` keeps both. New `source: "recheck"` for your second look at a label given after the fact (counted as 事後標). Each 「其他」 label stays its own event, and agent corrections are never replaced.

## 0.5.1

- The two anchor checks read the forms agents actually use, checked against 30 sessions you labelled by hand. An anchor counts when the agent or its brief names the check before the first edit: an `Anchor:` line, a `Gates:`, `Checks:`, `Verify:`, `Done when` or `驗證：` line, a todo anchor or sb check spec, or a check command named in the brief. It also counts when the first change is a test file (red first). A brief's anchor is no longer failed as `anchor_only_in_brief`.
- 「最後一次修改後有跑檢查」 passes on any of these: anchor commands run in a monitor (judged by exit code), passing todo evidence recorded after the last change, or a test, build, lint or type-check run after it. A failing anchor run still fails. Markdown or text written after the check (a report, a changelog) does not undo the check. A session that edits and runs no check now fails (`no_check_after_change`) instead of being left out. A session that edits only prose is `prose_only`.
- Agreement with your labels: anchor 15/30 → 24/30, check 4/17 → 23/24. Five held-out sessions that edited and ran no check stay failed on both rules.
- Re-extracts every session once (extractor version 5).

## 0.5.0

- `/evals label` labels the current session while the work is in front of you: pick a rule (or 「其他」), then 照做, 沒照做 or 看不出來, then an optional note. `/evals label <rule> pass|fail|unclear [note]` does it in one line, and `/evals label undo` withdraws the session's last one. `/evals label <your words>` hands your words to the agent, which turns them into labels and says what it recorded; the verdict and the note stay yours. Each label keeps the todo item in progress.
- A new tool, `evals_label`, lets an agent log a correction when you correct how it worked, by rule and failure type (`no_check_stated`, `no_check_run`, `skipped_rule`, `wrong_order`, `unverified_claim`, `ignored_instruction`, `other`). It accepts names only and adds about 690 bytes of tool text. It can write your label on your behalf only during a turn that `/evals label <your words>` started.
- The report's labels section counts labels given after the fact (事後標) and in the moment (當下標) apart, with code agreement for each; agent corrections never count toward agreement. A new 「被糾正」 section counts corrections by rule, failure type, skill loaded and anchorloop version, and says when there are too few to read. A concept card, 「當下標記 vs 事後標記」, explains the difference with this report's numbers.
- `evals_query` has a `labels` view, and `findings` adds a line when three or more corrections share a rule and failure type.
- Labels show up at the next report or query, with no extract needed.

## 0.4.1

- Work comparisons in `items`, `findings`, and the HTML report now give separate costs per item and per 100 changed lines, with the number of items behind each comparison. When the measures disagree, the report explains why neither group is necessarily cheaper overall.

## 0.4.0

- The report has a 「工作」 section: every todo item with its cost (subagents exact, main agent split evenly among items in progress at the same time), minutes in progress, how it closed (reviewer approval, a landed car, a wrap, evidence) and where it stalled, by what woke the main agent. A comparison of like with like says whether one model, role or anchorloop version costs less per item and per 100 changed lines, or that there are too few items to tell. Open items show where they stopped, on whom they wait, and for how long. Two concept cards explain cost attribution and fair comparison with this report's numbers.
- Back-fill rebuilds work items from `todo/v1` snapshots, never merging tasks across a `clear` or a `/tree` branch, and writes `pi.workitem` and `pi.stall` records. It reads todo `uid`, `origin` and evidence `ref`, the review thread's `item` and `closed`, and the sb ledger when they exist, and joins by names otherwise.
- A work item's title (its todo subject, at most 80 characters) is the only source text pi-evals stores.
- `evals_query` has an `items` view, and `findings` adds a line when a like-with-like difference or a long wait stands out.
- A label of `unclear` is left out of the agreement rate and counted on its own (「看不出來」).
- Re-extracts every session once (extractor version 4).

## 0.3.0

- Open the report on the last 30 days and switch to 14 days, 90 days or all time without scripts. For other dates use `--since` or `--days`.
- Ask `/evals findings` or use the `findings` tool view for the headline, its limits, and which numbers to read next. Tool views now default to 30 days.
- The `analyzing-evals` skill includes three small queries for the details of a change, daily sessions using one skill, and a package’s daily errors.

## 0.2.0

- The report opens on two architecture changes, with a workload chart and a comparison you can open for every entry in the timeline. Each comparison shows what was counted and what limits the conclusion.
- Five short explanations and two self-check questions introduce the numbers in the report; see [the worked example](docs/learn.zh-TW.md).
- `/evals extract` uses two workers by default to leave memory for pi. Pass `--workers N` to override; the standalone CLI retains its CPU-based default.
- Use npm’s canonical bin path so the packed CLI installs as `pi-evals` without a publish correction.

## 0.1.0

First release.

- One record shape with OpenTelemetry GenAI names (`execute_tool`, `invoke_agent`, `gen_ai.skill.name`, `gen_ai.evaluation.result`) plus `pi.*`, `anchorloop.*` and `eval.*`; strings must look like names or are stored as `redacted` ([docs/schema.md](docs/schema.md)).
- Back-fill of past sessions (`/evals extract`, `pi-evals extract`): streaming, worker threads, incremental by size and modification time, extra roots, subagents linked to their parents.
- Live observer: tool owners and versions, every finished tool call, skill loads, monitor lifecycles, ask-user answer source.
- Four anchorloop process checks per session from 2026-11-23 on.
- Change timeline from setup repositories' git history, live version changes and `/evals mark`, with before-and-after numbers per change.
- Index coverage of old session files, the gate for a later cleanup.
- ReportModel (`model.json`) with plain-language metadata in English and Traditional Chinese, and a plain static HTML report.
- `evals_query` tool: bounded summaries for agents.
