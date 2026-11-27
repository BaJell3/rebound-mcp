# Installateur guidé du « bac à sable Gemini ». Compatible Windows PowerShell 5.1 (lancé par INSTALLER.cmd).
# Reprenable : chaque étape réussie est notée ; relancer INSTALLER.cmd reprend à la première étape non faite.
param([switch]$Verifier, [string]$BureauTest)   # -Verifier : contrôle sans rien installer ni modifier ; -BureauTest : raccourcis et mode d'emploi ailleurs que sur le bureau (essais)
# 'Continue' : sous PowerShell 5.1, 'Stop' transforme la moindre ligne d'erreur d'un exe (2>&1) en arrêt brutal ;
# chaque étape vérifie elle-même son résultat et appelle Echec.
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Paquet = Split-Path $PSScriptRoot
$Base = Join-Path $env:LOCALAPPDATA 'BacASable'
$App = Join-Path $Base 'app'
$EtatFichier = Join-Path $Base 'installation.txt'
New-Item -ItemType Directory -Force $Base | Out-Null
Start-Transcript -Path (Join-Path $Base 'installation.log') -Append | Out-Null
$Docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$DockerDesktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$Port = 9494
$Bureau = if ($BureauTest) { New-Item -ItemType Directory -Force $BureauTest | Out-Null; $BureauTest } else { [Environment]::GetFolderPath('Desktop') }

function Titre($t) { Write-Host ''; Write-Host ('=' * 70) -ForegroundColor DarkCyan; Write-Host "  $t" -ForegroundColor Cyan; Write-Host ('=' * 70) -ForegroundColor DarkCyan }
function Ok($t) { Write-Host "  [OK] $t" -ForegroundColor Green }
function Info($t) { Write-Host "  $t" }
function Attention($t) { Write-Host "  /!\ $t" -ForegroundColor Yellow }
function Echec($t) {
  Write-Host ''; Write-Host "  [PROBLÈME] $t" -ForegroundColor Red
  Write-Host '  Corrige ce point puis relance INSTALLER.cmd : l''installation reprendra ici.' -ForegroundColor Red
  Write-Host "  Journal complet : $(Join-Path $Base 'installation.log')"
  Stop-Transcript | Out-Null; Read-Host "`n  Entrée pour fermer"; exit 1
}
function Geste($t) { Write-Host ''; Write-Host "  >>> À TOI : $t" -ForegroundColor Magenta }
function Entree($t) { if (-not $t) { $t = 'Appuie sur Entrée quand c''est fait' }; [void](Read-Host "  $t") }
function OuiNon($q, $defaut) {
  $s = if ($defaut) { '(O/n)' } else { '(o/N)' }
  $r = Read-Host "  $q $s"
  if (-not $r) { return $defaut }
  return ($r -match '^[oOyY]')
}
function Fait($nom) { (Test-Path $EtatFichier) -and ((Get-Content $EtatFichier) -contains $nom) }
function Marquer($nom) { if (-not $Verifier) { Add-Content $EtatFichier $nom } }
function Rafraichir-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Get-WingetExe {
  $w = Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($w) { return $w.Source }
  $p = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\winget.exe'
  if (Test-Path $p) { return $p }
  return $null
}
# Lance une commande avec un délai ; renvoie sa sortie (stdout + stderr). Ne bloque jamais l'installateur.
function Sortie-Avec-Delai($exe, [string[]]$argv, $secondes) {
  $o = [IO.Path]::GetTempFileName(); $e = [IO.Path]::GetTempFileName()
  $p = Start-Process $exe -ArgumentList $argv -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError $e
  if (-not $p.WaitForExit($secondes * 1000)) { try { $p.Kill() } catch {} }
  $t = (Get-Content $o, $e -Raw -ErrorAction SilentlyContinue) -join "`n"
  Remove-Item $o, $e -ErrorAction SilentlyContinue
  return $t
}
function Installer-Paquet($id, $nom, [scriptblock]$present) {
  if (& $present) { Ok "$nom est déjà installé"; return }
  if ($Verifier) { Attention "$nom manque"; return }
  $w = Get-WingetExe
  if (-not $w) { Echec 'winget est introuvable. Installe « App Installer » depuis le Microsoft Store (il s''ouvre), puis relance.' }
  if (-not (OuiNon "$nom manque. Je l'installe ?" $true)) { Echec "$nom est nécessaire." }
  Info "Installation de $nom (Windows peut demander une autorisation : réponds Oui)..."
  & $w install --id $id -e --source winget --accept-package-agreements --accept-source-agreements --silent
  Rafraichir-Path
  if (-not (& $present)) { Echec "$nom ne s'est pas installé correctement (code $LASTEXITCODE). Regarde le message ci-dessus." }
  Ok "$nom installé"
}

