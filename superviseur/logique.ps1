# Superviseur du bac à sable : décisions (fonctions pures) + lecture des fichiers d'état. Aucun affichage ici.
# Conception et verdict du jury : CONCEPTION-superviseur.md. Compatible Windows PowerShell 5.1 (lu par l'installateur).

$SupDossier = $PSScriptRoot
$SupRacine = Split-Path $PSScriptRoot
$SupFichiers = @{
  config      = Join-Path $SupRacine 'bac-a-sable\config.json'                 # réglages (superviseur.*), port
  etatBoite   = Join-Path $env:LOCALAPPDATA 'easy-mcp-bac-a-sable.json'         # écrit par allumer.ps1, effacé par eteindre.ps1
  etatSup     = Join-Path $env:LOCALAPPDATA 'easy-mcp-superviseur.json'         # « garder allumé jusqu'à »
  journal     = Join-Path $env:LOCALAPPDATA 'easy-mcp-superviseur.log'
  recents     = Join-Path $HOME '.easy-mcp\recent-projects.json'
}
$SupDefauts = @{ extinctionAuto = $true; delaiMinutes = 15; demarrageWindows = $true }
$SupGraceAllumage = [TimeSpan]::FromMinutes(3)    # serveur pas encore prêt juste après l'allumage
$SupTacheMuette   = [TimeSpan]::FromMinutes(3)    # le serveur réécrit son fichier toutes les 60 s tant qu'une tâche tourne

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

# pwsh 7 convertit déjà les dates ISO en DateTime à la lecture du JSON, PowerShell 5.1 non : les deux formes sont acceptées.
# Date avec « Z » (écrite par Node) = UTC → heure locale ; sans fuseau (écrite par allumer.ps1) = déjà locale.
function ConvertTo-Date($v) {
  if (-not $v) { return $null }
  $d = if ($v -is [DateTime]) { $v } else { [DateTime]::Parse([string]$v, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
  if ($d.Kind -eq [DateTimeKind]::Utc) { $d.ToLocalTime() } else { $d }
}

# Décision à chaque passage. Entrées :
#   Maintenant ; Operation ('' | 'allumage' | 'extinction') ; EtatBoite (allumeLe…) ou $null ;
#   Activite (pid, dernierAppel, tachesEnCours, ecritLe) ou $null ; ServeurVivant (le PID de l'activité tourne) ;
#   Reglages (extinctionAuto, delaiMinutes) ; GarderJusqua (date ou $null) ; AvertiLe (date ou $null).
# Sortie : @{ Etat = eteint|allume|allumage|extinction|abandonne ; Action = rien|avertir|eteindre|nettoyer ; ResteMinutes ; DerniereActivite }
function Get-DecisionSuperviseur {
  param([DateTime]$Maintenant, [string]$Operation, $EtatBoite, $Activite, [bool]$ServeurVivant, $Reglages, $GarderJusqua, $AvertiLe)
  if ($Operation) { return @{ Etat = $Operation; Action = 'rien' } }
  if (-not $EtatBoite) { return @{ Etat = 'eteint'; Action = 'rien' } }
  $allumeLe = ConvertTo-Date $EtatBoite.allumeLe
  $activiteDeCetAllumage = $Activite -and (ConvertTo-Date $Activite.ecritLe) -ge $allumeLe.AddSeconds(-5)
  if (-not ($ServeurVivant -and $activiteDeCetAllumage)) {
    # Allumé par un autre chemin (raccourci) ou pas encore prêt : délai de grâce ; au-delà, serveur mort = restes à nettoyer.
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

# Restes d'un bac à sable mort (Easy MCP fermé, arrêt brutal) : l'icône les nettoie ; sans elle, la fenêtre « Easy MCP » le fait,
# sinon l'état « nettoyage » restait affiché pour toujours et Allumer grisé.
function Test-NettoyageParFenetre($Decision, [bool]$IconeActive, [bool]$OperationEnCours) {
  $Decision.Action -eq 'nettoyer' -and -not $IconeActive -and -not $OperationEnCours
}
function Test-ProcessusVivant($Id) { $Id -and [bool](Get-Process -Id ([int]$Id) -ErrorAction SilentlyContinue) }

function Get-Activite([int]$Port) { Read-JsonOuNull (Join-Path $HOME ".easy-mcp\activite-$Port.json") }

function Write-JournalSuperviseur([string]$Texte) {
  Add-Content -LiteralPath $SupFichiers.journal -Value "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $Texte" -Encoding utf8
}

function Get-MemoireLibreGo { [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1) }

# Raccourci du dossier Démarrage de Windows : présent si $Actif, absent sinon. Renvoie ce qui a été fait.
function Set-DemarrageWindows([bool]$Actif) {
  $lnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Bac à sable - superviseur.lnk'
  if (-not $Actif) { if (Test-Path -LiteralPath $lnk) { Remove-Item -LiteralPath $lnk; return 'retiré' }; return 'absent' }
  $pw = (Get-Command pwsh -ErrorAction Stop).Source
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $s.TargetPath = $pw
  $s.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $SupDossier 'superviseur.ps1')`""
  $s.WorkingDirectory = $SupDossier
  $s.Save()
  'posé'
}

# Lien MCP complet (adresse Funnel + clé) ou $null si Funnel n'est pas allumé.
function Get-LienMcp {
  $ts = 'C:\Program Files\Tailscale\tailscale.exe'
  $st = if (Test-Path $ts) { & $ts funnel status 2>$null | Out-String }
  if ($st -notmatch '(https://\S+\.ts\.net)') { return $null }
  "$($Matches[1])/mcp/$((Get-Content (Join-Path $HOME '.easy-mcp\token') -Raw).Trim())"
}
