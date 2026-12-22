# Windows agent (PLAN_7 T5, behind a flag)

Ships last on purpose. The plane refuses a Windows enrollment with
`windows_agent_disabled` unless `AGENT_WINDOWS_ENABLED=1` is set on it — Linux and
Kubernetes are where the users are, and an enrollment path nobody exercises is better
closed than quietly half-working.

The agent is the Go binary from `backend-service/agent-go` (`./build.sh` →
`dist/ibrahim-agent-windows-amd64.exe`). It registers itself with the Service Control
Manager, so there is no installer script, no Node and no NSSM.

## Install

From an **Administrator** PowerShell, with `AGENT_WINDOWS_ENABLED=1` on the plane:

```powershell
.\ibrahim-agent-windows-amd64.exe install `
  --url https://ibrahim.example.com/api/v1 `
  --join-token ibrjoin_… `
  --environment production `
  --state C:\ProgramData\ibrahim\agent.json
# optional, off by default: --allow-script --allow-terminal --allowed-paths "C:\srv\app;C:\inetpub"
```

`install` enrolls, then registers an auto-start **Windows service** ("Ibrahim infra
agent") under the SCM. Manage it with `install` / `uninstall` / `status`, or
`services.msc`.

## What works

| Capability | Windows |
|---|---|
| Enrollment, signed commands, heartbeat, metric ingest | Yes |
| CPU / memory / disk / network throughput | Yes — gopsutil |
| Containers | Yes — Docker named pipe `\\.\pipe\docker_engine` |
| `run-powershell` | Yes, with `--allow-script`. Dual-control on the plane, host opt-in here — the same double gate as `run-script` (`run-script` itself stays POSIX-only) |
| `service-status` / start / stop / restart | Yes — `sc.exe` |
| `reboot` | Yes |
| `file-*` actions | Yes — the allowlist uses `;` and accepts drive paths |
| Browser terminal | Yes — ConPTY pseudo-console, resizable |

## Event Log collection and OTLP receive

Nothing to install. The `windowseventlog` receiver and OTLP receive are compiled into the
agent (DATADOG_IMPLT_2 A2 + A3) and run in its own `ibrahim-agent pipeline` process, the
same way as on Linux; the node drawer reports it as **Ibrahim pipeline**. There is no
Fluent Bit zip and no `--fluentbit-bin` to pass on 2.6.0 and later.

Add sources in Ibrahim: Infrastructure → the node → Collectors, kind `windows_event`, with
the channel in the `unit` field (`Application`, `System`, `Security`). The plane renders
them into `pipeline.yaml`; rendered files and checkpoints live under `C:\ProgramData\ibrahim`
(`TELEMETRY_COLLECTOR_CONFIG_DIR_WINDOWS` on the plane).

A new enrollment on 2.6.0+ has OTLP receive on by default at `127.0.0.1:4317` (gRPC) and
`127.0.0.1:4318` (HTTP), so an app on the server exports with
`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` and nothing else.

> **Not yet proven on a real Windows host.** Event Log collection through the embedded
> receiver has not been run against a live server, and it has no parity test against the
> Fluent Bit `winlog` records older agents shipped — the two name their fields differently,
> so expect Event Log documents to change shape when a host moves off an older agent.

An agent older than 2.6.0 still needs Fluent Bit's Windows build beside it
(`--fluentbit-bin`). Reinstall it with a current binary instead — upgrades through
Fleet Agents → Updates start at 2.5.0.

## Uninstall

```powershell
.\ibrahim-agent-windows-amd64.exe uninstall
Remove-Item -Recurse "C:\ProgramData\ibrahim"
```

Deleting `C:\ProgramData\ibrahim\agent.json` discards the node's identity: the host
re-enrolls as a new node and needs a fresh join token.
