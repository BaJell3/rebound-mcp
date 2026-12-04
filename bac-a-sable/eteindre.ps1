# Stops everything: Funnel, Easy MCP, sandbox + guard, push sync, Docker Desktop, WSL. Then verifies.
param([switch]$SansPause, [switch]$GarderDocker)
. (Join-Path $PSScriptRoot 'boite.ps1')
$ErrorActionPreference = 'Continue'
Write-Etape '1/5 Funnel'
if (Test-Path $Tailscale) {
  $fsBefore = & $Tailscale funnel status 2>&1 | Out-String
  $curPort = $null
  foreach ($ln in ($fsBefore -split "`r?`n")) {
    if ($ln -match '^https://[^/\s:]+(?::(\d+))?') { $curPort = if ($Matches[1]) { $Matches[1] } else { '443' } }
    elseif ($curPort -and $ln -match "^\|\-\-\s+(\S+)\s+proxy\s+https?://(?:127\.0\.0\.1|localhost):$($Cfg.port)\b") {
      $mPath = $Matches[1]
      if ($mPath -and $mPath -ne '/') { & $Tailscale funnel "--https=$curPort" "--set-path=$mPath" off 2>&1 | Out-Null }
      else { & $Tailscale funnel "--https=$curPort" off 2>&1 | Out-Null }
    }
  }
}
Write-Etape '2/5 rebound-mcp'
$e = Get-Etat
$pids = @()
if ($e -and $e.easyMcpPid) { $pids += $e.easyMcpPid }
$pids += (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue).OwningProcess
foreach ($id in ($pids | Select-Object -Unique)) { if ($id) { & taskkill /PID $id /T /F 2>&1 | Out-Null } }
$runningWsl = if ($e -and $e.PSObject.Properties['moteur'] -and $e.moteur) { ([string]$e.moteur).ToLowerInvariant() -eq 'wsl-bwrap' } else { Test-MoteurWsl }
$targetWsl = if ($e -and $e.PSObject.Properties['wslDistro'] -and $e.wslDistro) { [string]$e.wslDistro } else { [string]$Cfg.wslDistro }
if ($runningWsl) {
  Write-Etape "3/5 Terminate WSL2 sandbox distro ($targetWsl)"
  & $WslExe --terminate $targetWsl 2>&1 | Out-Null
  $GarderDocker = $true
} else {
  Write-Etape '3/5 Sandbox and guard'
  if ($Docker) { & $Docker info *> $null; if ($LASTEXITCODE -eq 0) { Remove-Conteneurs } }
}
Write-Etape '4/5 Sync to Drive'
if ($e -and $e.PSObject.Properties['synchro'] -and -not $e.synchro) { Write-Host "  Skipping sync: shared folder ($($e.dossier)) is not the configured working folder." }
else { try { Sync-Drive 'push' } catch { Write-Host '  (sync skipped: see message above; your files remain in the working folder)' -ForegroundColor Yellow } }
if ($runningWsl) {
  Write-Etape '5/5 WSL2 cleanup (Docker untouched)'
  Write-Host "  WSL2 distro '$targetWsl' terminated without touching Docker Desktop."
} else {
  Write-Etape '5/5 Docker Desktop and WSL'
  # Keep Docker Desktop running if other containers (not sandbox containers, already removed) are running.
  if (-not $GarderDocker -and (Test-Path $Docker)) {
    & $Docker info *> $null
    if ($LASTEXITCODE -eq 0) {
      $autres = @(& $Docker ps --format '{{.Names}}' 2>$null | Where-Object { $_ -and $_ -notin $Cfg.conteneurTravail, $Cfg.conteneurGarde })
      if ($autres.Count) { $GarderDocker = $true; Write-Host "  Keeping Docker Desktop running: other containers are active ($($autres -join ', '))." -ForegroundColor Yellow }
    }
  }
  if (-not $GarderDocker) {
    Get-Process 'Docker Desktop', 'com.docker.backend', 'com.docker.build', 'docker-sandbox' -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep 2
    & wsl.exe --shutdown 2>&1 | Out-Null
  }
}
Remove-Item $EtatFichier -ErrorAction SilentlyContinue

Write-Etape 'Verification'
Start-Sleep 2
$ok = $true
$port = Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue
if ($port) { $ok = $false; Write-Host "  port $($Cfg.port) still open" -ForegroundColor Red } else { Write-Host "  port $($Cfg.port) closed" }
if (Test-Path $Tailscale) {
  $fs = & $Tailscale funnel status 2>&1 | Out-String
  if ($fs -match "proxy\s+https?://(?:127\.0\.0\.1|localhost):$($Cfg.port)\b") { $ok = $false; Write-Host '  Funnel still active' -ForegroundColor Red }
  else { Write-Host '  Funnel stopped' }
}
if (-not $GarderDocker) {
  $restes = Get-Process 'Docker Desktop', 'com.docker.backend', 'docker-sandbox', 'vmmem', 'vmmemWSL' -ErrorAction SilentlyContinue
  if ($restes) { $ok = $false; Write-Host "  still running: $(($restes.Name | Select-Object -Unique) -join ', ')" -ForegroundColor Red } else { Write-Host '  Docker and WSL stopped' }
}
if ($ok) { Write-Host "`nEverything is stopped." -ForegroundColor Green } else { Write-Host "`nSomething is still running (see above)." -ForegroundColor Red }
if (-not $SansPause) { Read-Host "`nPress Enter to close this window" }
if (-not $ok) { exit 1 }
