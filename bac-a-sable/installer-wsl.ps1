# Provision or harden a WSL2 distro for the lightweight rebound-mcp bubblewrap sandbox (no Docker Desktop).
# Usage:
#   pwsh -NoProfile -File bac-a-sable/installer-wsl.ps1 [-Distro Debian] [-CheckOnly]
param(
  [string]$Distro = '',
  [string]$Base = 'Debian',
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
$Wsl = if ($env:EASY_MCP_WSL) { $env:EASY_MCP_WSL } else { 'wsl.exe' }

if (-not $Distro) {
  $cfgPath = Join-Path $PSScriptRoot 'config.json'
  if (Test-Path -LiteralPath $cfgPath) {
    $cfg = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
    if ($cfg.PSObject.Properties['wslDistro'] -and $cfg.wslDistro) { $Distro = [string]$cfg.wslDistro }
  }
}
if (-not $Distro) { $Distro = 'rebound-sandbox' }

function Get-WslDistros {
  $oldEnc = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.Encoding]::Unicode
    $raw = & $Wsl -l -v 2>&1 | Out-String
  } finally { [Console]::OutputEncoding = $oldEnc }
  if ($LASTEXITCODE -ne 0) { throw "wsl -l -v failed: $raw" }
  $list = @()
  foreach ($line in ($raw -split "`r?`n")) {
    $t = ($line -replace "`0", '').Trim()
    if (-not $t) { continue }
    $body = $t.TrimStart('*').Trim()
    $cols = $body -split '\s+'
    if ($cols.Count -lt 3) { continue }
    $ver = 0
    if (-not [int]::TryParse($cols[-1], [ref]$ver)) { continue }
    $list += [pscustomobject]@{
      Name = ($cols[0..($cols.Count - 3)] -join ' ')
      State = $cols[-2]
      Version = $ver
    }
  }
  $list
}

function Test-InteropDisabled([string]$ConfText) {
  $inInterop = $false
  $disabled = $false
  foreach ($rawLine in ($ConfText -split "`r?`n")) {
    $line = (($rawLine -split '[#;]')[0]).Trim()
    if (-not $line) { continue }
    if ($line -match '^\[(.+)\]$') { $inInterop = ($Matches[1].Trim().ToLowerInvariant() -eq 'interop'); continue }
    if ($inInterop -and $line -match '^\s*enabled\s*=\s*(\S+)\s*$') {
      $val = $Matches[1].Trim().ToLowerInvariant()
      $disabled = ($val -eq 'false' -or $val -eq '0')
    }
  }
  $disabled
}

$distros = @(Get-WslDistros)
$found = $distros | Where-Object { $_.Name -ieq $Distro } | Select-Object -First 1

if (-not $found) {
  if ($CheckOnly) {
    Write-Host "MISSING: WSL distro '$Distro' not found (available: $(($distros.Name -join ', ')))." -ForegroundColor Red
    exit 1
  }
  Write-Host "Installing WSL2 base distro '$Base' (one-time)..." -ForegroundColor Cyan
  & $Wsl --install -d $Base --no-launch
  if ($LASTEXITCODE -ne 0) { throw "wsl --install -d $Base failed (exit $LASTEXITCODE)" }
  $Distro = $Base
  $distros = @(Get-WslDistros)
  $found = $distros | Where-Object { $_.Name -ieq $Distro } | Select-Object -First 1
  if (-not $found) { throw "Installed distro '$Distro' did not appear in wsl -l -v." }
}

if ($found.Version -ne 2) {
  if ($CheckOnly) { Write-Host "FAIL: '$($found.Name)' is WSL version $($found.Version) (WSL 2 required)." -ForegroundColor Red; exit 1 }
  Write-Host "Upgrading '$($found.Name)' to WSL 2..." -ForegroundColor Cyan
  & $Wsl --set-version $found.Name 2
  if ($LASTEXITCODE -ne 0) { throw "wsl --set-version $($found.Name) 2 failed" }
}

if (-not $CheckOnly) {
  Write-Host "Installing bubblewrap and writing [interop] enabled=false into /etc/wsl.conf in '$($found.Name)'..." -ForegroundColor Cyan
  $harden = @'
set -eu
if ! command -v bwrap >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bubblewrap
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache bubblewrap
  elif command -v dnf >/dev/null 2>&1; then dnf install -y -q bubblewrap
  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm bubblewrap
  else echo "No supported package manager to install bubblewrap" >&2; exit 1; fi
fi
touch /etc/wsl.conf
if grep -qi '^\[interop\]' /etc/wsl.conf; then
  awk 'BEGIN{s=0;done=0} /^\[/{if(s&&!done){print "enabled=false";print "appendWindowsPath=false";done=1} s=(tolower($0)=="[interop]"); print; next} s && /^[[:space:]]*(enabled|appendWindowsPath)[[:space:]]*=/{next} {print} END{if(s&&!done){print "enabled=false";print "appendWindowsPath=false"}}' /etc/wsl.conf > /tmp/wsl.conf.new && mv /tmp/wsl.conf.new /etc/wsl.conf
else
  printf '\n[interop]\nenabled=false\nappendWindowsPath=false\n' >> /etc/wsl.conf
fi
'@
  & $Wsl -d $found.Name -u root -- sh -c $harden
  if ($LASTEXITCODE -ne 0) { throw "Hardening failed inside '$($found.Name)' (exit $LASTEXITCODE)" }
  & $Wsl --terminate $found.Name 2>&1 | Out-Null
  Start-Sleep 1
}

$conf = (& $Wsl -d $found.Name -- sh -c 'cat /etc/wsl.conf 2>/dev/null || true' 2>&1 | Out-String)
$interopConfOk = Test-InteropDisabled $conf
$probe = (& $Wsl -d $found.Name -- sh -c 'if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then echo INTEROP_ACTIVE; else echo INTEROP_OFF; fi; command -v bwrap >/dev/null 2>&1 && echo BWRAP_OK || echo BWRAP_MISSING' 2>&1 | Out-String)
$interopOff = $probe -match 'INTEROP_OFF'
$bwrapOk = $probe -match 'BWRAP_OK'

Write-Host "Distro: $($found.Name) (WSL $($found.Version))"
Write-Host "  /etc/wsl.conf [interop] enabled=false : $interopConfOk"
Write-Host "  Runtime Windows interop blocked       : $interopOff"
Write-Host "  bubblewrap (bwrap) installed          : $bwrapOk"

if (-not ($interopConfOk -and $interopOff -and $bwrapOk)) {
  Write-Host "NOT READY: run without -CheckOnly or fix the items above." -ForegroundColor Red
  exit 1
}
Write-Host "READY: WSL2 + bubblewrap sandbox '$($found.Name)' is configured." -ForegroundColor Green
