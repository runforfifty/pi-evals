# pi-evals

Records of how [pi](https://github.com/earendil-works/pi) agents use skills, packages, ask-user, monitors and subagents, and whether their work follows the anchorloop process rules.
It reads past session files once, keeps a small observer running for what those files do not hold, and builds a static HTML report.
Agents can read the same numbers through one tool, `evals_query`, and log a correction you gave them with another, `evals_label`.

## What it records

- **Skills**: loads per day and per project, how each was loaded (a read of its `SKILL.md`, a `/skill:` command, a subagent role's declared skills, a shell `cat` of the file), and the skills pi offers that no agent loaded.
- **Packages**: tool calls, errors and run time grouped by the package that registered each tool.
- **Ask-user**: questions asked, how long you took to answer, how many you dismissed, and whether the answer came from the terminal or a remote channel.
- **Monitors**: background jobs by outcome and duration.
- **Subagents**: launches by role and model, and their cost by role.
- **Process**: four checks of the anchorloop rules per session, and one of the Straw Boss planning rule (a coordinator or standing main names its plan's graph), for sessions started after anchorloop 3.0.0 was pinned (2026-11-23T10:51:07Z); see [docs/design.md](docs/design.md#process-detectors).
- **Stops and stalls**: by session kind (main or subagent) and main model, how often the agent stopped before its work was done (premature stop: the next prompt only said continue, or the last stop left its own todos open), went silent inside a turn (two minutes before a reply, ten inside a tool that does not wait for someone), repeated one tool call three times in a row, or was interrupted and prompted again; with stalls per hour, their mean and longest duration, and their share of turn time. Read it with `evals_query` view `stops` to compare models for subagents; see [docs/design.md](docs/design.md#stops-and-stalls-0140).
- **Cost**: model cost and tokens, and the cost of the sessions that loaded each skill.
- **Work items**: each todo task from the moment it is switched to in progress until it is done or deleted: what it cost (subagents exactly, the main agent as an even share), where it closed (reviewer approval, a landed car, a wrap, evidence), where it stalled and on whom, and whether one way of working is cheaper than another of the same kind.
- **Your labels and corrections**: your verdict on a process rule, given in the moment with `/evals label` or after the fact, and the corrections an agent logs when you correct how it worked.
- **Your changes**: package pins, model routing, rules, skills and agent roles from the git history of your setup repositories, version changes seen live, and notes you add with `/evals mark`, each with the same numbers in the days before and after.

## Privacy

Records hold derived facts only: names (tools, skills, packages, models, roles, project keys), counts, durations, exit codes, outcomes, and token and cost numbers.
They never hold transcript text, tool arguments, file contents, commands, questions, or answers.
Every string written to a record must look like a name (no spaces, no line breaks, at most 160 characters), or it is stored as `redacted`.
There are two exceptions: a work item's title (its todo subject, cut to one line of at most 80 characters), and the note you add to your own label with `/evals label` (one line, at most 500 characters, never shown in the report or a query result).
An agent's correction holds names only: the tool refuses any other text.
A test plants a secret in every text field of a session and checks that it reaches no output file and no query result outside a title field.

Everything stays on your machine, under `$XDG_STATE_HOME/pi-evals` (default `~/.local/state/pi-evals`).
Session files are only read, never written.

## Install

```sh
pi install npm:pi-evals
```

Then run `/reload` or restart pi.
The observer loads in every session, subagents included.

## Commands

| Command | What it does |
| --- | --- |
| `/evals` or `/evals status` | Record counts, the last extract, index coverage of old sessions, and the report path. |
| `/evals extract [--workers N]` | Back-fills changed sessions in a background process, with two workers by default to leave memory for pi. Progress shows in the footer. |
| `/evals findings [--since YYYY-MM-DD] [--project <key>]` | Shows the report’s headline, what limits it, and where to look next. |
| `/evals alerts` | Lists the change alerts: the drop rule, alerts pending and already shown, and drops still short of sessions after the change ([Change alerts](#change-alerts)). |
| `/evals report [--since YYYY-MM-DD \| --days N] [--project <key>]` | Builds the linked date ranges, or one custom report when a start date or day count is given. |
| `/evals mark <note>` | Adds a note to the change timeline, e.g. `/evals mark workers moved to gpt-6.2-astra`. |
| `/evals label` | Labels the current session while the work is in front of you: pick a rule (or 「其他」), then 照做, 沒照做 or 看不出來, then an optional note in your own words. |
| `/evals label <rule> pass\|fail\|unclear [note]` | The same in one line; `<rule>` is a check name (`anchor_before_first_edit`, `check_after_last_edit`, `todo_evidence`, `close_guard_quiet`, `plan_names_graph`, `no_premature_stop`, `no_silent_stall`) or `other`. |
| `/evals label <your words>` | Anything else, e.g. `/evals label 剛剛沒先跑測試就說完成`: the agent turns your words into labels with `evals_label` and says in one line what it recorded. The verdict is yours and your words are kept as the note. |
| `/evals label undo` | Withdraws the current session's last label given in the moment. |
| `/evals run` | Lists the shipped analysis scripts, each with what it is for. |
| `/evals run <script> [args]` | Runs one and shows its output; output over 2,000 bytes goes to a file under `runs/` in the state dir and the reply names it. |

A label records the session, the time, and the key of the todo item in progress, if any (its `uid`, else `<session>#<id>`, as work items are keyed).
It reaches the report and `evals_query` at their next read, without an extract.

### Analysis scripts

Shipped in `scripts/`; run them with `/evals run`, or with `node <package>/scripts/<name>.mjs` (agents do, through the analyzing-evals skill). They read the index, checkpoint, labels and change timeline, never a transcript into their output; `session-shape` reads one session file to classify its events and prints no message text.

| Script | What it answers |
| --- | --- |
| `freshness` | Is the index current: last extract, summaries per extractor version, a run stopped part-way. Exits 1 when versions are mixed. |
| `disagree <rule> [--range DAYS]` | Each labelled session where the code and your verdict in effect disagree, with the code's reason and where the label came from, and which way they lean. |
| `by-version <detector> [--pkg PACKAGE]` | Pass rate and n per package version at session start (anchorloop by default; pi-straw-boss for `plan_names_graph`). |
| `sample <n> [--since ISO] [--seed N]` | A seeded sample of judged sessions you have not labelled, spread over project, kind, model and size, written to `labels/sample-<date>.json` (ids and metadata only). |
| `label-import <answer-file> [--sample FILE]` | Your submitted label form (`- <n>_<rule>: pass`, `- <n>_type: …`, `- <n>_note: …`) as after-the-fact labels in `labels.jsonl`. |
| `session-shape <session id>` | The events the detectors see, in order: tools, edit paths, check runs by exit code, todo statuses and evidence, close-guard reminders, the sb role; then each detector's verdict. |
| `change-impact`, `skill-days`, `package-errors` | A change's numbers before and after; a skill's sessions per day; a package's errors per day. |

### `/ask-ai`: get an answer before the agent acts

| Command | What it does |
| --- | --- |
| `/ask-ai <your question>` | Has the agent answer your question now, e.g. `/ask-ai 你剛剛有照並行設計流程嗎？`. With no question it shows the usage. |

Sometimes an agent hears a question as a reproach and starts re-planning, so the moment to label how it worked passes.
`/ask-ai` sends your question with a short instruction: answer first, in your language; read only what the answer needs; change nothing, start no work and dispatch nothing; if the question is about how it worked, say what happened and whether that followed the rule; end with at most one line of suggested next step, and wait.
If the agent is working, the question goes in after its current tool calls.

Until that run ends, or you send another message, these tools are refused with a one-line reason telling the agent to answer first: `write`, `edit`, `subagent`, `boss_pair`, `MonitorCreate`, `LoopCreate`, `call_tower`, `todo` (except `list` and `get`), and `intercom` (`send`, `ask` and `handover`).
`bash`, `read` and every other tool still run, so the agent can look things up.
Only you can type the command; agents cannot call it.

pi-evals records only that you asked (session, time, project and the todo item in progress), never the question or the answer.
The report's 「你的標記」 section says how many times you asked and how many of those you followed with a label in the same session within 30 minutes.

The same operations run from a shell, where extraction defaults to one fewer worker than available CPUs (at least one, at most eight).
On either surface, `--workers 0` reads the files sequentially without worker threads:

```sh
pi-evals extract [--root <dir>]... [--workers <n>] [--json]
pi-evals report [--out <dir>] [--since YYYY-MM-DD | --days N] [--project <key>] [--lang zh|en]
pi-evals status
pi-evals alerts [--json]
pi-evals query <view> [--since YYYY-MM-DD] [--project <key>]
pi-evals mark <note>
```

### Change alerts

After a setup change (a pin such as anchorloop or sb, a rules, skill, role or model-routing commit, or a `/evals mark`), pi-evals compares each process check’s pass rate in the sessions that started in the `impactWindowDays` before the change with those in the same span after it, the same split as the changes view.
When a check clearly dropped, the next main session’s start shows one line, for example:

```text
pi-evals: 23 sessions after anchorloop 3.4.0, “Ran the check after the last edit” fell from 61% to 9% (41 before). /evals alerts for details
```

The drop rule: both sides hold at least `alertMinSessions` (default 20) sessions the check applies to, the after rate is at least 10 percentage points lower, and a one-sided pooled two-proportion z-test gives z ≥ 3 (p ≈ 0.0013).
The bar is above the usual 1.96 because every change point and check is tested.
Changes at the same instant (one commit) are one change point, named by its anchorloop or sb pin first; points closer than one window for the same check fold into the one with the largest z, or into one already shown, so one drop warns once.
Only changes from the last 14 days before the last extract are scanned.

Each change point and check warns at most once; a shown alert is recorded in `alerts.jsonl`, and later sessions show the next pending one.
Nothing is shown when nothing dropped, in subagent sessions, or when the last extract is more than 24 hours old (`/evals alerts` still says what the old data shows).
The check reads `index/sessions.json` and `changes.jsonl` after the session start returns; it makes no model call and runs no extract.
The line is in English or Traditional Chinese by the `locale` setting, else by the environment (`LC_ALL`, `LC_MESSAGES`, `LANG`), since pi has no language setting of its own.

### Experiments: `pi-evals exp`

Monitoring watches real sessions, where task, model and your steering vary together. `pi-evals exp` runs the same tasks twice, once per arm (for example without and with anchorloop), with the same model, so a difference can be put down to the arm. It runs from the CLI only; the extension never loads it.

A suite is a directory you keep: `suite.json` (model, thinking, an optional follow-up message every trial gets, paths no trial may touch), `arms/<name>.json` (extensions, skills and system-prompt files an arm adds), and `tasks/<id>/` with `task.json`, `prompt.md`, an optional `setup.sh`, a hidden `check/check.sh`, and the reference solution (`reference.patch`, or `reference.md` and a fact list for a task that must change nothing).

```sh
pi-evals exp check <suite> [--task id]... [--ref-runs N]   # base fails the check, reference passes it N of N (default 3)
pi-evals exp run <suite> --arms a,b --k 3 [--tasks a,b] [--parallel 3] [--run-id id] [--auth <auth.json>] [--unsafe-host]
pi-evals exp image build [--pi-version V]     # the runner image sandboxed trials run in
pi-evals exp grade <run-id>                    # regrade stored trials after a grader fix
pi-evals exp show <run-id> [--json]            # per-arm rates, B − A with a 95% CI, per-task table
pi-evals exp label <run-id> [--answer <file|->]
pi-evals exp label <run-id> --ui [--answer <file|->]   # blind screenshot review
```

Each task's starting tree is built once as a single fresh commit (no history, remote or later commits) and cloned per trial into a temporary directory. pi runs headless with its own agent dir and session dir. The hidden check is copied in only after the agent ends. Outcome comes from `check.sh`, or for a must-not-change task from a clean tree plus the fact list. Process comes from the same detectors the report uses. A tool call that touches the original repository, pi's sessions or the suite's tasks makes the trial invalid; it is rerun once. The run stops at the first quota refusal. Trials are interleaved per task (A1 B1 A2 B2 …), so a stopped run stays paired.

`exp show` gives pass@1, pass^k (all of k trials pass), the process rates, cost and minutes per trial, and B − A with a paired cluster-bootstrap 95% CI over tasks. `exp label` writes a form page listing the trials where the arms disagree, without saying which arm ran them; `--answer` stores your verdicts in `labels.jsonl` with `source: "experiment"`. `exp show` compares them with the graders, and the monitoring report leaves them out.

Runs are kept in `~/.local/state/pi-evals/experiments/<run-id>/` and built fixtures in `~/.local/state/pi-evals/fixtures/`.

#### The trial sandbox

The model's shell is the trial's shell, and a task repository may carry a prompt injection. So by default a trial's pi does not run on the host. Each run of pi gets its own runner container (`pi-evals exp image build` makes the image, for the host pi's version), with:

- **no network** (`--network none`), no host home, no `docker.sock`, a read-only root, and no capabilities;
- **mounts** for only the work tree, the trial's agent and session dirs, and the suite's `vendor/` and `arms/` read-only. `tasks/`, with the references and hidden checks, is not mounted;
- **an env pi-evals writes**: `HOME`, `PI_OFFLINE`, `PI_CODING_AGENT_DIR` and the sandbox's `EXP_*`. Nothing comes from your env.

**Who owns trial files.** On a daemon without user namespaces, including a default OrbStack setup, the runner and diff use your host UID and GID.
On rootless Docker or a daemon with `userns-remap`, they use container `0:0` only after a test write to a private bind mount produces a file owned by your non-root host UID.
A typical `userns-remap` setup maps container root to a subordinate UID instead; pi-evals refuses that mapping rather than changing mount permissions.
The run also stops before any trial if Docker's security options cannot be read or you start pi-evals as host root.
pi-evals fixes the Docker endpoint at startup and rechecks the daemon ID and security options before each `0:0` launch. If either changes or the check fails, the run stops.
`run.json` records `isolation.userns` (`rootless`, `remap`, or `none`) and `isolation.daemon` (ID and security options).
`--rerun` preserves the original isolation record and writes the new values to `reruns[].userns` and `reruns[].daemon`. Older runs may have no top-level namespace field.
Exec, grader, relay and disk probes keep their image's default user.

The trial's `auth.json` is a dummy OAuth credential: a token per trial that only the **model proxy** accepts. The proxy runs on the host, one per run. It allows only `POST /backend-api/codex/responses` (SSE) and a WebSocket upgrade of that path, and refuses a wrong token before reading the body. It swaps the dummy `Authorization` and `chatgpt-account-id` for the real ones from pi's ModelRuntime, which refreshes OAuth under pi's lock, and caps a trial at 400 requests. `--auth` picks the `auth.json` it reads. Requests go in `<run>/proxy.jsonl`, with no header values.

An image task names its Docker image and its grading script in `task.json` (`"exec": {"image": "…", "workdir": "/app", "check": "grade.sh"}`). Its `./run-in-image` calls the **exec broker**, which takes a trial token and an argv array and runs one fixed command: `docker run --rm --network none --memory 4g -v <work>:/work:ro <image>`, then copies the tree over the image's work dir and runs `"$@"`. The argv never reaches a shell as text. The broker bounds each request (the argv line, each argument and the count), closes a connection that has not sent its token and argv within 10 s, caps a call's output at 64 MiB, and holds output back while the reader is slow. Exec containers run with no capabilities, `no-new-privileges` and `--pids-limit 2048`; the tree is copied in without its ownership (root without `CAP_CHOWN` cannot keep it).

**One deadline per trial.** The runner and the trial's exec containers share the trial's absolute deadline (`timeout_min` from its start). When it passes, both tokens are revoked, the runner and every exec container are stopped by the ids Docker wrote to their cidfiles, and each is confirmed gone. A container Docker does not confirm gone makes the trial invalid. A cancelled `run-in-image` call (its caller killed) stops its container too. Grading and container cleanup never block the event loop, so one trial's long check does not hold up another trial's deadline.

**Grading runs no trial code on the host.** When the agent ends, pi-evals waits for Docker to confirm the runner container gone; until then the trial is invalid and nothing reads its work tree. A network-less runner container then makes the patch (`git add -A`, `git diff --cached --binary`, with no global config and fsmonitor and hooks off). `exec.check` runs in a fresh container of the task's image, created with `--network none` and refused if Docker reports another network, with no capabilities, `no-new-privileges` and a pids limit. It runs as the image's own user: for SWE-Bench Pro that is root, which owns the work dir, so `git apply` and the tests need no capability back. The task's `check/` (`$EXP_CHECK_DIR`) and patch (`$EXP_PATCH`) are mounted read-only. The check starts in `exec.workdir` (exit 125 when the image lacks it) and writes its results to `$EXP_ARTIFACT_DIR`.

On a daemon without user namespaces, pi-evals reads artifacts with `docker cp` and checks each entry in the tar stream. Docker's copy errors go to `check.log`.
On rootless and remapped daemons, `docker cp` can fail on a stopped container with a read-only bind mount. Instead, pi-evals gives the grader one fresh, writable directory at `/exp/artifacts` and monitors its disk use while the grader runs. The image's own user must be able to write that private mount.
The watcher counts entries as it reads them. An entry it cannot list or stat stops the grader and invalidates the trial: its disk use is unknown, not zero.
Only after the verified daemon confirms the grader is gone does pi-evals restore owner access, measure the mount one last time, import within the caps and remove the directory. If Docker cannot confirm removal, `check.log` names the retained mount; pi-evals does not import or delete it while the grader may still be writing.
Both paths import only regular files and directories, skip links and special files, and refuse partial results past 2,000 entries or 64 MiB.

**Disk caps.** What a trial can make the host write is capped: `check.log` 8 MiB, the patch 32 MiB (a patch over it makes the trial invalid), `events.jsonl` 64 MiB, `stderr.txt` 4 MiB, and `proxy.jsonl` and `exec.jsonl` 20,000 lines each. All of a run's trials together share a 4 GiB budget; when it runs out, the trial is invalid and the run stops. The work tree and the trial's agent and session dirs are writable mounts without a file system quota, so a watcher measures them every 3 seconds. It walks them with lstat and never follows a link. When their growth passes 2 GiB, or the run's budget cannot hold it, or free disk where trials write falls below 5 GiB, the trial's containers are stopped at once and the trial is invalid (`disk cap`). After the containers stop, the mounts are measured once more before grading, so a trial that wrote past the cap and exited between two polls is caught too. A trial the watcher stopped keeps only the sizes of its agent and session dirs (`outcome.json` `sandbox.disk`), not their contents. Docker's own storage, which on macOS is the Docker VM's disk, is read with `df` in a small container; each check runs 15 seconds after the previous one finishes, and a check that times out (60 seconds) also stops the run. A run does not start when it is below 5 GiB or cannot be read. When that happens mid-run, it becomes the run's stop signal: the running agents, exec commands, diffs and checks are told to stop, no further stage or trial starts, those trials are invalid (`run stopped: …`), and `run.json` records why the run stopped (`stopped`). This stop is best effort. A low reading is seen only at the next check, which starts 15 seconds after the last one finished and can itself take up to its timeout. Docker then takes its own time to stop containers, and nothing guarantees the disk does not fill before then. Below the 5 GiB floor no further trial starts. Grading reads a session only if the session and agent dirs stay within 2,000 files, 64 MiB per file and 256 MiB in total; over that the trial is invalid. Docker keeps no logs of exec, grading, diff or runner containers (`--log-driver none`); the relay keeps a 1 MiB rotated log. Where Docker enforces `--storage-opt size=` (overlay2 on xfs with pquota), exec and grading containers get an 8 GiB writable layer. A run checks this with two writes of 64 MiB. One runs in a container without a size and must succeed. The other runs under a 32 MiB size and must fail with the quota error itself (`No space left on device` or `Disk quota exceeded`). OrbStack accepts the option but does not enforce it. Elsewhere, OrbStack included, their layer size is polled every 5 seconds, and a container past 8 GiB is stopped. `run.json` records which (`isolation.layer`).

**Known limit: no hard disk quota per trial.** pi-evals does not give a trial a file system quota: OrbStack, Docker Desktop and rootless Docker offer none it could rely on. The caps above are polled. Between two polls a trial can write as fast as the disk takes it, and several trials can do so at once. In the worst case an eval fills the disk of box 2 or the Mac; then the floor stops the run. That costs disk space and the run. Credentials are not leaked: a trial never holds the real credential, and a full disk does not change that. A full host disk can still hurt the login: if it fills while the model proxy refreshes the OAuth token, pi rewrites `auth.json` in place under its lock, and a failed write can leave you logged out. That affects availability, not secrecy; log in again with pi. `exp check` gates such a task the same way, with an empty patch for the base. A sandboxed run refuses a task that is not a must-not-change task and has no `exec.check`, and tasks with a screenshot. Dispatch suites run sandboxed once the runner image passes a Herdr self-check (see [Dispatching mains](#dispatching-mains)).

On Linux the proxy and broker listen on unix sockets mounted into the containers. A Docker VM on macOS (OrbStack, Docker Desktop) cannot connect to a host unix socket. There they listen on random loopback TCP ports, and a relay container for the run serves `model.sock` and `exec.sock` in a named volume; the trial container still has no network. **The Mac's remaining risk:** any local process or container can reach those two ports. Each port still needs a trial's token, and the model proxy never hands out the real credential. A crashed run's relay, volume and containers are removed when the next run starts. They are labelled with their owner's pid and start time, so a pid reused by another process does not keep them alive; each removal is checked, and what Docker keeps is reported.

Before any git runs in the work tree, the host puts back the fixture's `.git/config` and hooks; a `.git` holding a symlink is replaced whole. Host git runs with an env allow-list, no global or system config, `--git-dir`, `--work-tree` and the index named explicitly, and `core.fsmonitor` and `core.hooksPath` off; an unsafe-host check's env gets the same config settings. The host env pi-evals passes to checks and the Docker CLI is an allow-list (`PATH`, `HOME`, locale, `DOCKER_*`). `run.json` records `isolation`: the image, its id, the transport and the sandbox revision.

`--unsafe-host` runs trials the old way, on the host as you, with `auth.json` linked into the trial agent dir. It is refused off macOS and recorded in `run.json` as `isolation: {mode: "unsafe-host"}`. Image-less tasks need it for now.

**Known limits of the sandbox:**

- Docker does not make its daemon identity check and its next command atomic. For `0:0` containers, pi-evals checks the pinned endpoint before and immediately after creation, then starts by the returned container ID. If the identity changes it requests forced removal by ID and stops the run. A “no such container” reply on the userns cleanup path counts only if an immediate identity check still matches; otherwise the artifacts stay untouched. A backend could still change between calls. On a local rootless socket under `/run/user/<uid>`, that requires control of the host user's socket (the user or host root); trials have no mount of that socket.

- There is no hard per-trial disk quota. Disk use is polled, and stopping a trial or the run on it is best effort: a trial can write a burst between two polls, and the stop may land only after the disk has filled.
- Credentials are not leaked, but a disk that fills during an OAuth refresh can break the login.
- `--unsafe-host` works on macOS only.

#### Screenshots and the blind UI review

The check and the screenshot step get `EXP_ARTIFACT_DIR`, the trial's `artifacts/` directory. A task whose `task.json` has `"screenshot": {"script": "screenshot.sh", "timeout_s": 900}` runs `check/screenshot.sh` after its check, in the same work dir; the script writes `$EXP_ARTIFACT_DIR/shot.png`. The trial records `screenshot: {ok, sha256, ms, exit}` in `grade.json`. The screenshot never changes the outcome: a build failure or a missing PNG is `ok: false`.

For such a task, `exp check` also shoots the base and the reference twice each. The two reference shots must have the same sha256; a task that ships `check/compare.sh A B`, printing the number of differing pixels, may let them differ by up to 0.1% of the pixels. The reference must differ from the base: by at least 0.5% of the pixels with `compare.sh`, by sha256 without it. The shots are kept in `~/.local/state/pi-evals/fixtures/gate-shots/<task>/{base,reference}.png`. `--ref-runs N` sets how many times the reference check runs, for slow verifiers.

`exp label <run> --ui` writes `<run>/ui-review/index.md`: for each screenshot task, the first 25 lines of the issue, its pictures from the fixture's `.issue/`, the gate's base shot ("改之前") and reference shot ("參考答案"), then one `review` block in which you tick the shots that look right. Shots are copied under random names in a seeded order, so no file name, alt text or position says which arm made them; the mapping is in `ui-review/ui-review.json`. Open the page with pi-better-show and send it; `exp label <run> --ui --answer <file|->` stores the answer as `ui_outcome` rows in `labels.jsonl`: ticked is pass, not ticked is fail, and a comment starting with `?` or containing 看不出 is unclear. `exp show` then adds screenshots produced per arm, the share you judged right per arm with B − A and its CI, and how often your verdict agrees with the verifier.

#### Dispatching mains

By default the trial agent is one headless pi. A suite whose `suite.json` has a `dispatch` block tests a main agent that may hand work to children through [pi-herdr-agents](https://github.com/wayne930242/pi-herdr-agents)' `subagent` tool:

```json
"dispatch": { "herdrAgents": "vendor/pi-herdr-agents@3.12.1", "maxConcurrent": 3, "maxLaunches": 8 }
```

`herdrAgents` is a pi-herdr-agents checkout with its `node_modules`, vendored into the suite. Suites without `dispatch` run exactly as before.

- **The main** runs as `pi --mode rpc`, driven by the runner. The suite's model is its only model in scope (`--models`), so children can only be launched with that model. When the main settles, the runner asks whether children are still out. If they are, it waits: a child's result starts the main's next turn. Once nothing is out, the runner sends the suite's follow-up once, waits again, then closes the session.
- **Children** run in a Herdr server your own Herdr never hears of. In a sandboxed run each trial container starts its own (below); with `--unsafe-host` one server serves the run, with a workspace per trial. Children read the arm from the trial's agent dir: `settings.json` (the suite and arm extensions and skills, nothing from `~/.agents/skills`), `APPEND_SYSTEM.md` (the arm's system-prompt files; the main reads the same file) and `herdr-agents/config.json` (the suite's model for every task, depth 1). They inherit `PI_OFFLINE`, and their sessions are kept under the trial's `agent/sessions/`.
- **Limits are on the dispatch tool, not on every agent a trial could start.** The main's `subagent` and `subagent_resume` calls are refused with a worktree, as a persistent child, with a cwd outside the work dir, while `maxConcurrent` children are out, or after `maxLaunches` launches, and children cannot launch children (depth 1). This is the same in both modes, so both arms are measured alike. An agent with a shell can still start a `pi`, or any other model client, some other way, and nothing stops it. Grading catches only the ones that leave a session file where it looks, under the trial's `agent/sessions/`: every such session must belong to a launch the main reported, and one that does not makes the trial invalid (`dispatch_anomaly`, with `dispatch.childSessions.unlaunched` in `grade.json`). An agent started with another session dir, or one that writes no session, is not seen; only the hard backstops below bound it. A child the main reported whose session is missing, or matches more than one file, makes it invalid too (`child_evidence`). In the trial container two hard backstops hold whatever the agents do: 4096 processes and `3 × (1 + maxConcurrent)` GiB for the whole container, and the model proxy's cap of `400 × (1 + maxLaunches)` requests per trial, counted per request (each WebSocket message too). Through the dispatch tool, a trial runs at most 1 + `maxConcurrent` pi sessions at once; agents started some other way are bounded only by the backstops above. Size `--parallel` with that in mind. Tasks with `home: "work"` are not supported.
- **Cleanup.** Normal cleanup and a forced stop are different paths.
  - *With `--unsafe-host`:* when the main ends, or its deadline kills it, the runner closes the trial's workspace and kills every process still carrying the trial's agent dir or running in its work dir (`dispatch.leftover`, then `aliveAfter`). The run's Herdr server stops when the run ends.
  - *In the trial container, normal end:* after the main exits, the dispatch entry closes the workspace, kills what is left in the container (`dispatch.leftover`), stops the trial's own Herdr and writes its report (`dispatch.teardown` `entry`); then the container exits and Docker removes it.
  - *In the trial container, forced:* at the deadline, when the main has not exited 60 s after the runner closed its stdin, or at the run's stop or a disk cap, the container is force-removed by its id (`docker rm -f`). The entry's cleanup does not run, so `dispatch.teardown` is `forced`, `dispatch.forcedBy` names the cause (`deadline`, `exit-grace` or `abort`), and `leftover` is not measured (`null`); a timeout is still graded as one, while a run stop or disk cap makes the trial invalid as for any sandboxed trial. Removal itself ends every process of the trial, children included: `aliveAfter` is 0 once Docker confirms the container gone, and `null` when it does not (that trial is invalid).
  - A main that ended on its own but left no report makes the trial invalid (`dispatch_unmeasured`): its teardown is unknown, not clean.
- **Grading.** Process checks still read the main's transcript only, so work a child did (an anchor it wrote, a check it ran) does not count for the main. Each trial records `children` (name, model, turns, tool calls, tokens, cost, minutes, and the skills and appended prompt the child loaded), `childEfficiency`, `totalEfficiency` and `dispatch` (launches, results, blocked launches, most children at once, time spent waiting, processes left over). A leak in a child's transcript, or a quota refusal in it, counts as it would in the main's. A child that loaded a different arm from its main makes the trial invalid (`arm_mismatch`). `exp show` reports cost and agent-minutes including children, children per trial, and one line per trial.

`exp check` on a dispatch suite also checks that the runner image carries Herdr (its `pi-evals.herdr-version` label; `--runner-image <tag>` picks the image) and that the vendored pi-herdr-agents has its dependencies; it never runs a host `herdr`. `exp check --unsafe-host` checks the host's `herdr` instead (`--herdr <bin>`), as `exp run --unsafe-host --herdr <bin>` uses it. Children always start as a bare `pi` found on PATH: the runner puts the directory of the `pi` it uses first, and a `--pi` wrapper with another name does not reach the children.

**In the trial container** (the default, on Linux and macOS; design in `docs/specs/2026-11-30-dispatch-in-container.md`). The runner image carries Herdr 0.9.5, pinned by its release checksum, and pi-evals' `exp-dispatch.ts`; the subagent host stays the one the suite vendors under `vendor/`. Each trial's container starts a headless Herdr server on its own tmpfs; the main runs in that server's workspace and its children are panes of it. Every process of the trial is therefore in one `--network none` container: children reach only the model proxy through the container's loopback forwarder, and `run-in-image` with the trial's exec token. Before any trial, the run starts one self-check container under the trial's flags: Herdr must answer, a child pane must run as the trial uid with the trial env, see only `lo` and fail to connect out, and the image's `exp-dispatch.ts` must match this pi-evals. Otherwise the run is refused with the failed step, and an image without Herdr (an `-r1` image) names `pi-evals exp image build`. `run.json` records the result under `isolation.dispatch`. A dispatch trial's container gets 3 GiB of memory per pi the dispatch tool lets run at once, and its model token `400 × (1 + maxLaunches)` requests (the hard backstops under **Limits**). Cleanup is described under **Cleanup** above. Herdr's log is kept as `agent/herdr-server.log`.

### The `evals_query` tool

Start with `findings` (under 1,500 bytes), then follow one pointer if you need the counts.
An agent calls `evals_query` with a `view` (`findings`, `items`, `labels`, `skills`, `packages`, `ask_user`, `monitors`, `subagents`, `process`, `stops`, `cost`, `changes`, `coverage`) and optional `since` and `project`.
The result is plain text under 2 KB, covering the latest 30 UTC dates through the last extract unless you give `since`.
`findings` flags the biggest package error-rate rise and a rise in jobs ending in error when the later of two complete weeks is at least five percentage points higher, with at least 20 calls or endings in **each** week.
It also counts offered skills with no loads in the selected period and checks whether all old files are indexed.
The [analysis skill](skills/analyzing-evals/SKILL.md) includes three read-only commands for a change’s full comparison, a skill’s daily session counts, and a package’s daily errors.
The tool never starts an extract.
`stops` gives one line per session kind and model: premature stop rate (and per stop), silent stall rate, stalls per hour, mean and longest stall, stall share of turn time, loop rate and restart rate; a row under 20 sessions is starred.
`labels` gives your labels by when they were given, how often the code checks agree with them, and the corrections agents logged; `findings` adds a line when three or more corrections share a rule and failure type.

### The `evals_label` tool

When you correct how an agent worked (it skipped a check, worked in the wrong order, ignored a rule), it calls `evals_label` once with `rule` (a check name or `other`) and an optional `type`: `no_check_stated`, `no_check_run`, `skipped_rule`, `wrong_order`, `unverified_claim`, `ignored_instruction` or `other`.
The row also keeps the session, the time, the item in progress, and the skills the session had loaded.
The count covers corrections the agent logged, not all its mistakes.
During a turn started by `/evals label <your words>`, the agent passes `on_behalf: "user"` and your verdict (`label`: `pass`, `fail` or `unclear`); that row is your label, not a correction.
At any other time `on_behalf` is refused, and the agent's own label can only be a fail.
The tool adds about 690 bytes of tool text to each session.

## The report

Open `report.html` for the last 30 UTC dates, including the day of the last extract.
The links at the top switch to 14 days, 90 days or all time; each opens another offline page in the same directory, with no scripts or external assets.
Each page has a matching `model*.json` with the numbers it shows.
`--since` or `--days` writes `report-custom.html` and `model-custom.json` without replacing the preset pages.
Every number in the model carries a plain-language label, what it means, which direction is better, and how it is computed, in English and Traditional Chinese.
### Reading the report

The strip below the date switch counts the changes by kind; its labeled marks open the highlighted comparisons.
Start with the sentence above the timeline: it says what changed in the numbers; the next line tells you what limits the comparison.
Open a card to see which sessions started before and after the change.
Read the count beside each rate: a check that applies to 48 sessions can say nothing about the other 116 sessions in a group of 164.
If the window is short, or other changes landed in the same period, do not credit a difference to the new version alone.

The sidebar shows workload for the selected dates, with markers on days you changed the setup.
A change appears on the timeline by its own date; its before-and-after comparison can reach beyond the selected dates.
The cleanup check always considers **all** old files, so selecting two weeks cannot hide an unindexed file from last year.
The date disclosures keep the rest of the timeline available without putting hundreds of cards on the first screen.
Use the section links for usage, process checks, cost and cleanup coverage, or read the [five concepts with a worked example](docs/learn.zh-TW.md).

## Settings

`$XDG_CONFIG_HOME/pi-evals/settings.json` (default `~/.config/pi-evals/settings.json`), all optional:

```json
{
  "extraRoots": ["/path/to/session-trash"],
  "changeRepos": ["~/projects/weihung-basic-agent", "~/projects/weihung-agent-root"],
  "coverageDays": 60,
  "impactWindowDays": 7,
  "alertMinSessions": 20,
  "changeAlerts": true,
  "locale": "zh-TW"
}
```

- `extraRoots`: more directories of session files to back-fill, such as a retention tool's trash. `PI_EVALS_ROOTS` (colon-separated) adds more.
- `changeRepos`: repositories whose `git log` feeds the change timeline. A leading `~` means your home directory.
- `coverageDays`: the age, in days without changes, at which a session file counts as old in the coverage figure.
- `impactWindowDays`: days on each side of a change in the before-and-after comparison.
- `alertMinSessions`: sessions a check applies to, on each side of a change, before a change alert can fire.
- `changeAlerts`: `false` turns off the session-start line; `/evals alerts` still lists what it would say.
- `locale`: `zh-TW` or `en` for the session-start line and `/evals alerts`; unset, the environment's language.

`PI_EVALS_STATE_DIR` moves the state dir; `PI_CODING_AGENT_DIR` points at another pi agent dir.

## Files

| Path under the state dir | Contents |
| --- | --- |
| `events/<YYYY-MM-DD>.jsonl` | Live observer records. |
| `index/records/<YYYY-MM>/<key>.jsonl` | Back-filled records, one file per session file. |
| `index/checkpoint.json` | Size, modification time, summary and the extractor version that wrote it, per session file. |
| `index/days.json` | Aggregates by day and project. |
| `index/sessions.json` | A few numbers per session with its start time, for splitting sessions at a change's time. |
| `index/session-evals.json` | Process check results per session, for joining your labels. |
| `index/items.json`, `index/workitems.jsonl` | Work items joined across sessions, and their `pi.workitem` and `pi.stall` records. |
| `index/lines.json` | Cached `git diff --numstat` line counts between evidence commits. |
| `changes.jsonl`, `marks.jsonl` | The change timeline and your notes. |
| `alerts.jsonl` | Change alerts already shown at a session start, one per change point and check. |
| `labels.jsonl` | Your labels and agents' corrections, appended one per line ([docs/schema.md](docs/schema.md#labels)). The report shows how often you and the automatic checks agree, split by labels given after the fact and in the moment; `unclear` labels are counted apart. Its 「被糾正」 section counts the corrections by rule, failure type, skill loaded and anchorloop version. |
| `asks.jsonl` | One row per `/ask-ai`: session, time, project and todo item, without the question ([docs/schema.md](docs/schema.md#asks)). |
| `reports/report.html`, `reports/model.json` | The report. |

The record format is in [docs/schema.md](docs/schema.md); the decisions behind it are in [docs/design.md](docs/design.md).

## License

MIT
