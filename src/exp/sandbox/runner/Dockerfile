# The pi-evals trial runner: pi and its tools, nothing else. Built by `pi-evals exp image build`; trials run in it
# with --network none, no host home, no docker.sock, and an env pi-evals writes.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}
ARG PI_VERSION
RUN test -n "$PI_VERSION" \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ripgrep fd-find python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd
RUN npm install -g --no-fund --no-audit "@earendil-works/pi-coding-agent@${PI_VERSION}" && npm cache clean --force
COPY entry.mjs exp-exec.mjs relay.mjs /opt/pi-evals/
RUN chmod 0755 /opt/pi-evals/*.mjs && ln -s /opt/pi-evals/exp-exec.mjs /usr/local/bin/exp-exec
ARG RUNNER_REV
LABEL pi-evals.runner="1" pi-evals.pi-version="${PI_VERSION}" pi-evals.runner-rev="${RUNNER_REV}"
