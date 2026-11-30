# Dispatch suites in the trial container

Status: design, 2026-11-30. Branch `feat/herdr-in-container`, from 0.12.1 (0a0e41f).

## Problem

A dispatch suite (`suite.json` has `dispatch`) tests a main agent that hands work to children through the
pi-herdr-agents `subagent` tool, with the children in Herdr panes. Version 0.12.1 runs these trials only with
`--unsafe-host`, which works on macOS only: `sandboxRefusal` (`src/exp/run.ts`) refuses every dispatch suite, and
`runTrial` (`src/exp/trial.ts`) throws for one with a sandbox. Box 2 runs its nightly A/B on Linux under rootless
Docker. Its suite has `dispatch.herdrAgents`, `maxConcurrent` and `maxLaunches`, so with 0.12.1 the nightly cannot
move to isolation without dropping dispatch, and dropping dispatch would change what both arms can do
(`scratch/evals/nightly-switch.md`).

Goal: a dispatch suite runs in the trial container on Linux (and on macOS through Docker) with the same isolation as a
single-agent trial. `--unsafe-host` stays macOS-only.

These decisions stay as they are: the network is model-only; on rootless Docker, container `0:0` is used only after
the ownership proof; and on box 2 the trials run as the `evals` user under rootless Docker.

## Decisions

### 1. Herdr runs inside each trial container, one server per trial

The run-level Herdr lab on the host (`herdr-lab.ts`) is used only for `--unsafe-host`. In a sandboxed run, each
trial's runner container starts its own headless Herdr server. The main pi runs in that server's workspace, and its
children open panes there. Every process of a trial (main, Herdr, pane shells, children and their tools) is then
inside one container: one network namespace, one PID namespace, one cgroup, and one set of mounts.

Alternatives rejected:

- *Host Herdr, children in their own containers.* Every pane would have to start a container, so Herdr would need
  `docker.sock`, or a broker in front of it, and the trial could reach the host Docker daemon.
- *One Herdr container per run, shared by trials.* Children of different trials would share a network namespace and a
  set of mounts, and trials would no longer be isolated from each other.

A prototype on OrbStack (arm64) showed that Herdr 0.9.5's Linux build works under the trial's container flags:
`--network none --read-only --cap-drop ALL --security-opt no-new-privileges`, a non-root `--user`, and tmpfs `/tmp`
and HOME. It runs with no TTY, answers `workspace create` and `pane split`, and `pane run` starts a shell command as
the trial uid. That command sees only the `lo` interface.

### 2. Image

The runner image (`src/exp/sandbox/runner/Dockerfile`) adds:

- **Herdr, pinned.** `HERDR_VERSION=0.9.5`, from the GitHub release `herdrdev/herdr` v0.9.5 (static ELF), checked
  against a SHA-256 per architecture (`herdr-linux-x86_64` `14d9e8bc…929d`, `herdr-linux-aarch64` `17d7536f…897c`),
  installed as `/usr/local/bin/herdr`. The build fails on another architecture, a checksum mismatch, or a
  `herdr --version` that does not print the pinned version. The image is labelled `pi-evals.herdr-version`.
- **`/opt/pi-evals/dispatch.mjs`**, the dispatch entry (§3), and **`/opt/pi-evals/exp-dispatch.ts`**, the
  experiment extension every session of a dispatch trial loads. The extension is copied from this package's
  `src/exp/dispatch-ext/exp-dispatch.ts` into the build context. It sits in the read-only image so that a trial
  cannot rewrite the code that enforces its caps and stamps its arm, which it could do to a copy in its writable
  agent dir. The image is labelled `pi-evals.exp-dispatch-sha256`.
- `RUNNER_REV` goes from 1 to 2, so the default tag becomes `pi-evals-runner:<pi>-r2`, and box 2 rebuilds once.

