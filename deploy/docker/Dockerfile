# PLAN_7 T5 — the agent image: one process tree, three programs.
#
#   ibrahim-agent   control plane — enrollment, signed commands, metrics, terminal
#   fluent-bit      files · journald · docker · kubernetes container logs
#   otelcol         OTLP receive (traces, logs, metrics) from apps beside it
#
# The agent SUPERVISES the other two (PLAN_7 D3): it renders nothing itself, it writes
# what the plane sends, validates it, starts the child and reports back. That is why
# all three live in one image — a collector without its supervisor has no identity, no
# signed command channel and no way to be told what to collect.
FROM alpine:3.20 AS collectors

ARG OTELCOL_VERSION=0.115.1
ARG TARGETARCH=amd64

RUN apk add --no-cache curl tar \
 && curl -fsSL -o /tmp/otelcol.tar.gz \
      "https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}/otelcol-contrib_${OTELCOL_VERSION}_linux_${TARGETARCH}.tar.gz" \
 && mkdir -p /out && tar -xzf /tmp/otelcol.tar.gz -C /out otelcol-contrib \
 && mv /out/otelcol-contrib /out/otelcol

# `otelcol-contrib`, not the core distribution: `k8sattributes` — the processor T5's pod
# enrichment is built on — ships only in contrib.

FROM node:22-alpine

# fluent-bit comes from the distro rather than a release tarball: Alpine packages a
# build linked against musl, and the upstream binaries are glibc-only.
RUN apk add --no-cache fluent-bit ca-certificates tini \
 && ln -sf /usr/bin/fluent-bit /usr/local/bin/fluent-bit

COPY --from=collectors /out/otelcol /usr/local/bin/otelcol
COPY agent/ibrahim-agent.mjs /opt/ibrahim/ibrahim-agent.mjs

ENV IBRAHIM_STATE_FILE=/var/lib/ibrahim/agent.json \
    IBRAHIM_COLLECTOR_DIR=/usr/local/bin \
    IBRAHIM_FLUENTBIT_BIN=/usr/local/bin/fluent-bit \
    IBRAHIM_OTELCOL_BIN=/usr/local/bin/otelcol \
    # in a container the agent must read the HOST's procfs, not its own — otherwise
    # every node reports the cgroup limits of this one pod as the machine's
    IBRAHIM_PROC_ROOT=/host/proc

RUN mkdir -p /var/lib/ibrahim /etc/ibrahim/collectors /var/lib/ibrahim/collectors

# tini reaps the collectors: the agent spawns them, and a container PID 1 that does not
# reap leaves a zombie per restart until the table fills.
ENTRYPOINT ["/sbin/tini", "--", "node", "/opt/ibrahim/ibrahim-agent.mjs"]
