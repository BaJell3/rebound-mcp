# Sandbox supervisor: pure decision functions + state file readers. No UI output here.
# Compatible with Windows PowerShell 5.1 (loaded by the installer).

$SupDossier = $PSScriptRoot
$SupRacine = Split-Path $PSScriptRoot
$SupFichiers = @{
  config      = Join-Path $SupRacine 'bac-a-sable\config.json'                 # settings (superviseur.*), port
  etatBoite   = Join-Path $env:LOCALAPPDATA 'easy-mcp-bac-a-sable.json'         # written by allumer.ps1, removed by eteindre.ps1
  etatSup     = Join-Path $env:LOCALAPPDATA 'easy-mcp-superviseur.json'         # "keep running until" timestamp
  journal     = Join-Path $env:LOCALAPPDATA 'easy-mcp-superviseur.log'
  recents     = Join-Path $HOME '.easy-mcp\recent-projects.json'
}
$SupDefauts = @{ extinctionAuto = $true; delaiMinutes = 15; demarrageWindows = $true }
$SupGraceAllumage = [TimeSpan]::FromMinutes(3)    # server not yet ready right after startup
$SupTacheMuette   = [TimeSpan]::FromMinutes(3)    # server rewrites activity file every 60 s while a job runs

function Read-JsonOuNull([string]$Chemin) {
  if (-not (Test-Path -LiteralPath $Chemin)) { return $null }
  Get-Content -LiteralPath $Chemin -Raw | ConvertFrom-Json
}

function Get-ReglagesSuperviseur {
  $c = Read-JsonOuNull $SupFichiers.config
  $r = @{} + $SupDefauts
  if ($c -and $c.superviseur) { foreach ($k in @($SupDefauts.Keys)) { if ($null -ne $c.superviseur.$k) { $r[$k] = $c.superviseur.$k } } }
  $r.port = if ($c) { [int]$c.port } else { 9494 }
  $r.dossierTravail = if ($c) { [Environment]::ExpandEnvironmentVariables($c.dossierTravail) } else { '' }
  $r
}

