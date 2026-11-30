# The pi-evals trial runner: pi, Herdr and their tools, nothing else. Built by `pi-evals exp image build`; trials run in
# it with --network none, no host home, no docker.sock, and an env pi-evals writes.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}
ARG PI_VERSION
RUN test -n "$PI_VERSION" \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep fd-find python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd
RUN npm install -g --no-fund --no-audit "@earendil-works/pi-coding-agent@${PI_VERSION}" && npm cache clean --force
# Herdr for dispatch trials: the pinned release's static Linux build, checked against its published SHA-256.
ARG HERDR_VERSION=0.9.5
ARG HERDR_SHA256_X86_64=14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d
ARG HERDR_SHA256_AARCH64=17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c
RUN arch="$(uname -m)" \
 && case "$arch" in x86_64) sum="$HERDR_SHA256_X86_64";; aarch64) sum="$HERDR_SHA256_AARCH64";; *) echo "no pinned herdr for $arch" >&2; exit 1;; esac \
 && node -e 'fetch(process.argv[1]).then((r) => { if (!r.ok) throw new Error(`${r.status} ${process.argv[1]}`); return r.arrayBuffer(); }).then((b) => require("fs").writeFileSync(process.argv[2], Buffer.from(b)))' \
      "https://github.com/herdrdev/herdr/releases/download/v${HERDR_VERSION}/herdr-linux-${arch}" /usr/local/bin/herdr \
 && echo "${sum}  /usr/local/bin/herdr" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/herdr \
 && test "$(herdr --version)" = "herdr ${HERDR_VERSION}"
COPY entry.mjs exp-exec.mjs relay.mjs dispatch.mjs exp-dispatch.ts /opt/pi-evals/
RUN chmod 0755 /opt/pi-evals/*.mjs && chmod 0644 /opt/pi-evals/exp-dispatch.ts && ln -s /opt/pi-evals/exp-exec.mjs /usr/local/bin/exp-exec
ARG RUNNER_REV
ARG EXP_DISPATCH_SHA256
RUN test -n "$EXP_DISPATCH_SHA256" && echo "${EXP_DISPATCH_SHA256}  /opt/pi-evals/exp-dispatch.ts" | sha256sum -c -
LABEL pi-evals.runner="1" pi-evals.pi-version="${PI_VERSION}" pi-evals.runner-rev="${RUNNER_REV}" pi-evals.herdr-version="${HERDR_VERSION}" pi-evals.exp-dispatch-sha256="${EXP_DISPATCH_SHA256}"
