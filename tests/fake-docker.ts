/**
 * A stateful stand-in for the Docker CLI. `run` starts a "container" (a sleep that ignores SIGTERM, as a stuck test
 * would) that lives until `rm -f` names its id or name, whatever happens to the CLI. `inspect` answers from that state,
 * `ps --filter label=…` matches the labels it was run with, and `create`/`start`/`cp` answer from files the test
 * writes. Every call is logged.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface FakeDockerOptions {
	/** Shell run by `run` before its container starts (stdout goes to the caller). */
	onRun?: string;
	/** `start -a` prints this file and exits with `startExit`; it sleeps `startSleep` seconds first. */
	startSleep?: number;
	startExit?: number;
	/** `inspect -f {{.HostConfig.NetworkMode}}` answer. */
	network?: string;
	/** `rm -f` fails for refs listed here (a removal Docker refuses). */
	stuck?: string[];
	/** `ps -a --filter label=pi-evals-owner …` prints these lines. */
	owners?: string[];
	/** `run` exits at once instead of waiting for its container (a quick command). */
	quick?: boolean;
	/** `rm -f` fails for every container id ("c…" and "g…"), as when the daemon will not remove them. */
	stuckAll?: boolean;
	/** `inspect --size -f {{.SizeRw}}` answer (bytes in the writable layer). */
	sizeRw?: number;
	/** Seconds `create` and `cp` take before they answer. */
	createSleep?: number;
	/** `create` leaves a child holding its stdout and stderr open for this many seconds (a killed CLI's helper). */
	createHoldsPipes?: number;
	cpSleep?: number;
	/** Seconds `inspect --size` takes before it answers. */
	sizeSleep?: number;
	/** `run` with `--storage-opt` fails (overlay2 not on xfs with pquota). */
	noStorageOpt?: boolean;
	/** `volume ls` with a format lists these lines; `volume ls -q` fails when `volumeQueryFails`. */
	volumes?: string[];
	volumeQueryFails?: boolean;
	/** `cp … -` exits with this status after printing the tar. */
	cpExit?: number;
}

