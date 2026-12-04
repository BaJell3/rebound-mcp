# Shared sandbox helpers (loaded by allumer.ps1, eteindre.ps1, changer-cle.ps1 and tests).
$ErrorActionPreference = 'Stop'
# Re-read PATH from registry: a shortcut launched right after setup inherits a stale PATH.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$Racine = $PSScriptRoot
$Cfg = Get-Content (Join-Path $Racine 'config.json') -Raw | ConvertFrom-Json
# Paths in config.json: expand Windows environment variables (%USERPROFILE%...).
$Cfg.dossierTravail = [Environment]::ExpandEnvironmentVariables($Cfg.dossierTravail)
$Cfg.drive.sauvegardes = [Environment]::ExpandEnvironmentVariables($Cfg.drive.sauvegardes)
# Linux project tools (outils-projet.ps1), mounted read-only at /outils; default: next to dossierTravail.
if (-not $Cfg.PSObject.Properties['outils']) { $Cfg | Add-Member outils (Join-Path (Split-Path $Cfg.dossierTravail) 'outils') }
$Cfg.outils = [Environment]::ExpandEnvironmentVariables($Cfg.outils)
if (-not $Cfg.PSObject.Properties['moteur'] -or -not $Cfg.moteur) { $Cfg | Add-Member -Force moteur 'docker' }
if (-not $Cfg.PSObject.Properties['wslDistro'] -or -not $Cfg.wslDistro) { $Cfg | Add-Member -Force wslDistro 'rebound-sandbox' }
if (-not $Cfg.PSObject.Properties['wslReseau'] -or -not $Cfg.wslReseau) { $Cfg | Add-Member -Force wslReseau 'none' }
$Docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
if (-not (Test-Path $Docker)) { $Docker = (Get-Command docker -ErrorAction SilentlyContinue).Source }
$WslExe = if ($env:EASY_MCP_WSL) { $env:EASY_MCP_WSL } else { 'wsl.exe' }
$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$EtatFichier = Join-Path $env:LOCALAPPDATA 'easy-mcp-bac-a-sable.json'

function Test-MoteurWsl { return ([string]$Cfg.moteur).Trim().ToLowerInvariant() -eq 'wsl-bwrap' }
function Get-WslReseauEffectif {
  if ($Cfg.autoriserReseauLocal -eq $true -or ([string]$Cfg.wslReseau).Trim().ToLowerInvariant() -eq 'shared') { return 'shared' }
  return 'none'
}
function Convert-ToWslPath([string]$WinPath) {
  $p = $WinPath -replace '^\\\\\?\\', ''
  if ($p -match '^([A-Za-z]):[\\/]?(.*)$') {
    $drv = $Matches[1].ToLowerInvariant()
    $rest = ($Matches[2] -replace '\\', '/').TrimStart('/')
    if ($rest) { return "/mnt/$drv/$rest" }
    return "/mnt/$drv"
  }
  return ($p -replace '\\', '/')
}

function Write-Etape($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Stop-AvecErreur($t) { Write-Host "`nERROR: $t" -ForegroundColor Red; throw $t }

function Invoke-Docker { & $Docker @args; if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "docker $($args -join ' ') failed (exit code $LASTEXITCODE)" } }

function Start-MoteurDocker {
  if (-not $Docker) { Stop-AvecErreur 'Docker Desktop not found: install it first.' }
  & $Docker info --format '{{.ServerVersion}}' *> $null
  if ($LASTEXITCODE -eq 0) { return }
  $exe = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
  if (-not (Test-Path $exe)) { Stop-AvecErreur 'Docker Desktop.exe not found.' }
  # Headless launch: disable Docker dashboard on startup, then start engine via CLI (fallback: hidden exe).
  $st = Join-Path $env:APPDATA 'Docker\settings-store.json'
  if (Test-Path $st) { $j = Get-Content $st -Raw | ConvertFrom-Json; $j | Add-Member -Force OpenUIOnStartupDisabled $true; $j | ConvertTo-Json -Depth 20 | Set-Content $st -Encoding utf8 }
  & $Docker desktop start --detach *> $null; if ($LASTEXITCODE -ne 0) { Start-Process $exe -WindowStyle Hidden }
  Write-Host 'Starting Docker Desktop (up to 2 minutes; if it asks for an update, respond to it)...'
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep 2
    & $Docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -eq 0) { return }
  }
  Stop-AvecErreur 'Docker Desktop did not respond after 2 minutes.'
}

