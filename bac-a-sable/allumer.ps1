# Starts the sandbox: pull Drive sync, Docker or WSL2+bubblewrap, isolation check, Easy MCP, Funnel.
# -Dossier: shared folder for this run (default: dossierTravail in config.json). Drive sync only applies
# to the configured working folder (mirror deletes files: never run on an arbitrary project folder).
param([switch]$SansPause, [string]$Dossier)
. (Join-Path $PSScriptRoot 'boite.ps1')
$echec = $false
try {
  if ((Get-Etat) -and (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue)) { Stop-AvecErreur 'the sandbox appears to be already running (run stop first).' }
  $dossierConfig = [IO.Path]::GetFullPath($Cfg.dossierTravail).TrimEnd('\')
  if ($Dossier) {
    $d = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($Dossier)).TrimEnd('\')
    if (-not (Test-Path -LiteralPath $d -PathType Container)) { Stop-AvecErreur "folder not found: $d" }
    $Cfg.dossierTravail = $d
  }
  $synchro = [IO.Path]::GetFullPath($Cfg.dossierTravail).TrimEnd('\') -eq $dossierConfig
  Write-Etape '1/5 Sync from Drive'
  if ($synchro) { Sync-Drive 'pull' } else { Write-Host "  Selected folder ($($Cfg.dossierTravail)): skipping Drive sync (reserved for configured working folder)." -ForegroundColor Yellow }
  Write-Etape '1b Project tools (rokit.toml, pwsh) for /outils/bin'
  # Failure prints in red without blocking startup: the box still works, only those tools will be missing.
  try { & (Join-Path $Racine 'outils-projet.ps1') -Dossier $Cfg.dossierTravail -Cible $Cfg.outils }
  catch { Write-Host "  Project tools not prepared: $($_.Exception.Message)" -ForegroundColor Red }
  $wslMode = Test-MoteurWsl
  if ($wslMode) {
    Write-Etape "2/5 WSL2 + bubblewrap ($($Cfg.wslDistro))"
    Test-WslPret
    Write-Etape '3/5 Workspace & tools check'
    New-Item -ItemType Directory -Force $Cfg.dossierTravail, (Join-Path $Cfg.outils 'bin') | Out-Null
    Write-Host "  Lightweight WSL2+bwrap mode (no Docker Desktop, network=$(Get-WslReseauEffectif))."
    Write-Etape '4/5 Isolation proof (bubblewrap)'
    Test-IsolementWsl
  } else {
    Write-Etape '2/5 Docker'
    Start-MoteurDocker
    Write-Etape '3/5 Sandbox and network guard'
    Start-Conteneurs
    Write-Etape '4/5 Isolation proof'
    Test-Isolement
  }
  Write-Etape '5/5 rebound-mcp + Funnel'
  if (-not (Test-Path $Tailscale)) { Stop-AvecErreur 'Tailscale not found.' }
  $env:Path = "$(Split-Path $Tailscale);$env:Path"
  if ($wslMode) {
    $env:EASY_MCP_SANDBOX_ENGINE = 'wsl-bwrap'
    $env:EASY_MCP_SANDBOX = $Cfg.wslDistro
    $env:EASY_MCP_SANDBOX_WSL_NET = (Get-WslReseauEffectif)
    $env:EASY_MCP_SANDBOX_TOOLS_DIR = $Cfg.outils
  } else {
    $env:EASY_MCP_SANDBOX_ENGINE = 'docker'
    $env:EASY_MCP_SANDBOX = $Cfg.conteneurTravail
    Remove-Item Env:EASY_MCP_SANDBOX_WSL_NET, Env:EASY_MCP_SANDBOX_TOOLS_DIR -ErrorAction SilentlyContinue
  }
  if ($Cfg.autoriserReseauLocal -eq $true) { $env:EASY_MCP_ALLOW_PRIVATE_NET = '1' } else { Remove-Item Env:EASY_MCP_ALLOW_PRIVATE_NET -ErrorAction SilentlyContinue }
  if ($Cfg.worktreeParSeance -eq $true) { $env:EASY_MCP_WORKTREE_ISOLATION = '1' } else { Remove-Item Env:EASY_MCP_WORKTREE_ISOLATION -ErrorAction SilentlyContinue }
  $node = (Get-Command node -ErrorAction Stop).Source
  $p = Start-Process $node -ArgumentList @((Join-Path (Split-Path $Racine) 'easy-mcp.js'), "`"$($Cfg.dossierTravail)`"", '--port', $Cfg.port, '--funnel', '--enable-shell', '--no-open') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $env:TEMP 'easy-mcp-bac.log') -RedirectStandardError (Join-Path $env:TEMP 'easy-mcp-bac.err')
  Set-Etat @{ easyMcpPid = $p.Id; allumeLe = (Get-Date).ToString('s'); dossier = $Cfg.dossierTravail; synchro = $synchro; moteur = if ($wslMode) { 'wsl-bwrap' } else { 'docker' }; wslDistro = if ($wslMode) { $Cfg.wslDistro } else { '' } }
  $lien = $null
  for ($i = 0; $i -lt 30 -and -not $lien; $i++) {
    Start-Sleep 1
    $st = & $Tailscale funnel status 2>$null | Out-String
    if ($st -match '(https://\S+\.ts\.net)' -and (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue)) { $lien = $Matches[1] }
  }
  if (-not $lien) { Stop-AvecErreur 'Funnel or rebound-mcp did not start (run "tailscale funnel status" to inspect).' }
  $jeton = (Get-Content (Join-Path $HOME '.easy-mcp\token') -Raw).Trim()
  Set-Clipboard "$lien/mcp/$jeton"
  Write-Host "`nSandbox running. MCP link copied to clipboard (already active in Gemini if the key has not changed)." -ForegroundColor Green
  Write-Host 'To stop everything: click "Stop" in the "rebound-mcp" window.'
} catch {
  $echec = $true
  Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Startup failed; run stop to clean up.' -ForegroundColor Red
}
if (-not $SansPause) { Read-Host "`nPress Enter to close this window" }
if ($echec) { exit 1 }
