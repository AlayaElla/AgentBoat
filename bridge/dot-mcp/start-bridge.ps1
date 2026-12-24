# Windows PowerShell 5.1 / PowerShell 7. No public listener or tunnel is created.
[CmdletBinding()]
param(
    [Alias('PublicUrl')][string]$ExternalUrl = $env:EXTERNAL_URL,
    [string]$ListenHost = $(if ($env:DOT_MCP_LISTEN_HOST) { $env:DOT_MCP_LISTEN_HOST } else { '127.0.0.1' }),
    [ValidateRange(1, 65535)][int]$Port = 18765,
    [string]$Password,
    [switch]$InstallProxy,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$version = 'v2.11.5'
$digest = '7fdbed7e1fece8849102514b59aef78fb9111a2c1dd1eef4809dbfd23ee78665'
$download = "https://github.com/sigbit/mcp-auth-proxy/releases/download/$version/mcp-auth-proxy-windows-amd64.exe"
$root = Join-Path $env:USERPROFILE '.agentboat'
$bin = Join-Path $root 'bin'
$proxy = Join-Path $bin 'mcp-auth-proxy.exe'
$data = Join-Path $root 'dot-mcp-proxy'
$server = Join-Path $PSScriptRoot 'stdio-server.mjs'
$relay = Join-Path $PSScriptRoot 'no-buffer-proxy.mjs'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ([version](& $node -p 'process.versions.node') -lt [version]'22.0') {
    throw 'Node.js 22+ required.'
}
if (-not (Test-Path -LiteralPath $server -PathType Leaf)) { throw 'Missing stdio-server.mjs' }
if (-not (Test-Path -LiteralPath $relay -PathType Leaf)) { throw 'Missing no-buffer-proxy.mjs' }
$address = $ListenHost -as [ipaddress]
if (-not $address -or $address.ToString() -cne $ListenHost -or $address.AddressFamily -ne 'InterNetwork') {
    throw 'ListenHost must be a canonical IPv4 address.'
}
$ip = $address.GetAddressBytes()
$private = $ip[0] -eq 10 -or ($ip[0] -eq 172 -and $ip[1] -ge 16 -and $ip[1] -le 31) -or
    ($ip[0] -eq 192 -and $ip[1] -eq 168)
$tailnet = $ip[0] -eq 100 -and $ip[1] -ge 64 -and $ip[1] -le 127
if ($ListenHost -ne '127.0.0.1' -and -not $private -and -not $tailnet) {
    throw 'ListenHost must be 127.0.0.1, RFC1918 or Tailscale IPv4 (100.64.0.0/10).'
}
$uri = $ExternalUrl -as [uri]
if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or -not $uri.Host -or
    $uri.UserInfo -or $uri.AbsolutePath -ne '/' -or $uri.Query -or $uri.Fragment -or
    $uri.Port -lt 1 -or $ExternalUrl -notmatch '^https://[a-zA-Z0-9.-]+(:\d+)?/?$') {
    throw 'Set -ExternalUrl or EXTERNAL_URL to an HTTPS origin without credentials, path, query or fragment.'
}
if ($Password -and ([string]::IsNullOrWhiteSpace($Password) -or [Text.Encoding]::UTF8.GetByteCount($Password) -gt 72)) {
    throw 'Password must be nonblank and at most 72 UTF-8 bytes.'
}
$origin = $uri.GetLeftPart([UriPartial]::Authority)
$arguments = """$relay"" $ListenHost $Port ""$proxy"" --no-auto-tls --external-url $origin --data-path ""$data"" " +
    "--refresh-token-grace-period 0s --consent-title AgentBoat --consent-description ""Read-only workspace_overview"" -- ""$node"" ""$server"""
if ($DryRun) {
    Write-Output "DryRun $version (PASSWORD via child environment only)"
    if ($InstallProxy) { Write-Output "Download $download and verify SHA256 $digest" }
    Write-Output "Node listener ${ListenHost}:$Port -> mcp-auth-proxy --listen 127.0.0.1:<auto>"
    Write-Output """$node"" $arguments"
    return
}

if ($InstallProxy -and (-not (Test-Path -LiteralPath $proxy) -or (Get-FileHash -LiteralPath $proxy).Hash -ne $digest)) {
    [void][IO.Directory]::CreateDirectory($bin)
    $temp = Join-Path $bin ([IO.Path]::GetRandomFileName())
    try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $download -OutFile $temp
        if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $digest) { throw 'Release SHA256 mismatch.' }
        Move-Item -LiteralPath $temp -Destination $proxy -Force
    } finally {
        if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp -Force }
    }
}
if (-not (Test-Path -LiteralPath $proxy -PathType Leaf) -or (Get-FileHash -LiteralPath $proxy).Hash -ne $digest) {
    throw "Missing or unexpected proxy binary. Use -InstallProxy for $version."
}

# Do not inherit arbitrary proxy settings (including TLS, other identity providers or debug mode).
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $node
$info.UseShellExecute = $false
$info.RedirectStandardInput = $true
$info.Arguments = $arguments
$info.EnvironmentVariables.Clear()
foreach ($key in 'SystemRoot','WINDIR','PATH','PATHEXT','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','ORCA_USER_DATA_PATH') {
    $value = [Environment]::GetEnvironmentVariable($key)
    if ($value) { $info.EnvironmentVariables[$key] = $value }
}
if (-not $Password) {
    $bytes = New-Object byte[] 24
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $Password = [Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_')
    [Console]::Error.WriteLine("AgentBoat password (shown once): $Password")
}
$info.EnvironmentVariables['PASSWORD'] = $Password
Write-Host "AgentBoat $version http://${ListenHost}:$Port/mcp -> $origin/mcp (Ctrl+C to stop)"
$process = [Diagnostics.Process]::Start($info)
try {
    while (-not $process.WaitForExit(300)) { }
    if ($process.ExitCode -ne 0) { throw "Proxy exited with code $($process.ExitCode)." }
} finally {
    if (-not $process.HasExited) {
        $process.StandardInput.Close()
        if (-not $process.WaitForExit(3000)) {
            & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F | Out-Null
        }
    }
    $process.Dispose()
}