Clear-Host
Titre 'Bac à sable Gemini — installation guidée'
Info 'Ce programme installe une « boîte » où Gemini (gemini.google.com) peut travailler'
Info 'seul : lancer des commandes, installer des outils, écrire des fichiers.'
Info 'La boîte joint Internet mais PAS ton PC, ni ton réseau local, ni tes appareils.'
Info ''
Info 'Durée : 20 à 40 minutes (gros téléchargements). Tu pourras arrêter et reprendre :'
Info 'relance simplement INSTALLER.cmd.'
if ($Verifier) { Attention 'Mode vérification : rien ne sera installé ni modifié.' }
Entree 'Entrée pour commencer'

# 0 : Gemini d'abord (sinon 40 minutes d'installation pour rien) --------------
if (-not (Fait 'gemini-possible') -and -not $Verifier) {
  Titre 'Avant tout : ton compte Gemini accepte-t-il un connecteur ?'
  Info 'Google ne le permet qu''à un compte personnel, 18 ans ou plus, réglé en anglais, activité Gemini activée'
  Info '(et, d''après son aide de novembre 2026, aux États-Unis : en Europe l''option peut manquer).'
  Info 'Détail pas à pas : LISEZ-MOI.txt, partie « Avant tout ».'
  Start-Process 'https://gemini.google.com/customize/connectors'
  Geste 'Dans la page Gemini qui s''ouvre (bon compte Google !), ou Settings → Connected apps : vois-tu un bouton « Add custom app » / « Add connector » ?'
  if (-not (OuiNon 'Le bouton est là ?' $true)) { Echec 'Sans ce bouton, Gemini ne pourra pas joindre la boîte. Règle la langue (myaccount.google.com/language → English) et l''activité (myactivity.google.com/product/gemini), puis relance. Si le bouton manque toujours, ton compte ou ton pays n''y a pas droit.' }
  Marquer 'gemini-possible'
}

# 1 ---------------------------------------------------------------------------
Titre '1/11  Ton ordinateur'
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
Info "$($os.Caption), version $build"
if (-not [Environment]::Is64BitOperatingSystem) { Echec 'Windows 64 bits est nécessaire.' }
if ($build -lt 19045) { Echec 'Windows 10 version 22H2 (19045) ou Windows 11 est nécessaire : fais les mises à jour Windows.' }
$ram = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
if ($ram -lt 12) { Echec "Il faut au moins 12 Go de mémoire (tu as $ram Go)." } else { Ok "$ram Go de mémoire" }
$virt = (Get-CimInstance Win32_Processor | Select-Object -First 1).VirtualizationFirmwareEnabled
$hyper = (Get-CimInstance Win32_ComputerSystem).HypervisorPresent
if (-not $virt -and -not $hyper) { Echec 'La virtualisation est désactivée dans le BIOS/UEFI. Active « SVM » (AMD) ou « Intel VT-x » dans le BIOS, puis relance. (Cherche sur Google : « activer virtualisation » + le modèle de ta carte mère.)' }
Ok 'Virtualisation active'
$libre = [math]::Round((Get-PSDrive C).Free / 1GB)
if ($libre -lt 15) { Echec "Il faut au moins 15 Go libres sur C: (tu as $libre Go)." } else { Ok "$libre Go libres sur C:" }

