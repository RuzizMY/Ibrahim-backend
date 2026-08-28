# ibrahim-agent (Helm)

PLAN_7 T5 — the telemetry data plane as a DaemonSet: our agent supervising Fluent Bit
and the OpenTelemetry Collector on every node.

```bash
helm install ibrahim ./deploy/helm/ibrahim-agent \
  --namespace ibrahim --create-namespace \
  --set ibrahim.url="https://ibrahim.example.com/api/v1" \
  --set ibrahim.joinToken="ibrfleet_…" \
  --set ibrahim.clusterName="prod-eu-1"
```

`clusterName` **must** equal the cluster's name in Ibrahim (Kubernetes → Clusters,
PLAN_5 K0). It is bound at enrollment and stamped on every log line and span as
`k8s.cluster.name`; if it matches no registered cluster the telemetry still arrives, the
agent logs a warning, and the node drawer shows the cluster as unbound. The log explorer
and the cluster page have to agree on that string or the correlation is worthless.

## What the chart does and does not own

| Owned by the chart | Owned by the plane |
|---|---|
| Where the agent runs, what it may read, how it is scheduled | What is collected, parsed, buffered and shipped |
| ServiceAccount + read-only ClusterRole | `fluent-bit.conf` and `otelcol.yaml`, rendered per node (T1) |
| Join token Secret, cluster name, environment | Log sources, OTLP receive, resource attributes |

A collector change is therefore a version bump the agent picks up on its next
heartbeat — not a `helm upgrade` and a rolling restart of the fleet.

## Enrollment shape

One node in Ibrahim per Kubernetes node: every DaemonSet pod enrolls with the same token
and gets its own agent token and node row.

That requires a **fleet token** (`ibrfleet_…`, minted by **+ Add data** → **Kubernetes**,
which defaults to it). The one-time join token is consumed by the first agent that uses
it — pass one to a DaemonSet and exactly one node enrolls while the rest crash-loop on a
401. The field is the same for both; the plane routes on the prefix.

The state directory is a `hostPath` so a restarted pod keeps its identity and its tail
offsets. If it is wiped, the pod re-registers with the fleet token and **reclaims the same
node row**, matched on the node's hostname — no duplicate, and no budget spent.

## Permissions

The ClusterRole is `get`/`list`/`watch` on pods, namespaces, nodes, events and
replicasets — exactly what the two enrichment paths read:

- **Container logs** — Fluent Bit's `kubernetes` filter resolves pod → namespace,
  labels and container from the tag.
- **OTLP from apps** — the collector's `k8sattributes` processor names the owning
  deployment, scoped to this node through `KUBE_NODE_NAME`.

Nothing here can write to the cluster. Actuation stays on the plane's signed command
channel, and `run-script` and the browser terminal are off unless `allowScript` /
`allowTerminal` are set.

## OTLP from applications in the cluster

Off by default. Enabling it binds the collector to the node (a `hostPort`) instead of
loopback, which is a real widening of what can reach it — so it is a deliberate switch
in two places: `ibrahim.otlp.enabled=true` here to open the port, and OTLP receive
enabled on the node's collector config in Ibrahim. Applications then export to
`http://$(NODE_IP):4318` (use the downward API for `status.hostIP`).

## Non-Docker runtimes

`hostPaths.dockerContainers` only matters on a dockershim-era node. containerd and
CRI-O write to `/var/log/pods`, which is mounted by default and is what
`/var/log/containers` symlinks into — mounting only the latter yields dangling links
and no logs, which is the single most common way this chart is misconfigured.
