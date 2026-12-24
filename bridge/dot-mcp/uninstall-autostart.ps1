[CmdletBinding()]
param([switch]$StopBridge, [switch]$DryRun)
$ErrorActionPreference = 'Stop'
$task = 'AgentBoatDotMcpBridge'
$root = Join-Path $env:USERPROFILE '.agentboat'
$vbs = Join-Path $root 'dot-mcp-hidden.vbs'
$pidFile = Join-Path $root 'dot-mcp-background.pid'
if ($DryRun) {
    Write-Output "Unregister-ScheduledTask $task; Remove-Item $vbs"
    if ($StopBridge) { Write-Output "Stop verified background bridge via $pidFile" }
    return
}
if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
if (Test-Path -LiteralPath $vbs) { Remove-Item -LiteralPath $vbs }
if ($StopBridge -and (Test-Path -LiteralPath $pidFile)) {
    $bridgePid = [int][IO.File]::ReadAllText($pidFile)
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$bridgePid"
    $relay = Join-Path $PSScriptRoot 'no-buffer-proxy.mjs'
    if ($process -and ($process.Name -ne 'node.exe' -or -not $process.CommandLine.Contains("""$relay"""))) {
        throw 'PID does not match this bridge. Nothing stopped.'
    }
    if ($process) { & "$env:SystemRoot\System32\taskkill.exe" /PID $bridgePid /T /F }
}