# 2 ---------------------------------------------------------------------------
Titre '2/11  Filtre réseau (DNS)'
Info 'Certains réseaux bloquent des sites (Pi-hole, AdGuard, contrôle parental, box)...'
$sites = 'pkgs.tailscale.com', 'login.tailscale.com', 'controlplane.tailscale.com', 'derp1.tailscale.com', 'registry-1.docker.io', 'production.cloudflare.docker.com', 'deb.debian.org', 'registry.npmjs.org', 'pypi.org', 'gemini.google.com', 'cdn.winget.microsoft.com'
$bloques = @()
foreach ($s in $sites) {
  try { $ip = (Resolve-DnsName $s -Type A -DnsOnly -ErrorAction Stop | Where-Object IPAddress | Select-Object -First 1).IPAddress } catch { $ip = $null }
  if (-not $ip -or $ip -eq '0.0.0.0' -or $ip -like '127.*') { $bloques += $s }
}
if ($bloques) {
  Attention "Sites bloqués par ton réseau : $($bloques -join ', ')"
  Info 'Autorise ces domaines dans ton filtre (tailscale.com, docker.io, docker.com, debian.org, npmjs.org, pypi.org, google.com, microsoft.com),'
  Info 'puis relance INSTALLER.cmd.'
  if (-not (OuiNon 'Continuer quand même (déconseillé) ?' $false)) { Echec 'Sites bloqués par le filtre réseau.' }
} else { Ok 'Aucun site nécessaire n''est bloqué' }

# 3 ---------------------------------------------------------------------------
Titre '3/11  Outils'
if (-not (Get-WingetExe)) {
  if (-not $Verifier) { Start-Process 'ms-windows-store://pdp/?ProductId=9NBLGGH4NNS1' }
  Echec 'winget manque : le Microsoft Store s''ouvre sur « App Installer » ; installe-le (ou mets-le à jour), puis relance.'
}
Ok 'winget présent'
Installer-Paquet 'Microsoft.PowerShell' 'PowerShell 7' { [bool](Get-Command pwsh -ErrorAction SilentlyContinue) }
Installer-Paquet 'OpenJS.NodeJS.LTS' 'Node.js' { [bool](Get-Command node -ErrorAction SilentlyContinue) }
Installer-Paquet 'Tailscale.Tailscale' 'Tailscale' { Test-Path $Tailscale }

# 4 ---------------------------------------------------------------------------
Titre '4/11  WSL (le Linux de Windows, nécessaire à Docker)'
$null = & wsl.exe --status 2>&1
if ($LASTEXITCODE -eq 0) { Ok 'WSL est prêt' }
elseif ($Verifier) { Attention 'WSL manque' }
else {
  Info 'WSL doit être activé (droits administrateur, puis redémarrage du PC).'
  if (-not (OuiNon 'Je l''active maintenant ?' $true)) { Echec 'WSL est nécessaire.' }
  Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
  Geste 'Redémarre le PC, puis relance INSTALLER.cmd (l''installation reprendra ici).'
  Stop-Transcript | Out-Null; Read-Host "`n  Entrée pour fermer"; exit 0
}

# 5 ---------------------------------------------------------------------------
Titre '5/11  Docker Desktop'
Installer-Paquet 'Docker.DockerDesktop' 'Docker Desktop' { Test-Path $Docker }
if (-not $Verifier) {
  $null = & $Docker info 2>&1
  if ($LASTEXITCODE -ne 0) {
    Start-Process $DockerDesktop
    Geste 'Une fenêtre Docker Desktop s''ouvre. Accepte les conditions (Accept). La connexion à un compte Docker est inutile : clique « Skip » / « Continue without signing in ».'
    Info 'Si Docker demande de redémarrer ou de fermer la session Windows : fais-le, puis relance INSTALLER.cmd.'
    Info 'J''attends que Docker soit prêt (jusqu''à 5 minutes)...'
    $pret = $false
    for ($i = 0; $i -lt 100 -and -not $pret; $i++) { Start-Sleep 3; $null = & $Docker info 2>&1; $pret = ($LASTEXITCODE -eq 0) }
    if (-not $pret) { Echec 'Docker ne démarre pas. Ouvre Docker Desktop et lis son message (souvent : redémarrer le PC, ou activer la virtualisation dans le BIOS).' }
  }
  Ok 'Docker fonctionne'
}

