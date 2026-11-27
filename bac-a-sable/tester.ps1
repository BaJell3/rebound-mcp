# Test complet sans tunnel : Docker, boîte + garde, preuve d'isolement, test du relais (test-bac-a-sable.js), puis nettoyage.
param([switch]$GarderDocker)
. (Join-Path $PSScriptRoot 'boite.ps1')
# Dossier jetable : le test écrit et efface des fichiers, jamais dans le vrai dossier de travail (synchronisé avec Drive).
$Cfg.dossierTravail = Join-Path $env:TEMP 'bac-a-sable-test'
$code = 1
try {
  Start-MoteurDocker
  Start-Conteneurs
  Write-Etape 'Isolement'
  Test-Isolement
  Write-Etape 'Relais Easy MCP'
  & node (Join-Path (Split-Path $Racine) 'test-bac-a-sable.js') $Cfg.conteneurTravail $Cfg.dossierTravail
  $code = $LASTEXITCODE
} catch { Write-Host $_.Exception.Message -ForegroundColor Red }
finally { Remove-Conteneurs }
exit $code