pi stays at the version the image is built for. **No subagent host is baked into the image.** The suite pins its
host, `dispatch.herdrAgents` under the suite's `vendor/`, which is box 2's `vendor/pi-herdr-agents@3.12.1` with its
`node_modules`. The host reaches the container through the existing read-only `vendor/` mount. A host baked into the
image would override the suite's pin, and moving box 2 to another host (pi-straw-boss replaced pi-herdr-agents for
live sessions) would change the experiment itself. The host stays a suite decision, as it is on the Mac.

### 3. Startup: a headless Herdr in the container

The dispatch trial's command is `node /opt/pi-evals/entry.mjs node /opt/pi-evals/dispatch.mjs pi <args>`. `entry.mjs`
is unchanged: it opens the loopback model forwarder and runs the rest. `dispatch.mjs`:

1. Writes Herdr's state under `/tmp/pi-evals-herdr` (tmpfs): `HOME` and the four `XDG_*` directories, a
   `config.toml` (`onboarding = false`, non-login pane shell, `resume_agents_on_restore = false`) and a pane shell.
   These are the same settings `labConfig` and `paneShell` give the host lab. The pane shell gives panes back the
   trial's real `HOME` (`/home/trial`).
2. Starts `herdr --session pe server` with stdin closed, stdout and stderr in a log file, and the container env
   without any `HERDR_*` except `HERDR_CONFIG_PATH`. The socket is
   `/tmp/pi-evals-herdr/h/xdg_config_home/herdr/sessions/pe/herdr.sock`, inside the container and never mounted. The
   script waits up to 15 s for `herdr workspace list` to answer on that socket.
3. Creates the trial's workspace (`--cwd /work`) and gives pi `HERDR_ENV=1`, `HERDR_SOCKET_PATH`,
   `HERDR_WORKSPACE_ID`, `HERDR_PANE_ID` and `HERDR_TAB_ID`. pi-herdr-agents finds `herdr` on PATH and the root pane
   as its caller pane, as it does on the host.
4. Runs pi with stdin, stdout and stderr passed through. The host's RPC driver (`rpc.ts`) speaks to it over
   `docker run -i` (or `docker create -i` and then `docker start -a -i` for `0:0`). Signals are forwarded.

If Herdr does not answer, or the workspace cannot be created, pi never starts: `dispatch.mjs` writes a report (§6)
naming the failed step and the end of the server log, and exits 70. The trial is then invalid with that reason.

### 4. Startup self-check: when the refusal is lifted

`sandboxRefusal` no longer refuses dispatch suites outright. When a sandboxed run opens its sandbox for a dispatch
suite, before any trial starts, it runs one self-check container of the runner image under the trial container's
flags: the run's verified `--user`, `--network none`, read-only root, all capabilities dropped, tmpfs `/tmp` and HOME,
and the same env names. `dispatch.mjs --self-check`:

1. starts Herdr as in §3;
2. creates a workspace and splits its root pane, so that a *child pane* exists the way pi-herdr-agents makes one;
3. runs `node dispatch.mjs --child-probe <file>` in the child pane. The probe records the pane's uid, its env
   (`PI_OFFLINE`, `PI_CODING_AGENT_DIR`, `EXP_MODEL_PORT`, `HOME`), its network interfaces, and the result of a TCP
   connect to a public address;
4. closes the workspace, stops the server, and prints one JSON line with the Herdr version, the probe, and the
   SHA-256 of the image's `exp-dispatch.ts`.

The host accepts the image only if all of these hold:

- the image has the `pi-evals.herdr-version` label, and the self-check printed `ok`;
- the version it printed equals that label;
- the child pane ran as the trial uid and has the trial env;
- the child pane has only loopback interfaces, and its connect failed;
- the image's `exp-dispatch.ts` hash equals this package's.

Any failure refuses the run before `run.json` exists, with a reason that names the failing step, for example
`… is a dispatch suite, and the runner image pi-evals-runner:1.6.1-r2 failed the Herdr self-check: herdr server did
not answer on … within 15000 ms (server log: …)`. An image without Herdr, such as an `-r1` image passed with
`--runner-image`, is refused with the `pi-evals exp image build` command to run. The passed self-check is recorded
in `run.json` under `isolation.dispatch`.

