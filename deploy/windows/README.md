# Windows agent (PLAN_7 T5, behind a flag)

Ships last on purpose. The plane refuses a Windows enrollment with
`windows_agent_disabled` unless `AGENT_WINDOWS_ENABLED=1` is set on it — Linux and
Kubernetes are where the users are, and an enrollment path nobody exercises is better
closed than quietly half-working.

## Install

```powershell
# on the plane: AGENT_WINDOWS_ENABLED=1
.\install-agent.ps1 -Url https://ibrahim.example.com/api/v1 -JoinToken ibrjoin_… -Environment production
```

Requires Node 22+ (the agent's WSS transport uses the global `WebSocket`). The service
runs as LocalSystem, auto-starts, and restarts with backoff on failure.

## What works, and what it costs

| Capability | Windows |
|---|---|
| Enrollment, signed commands, heartbeat, metric ingest | Yes |
| CPU / memory | Yes — from `os.cpus()` tick deltas and total/free memory, not procfs |
| Disk | Yes — system drive, one PowerShell call |
| Network throughput | **No** — no cheap counter without procfs; the metric is not reported rather than reported as a guess |
| Containers | No — the docker socket path is POSIX-only here |
| `run-powershell` | Yes, with `IBRAHIM_ALLOW_SCRIPT=1`. Dual-control on the plane, host opt-in here — the same double gate as `run-script` |
| `service-status` / start / stop / restart | Yes — `sc.exe`, and `Restart-Service` for restart |
| `reboot` | Yes — `shutdown /r /t <seconds>` |
| Browser terminal | Only if a pty module is present; otherwise reported unavailable |

## Event Log collection

Fluent Bit's Windows build is not installed by the script — take the official zip and
put `fluent-bit.exe` somewhere on PATH (or set `IBRAHIM_FLUENTBIT_BIN`). The agent then
supervises it exactly as on Linux, and the plane renders a `winlog` input for every
`windows_event` source you configure. Rendered files and buffers live under
`C:\ProgramData\ibrahim` (`TELEMETRY_COLLECTOR_CONFIG_DIR_WINDOWS` on the plane).

Add sources in Ibrahim: Infrastructure → the node → Collectors, with the channel in the
`unit` field (`Application`, `System`, `Security`).

## Uninstall

```powershell
Stop-Service IbrahimAgent; sc.exe delete IbrahimAgent
Remove-Item -Recurse "C:\Program Files\Ibrahim", "C:\ProgramData\ibrahim"
```

Deleting `C:\ProgramData\ibrahim\agent.json` discards the node's identity: the host
re-enrolls as a new node and needs a fresh join token.
