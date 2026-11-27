# Allume le bac à sable : synchro tirée, Docker, garde + travail, preuve d'isolement, Easy MCP, Funnel.
# -Dossier : dossier partagé pour cet allumage (défaut : dossierTravail de config.json). La synchro Drive ne vaut que
# pour le dossier de travail configuré (miroir qui efface : jamais sur un dossier de projet quelconque).
param([switch]$SansPause, [string]$Dossier)
. (Join-Path $PSScriptRoot 'boite.ps1')
$echec = $false
try {
  if ((Get-Etat) -and (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue)) { Stop-AvecErreur 'le bac à sable semble déjà allumé (lance d''abord « éteindre »).' }
  $dossierConfig = [IO.Path]::GetFullPath($Cfg.dossierTravail).TrimEnd('\')
  if ($Dossier) {
    $d = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($Dossier)).TrimEnd('\')
    if (-not (Test-Path -LiteralPath $d -PathType Container)) { Stop-AvecErreur "dossier introuvable : $d" }
    $Cfg.dossierTravail = $d
  }
  $synchro = [IO.Path]::GetFullPath($Cfg.dossierTravail).TrimEnd('\') -eq $dossierConfig
  Write-Etape '1/5 Synchro depuis Drive'
  if ($synchro) { Sync-Drive 'avant' } else { Write-Host "  Dossier choisi ($($Cfg.dossierTravail)) : pas de synchro Drive (réservée au dossier de travail configuré)." -ForegroundColor Yellow }
  Write-Etape '1 bis Outils du projet (rokit.toml, pwsh) pour /outils/bin'
  # Échec dit en rouge sans bloquer l'allumage : la boîte marche, seuls ces outils manqueront (Gemini le verra).
  try { & (Join-Path $Racine 'outils-projet.ps1') -Dossier $Cfg.dossierTravail -Cible $Cfg.outils }
  catch { Write-Host "  Outils du projet non préparés : $($_.Exception.Message)" -ForegroundColor Red }
  Write-Etape '2/5 Docker'
  Start-MoteurDocker
  Write-Etape '3/5 Boîte et garde réseau'
  Start-Conteneurs
  Write-Etape '4/5 Preuve d''isolement'
  Test-Isolement
  Write-Etape '5/5 Easy MCP + Funnel'
  if (-not (Test-Path $Tailscale)) { Stop-AvecErreur 'Tailscale est introuvable.' }
  $env:Path = "$(Split-Path $Tailscale);$env:Path"
  $env:EASY_MCP_SANDBOX = $Cfg.conteneurTravail
  $node = (Get-Command node -ErrorAction Stop).Source
  $p = Start-Process $node -ArgumentList @((Join-Path (Split-Path $Racine) 'easy-mcp.js'), "`"$($Cfg.dossierTravail)`"", '--port', $Cfg.port, '--funnel', '--enable-shell', '--no-open') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $env:TEMP 'easy-mcp-bac.log') -RedirectStandardError (Join-Path $env:TEMP 'easy-mcp-bac.err')
  Set-Etat @{ easyMcpPid = $p.Id; allumeLe = (Get-Date).ToString('s'); dossier = $Cfg.dossierTravail; synchro = $synchro }
  $lien = $null
  for ($i = 0; $i -lt 30 -and -not $lien; $i++) {
    Start-Sleep 1
    $st = & $Tailscale funnel status 2>$null | Out-String
    if ($st -match '(https://\S+\.ts\.net)' -and (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue)) { $lien = $Matches[1] }
  }
  if (-not $lien) { Stop-AvecErreur 'Funnel ou Easy MCP n''a pas démarré (lance « tailscale funnel status » pour voir pourquoi).' }
  $jeton = (Get-Content (Join-Path $HOME '.easy-mcp\token') -Raw).Trim()
  Set-Clipboard "$lien/mcp/$jeton"
  Write-Host "`nBac à sable allumé. Lien MCP copié dans le presse-papiers (déjà collé dans Gemini si la clé n'a pas changé)." -ForegroundColor Green
  Write-Host 'Pour tout arrêter : bouton « Éteindre » de la fenêtre « Easy MCP ».'
} catch {
  $echec = $true
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Le démarrage a échoué ; lance « éteindre » pour tout nettoyer.' -ForegroundColor Red
}
if (-not $SansPause) { Read-Host "`nEntrée pour fermer cette fenêtre" }
if ($echec) { exit 1 }