# 6 ---------------------------------------------------------------------------
Titre '6/11  Copie du programme'
if (-not $Verifier) {
  New-Item -ItemType Directory -Force $App | Out-Null
  Get-ChildItem $Paquet -Force | Where-Object { $_.Name -ne 'installer' -and $_.Name -ne 'INSTALLER.cmd' } | ForEach-Object { Copy-Item $_.FullName $App -Recurse -Force }
  $cfgFichier = Join-Path $App 'bac-a-sable\config.json'
  if (-not (Test-Path $cfgFichier)) { Copy-Item (Join-Path $App 'bac-a-sable\config.exemple.json') $cfgFichier }
}
$cfgFichier = Join-Path $App 'bac-a-sable\config.json'
if (-not (Test-Path $cfgFichier)) { Echec 'Programme pas encore copié.' }
$Cfg = Get-Content $cfgFichier -Raw | ConvertFrom-Json
$Port = $Cfg.port
$Travail = [Environment]::ExpandEnvironmentVariables($Cfg.dossierTravail)
New-Item -ItemType Directory -Force $Travail | Out-Null
Ok "Programme dans $App"
Ok "Dossier partagé avec Gemini : $Travail"

# 7 ---------------------------------------------------------------------------
Titre '7/11  Tailscale (adresse Internet fixe et sécurisée pour Gemini)'
$etatTs = $null
try { $etatTs = (& $Tailscale status --json 2>$null | Out-String | ConvertFrom-Json).BackendState } catch {}
if ($etatTs -ne 'Running') {
  if ($Verifier) { Attention 'Tailscale n''est pas connecté' } else {
    Info 'Il faut un compte Tailscale (gratuit). Une page de connexion va s''ouvrir.'
    $t = Sortie-Avec-Delai $Tailscale @('login', '--timeout=5s') 10
    if ($t -match '(https://login\.tailscale\.com/\S+)') { Start-Process $Matches[1] } else { Start-Process 'https://login.tailscale.com/start' }
    Geste 'Crée ton compte Tailscale gratuit ou connecte-toi (« Sign in with Google », Microsoft…), puis « Connect » pour autoriser cet ordinateur (détail : LISEZ-MOI.txt, partie B).'
    $ok = $false
    for ($i = 0; $i -lt 200 -and -not $ok; $i++) { Start-Sleep 3; try { $ok = ((& $Tailscale status --json 2>$null | Out-String | ConvertFrom-Json).BackendState -eq 'Running') } catch {} }
    if (-not $ok) { Echec 'Tailscale n''est toujours pas connecté (clique sur l''icône Tailscale près de l''horloge → Log in).' }
  }
}
if ($Verifier -and $etatTs -ne 'Running') {} else { Ok 'Tailscale connecté' }
if (-not (Fait 'funnel')) {
  if ($Verifier) { Attention 'Funnel pas encore vérifié' } else {
    $env:Path = "$(Split-Path $Tailscale);$env:Path"
    $t = Sortie-Avec-Delai $Tailscale @('funnel', '--bg', "$Port") 20
    if ($t -match 'not enabled' -and $t -match '(https://login\.tailscale\.com/\S+)') {
      Start-Process $Matches[1]
      Geste 'Une page Tailscale s''ouvre : clique le bouton qui active « Funnel » (et les certificats HTTPS si demandé).'
      Entree
      $t = Sortie-Avec-Delai $Tailscale @('funnel', '--bg', "$Port") 20
    }
    if ($t -notmatch 'https://\S+\.ts\.net') { Write-Host $t; Echec 'Funnel ne s''active pas (message ci-dessus).' }
    & $Tailscale funnel reset 2>&1 | Out-Null
    Marquer 'funnel'
  }
}
Ok 'Funnel autorisé (il ne s''allumera que pendant l''usage)'