# Targets the box must NEVER reach: PC gateway and DNS, Tailscale peers, the host itself.
function Get-CiblesInterdites {
  $c = [System.Collections.Generic.List[string]]::new()
  Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.NextHop -ne '0.0.0.0') { $c.Add("$($_.NextHop):53"); $c.Add("$($_.NextHop):80") } }
  Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.ServerAddresses } | Where-Object { $_ -match '^(10|172|192\.168|100)\.' } | ForEach-Object { $c.Add("${_}:53") }
  if (Test-Path $Tailscale) {
    & $Tailscale status --json 2>$null | ConvertFrom-Json -ErrorAction SilentlyContinue | ForEach-Object {
      # IPv4 only: TailscaleIPs order varies (IPv6 can come first) and the guard drops all IPv6 anyway.
      if ($_.Self) { $_.Self.TailscaleIPs | Where-Object { $_ -match '\.' } | ForEach-Object { $c.Add("${_}:$($Cfg.port)") } }
      if ($_.Peer) { $_.Peer.PSObject.Properties.Value | Where-Object { $_.Online } | ForEach-Object { $_.TailscaleIPs | Where-Object { $_ -match '\.' } | ForEach-Object { $c.Add("${_}:22") } } }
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
  & $Docker image inspect $Cfg.image *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host "Pulling image $($Cfg.image) (one-time, a few minutes)..."; Invoke-Docker pull -q $Cfg.image | Out-Null }
  New-Item -ItemType Directory -Force $Cfg.dossierTravail, (Join-Path $Cfg.outils 'bin') | Out-Null
  if ($Cfg.autoriserReseauLocal -eq $true) {
    Write-Host '  Local network mode ON (autoriserReseauLocal): skipping network guard container.' -ForegroundColor Yellow
    Invoke-Docker run -d --name $Cfg.conteneurTravail --init --add-host=host.docker.internal:host-gateway `
      --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID --cap-add SETUID --cap-add SETGID --cap-add KILL `
      --security-opt no-new-privileges --cpus $Cfg.cpus --memory $Cfg.memoire --memory-swap $Cfg.memoire --pids-limit 2048 `
      -v "$($Cfg.dossierTravail):/travail" -v "$($Cfg.volumeCaches):/caches" -v "$($Cfg.outils):/outils:ro" -w /travail `
      -e NPM_CONFIG_CACHE=/caches/npm -e PIP_CACHE_DIR=/caches/pip -e DEBIAN_FRONTEND=noninteractive `
      -e PATH=/outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -e DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 `
      $Cfg.image sleep infinity | Out-Null
    return
  }
  & $Docker image inspect bas-garde:1 *> $null
  if ($LASTEXITCODE -ne 0) { Write-Host 'Building network guard image (one-time)...'; Invoke-Docker build -q -t bas-garde:1 (Join-Path $Racine 'garde') | Out-Null }
  Invoke-Docker run -d --name $Cfg.conteneurGarde --cap-drop ALL --cap-add NET_ADMIN --cap-add NET_RAW bas-garde:1 | Out-Null
  for ($i = 0; $i -lt 20; $i++) { & $Docker exec $Cfg.conteneurGarde test -f /tmp/pret *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }
  if ($LASTEXITCODE -ne 0) { & $Docker logs $Cfg.conteneurGarde; Stop-AvecErreur 'network guard failed to apply firewall rules.' }
  # Capabilities: only what apt/npm need as root; never docker.sock; --init reaps finished processes.
  Invoke-Docker run -d --name $Cfg.conteneurTravail --init --network "container:$($Cfg.conteneurGarde)" `
    --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID --cap-add SETUID --cap-add SETGID --cap-add KILL `
    --security-opt no-new-privileges --cpus $Cfg.cpus --memory $Cfg.memoire --memory-swap $Cfg.memoire --pids-limit 2048 `
    -v "$($Cfg.dossierTravail):/travail" -v "$($Cfg.volumeCaches):/caches" -v "$($Cfg.outils):/outils:ro" -w /travail `
    -e NPM_CONFIG_CACHE=/caches/npm -e PIP_CACHE_DIR=/caches/pip -e DEBIAN_FRONTEND=noninteractive `
    -e PATH=/outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin -e DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 `
    $Cfg.image sleep infinity | Out-Null
}

