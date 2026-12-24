[CmdletBinding()]
param(
    [string]$ExternalUrl = 'https://alayabook.taila6e9ad.ts.net',
    [ValidateRange(0,65535)][int]$Port = 18765,
    [string]$AllowedPeers = $env:DOT_MCP_ALLOWED_PEERS,
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$task = 'AgentBoatDotMcpBridge'
$root = Join-Path $env:USERPROFILE '.agentboat'
$script = Join-Path $PSScriptRoot 'start-bridge.ps1'
$vbs = Join-Path $root 'dot-mcp-hidden.vbs'
$log = Join-Path $root 'dot-mcp-bridge.log'
$opts = @{ ExternalUrl = $ExternalUrl; Port = $Port; ListenHost = '127.0.0.1' }
if ($PSBoundParameters.ContainsKey('AllowedPeers') -or $null -ne $env:DOT_MCP_ALLOWED_PEERS) {
    $opts.AllowedPeers = $AllowedPeers
}
# Pass values as data, including workspace names with quotes, spaces or non-ASCII characters.
$values = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject @{
    Script = $script; Options = $opts; Log = $log
})))
$command = @'
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('CONFIG_DATA')) | ConvertFrom-Json
$opts = @{}
foreach ($prop in $config.Options.psobject.Properties) { $opts[$prop.Name] = $prop.Value }
$log = $config.Log
& $config.Script @opts -Background *>> $log
'@
$command = $command.Replace('CONFIG_DATA', $values)
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
$hidden = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand $encoded", 0, False
"@
$hostExe = Join-Path $env:SystemRoot 'System32\wscript.exe'
$hostArgs = "//B //NoLogo ""$vbs"""
if ($DryRun) {
    & $script @opts -DryRun -InstallProxy
    Write-Output "$vbs -> $log"
    Write-Output $hidden
    Write-Output "Register-ScheduledTask $task (AtLogOn, current user, Limited): $hostExe $hostArgs"
    return
}
if (-not $Port) { throw 'Use a fixed port for autostart.' }
& $script @opts -InstallProxy -PrepareOnly
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $hostExe -Argument $hostArgs
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
[IO.File]::WriteAllText($vbs, $hidden, [Text.Encoding]::Unicode)
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "Installed $task for next sign-in. To start now: Start-ScheduledTask -TaskName $task"
