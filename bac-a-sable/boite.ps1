# Fonctions communes du bac à sable (chargées par allumer.ps1, eteindre.ps1, changer-cle.ps1 et les tests).
$ErrorActionPreference = 'Stop'
# PATH relu dans le registre : un raccourci lancé juste après une installation hérite d'un PATH périmé.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$Racine = $PSScriptRoot
$Cfg = Get-Content (Join-Path $Racine 'config.json') -Raw | ConvertFrom-Json
# Chemins de config.json : les variables Windows (%USERPROFILE%…) sont développées.
$Cfg.dossierTravail = [Environment]::ExpandEnvironmentVariables($Cfg.dossierTravail)
$Cfg.drive.sauvegardes = [Environment]::ExpandEnvironmentVariables($Cfg.drive.sauvegardes)
# Outils Linux des projets (outils-projet.ps1), montés en lecture seule sur /outils ; défaut : à côté du dossier de travail.
if (-not $Cfg.PSObject.Properties['outils']) { $Cfg | Add-Member outils (Join-Path (Split-Path $Cfg.dossierTravail) 'outils') }
$Cfg.outils = [Environment]::ExpandEnvironmentVariables($Cfg.outils)
$Docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
if (-not (Test-Path $Docker)) { $Docker = (Get-Command docker -ErrorAction SilentlyContinue).Source }
$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$EtatFichier = Join-Path $env:LOCALAPPDATA 'easy-mcp-bac-a-sable.json'

function Write-Etape($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Stop-AvecErreur($t) { Write-Host "`nERREUR : $t" -ForegroundColor Red; throw $t }

function Invoke-Docker { & $Docker @args; if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "docker $($args -join ' ') a échoué (code $LASTEXITCODE)" } }

function Start-MoteurDocker {
  if (-not $Docker) { Stop-AvecErreur 'Docker Desktop est introuvable : installe-le d''abord.' }
  & $Docker info --format '{{.ServerVersion}}' *> $null
  if ($LASTEXITCODE -eq 0) { return }
  $exe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
  if (-not (Test-Path $exe)) { Stop-AvecErreur 'Docker Desktop.exe introuvable.' }
  # Sans fenêtre : tableau de bord Docker coupé au démarrage, puis moteur lancé par la CLI (repli : exe caché).
  $st = Join-Path $env:APPDATA 'Docker\settings-store.json'
  if (Test-Path $st) { $j = Get-Content $st -Raw | ConvertFrom-Json; $j | Add-Member -Force OpenUIOnStartupDisabled $true; $j | ConvertTo-Json -Depth 20 | Set-Content $st -Encoding utf8 }
  & $Docker desktop start --detach *> $null; if ($LASTEXITCODE -ne 0) { Start-Process $exe -WindowStyle Hidden }
  Write-Host 'Démarrage de Docker Desktop (jusqu''à 2 minutes ; s''il demande une mise à jour, réponds-lui)...'
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep 2
    & $Docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -eq 0) { return }
  }
  Stop-AvecErreur 'Docker Desktop ne répond pas après 2 minutes.'
}

# Cibles que la boîte ne doit JAMAIS joindre : passerelle et DNS du PC, pairs Tailscale, l'hôte lui-même.
function Get-CiblesInterdites {
  $c = [System.Collections.Generic.List[string]]::new()
  Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.NextHop -ne '0.0.0.0') { $c.Add("$($_.NextHop):53"); $c.Add("$($_.NextHop):80") } }
  Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ -match '^(10|172|192\.168|100)\.' } | ForEach-Object { $c.Add("${_}:53") }
  if (Test-Path $Tailscale) {
    & $Tailscale status --json 2>$null | ConvertFrom-Json -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.Self) { $c.Add("$($_.Self.TailscaleIPs[0]):$($Cfg.port)") }
      if ($_.Peer) { $_.Peer.PSObject.Properties.Value | Where-Object { $_.Online } | ForEach-Object { $c.Add("$($_.TailscaleIPs[0]):22") } }
    }
  }
  $c.Add("host.docker.internal:$($Cfg.port)")
  $c | Select-Object -Unique
}

function Remove-Conteneurs {
  & $Docker rm -f $Cfg.conteneurTravail $Cfg.conteneurGarde *> $null
}