# Proof on every startup: Internet works, no forbidden target responds (unless local network is allowed).
function Test-Isolement {
  $cibles = if ($Cfg.autoriserReseauLocal -eq $true) { @() } else { Get-CiblesInterdites }
  $script = 'probe(){ timeout 5 bash -c "</dev/tcp/$1/$2" 2>/dev/null && echo "OPEN $1:$2" || echo "closed $1:$2"; }; probe google.com 443; ' +
    (($cibles | ForEach-Object { $h, $p = $_ -split ':'; "probe $h $p;" }) -join ' ')
  $res = & $Docker exec $Cfg.conteneurTravail bash -c $script 2>&1
  $res | ForEach-Object { Write-Host "  $_" }
  if (-not ($res -match '^OPEN google\.com:443')) { Stop-AvecErreur 'Internet is unreachable from inside the sandbox.' }
  if ($Cfg.autoriserReseauLocal -eq $true) {
    Write-Host '  Local network access allowed (autoriserReseauLocal=true): LAN/Tailscale isolation check skipped.' -ForegroundColor Yellow
    return
  }
  $fuites = $res | Where-Object { $_ -match '^OPEN' -and $_ -notmatch 'google\.com' }
  if ($fuites) { Remove-Conteneurs; Stop-AvecErreur "the sandbox can reach the host network ($($fuites -join ', ')): aborting for safety." }
}

function Test-WslPret {
  & (Join-Path $Racine 'installer-wsl.ps1') -Distro $Cfg.wslDistro -CheckOnly
  if ($LASTEXITCODE -ne 0) {
    Stop-AvecErreur "WSL2 + bubblewrap distro '$($Cfg.wslDistro)' is not ready. Run bac-a-sable/installer-wsl.ps1 -Distro $($Cfg.wslDistro)."
  }
}