# 8 ---------------------------------------------------------------------------
Titre '8/11  Tests de sécurité et test réel de la boîte'
if (Fait 'tests') { Ok 'Déjà réussis' } elseif ($Verifier) { Attention 'Tests pas encore passés' } else {
  Push-Location $App
  Info 'Contrôles du serveur...'
  $r1 = & node test-durci.js 2>&1 | Out-String
  $r2 = & node test-multi.js 2>&1 | Out-String
  Pop-Location
  if ($r1 -match 'ECHEC' -or ([regex]::Matches($r1, '(?m)^OK ')).Count -lt 15) { Write-Host $r1; Echec 'Un contrôle de sécurité du serveur a échoué.' }
  if ($r2 -match 'ECHEC') { Write-Host $r2; Echec 'Le contrôle « plusieurs dossiers » a échoué.' }
  Ok 'Serveur : 15 contrôles de sécurité réussis'
  Info 'Test réel de la boîte (premier téléchargement d''environ 1 Go : quelques minutes)...'
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\tester.ps1')
  if ($LASTEXITCODE -ne 0) { Echec 'Le test réel de la boîte a échoué (voir les lignes ECHEC ou ERREUR ci-dessus).' }
  Ok 'Boîte : isolement prouvé et 13 tests réussis'
  Marquer 'tests'
}

# 9 ---------------------------------------------------------------------------
Titre '9/11  Raccourcis du bureau'
if (-not $Verifier) {
  $pw = (Get-Command pwsh).Source
  $desk = $Bureau
  $ws = New-Object -ComObject WScript.Shell
  $l = $ws.CreateShortcut((Join-Path $desk 'Easy MCP.lnk'))   # un seul raccourci : fenêtre unique (état, actions, réglages)
  $l.TargetPath = $pw
  $l.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $App 'interface\serveur.ps1')`""
  $l.WorkingDirectory = Join-Path $App 'interface'
  $l.Save()
  . (Join-Path $App 'superviseur\logique.ps1')
  [void](Set-DemarrageWindows $true)
  Start-Process $pw -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $App 'superviseur\superviseur.ps1')`""
}
Ok 'Raccourci « Easy MCP » (page web, thèmes au choix) ; icône près de l''horloge lancée aussi avec Windows'

# 10 --------------------------------------------------------------------------
Titre '10/11  Brancher Gemini'
if (Fait 'gemini') { Ok 'Déjà branché' } elseif ($Verifier) { Attention 'Gemini pas encore branché' } else {
  Info 'J''allume la boîte...'
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\allumer.ps1') -SansPause
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { Echec 'La boîte ne s''est pas allumée (message ci-dessus).' }
  Attention 'Conseil : utilise un compte Google secondaire pour Gemini (les connecteurs sont une zone grise des conditions de Google).'
  Start-Process 'https://gemini.google.com/customize/connectors'
  Geste 'Dans la page Gemini qui s''ouvre (bon compte Google !) : « Add custom app », nom « Easy MCP », URL : Ctrl+V (le lien est déjà copié), authentification vide, puis « Save » (détail : LISEZ-MOI.txt, partie C).'
  Info 'La toute première fois, le lien peut mettre jusqu''à 10 minutes à répondre : si Gemini ne joint pas le serveur, attends et réessaie.'
  Entree
  $preuve = Join-Path $Travail 'bonjour-gemini.txt'
  Remove-Item $preuve -ErrorAction SilentlyContinue
  Geste 'Ouvre une conversation Gemini et écris exactement :'
  Write-Host '      @Easy MCP crée le fichier bonjour-gemini.txt contenant salut, puis lance la commande cat bonjour-gemini.txt' -ForegroundColor White
  Info 'Gemini demandera la permission d''utiliser les outils : réponds « Toujours autoriser ».'
  Info 'J''attends que le fichier apparaisse (jusqu''à 10 minutes)...'
  $vu = $false
  for ($i = 0; $i -lt 200 -and -not $vu; $i++) { Start-Sleep 3; $vu = (Test-Path $preuve) }
  if (-not $vu) { Echec 'Le fichier n''est pas arrivé. Vérifie le lien collé dans Gemini (Ctrl+V après avoir rallumé le bac à sable), puis relance.' }
  Ok "Gemini a écrit dans la boîte : « $((Get-Content $preuve -Raw).Trim()) »"
  Marquer 'gemini'
}

