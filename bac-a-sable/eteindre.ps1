# Éteint tout : Funnel, Easy MCP, boîte et garde, synchro poussée, Docker Desktop, WSL. Puis le prouve.
param([switch]$SansPause, [switch]$GarderDocker)
. (Join-Path $PSScriptRoot 'boite.ps1')
$ErrorActionPreference = 'Continue'
Write-Etape '1/5 Funnel'
if (Test-Path $Tailscale) { & $Tailscale funnel reset 2>&1 | Out-Null }
Write-Etape '2/5 Easy MCP'
$e = Get-Etat
$pids = @()
if ($e -and $e.easyMcpPid) { $pids += $e.easyMcpPid }
$pids += (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue).OwningProcess
foreach ($id in ($pids | Select-Object -Unique)) { if ($id) { & taskkill /PID $id /T /F 2>&1 | Out-Null } }
Write-Etape '3/5 Boîte et garde'
if ($Docker) { & $Docker info *> $null; if ($LASTEXITCODE -eq 0) { Remove-Conteneurs } }
Write-Etape '4/5 Synchro vers Drive'
if ($e -and $e.PSObject.Properties['synchro'] -and -not $e.synchro) { Write-Host "  Pas de synchro : le dossier partagé ($($e.dossier)) n'est pas le dossier de travail configuré." }
else { try { Sync-Drive 'apres' } catch { Write-Host '  (synchro non faite : voir le message ci-dessus ; tes fichiers restent dans le dossier de travail)' -ForegroundColor Yellow } }
Write-Etape '5/5 Docker Desktop et WSL'
# Docker Desktop gardé si d'autres conteneurs (pas ceux du bac à sable, déjà supprimés) tournent : un autre usage casserait.
if (-not $GarderDocker -and (Test-Path $Docker)) {
  & $Docker info *> $null
  if ($LASTEXITCODE -eq 0) {
    $autres = @(& $Docker ps --format '{{.Names}}' 2>$null | Where-Object { $_ -and $_ -notin $Cfg.conteneurTravail, $Cfg.conteneurGarde })
    if ($autres.Count) { $GarderDocker = $true; Write-Host "  Docker Desktop gardé : d'autres conteneurs tournent ($($autres -join ', '))." -ForegroundColor Yellow }
  }
}
if (-not $GarderDocker) {
  Get-Process 'Docker Desktop', 'com.docker.backend', 'com.docker.build', 'docker-sandbox' -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep 2
  & wsl.exe --shutdown 2>&1 | Out-Null
}
Remove-Item $EtatFichier -ErrorAction SilentlyContinue

Write-Etape 'Vérification'
Start-Sleep 2
$ok = $true
$port = Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue
if ($port) { $ok = $false; Write-Host "  port $($Cfg.port) encore ouvert" -ForegroundColor Red } else { Write-Host "  port $($Cfg.port) fermé" }
if (Test-Path $Tailscale) { $fs = & $Tailscale funnel status 2>&1 | Out-String; if ($fs -match 'Funnel on') { $ok = $false; Write-Host '  Funnel encore allumé' -ForegroundColor Red } else { Write-Host '  Funnel coupé' } }
if (-not $GarderDocker) {
  $restes = Get-Process 'Docker Desktop', 'com.docker.backend', 'docker-sandbox', 'vmmem', 'vmmemWSL' -ErrorAction SilentlyContinue
  if ($restes) { $ok = $false; Write-Host "  encore actifs : $(($restes.Name | Select-Object -Unique) -join ', ')" -ForegroundColor Red } else { Write-Host '  Docker et WSL arrêtés' }
}
if ($ok) { Write-Host "`nTout est éteint." -ForegroundColor Green } else { Write-Host "`nIl reste quelque chose d'allumé (voir ci-dessus)." -ForegroundColor Red }
if (-not $SansPause) { Read-Host "`nEntrée pour fermer cette fenêtre" }
if (-not $ok) { exit 1 }