For `0:0` the self-check container is created, the daemon identity is checked again, and only then is it started,
as for the runner. It has no host mounts, so the ownership question does not arise for it. Its removal is confirmed
like any other container's.

### 5. Children, limits and network

**Children** are panes of the in-container Herdr. pi-herdr-agents writes their launch scripts under the main's
session dir (`/exp/session`) and types them into new panes. They start as a bare `pi` from PATH (the image's pi; with
`--pi <bin>` the mounted binary, because `/opt/pi-evals/bin` is put first on PATH, as `labEnv` does on the host). The
pane shells inherit the Herdr server's env, which is the container env pi-evals wrote: `PI_OFFLINE=1`,
`PI_CODING_AGENT_DIR=/exp/agent`, the model and exec socket paths, and `EXP_EXEC_TOKEN`. Children therefore read the
arm from the trial agent dir, as they do on the host, and write their sessions to `/exp/agent/sessions`.

The agent dir's `settings.json` and the main's command line use container paths. The suite and arm resources are
mapped by `containerPath`, so they must live under `vendor/` or `arms/`, as single-agent sandboxed suites already
require. The extension path is `/opt/pi-evals/exp-dispatch.ts`, and the skills exclusion is
`!/home/trial/.agents/skills/**`.

**Limits.** `maxConcurrent`, `maxLaunches` and depth are limits on the dispatch tool, as on the host, so both arms
are measured alike: `exp-dispatch.ts` in the main blocks a `subagent` or `subagent_resume` call over either cap, a
worktree launch, a persistent child, or a cwd outside `/work`, and children cannot launch children
(`spawning.maxDepth: 1`). They do not bound every agent a trial could start: main and children share one uid and one
Herdr, so an agent with a shell can start a `pi`, or any model client, without the tool, and nothing prevents it.
Grading detects only those that leave a session file under the trial's `agent/sessions/`: every child session there
must match a launch the main reported, and one no launch reported makes the trial invalid (`dispatch_anomaly`, listed
in `dispatch.childSessions.unlaunched`), as does a reported child whose session is missing or ambiguous
(`child_evidence`). An agent started with another session dir, or one that writes no session, goes unseen by grading.
The hard backstops hold whatever the agents do:

- `--pids-limit 4096` across the main, Herdr and every child;
- `--memory` raised from 6 GiB to 3 GiB per pi the dispatch tool lets run at once, `3 × (1 + maxConcurrent)` GiB (12 GiB for box 2's
  3);
- the model proxy's request cap, which is per trial token and now scales to `400 × (1 + maxLaunches)` for a dispatch
  trial. Main and children share one token, through the agent dir's dummy `auth.json`, and without the scaling the
  children would eat the main's single-agent budget. Requests are counted one by one: each POST, and each client
  message on a WebSocket, whose compression is never negotiated so its frames stay countable.

**Network.** The policy holds for children by construction, not by configuration: a pane is a process in the same
`--network none` namespace as the main. Its only way out is the loopback forwarder `entry.mjs` opens to `model.sock`,
which leads to the host model proxy. The proxy accepts only the codex responses path with the trial's token. The exec
socket runs only the task's `exec.image`, with no network. Nothing else is mounted, and there is no `docker.sock`.
No child gets a separate container, so no child gets a network decision of its own. The self-check (§4) confirms this
from inside a real child pane when every run starts.

### 6. Cleanup and evidence

**Evidence** stays where host dispatch already keeps it, now in the trial's bind mounts:

- the main session, `session/*.jsonl`;
- the child sessions, `agent/sessions/**`, which `gradeChildren` reads unchanged (the main's `subagent` results name
  them by container path, and they are matched by basename as before);
- pi-herdr-agents' outcome ledger and launch scripts, under the agent and session dirs;
- the `exp-dispatch` and `exp-arm-stamp` entries.