# pwsh 7 already parses ISO dates to DateTime on ConvertFrom-Json; PowerShell 5.1 keeps strings: accept both.
# Date ending in "Z" (written by Node) = UTC -> local time; no timezone (written by allumer.ps1) = already local.
function ConvertTo-Date($v) {
  if (-not $v) { return $null }
  $d = if ($v -is [DateTime]) { $v } else { [DateTime]::Parse([string]$v, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
  if ($d.Kind -eq [DateTimeKind]::Utc) { $d.ToLocalTime() } else { $d }
}

# Decision on each tick. Inputs:
#   Maintenant ; Operation ('' | 'allumage' | 'extinction') ; EtatBoite (allumeLe...) or $null ;
#   Activite (pid, dernierAppel, tachesEnCours, ecritLe) or $null ; ServeurVivant (activity PID is running) ;
#   Reglages (extinctionAuto, delaiMinutes) ; GarderJusqua (DateTime or $null) ; AvertiLe (DateTime or $null).
# Output: @{ Etat = eteint|allume|allumage|extinction|abandonne ; Action = rien|avertir|eteindre|nettoyer ; ResteMinutes ; DerniereActivite }
function Get-DecisionSuperviseur {
  param([DateTime]$Maintenant, [string]$Operation, $EtatBoite, $Activite, [bool]$ServeurVivant, $Reglages, $GarderJusqua, $AvertiLe)
  if ($Operation) { return @{ Etat = $Operation; Action = 'rien' } }
  if (-not $EtatBoite) { return @{ Etat = 'eteint'; Action = 'rien' } }
  $allumeLe = ConvertTo-Date $EtatBoite.allumeLe
  $activiteDeCetAllumage = $Activite -and (ConvertTo-Date $Activite.ecritLe) -ge $allumeLe.AddSeconds(-5)
  if (-not ($ServeurVivant -and $activiteDeCetAllumage)) {
    # Started externally (shortcut) or still booting: grace period; past that, dead server = leftover state to clean up.
    if ($Maintenant - $allumeLe -lt $SupGraceAllumage) { return @{ Etat = 'allumage'; Action = 'rien' } }
    return @{ Etat = 'abandonne'; Action = 'nettoyer' }
  }
  $derniere = $allumeLe
  $appel = ConvertTo-Date $Activite.dernierAppel
  if ($appel -and $appel -gt $derniere) { $derniere = $appel }
  if ([int]$Activite.tachesEnCours -gt 0 -and ($Maintenant - (ConvertTo-Date $Activite.ecritLe)) -lt $SupTacheMuette) { $derniere = $Maintenant }
  $reste = [double]$Reglages.delaiMinutes - ($Maintenant - $derniere).TotalMinutes
  $base = @{ Etat = 'allume'; Action = 'rien'; ResteMinutes = $reste; DerniereActivite = $derniere }
  if (-not $Reglages.extinctionAuto) { return $base }
  if ($GarderJusqua -and $GarderJusqua -gt $Maintenant) { return $base }
  $averti = $AvertiLe -and $AvertiLe -gt $derniere
  if ($reste -le 0 -and $averti -and ($Maintenant - $AvertiLe).TotalSeconds -ge 55) { $base.Action = 'eteindre' }
  elseif ($reste -le 1 -and -not $averti) { $base.Action = 'avertir' }
  $base
}

# Leftover dead sandbox (Easy MCP closed, abrupt stop): the tray icon cleans it up; without it, the Easy MCP window does,
# otherwise "Cleaning up..." would stay forever with Start greyed out.
function Test-NettoyageParFenetre($Decision, [bool]$IconeActive, [bool]$OperationEnCours) {
  $Decision.Action -eq 'nettoyer' -and -not $IconeActive -and -not $OperationEnCours
}
function Test-ProcessusVivant($Id) { $Id -and [bool](Get-Process -Id ([int]$Id) -ErrorAction SilentlyContinue) }

function Get-Activite([int]$Port) { Read-JsonOuNull (Join-Path $HOME ".easy-mcp\activite-$Port.json") }

function Write-JournalSuperviseur([string]$Texte) {
  Add-Content -LiteralPath $SupFichiers.journal -Value "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $Texte" -Encoding utf8
}

function Get-MemoireLibreGo { [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1) }

# Windows Startup shortcut: present if $Actif, absent otherwise. Returns what was done.
function Set-DemarrageWindows([bool]$Actif) {
  $startupDir = [Environment]::GetFolderPath('Startup')
  $lnk = Join-Path $startupDir 'rebound-mcp - Supervisor.lnk'
  $legacyLnk = Join-Path $startupDir 'Easy MCP - Supervisor.lnk'
  if (-not $Actif) {
    $removed = $false
    foreach ($f in $lnk, $legacyLnk) { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f; $removed = $true } }
    if ($removed) { return 'removed' }
    return 'absent'
  }
  if (Test-Path -LiteralPath $legacyLnk) { Remove-Item -LiteralPath $legacyLnk -ErrorAction SilentlyContinue }
  $pw = (Get-Command pwsh -ErrorAction Stop).Source
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $s.TargetPath = $pw
  $s.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $SupDossier 'superviseur.ps1')`""
  $s.WorkingDirectory = $SupDossier
  $s.Save()
  'added'
}

# Full MCP link (Funnel URL + token) or $null if Funnel is not running.
function Get-LienMcp {
  $ts = 'C:\Program Files\Tailscale\tailscale.exe'
  $st = if (Test-Path $ts) { & $ts funnel status 2>$null | Out-String }
  if ($st -notmatch '(https://\S+\.ts\.net)') { return $null }
  "$($Matches[1])/mcp/$((Get-Content (Join-Path $HOME '.easy-mcp\token') -Raw).Trim())"
}
