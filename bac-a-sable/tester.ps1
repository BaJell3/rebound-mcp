# Full sandbox test without tunnel: Docker, box + guard, isolation proof, relay test (test-bac-a-sable.js), then cleanup.
param([switch]$GarderDocker)
. (Join-Path $PSScriptRoot 'boite.ps1')
# Disposable folder: test writes and deletes files, never inside the real working folder (Drive-synced).
$Cfg.dossierTravail = Join-Path $env:TEMP 'bac-a-sable-test'
$code = 1
try {
  Start-MoteurDocker
  Start-Conteneurs
  Write-Etape 'Isolation'
  Test-Isolement
  Write-Etape 'rebound-mcp relay'
  & node (Join-Path (Split-Path $Racine) 'test-bac-a-sable.js') $Cfg.conteneurTravail $Cfg.dossierTravail
  $code = $LASTEXITCODE
} catch { Write-Host $_.Exception.Message -ForegroundColor Red }
finally { Remove-Conteneurs }
exit $code
