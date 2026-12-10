param([string]$Flutter = 'flutter')
$ErrorActionPreference = 'Stop'
$record = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'CodasWindowsAgent/debug-vm-service.json') -Raw | ConvertFrom-Json
$p = Get-Process -Id $record.pid -ErrorAction Stop
if ($p.ProcessName -ne 'CodasWindowsAgent') { throw 'Start the matching Codas RC9 Debug app first.' }
$uri = [Uri]$record.uri
if ($uri.Scheme -ne 'http' -or !$uri.IsLoopback -or $uri.Port -le 0 -or $uri.AbsolutePath.Length -lt 2 -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw 'Expected authenticated loopback service only.' }
Push-Location $PSScriptRoot
try {
    & $Flutter attach -d windows --target lib/agent_desktop.dart --debug-url $uri.AbsoluteUri
    if ($LASTEXITCODE -ne 0) { throw 'Flutter attach failed' }
} finally { Pop-Location }