export function fakeDocker(dir: string, o: FakeDockerOptions = {}) {
	mkdirSync(dir, { recursive: true });
	const S = join(dir, "state");
	mkdirSync(S, { recursive: true });
	const bin = join(dir, "docker");
	writeFileSync(join(S, "owners.txt"), (o.owners ?? []).map((l) => `${l}\n`).join(""));
	writeFileSync(join(S, "stuck.txt"), (o.stuck ?? []).map((l) => `${l}\n`).join(""));
	writeFileSync(
		bin,
		`#!/bin/bash
S=${JSON.stringify(S)}
printf '%s\\n' "$*" >> "$S/calls.log"
resolve() { local r="$1"; [ -f "$S/name-$r" ] && r=$(cat "$S/name-$r"); printf '%s' "$r"; }
case "$1" in
  run)
    cid=""; name=""; a=("$@")
    for i in "\${!a[@]}"; do case "\${a[$i]}" in --cidfile) cid="\${a[$((i+1))]}";; --name) name="\${a[$((i+1))]}";; esac; done
    id="c$RANDOM$RANDOM"
    [ -n "$cid" ] && printf '%s' "$id" > "$cid"
    [ -n "$name" ] && printf '%s' "$id" > "$S/name-$name"
    printf '%s\\n' "$*" > "$S/args-$id"
    if [ -n "${o.noStorageOpt ? "1" : ""}" ] && printf '%s' "$*" | grep -q -- --storage-opt; then echo "Error: --storage-opt is supported only for overlay over xfs with 'pquota' mount option" >&2; rm -f "$S/args-$id"; exit 125; fi
    ${o.onRun ?? ""}
    if [ -n "${o.quick ? "1" : ""}" ]; then exit 0; fi
    ( trap '' TERM; exec sleep 600 ) >/dev/null 2>&1 &
    echo $! > "$S/ctr-$id"
    echo started
    wait ;;
  rm)
    shift; [ "$1" = -f ] && shift; ref=$(resolve "$1")
    grep -qx -- "$1" "$S/stuck.txt" && { echo "Error: refused" >&2; exit 1; }
    if [ -n "${o.stuckAll ? "1" : ""}" ]; then case "$ref" in c*|g*) echo "Error: refused" >&2; exit 1;; esac; fi
    [ -f "$S/ctr-$ref" ] && { kill -9 "$(cat "$S/ctr-$ref")" 2>/dev/null; rm -f "$S/ctr-$ref"; }
    rm -f "$S/args-$ref" "$S/created-$ref"; exit 0 ;;
  inspect)
    fmt="$3"; ref=$(resolve "\${@: -1}")
    if [ "$fmt" = "{{.HostConfig.NetworkMode}}" ]; then echo ${JSON.stringify(o.network ?? "none")}; exit 0; fi
    if [ "$2" = --size ]; then sleep ${o.sizeSleep ?? 0}; echo ${o.sizeRw ?? 0}; exit 0; fi
    if [ -n "${o.stuckAll ? "1" : ""}" ]; then case "$ref" in c*|g*) echo running; exit 0;; esac; fi
    if grep -qx -- "\${@: -1}" "$S/stuck.txt" || [ -f "$S/ctr-$ref" ] || [ -f "$S/created-$ref" ]; then echo running; exit 0; fi
    echo "Error: No such object: $ref" >&2; exit 1 ;;
  ps)
    label=""; a=("$@")
    for i in "\${!a[@]}"; do [ "\${a[$i]}" = --filter ] && label="\${a[$((i+1))]#label=}"; done
    if [ "$label" = pi-evals-owner ]; then cat "$S/owners.txt"; exit 0; fi
    for f in "$S"/args-*; do [ -f "$f" ] && grep -q -- "--label $label" "$f" && basename "$f" | sed 's/^args-//'; done; exit 0 ;;
  create)
    ${o.createHoldsPipes ? `( exec sleep ${o.createHoldsPipes} ) &` : ""}
    sleep ${o.createSleep ?? 0}
    id="g$RANDOM$RANDOM"; touch "$S/created-$id"; printf '%s\\n' "$*" > "$S/args-$id"; echo "$id"; exit 0 ;;
  start)
    sleep ${o.startSleep ?? 0}
    [ -f "$S/start-output" ] && cat "$S/start-output"
    exit ${o.startExit ?? 0} ;;
  cp)
    sleep ${o.cpSleep ?? 0}
    if [ "\${@: -1}" = - ] && [ -f "$S/artifacts.tar" ]; then cat "$S/artifacts.tar"; fi
    exit ${o.cpExit ?? 0} ;;
  logs) echo "relay ready"; exit 0 ;;
  volume)
    if [ "$2" = ls ]; then
      case " $* " in *" -q "*) ${o.volumeQueryFails ? 'echo "Error: daemon unreachable" >&2; exit 1' : "exit 0"} ;; esac
      printf '%s\\n' ${(o.volumes ?? []).map((v) => JSON.stringify(v)).join(" ") || "''"} | sed '/^$/d'; exit 0
    fi
    exit 0 ;;
  *) exit 0 ;;
esac
`,
	);
	chmodSync(bin, 0o755);
	return {
		bin,
		state: S,
		calls: () => (existsSync(join(S, "calls.log")) ? readFileSync(join(S, "calls.log"), "utf8").split("\n").filter(Boolean) : []),
		/** Containers still running (their sleep alive). */
		running: () =>
			readdirSync(S)
				.filter((f) => f.startsWith("ctr-"))
				.filter((f) => {
					try {
						process.kill(Number(readFileSync(join(S, f), "utf8")), 0);
						return true;
					} catch {
						return false;
					}
				})
				.map((f) => f.slice(4)),
		labelsOf: (id: string) => (existsSync(join(S, `args-${id}`)) ? [...readFileSync(join(S, `args-${id}`), "utf8").matchAll(/--label (\S+)/g)].map((m) => m[1] as string) : []),
		/** Kill every "container" left (tests that make Docker refuse removal). */
		killAll: () => {
			for (const f of readdirSync(S).filter((x) => x.startsWith("ctr-"))) {
				try {
					process.kill(Number(readFileSync(join(S, f), "utf8")), "SIGKILL");
				} catch {}
			}
		},
		setStartOutput: (s: string | Buffer) => writeFileSync(join(S, "start-output"), s),
		setArtifacts: (tar: Buffer) => writeFileSync(join(S, "artifacts.tar"), tar),
	};
}

/** One ustar entry (type "0" file, "5" dir, "2" symlink, "x" pax); a pax "path" record precedes names over 100 bytes. */
export function tarEntry(name: string, type: string, data: Buffer = Buffer.alloc(0), linkname = ""): Buffer {
	const out: Buffer[] = [];
	if (Buffer.byteLength(name) > 100) {
		const rec = (s: string) => {
			let n = s.length + 3;
			while (`${n} ${s}\n`.length !== n) n = `${n} ${s}\n`.length;
			return `${n} ${s}\n`;
		};
		out.push(tarEntry("PaxHeaders.0/x", "x", Buffer.from(rec(`path=${name}`))));
		name = name.slice(0, 100);
	}
	const h = Buffer.alloc(512);
	h.write(name, 0, 100);
	h.write("0000644\0", 100);
	h.write("0000000\0", 108);
	h.write("0000000\0", 116);
	h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
	h.write("00000000000\0", 136);
	h.write("        ", 148);
	h.write(type, 156);
	h.write(linkname, 157, 100);
	h.write("ustar\0", 257);
	h.write("00", 263);
	let sum = 0;
	for (const b of h) sum += b;
	h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	out.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	return Buffer.concat(out);
}

export const tarEnd = () => Buffer.alloc(1024);