New: `dispatch.mjs` copies Herdr's server log, capped at 256 KiB, to `agent/herdr-server.log`. When pi exits, it
closes the workspace, counts and kills (SIGTERM, then SIGKILL) every process left in the container other than itself,
its ancestors and the Herdr server, stops the server, and writes its last stderr line,
`pi-evals-dispatch {"ok":…,"workspaceClosed":…,"leftover":…}`. Once Docker has confirmed the container gone, the host
reads the last such line from the capped `stderr.txt` into the trial's `dispatch` record. That line is trial-writable
in principle, but nothing in the container is still running when it is written. It is a measurement, not a security
boundary.

**Teardown.** The container is the boundary, and there are two paths:

- *Normal end:* the main exits, the dispatch entry runs the cleanup above and writes its report
  (`dispatch.teardown: "entry"`), the container exits, and `--rm` plus `confirmGone` by id remove it. A main that ended
  on its own with no report, or a report without a count, makes the trial invalid (`dispatch_unmeasured`): `leftover`
  is `null`, never 0.
- *Forced:* whenever the RPC driver kills the main (at the deadline, when it has not exited within the grace after
  stdin closed, or on an abort: the run's stop or a disk cap), `docker rm -f` removes the container by id and the
  entry's cleanup never runs (`dispatch.teardown: "forced"`, `dispatch.forcedBy`: `deadline`, `exit-grace` or
  `abort`; `leftover: null`). A timeout is still graded as a timeout; a run
  stop or disk cap already makes the trial invalid.

Either way, removing the container ends every process of the trial, children included, so `aliveAfter` is 0 exactly
when Docker confirmed the runner gone, and `null` otherwise. A runner Docker did not confirm gone makes the trial
invalid, ungraded, with its mounts left for later cleanup. The host-side process sweep (`sweepProcesses`) and
`closeWorkspace` are not used in sandboxed runs, and nothing runs on the host per child.

### 7. What changes in the measurement versus host dispatch on macOS

| | host dispatch (macOS, `--unsafe-host`) | container dispatch |
|---|---|---|
| Herdr | Homebrew build, one lab server per run | pinned 0.9.5 Linux build, one server per trial |
| child `pi` | first `pi` on the runner's PATH | the image's pi (or the mounted `--pi`) |
| resources | none | the trial's cgroup: 4096 pids, `3 × (1 + maxConcurrent)` GiB |
| model requests | no cap | 400 × (1 + `maxLaunches`) per trial, children included |
| tools | the host's | the image's, plus `run-in-image` for the task image (children get the exec token too) |
| `wallMs` | includes workspace creation | also includes container start and Herdr start (under 1 s in the prototype) |
| `dispatch.leftover` | host processes carrying the agent dir or cwd | processes left in the container after the main ended; `null` after a forced removal |
| `dispatch.aliveAfter` | host sweep result | 0 when Docker confirmed the container gone, else `null` |
| `sandbox.modelRequests` | absent | main plus children |

Grading, the process labels, child efficiency and `arm_mismatch` do not change. Results from the two modes are not
pooled: a rerun across modes is already refused (`rerun must match run …: it ran unsafe-host`), and `run.json`
records `isolation` (rev 8, with `dispatch`).

## Tests

Red first, on 0a0e41f:

1. A dispatch suite whose tasks are graded in containers gets past `sandboxRefusal`, and the self-check (fake Docker
   printing a passing report) returns the in-container Herdr version.
2. When Herdr cannot start, the run is refused with the step and reason: `dispatch.mjs --self-check`, run on the host
   with a `herdr` that never answers, reports `server` and "did not answer". An image without the Herdr label is
   refused with the build command.
3. The network policy applies to children: a self-check report whose child pane saw a non-loopback interface or an
   open connect is refused; a sandboxed dispatch trial (fake Docker acting as the RPC main) starts exactly one
   container per trial, with `--network none` and `-i`, the dispatch entry, the cap env and container paths in
   `settings.json`; and its child sessions are graded.

With Docker and the r2 image present (skipped otherwise), a real-Docker test runs the self-check and sees the child
pane with only `lo` and a refused connect.

## Out of scope

- pi-straw-boss as the subagent host of a suite.
- Herdr Core (`herdr.backend: "core"`): children use the legacy backend, as on the host.
- Box 2 itself: the brief lists the steps to run there.
