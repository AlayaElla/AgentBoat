[CmdletBinding()]
param(
    [string]$ExternalUrl = 'https://alayabook.taila6e9ad.ts.net',
    [ValidateRange(0,65535)][int]$Port = 18765,
    [string]$AllowedPeers = $env:DOT_MCP_ALLOWED_PEERS,
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$TaskName = 'AgentBoatDotMcpBridge',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$task = $TaskName
$root = Join-Path $env:USERPROFILE '.agentboat'
$script = Join-Path $PSScriptRoot 'start-bridge.ps1'
$launcher = Join-Path $root 'dot-mcp-autostart.ps1'
$log = Join-Path $root 'dot-mcp-bridge.log'
$opts = @{ ExternalUrl = $ExternalUrl; Port = $Port; ListenHost = '127.0.0.1' }
if ($PSBoundParameters.ContainsKey('AllowedPeers') -or $null -ne $env:DOT_MCP_ALLOWED_PEERS) {
    $opts.AllowedPeers = $AllowedPeers
}
# Pass values as data, including workspace names with quotes, spaces or non-ASCII characters.
$values = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject @{
    Script = $script; Options = $opts; Log = $log; Profile = $env:USERPROFILE
    DOT_MCP_FFMPEG_BIN = $env:DOT_MCP_FFMPEG_BIN
    DOT_MCP_PYTHON_BIN = $env:DOT_MCP_PYTHON_BIN
    DOT_MCP_WEBHOOK_ALLOW_HOSTS = $env:DOT_MCP_WEBHOOK_ALLOW_HOSTS
    DOT_MCP_EVENTS_POLL_MS = $env:DOT_MCP_EVENTS_POLL_MS
    DOT_MCP_PUSH_EVENTS_FILE = $env:DOT_MCP_PUSH_EVENTS_FILE
    DOT_MCP_SUBSCRIPTIONS_FILE = $env:DOT_MCP_SUBSCRIPTIONS_FILE
    NodeDir = Split-Path -Parent (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    OrcaData = $env:ORCA_USER_DATA_PATH; Config = $env:DOT_MCP_CONFIG_FILE; Outbox = $env:DOT_MCP_OUTBOX_DIR
})))
$command = @'
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('CONFIG_DATA')) | ConvertFrom-Json
$ErrorActionPreference = 'Stop'
$env:USERPROFILE = $config.Profile
$env:PATH = $config.NodeDir + ';' + $env:PATH
if ($config.OrcaData) { $env:ORCA_USER_DATA_PATH = $config.OrcaData }
if ($config.Config) { $env:DOT_MCP_CONFIG_FILE = $config.Config }
if ($config.Outbox) { $env:DOT_MCP_OUTBOX_DIR = $config.Outbox }
if ($config.DOT_MCP_FFMPEG_BIN) { $env:DOT_MCP_FFMPEG_BIN = $config.DOT_MCP_FFMPEG_BIN }
if ($config.DOT_MCP_PYTHON_BIN) { $env:DOT_MCP_PYTHON_BIN = $config.DOT_MCP_PYTHON_BIN }
if ($config.DOT_MCP_WEBHOOK_ALLOW_HOSTS) { $env:DOT_MCP_WEBHOOK_ALLOW_HOSTS = $config.DOT_MCP_WEBHOOK_ALLOW_HOSTS }
if ($config.DOT_MCP_EVENTS_POLL_MS) { $env:DOT_MCP_EVENTS_POLL_MS = $config.DOT_MCP_EVENTS_POLL_MS }
if ($config.DOT_MCP_PUSH_EVENTS_FILE) { $env:DOT_MCP_PUSH_EVENTS_FILE = $config.DOT_MCP_PUSH_EVENTS_FILE }
if ($config.DOT_MCP_SUBSCRIPTIONS_FILE) { $env:DOT_MCP_SUBSCRIPTIONS_FILE = $config.DOT_MCP_SUBSCRIPTIONS_FILE }
$opts = @{}
foreach ($prop in $config.Options.psobject.Properties) { $opts[$prop.Name] = $prop.Value }
$log = $config.Log
& $config.Script @opts -Background *>> $log
'@
$command = $command.Replace('CONFIG_DATA', $values)
$hostExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$hostArgs = "--headless ""$powerShell"" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$launcher"""
if ($DryRun) {
    & $script @opts -DryRun -InstallProxy
    Write-Output "$launcher -> $log"
    Write-Output $command
    Write-Output 'New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew'
    Write-Output "Register-ScheduledTask $task (AtLogOn, current user, Limited): $hostExe $hostArgs"
    return
}
if (-not $Port) { throw 'Use a fixed port for autostart.' }
& $script @opts -InstallProxy -PrepareOnly
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $hostExe -Argument $hostArgs
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
[IO.File]::WriteAllText($launcher, $command, [Text.Encoding]::Unicode)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Installed $task for next sign-in. To start now: Start-ScheduledTask -TaskName $task"
