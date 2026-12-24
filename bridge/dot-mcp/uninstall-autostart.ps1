[CmdletBinding()]
param(
    [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$TaskName = 'AgentBoatDotMcpBridge',
    [switch]$StopBridge,
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:USERPROFILE '.agentboat'
$launcher = Join-Path $root 'dot-mcp-autostart.ps1'
$legacy = Join-Path $root 'dot-mcp-hidden.vbs'
$pidFile = Join-Path $root 'dot-mcp-background.pid'
if ($DryRun) {
    Write-Output "Unregister-ScheduledTask $TaskName; Remove-Item $launcher"
    if ($StopBridge) { Write-Output "Stop verified background bridge via $pidFile" }
    return
}
$task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task -and ($task.Actions.Count -ne 1 -or
    (-not $task.Actions[0].Arguments.Contains("""$launcher""") -and -not $task.Actions[0].Arguments.Contains("""$legacy""")))) {
    throw 'Task does not reference this user launcher. Nothing changed.'
}
if ($StopBridge -and (Test-Path -LiteralPath $pidFile)) {
    $bridgePid = [int][IO.File]::ReadAllText($pidFile)
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$bridgePid"
    $relay = Join-Path $PSScriptRoot 'no-buffer-proxy.mjs'
    $data = Join-Path $root 'dot-mcp-proxy'
    if ($process -and ($process.Name -ne 'node.exe' -or -not $process.CommandLine.Contains("""$relay""") -or
        -not $process.CommandLine.Contains("--data-path ""$data"""))) {
        throw 'PID does not match this bridge and data directory. Nothing stopped.'
    }
    if ($process) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $bridgePid /T /F
        if ($LASTEXITCODE -ne 0) { throw 'Unable to stop bridge tree.' }
    }
    if ((Test-Path -LiteralPath $pidFile) -and [IO.File]::ReadAllText($pidFile) -eq [string]$bridgePid) {
        Remove-Item -LiteralPath $pidFile -Force
    }
}
if ($task) {
    if ($StopBridge) { Stop-ScheduledTask -InputObject $task }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
}
foreach ($file in $launcher, $legacy) {
    if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
}