function Test-IsolementWsl {
  New-Item -ItemType Directory -Force $Cfg.dossierTravail, (Join-Path $Cfg.outils 'bin') | Out-Null
  $unshareNet = if ((Get-WslReseauEffectif) -eq 'none') { '1' } else { '0' }
  $wslWork = Convert-ToWslPath $Cfg.dossierTravail
  $wslTools = Convert-ToWslPath $Cfg.outils
  $launcher = 'set -eu; WORKDIR="$1"; CWD="$2"; TOOLS="$3"; UNSHARE_NET="$4"; CMD="$5"; set -- --die-with-parent --new-session --unshare-pid --unshare-ipc --unshare-uts --unshare-cgroup-try; if [ "$UNSHARE_NET" = "1" ]; then set -- "$@" --unshare-net; fi; for d in /usr /bin /sbin /lib /lib64 /etc; do if [ -L "$d" ]; then set -- "$@" --symlink "$(readlink "$d")" "$d"; elif [ -d "$d" ]; then set -- "$@" --ro-bind "$d" "$d"; fi; done; set -- "$@" --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs /home/sandbox --dir /travail --bind "$WORKDIR" /travail; if [ -n "$TOOLS" ] && [ -d "$TOOLS" ]; then set -- "$@" --dir /outils --ro-bind "$TOOLS" /outils; fi; exec bwrap "$@" --clearenv --setenv PATH /outils/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin --setenv HOME /home/sandbox --setenv TMPDIR /tmp --chdir "$CWD" -- sh -c "$CMD"'
  $probe = 'test -d /travail && echo WORK_OK || echo WORK_FAIL; test -e /mnt/c && echo MNT_LEAK || echo MNT_HIDDEN; command -v powershell.exe >/dev/null 2>&1 && echo INTEROP_LEAK || echo INTEROP_HIDDEN; if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ -e /proc/sys/fs/binfmt_misc/WSLInterop-late ]; then echo BINFMT_LEAK; else echo BINFMT_HIDDEN; fi; if timeout 3 sh -c "exec 3<>/dev/tcp/1.1.1.1/443" 2>/dev/null; then echo NET_OPEN; else echo NET_CLOSED; fi'
  $res = & $WslExe -d $Cfg.wslDistro -- sh -c $launcher sh $wslWork '/travail' $wslTools $unshareNet $probe 2>&1
  $res | ForEach-Object { Write-Host "  $_" }
  if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "bubblewrap isolation probe failed (exit $LASTEXITCODE)." }
  if (-not ($res -match '^WORK_OK$')) { Stop-AvecErreur 'Working folder /travail is unreachable inside bubblewrap.' }
  if ($res -match '^MNT_LEAK$') { Stop-AvecErreur 'Host /mnt/c leaked inside bubblewrap: aborting for safety.' }
  if ($res -match '^(INTEROP_LEAK|BINFMT_LEAK)$') { Stop-AvecErreur 'Windows interop leaked inside bubblewrap: aborting for safety.' }
  if ($unshareNet -eq '1' -and ($res -match '^NET_OPEN$')) { Stop-AvecErreur 'Network reachable despite wslReseau=none (--unshare-net): aborting for safety.' }
}

function Get-Etat { if (Test-Path $EtatFichier) { Get-Content $EtatFichier -Raw | ConvertFrom-Json } }
function Set-Etat($o) { $o | ConvertTo-Json | Set-Content $EtatFichier -Encoding utf8 }

# Drive sync via rclone bisync, only when configured; otherwise log and skip.
function Sync-Drive([string]$Sens) {
  if (-not $Cfg.drive.distant) { Write-Host '  Drive sync not configured (config.json: drive.distant empty): skipping.' -ForegroundColor Yellow; return }
  $rclone = (Get-Command rclone -ErrorAction SilentlyContinue).Source
  if (-not $rclone) { Stop-AvecErreur 'rclone not found while Drive sync is configured.' }
  $date = Get-Date -Format 'yyyy-MM-dd_HH-mm-ss'
  $sv = $Cfg.drive.sauvegardes
  $commun = @('bisync', $Cfg.dossierTravail, $Cfg.drive.distant, '--resilient', '--recover', '--max-lock', '15m',
    '--max-delete', [string]$Cfg.drive.maxSuppressions, '--drive-skip-gdocs', '--create-empty-src-dirs',
    '--exclude', 'desktop.ini', '--exclude', '~$*', '--exclude', '*.tmp', '--exclude', 'node_modules/**', '--exclude', '.rebound-worktrees/**',
    '--backup-dir1', (Join-Path $sv "local\$date"), '--backup-dir2', "$($Cfg.drive.distant)-sauvegardes/$date", '-v')
  if (-not (Test-Path (Join-Path $sv 'premiere-synchro-faite'))) {
    Write-Host '  First sync: --resync (one-time, never automatic afterwards).'
    & $rclone @commun --resync
    if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "initial Drive sync failed (exit code $LASTEXITCODE): nothing deleted, check the output above." }
    New-Item -ItemType Directory -Force $sv | Out-Null; New-Item -ItemType File (Join-Path $sv 'premiere-synchro-faite') | Out-Null
    return
  }
  & $rclone @commun
  if ($LASTEXITCODE -ne 0) { Stop-AvecErreur "Drive sync ($Sens) failed (exit code $LASTEXITCODE). Do not re-run with --resync without reading the error: overwritten or deleted files are backed up in $sv." }
}