# 11 --------------------------------------------------------------------------
Titre '11/11  Copie automatique vers Google Drive (facultatif)'
if ($Cfg.drive.distant) { Ok "Déjà configurée : $($Cfg.drive.distant)" }
elseif ($Verifier) { Info 'Non configurée' }
elseif (OuiNon 'Veux-tu que le dossier partagé soit recopié dans ton Google Drive (à l''allumage et à l''arrêt) ?' $false) {
  Installer-Paquet 'Rclone.Rclone' 'rclone' { [bool](Get-Command rclone -ErrorAction SilentlyContinue) }
  $argsCfg = @('config', 'create', 'bac', 'drive', 'scope=drive', 'config_is_local=true')
  Info 'Recommandé : ta propre clé Google pour rclone (la clé commune de rclone doit être retirée en 2026).'
  Info 'Marche à suivre en français : LISEZ-MOI.txt, partie D (15 minutes ; « Publish app » à la fin).'
  if (OuiNon 'As-tu (ou crées-tu maintenant) ta propre clé « Client ID » ?' $true) {
    Start-Process (Join-Path $Paquet 'LISEZ-MOI.txt')
    Start-Process 'https://console.cloud.google.com'
    $id = Read-Host '  Colle le Client ID'
    $sec = Read-Host '  Colle le Client secret'
    if ($id -and $sec) { $argsCfg += "client_id=$id", "client_secret=$sec" }
  }
  Geste 'Une page Google s''ouvre : choisis le compte Google dont tu veux utiliser le Drive, puis autorise rclone.'
  & rclone @argsCfg
  & rclone mkdir 'bac:bac-a-sable'
  if ($LASTEXITCODE -ne 0) { Echec 'rclone n''arrive pas à joindre ton Drive (message ci-dessus).' }
  $Cfg.drive.distant = 'bac:bac-a-sable'
  $Cfg | ConvertTo-Json -Depth 5 | Set-Content $cfgFichier -Encoding UTF8
  Ok 'Copie vers Drive configurée : dossier « bac-a-sable » de ton Drive'
} else { Info 'Pas de copie vers Drive (tu pourras relancer INSTALLER.cmd plus tard pour l''ajouter).' }

if (-not $Verifier) {
  Titre 'Extinction'
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\eteindre.ps1') -SansPause
  $mode = @"
BAC À SABLE GEMINI — MODE D'EMPLOI

1. Double-clique « Easy MCP » sur le bureau, puis « Allumer le bac à sable » (1 à 2 minutes).
2. Dans Gemini (gemini.google.com), écris « @Easy MCP » puis ta demande :
   « installe Python et fais-moi un script qui... », « clone ce dépôt et lance ses tests »...
3. Quand tu as fini : bouton « Éteindre » de la même fenêtre (libère la mémoire pour tes jeux).

Dossier partagé avec Gemini : $Travail
En cas de doute sur la sécurité du lien : éteindre, « Changer la clé » (même fenêtre), allumer,
puis remplacer le lien dans gemini.google.com/customize/connectors (Ctrl+V).
Problème : relance INSTALLER.cmd (il vérifie et répare) ; journal : $(Join-Path $Base 'installation.log')
"@
  Set-Content (Join-Path ($Bureau) 'Bac à sable - mode d''emploi.txt') $mode -Encoding UTF8
}
Titre 'Terminé !'
Info 'Le mode d''emploi est sur le bureau : « Bac à sable - mode d''emploi.txt ».'
Stop-Transcript | Out-Null
Read-Host "`n  Entrée pour fermer"