function Start-Conteneurs {
  Remove-Conteneurs
  & $Docker image inspect bas-garde:1 *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host 'Construction de l''image de la garde réseau (une seule fois)...'; Invoke-Docker build -q -t bas-garde:1 (Join-Path $Racine 'garde') | Out-Null }
  & $Docker image inspect $Cfg.image *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host "Téléchargement de l'image $($Cfg.image) (une seule fois, quelques minutes)..."; Invoke-Docker pull -q $Cfg.image | Out-Null }
  New-Item -ItemType Directory -Force $Cfg.dossierTravail, (Join-Path $Cfg.outils 'bin') | Out-Null
  Invoke-Docker run -d --name $Cfg.conteneurGarde --cap-drop ALL --cap-add NET_ADMIN --cap-add NET_RAW bas-garde:1 | Out-Null
  for ($i = 0; $i -lt 20; $i++) { & $Docker exec $Cfg.conteneurGarde test -f /tmp/pret *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }
  if ($LASTEXITCODE -ne 0) { & $Docker logs $Cfg.conteneurGarde; Stop-AvecErreur 'la garde réseau n''a pas posé ses règles.' }
  # Capacités : juste ce qu'il faut à apt/npm en root ; jamais docker.sock ; --init ramasse les processus finis.
  Invoke-Docker run -d --name $Cfg.conteneurTravail --init --network "container:$($Cfg.conteneurGarde)" `
    --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID --cap-add SETUID --cap-add SETGID --cap-add KILL `
    --security-opt no-new-privileges --cpus $Cfg.cpus --memory $Cfg.memoire --memory-swap $Cfg.memoire --pids-limit 2048 `
    -v "$($Cfg.dossierTravail):/travail" -v "$($Cfg.volumeCaches):/caches" -v "$($Cfg.outils):/outils:ro" -w /travail `
    -e NPM_CONFIG_CACHE=/caches/npm -e PIP_CACHE_DIR=/caches/pip -e DEBIAN_FRONTEND=noninteractive `
    -e PATH=/outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -e DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 `
    $Cfg.image sleep infinity | Out-Null
}

# Preuve à chaque démarrage : Internet répond, aucune cible interdite ne répond. Sinon on arrête tout.
function Test-Isolement {
  $cibles = Get-CiblesInterdites
  $script = 'probe(){ timeout 5 bash -c "</dev/tcp/$1/$2" 2>/dev/null && echo "OUVERT $1:$2" || echo "ferme $1:$2"; }; probe google.com 443; ' +
    (($cibles | ForEach-Object { $h, $p = $_ -split ':'; "probe $h $p;" }) -join ' ')
  $res = & $Docker exec $Cfg.conteneurTravail bash -c $script 2>&1
  $res | ForEach-Object { Write-Host "  $_" }
  if (-not ($res -match '^OUVERT google\.com:443')) { Stop-AvecErreur 'Internet ne répond pas depuis la boîte.' }
  $fuites = $res | Where-Object { $_ -match '^OUVERT' -and $_ -notmatch 'google\.com' }
  if ($fuites) { Remove-Conteneurs; Stop-AvecErreur "la boîte joint le réseau de l'ordinateur ($($fuites -join ', ')) : arrêt par sécurité." }
}

function Get-Etat { if (Test-Path $EtatFichier) { Get-Content $EtatFichier -Raw | ConvertFrom-Json } }
function Set-Etat($o) { $o | ConvertTo-Json | Set-Content $EtatFichier -Encoding utf8 }

# Synchro Drive par barrière (rclone bisync), seulement si configurée ; sinon on le dit, sans rien faire.
function Sync-Drive([string]$Sens) {
  if (-not $Cfg.drive.distant) { Write-Host '  Synchro Drive non configurée (config.json : drive.distant vide) : rien de copié.' -ForegroundColor Yellow; return }
  $rclone = (Get-Command rclone -ErrorAction SilentlyContinue).Source
  if (-not $rclone) { Stop-AvecErreur 'rclone est introuvable alors que la synchro Drive est configurée.' }
  $date = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
  $sv = $Cfg.drive.sauvegardes
  $commun = @('bisync', $Cfg.dossierTravail, $Cfg.drive.distant, '--resilient', '--recover', '--max-lock', '15m',
    '--max-delete', [string]$Cfg.drive.maxSuppressions, '--drive-skip-gdocs', '--create-empty-src-dirs',
    '--exclude', 'desktop.ini', '--exclude', '~$*', '--exclude', '*.tmp', '--exclude', 'node_modules/**',
    '--backup-dir1', (Join-Path $sv "local\$date"), '--backup-dir2', "$($Cfg.drive.distant)-sauvegardes/$date", '-v')
  if (-not (Test-Path (Join-Path $sv 'premiere-synchro-faite'))) {
    Write-Host '  Première synchro : --resync (une seule fois, jamais automatique ensuite).'
    & $rclone @commun --resync
    if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "première synchro Drive en échec (code $LASTEXITCODE) : rien n'est supprimé, regarde le message ci-dessus." }
    New-Item -ItemType Directory -Force $sv | Out-Null; New-Item -ItemType File (Join-Path $sv 'premiere-synchro-faite') | Out-Null
    return
  }
  & $rclone @commun
  if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "synchro Drive ($Sens) en échec (code $LASTEXITCODE). Ne relance pas avec --resync sans avoir lu le message : tes fichiers écrasés ou effacés sont dans $sv." }
}
