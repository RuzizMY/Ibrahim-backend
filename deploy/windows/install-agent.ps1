#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Install the Ibrahim agent as a Windows service (PLAN_7 T5).

.DESCRIPTION
  Ships last and behind a flag: the plane refuses a Windows enrollment unless
  AGENT_WINDOWS_ENABLED=1 is set on it. Linux and Kubernetes are where the users are,
  and a half-exercised Windows path enrolling silently is worse than one that says
  "not yet" at the door.

  The service wraps `node ibrahim-agent.mjs`. Node is a real dependency (the agent is
  one dependency-free .mjs file, not a packaged binary) and is checked for up front.

.EXAMPLE
  .\install-agent.ps1 -Url https://ibrahim.example.com/api/v1 -JoinToken ibrjoin_… -Environment production
#>
param(
  [Parameter(Mandatory = $true)][string]$Url,
  [Parameter(Mandatory = $true)][string]$JoinToken,
  [string]$Environment = "production",
  [string]$InstallDir = "C:\Program Files\Ibrahim",
  [string]$DataDir = "C:\ProgramData\ibrahim",
  [string]$ServiceName = "IbrahimAgent",
  [string]$AgentSource = (Join-Path $PSScriptRoot "..\..\agent\ibrahim-agent.mjs"),
  # A pty and a SYSTEM PowerShell are the same authority by two names — off unless asked
  [switch]$AllowScript,
  [switch]$AllowTerminal
)

$ErrorActionPreference = "Stop"

$node = (Get-Command node.exe -ErrorAction SilentlyContinue)
if (-not $node) { throw "node.exe is not on PATH. Install Node 22+ before the agent." }
$nodeMajor = [int]((& node.exe -v).TrimStart('v').Split('.')[0])
# the agent's WSS transport uses the global WebSocket, which lands in Node 22
if ($nodeMajor -lt 22) { throw "Node $nodeMajor found; the agent needs Node 22 or newer (global WebSocket)." }

New-Item -ItemType Directory -Force -Path $InstallDir, $DataDir, "$DataDir\collectors", "$DataDir\collector-state" | Out-Null
Copy-Item -Path $AgentSource -Destination (Join-Path $InstallDir "ibrahim-agent.mjs") -Force

# The state file holds the agent token and the node's private key: Administrators and
# SYSTEM only, matching the 0600 the agent writes on POSIX.
$acl = Get-Acl $DataDir
$acl.SetAccessRuleProtection($true, $false)
foreach ($who in @("BUILTIN\Administrators", "NT AUTHORITY\SYSTEM")) {
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
    $who, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")))
}
Set-Acl -Path $DataDir -AclObject $acl

# Machine-scoped so the service sees them; the join token is spent at first start.
[Environment]::SetEnvironmentVariable("IBRAHIM_URL", $Url, "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_JOIN_TOKEN", $JoinToken, "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_PLATFORM", "windows", "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_ENVIRONMENT", $Environment, "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_STATE_FILE", (Join-Path $DataDir "agent.json"), "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_ALLOW_SCRIPT", $(if ($AllowScript) { "1" } else { "0" }), "Machine")
[Environment]::SetEnvironmentVariable("IBRAHIM_ALLOW_TERMINAL", $(if ($AllowTerminal) { "1" } else { "0" }), "Machine")

if (Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) {
  Write-Host "Service $ServiceName exists — stopping and replacing its binary path."
  Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
  & sc.exe delete $ServiceName | Out-Null
  Start-Sleep -Seconds 2
}

$binPath = '"{0}" "{1}"' -f $node.Source, (Join-Path $InstallDir "ibrahim-agent.mjs")
& sc.exe create $ServiceName binPath= $binPath start= auto DisplayName= "Ibrahim Agent" obj= "LocalSystem" | Out-Null
& sc.exe description $ServiceName "Ibrahim telemetry agent: host metrics, Event Log collection and signed remote actions." | Out-Null
# node exits non-zero on an unhandled error; restart with backoff rather than leaving
# the host silently uncollected
& sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/15000/restart/60000 | Out-Null

Start-Service -Name $ServiceName
Write-Host "Installed and started $ServiceName. Enrollment state: $DataDir\agent.json"
Write-Host "Fluent Bit is not installed by this script — see deploy/windows/README.md."
