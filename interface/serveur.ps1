# Interface web d'Easy MCP : petit serveur local (127.0.0.1, port libre, jeton obligatoire) + fenêtre du navigateur en mode appli.
# Données : reglages\donnees.ps1 ; décisions : superviseur\logique.ps1 ; page : index.html, app.js, app.css, themes.css.
# S'arrête seul quand la fenêtre est fermée (plus de sondage de l'état). Une seule instance : relancer rouvre la fenêtre.
param([switch]$SansNavigateur)   # -SansNavigateur : n'ouvre rien (tests) ; affiche l'adresse
$ErrorActionPreference = 'Stop'
$Racine = Split-Path $PSScriptRoot
. (Join-Path $Racine 'reglages\donnees.ps1')
. (Join-Path $Racine 'superviseur\logique.ps1')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$Bac = Join-Path $Racine 'bac-a-sable'
$FichierServeur = Join-Path $env:LOCALAPPDATA 'easy-mcp-interface.json'
$Delais = @{ sansFenetreSecondes = 45 }   # sans fenêtre « Easy MCP » pendant ce temps (hors démarrage), on s'arrête
$Pages = @{ '/' = 'index.html'; '/app.js' = 'app.js'; '/scene-logique.js' = 'scene-logique.js';'/app.css' = 'app.css'; '/themes.css' = 'themes.css' }
$Mimes = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8' }

function Open-Fenetre([string]$Url) {
  $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  $f = Get-FenetreMemorisee
  $place = if ($f) { "--window-size=$($f.largeur),$($f.hauteur)", "--window-position=$($f.x),$($f.y)" } else { , '--window-size=980,1000' }
  if ($edge) { Start-Process $edge -ArgumentList (@("--app=$Url") + $place) } else { Start-Process $Url }
}

$deja = Read-JsonOuNull $FichierServeur
if ($deja -and (Test-ProcessusVivant $deja.pid)) { if (-not $SansNavigateur) { Open-Fenetre "http://127.0.0.1:$($deja.port)/?t=$($deja.token)" }; return }

$tcp = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $tcp.Start(); $Port = $tcp.LocalEndpoint.Port; $tcp.Stop()
$b = [byte[]]::new(24); [Security.Cryptography.RandomNumberGenerator]::Fill($b); $Jeton = ($b | ForEach-Object { $_.ToString('x2') }) -join ''
$Themes = Get-Themes
Save-Instantane   # point de retour du bouton « Revenir à l'ouverture »

# ---- Opérations (allumage / extinction lancés dans un processus caché, comme l'icône) -----------------------------------
$Op = @{ nom = ''; processus = $null }
$Msg = @{ n = 0; texte = ''; erreur = $false }
function Set-Msg([string]$Texte, [bool]$Erreur = $false) { $script:Msg = @{ n = $Msg.n + 1; texte = $Texte; erreur = $Erreur } }
function Test-IconeActive { $m = $null; if ([Threading.Mutex]::TryOpenExisting('Local\EasyMcpBacASableSuperviseur', [ref]$m)) { $m.Dispose(); $true } else { $false } }

function Start-Script([string]$Nom, [string]$Script, [string[]]$Arguments) {
  $log = Join-Path $env:LOCALAPPDATA "easy-mcp-$Nom.log"
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac $Script)`"", '-SansPause') + $Arguments
  $Op.processus = Start-Process $Pwsh -ArgumentList $a -WindowStyle Hidden -PassThru -RedirectStandardOutput $log -RedirectStandardError "$log.err"
  $Op.nom = $Nom; Write-JournalSuperviseur "interface web : $Nom lancé ($($Arguments -join ' '))"
}

function Get-EtatInterface {
  if ($Op.processus -and $Op.processus.HasExited) {
    if ($Op.processus.ExitCode -ne 0) { Set-Msg "$($Op.nom) en échec (code $($Op.processus.ExitCode)) : ouvre le journal de l'opération." $true }
    elseif ($Op.nom -eq 'allumage') { Set-Msg 'Allumé. Lien MCP copié dans le presse-papiers.' }
    else { Set-Msg 'Éteint.' }
    $erreur = $Op.processus.ExitCode -ne 0; $Op.processus = $null; if ($erreur) { $script:DerniereErreur = $true } else { $script:DerniereErreur = $false }
  }
  $reg = Get-ReglagesSuperviseur; $etat = Read-JsonOuNull $SupFichiers.etatBoite; $act = Get-Activite $reg.port
  $g = Read-JsonOuNull $SupFichiers.etatSup
  $garde = if ($g) { ConvertTo-Date $g.garderJusqua }
  $d = Get-DecisionSuperviseur -Maintenant (Get-Date) -Operation $(if ($Op.processus) { $Op.nom } else { '' }) -EtatBoite $etat -Activite $act `
    -ServeurVivant ($act -and (Test-ProcessusVivant $act.pid)) -Reglages $reg -GarderJusqua $garde -AvertiLe $null
  $l = [Collections.Generic.List[string]]::new()
  if ($etat) { $l.Add("Dossier partagé : $($etat.dossier)" + $(if ($etat.synchro) { ' (synchro Drive active)' })); $l.Add("Allumé à $((ConvertTo-Date $etat.allumeLe).ToString('HH:mm'))") }
  if ($d.Etat -eq 'allume' -and $reg.extinctionAuto -and $null -ne $d.ResteMinutes) { $l.Add("Extinction automatique dans $([math]::Max(0, [math]::Ceiling($d.ResteMinutes))) min sans appel de Gemini") }
  if ($garde -and $garde -gt (Get-Date)) { $l.Add("Gardé allumé jusqu'à $($garde.ToString('HH:mm'))") }
  $l.Add("Mémoire libre : $(Get-MemoireLibreGo) Go")
  $icone = Test-IconeActive
  if (Test-NettoyageParFenetre $d $icone ([bool]$Op.processus)) {
    Start-Script 'extinction' 'eteindre.ps1' @(); Set-Msg 'Bac à sable arrêté sans extinction (Easy MCP fermé) : nettoyage lancé.'
    $d = @{ Etat = 'extinction'; Action = 'rien' }
  }
  $l.Add("Icône près de l'horloge : $(if ($icone) { 'active' } else { 'absente' })")
  $libre = -not $Op.processus
  $visuel = switch ($d.Etat) { 'abandonne' { 'nettoyage' } 'eteint' { if ($script:DerniereErreur) { 'erreur' } else { 'eteint' } } default { $d.Etat } }
  @{ etat = $visuel; details = @($l); msg = $Msg
     boutons = @{ allumer = (-not $etat -and $libre); eteindre = ([bool]$etat -and $libre); garder = ($d.Etat -eq 'allume'); lien = ($d.Etat -eq 'allume')
                  cle = (-not $etat -and $libre); journal = $true; restaurer = $true; icone = (-not $icone); simple = $true } }
}
$DerniereErreur = $false

# La boîte « Parcourir » tourne dans son propre processus : le serveur ne se fige jamais pendant qu'elle est ouverte.
# Le texte du dossier de départ passe par un fichier (jamais collé dans une ligne de commande).
$Parcours = @{}
function Start-Parcourir([string]$Type, [string]$Depart) {
  $id = [guid]::NewGuid().ToString('N'); $dir = Join-Path $env:TEMP "easy-mcp-parcourir-$id"; New-Item -ItemType Directory $dir | Out-Null
  Set-Content (Join-Path $dir 'depart.txt') $Depart -Encoding utf8
  $script = @'
param($Dir, $Type)
Add-Type -AssemblyName System.Windows.Forms
$depart = (Get-Content (Join-Path $Dir 'depart.txt') -Raw).Trim()
$h = [Windows.Forms.Form]@{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; Width = 1; Height = 1; StartPosition = 'CenterScreen' }; $h.Show(); $h.Activate()
if ($Type -eq 'dossier') {
  $d = [Windows.Forms.FolderBrowserDialog]@{ Description = 'Choisir un dossier'; UseDescriptionForTitle = $true }
  if ($depart -and (Test-Path -LiteralPath $depart)) { $d.SelectedPath = $depart }
  $ok = $d.ShowDialog($h) -eq 'OK'; $r = if ($ok) { $d.SelectedPath }
} else {
  $d = [Windows.Forms.OpenFileDialog]@{ Filter = 'JSON (*.json)|*.json|Tous les fichiers|*.*' }
  if ($depart -and (Test-Path -LiteralPath $depart)) { $d.InitialDirectory = Split-Path $depart }
  $ok = $d.ShowDialog($h) -eq 'OK'; $r = if ($ok) { $d.FileName }
}
[IO.File]::WriteAllText((Join-Path $Dir 'resultat.txt'), [string]$r, [Text.UTF8Encoding]::new($false))
'@
  Set-Content (Join-Path $dir 'boite.ps1') $script -Encoding utf8
  $p = Start-Process $Pwsh -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $dir 'boite.ps1')`"", '-Dir', "`"$dir`"", '-Type', $Type -PassThru
  $Parcours[$id] = @{ dir = $dir; processus = $p }
  $id
}
function Get-Parcourir([string]$Id) {
  $s = $Parcours[$Id]; if (-not $s) { return @{ fini = $true; chemin = '' } }
  $res = Join-Path $s.dir 'resultat.txt'
  if (Test-Path -LiteralPath $res) { $c = (Get-Content -LiteralPath $res -Raw).Trim(); Remove-Item $s.dir -Recurse -Force; $Parcours.Remove($Id); return @{ fini = $true; chemin = $c } }
  if ($s.processus.HasExited) { Remove-Item $s.dir -Recurse -Force; $Parcours.Remove($Id); return @{ fini = $true; chemin = '' } }   # boîte fermée sans résultat
  @{ fini = $false; chemin = '' }
}

function Get-DossierValide([string]$Texte) {
  $p = "$Texte".Trim()
  if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Container)) { return $null }
  (Resolve-Path -LiteralPath $p).Path
}

function Invoke-Action($Corps) {
  switch ($Corps.nom) {
    'allumer' {
      $p = Get-DossierValide $Corps.dossier; if (-not $p) { return @{ ok = $false; message = 'Dossier introuvable : choisis un dossier existant.' } }
      if ($Op.processus) { return @{ ok = $false; message = 'Une opération est déjà en cours.' } }
      Add-DossierRecent $p; Start-Script 'allumage' 'allumer.ps1' @('-Dossier', "`"$p`""); @{ ok = $true; message = 'Allumage lancé (1 à 2 minutes).' }
    }
    'eteindre' { if ($Op.processus) { return @{ ok = $false; message = 'Une opération est déjà en cours.' } }; Start-Script 'extinction' 'eteindre.ps1' @(); @{ ok = $true; message = 'Extinction lancée.' } }
    'garder' {
      $fin = (Get-Date).AddHours(1)
      @{ garderJusqua = $fin.ToString('s') } | ConvertTo-Json | Set-Content $SupFichiers.etatSup -Encoding utf8
      Write-JournalSuperviseur 'gardé allumé 1 h (interface web)'; @{ ok = $true; message = "Gardé allumé jusqu'à $($fin.ToString('HH:mm'))." }
    }
    'lien' { $l = Get-LienMcp; if ($l) { Set-Clipboard $l; @{ ok = $true; message = 'Lien MCP copié.' } } else { @{ ok = $false; message = 'Lien introuvable : Funnel n''est pas allumé.' } } }
    'cle' { Start-Process $Pwsh -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac 'changer-cle.ps1')`""; @{ ok = $true; message = 'Fenêtre de changement de clé ouverte.' } }
    'journal' {
      $f = if ($Op.nom) { Join-Path $env:LOCALAPPDATA "easy-mcp-$($Op.nom).log" }; if (-not $f -or -not (Test-Path -LiteralPath $f)) { $f = $SupFichiers.journal }
      if (Test-Path -LiteralPath $f) { Start-Process notepad.exe $f; @{ ok = $true; message = 'Journal ouvert.' } } else { @{ ok = $false; message = 'Pas encore de journal.' } }
    }
    'restaurer' {
      $n = Restore-Instantane
      if (-not $n) { return @{ ok = $false; message = 'Aucun instantané à l''ouverture : rien à restaurer.' } }
      Write-JournalSuperviseur 'réglages remis comme à l''ouverture (interface web)'; @{ ok = $true; message = 'Réglages remis comme à l''ouverture de la fenêtre.'; recharger = $true }
    }
    'icone' { Start-Process $Pwsh -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Racine 'superviseur\superviseur.ps1')`""; @{ ok = $true; message = 'Icône lancée près de l''horloge.' } }
    'simple' {
      $p = Get-DossierValide $Corps.dossier; if (-not $p) { return @{ ok = $false; message = 'Dossier introuvable : choisis un dossier existant.' } }
      Start-Process (Get-Command node).Source -ArgumentList "`"$(Join-Path $Racine 'easy-mcp.js')`"", "`"$p`"", '--no-open' -WindowStyle Hidden -RedirectStandardOutput (Join-Path $env:TEMP 'easy-mcp-simple.log') -RedirectStandardError (Join-Path $env:TEMP 'easy-mcp-simple.err'); Add-DossierRecent $p   # suivi ici, pas dans l'ancien tableau de bord
      @{ ok = $true; message = "Easy MCP lancé sur $p, sans bac à sable (sans fenêtre noire ; « Éteindre » ou fermer cette fenêtre l'arrête). Suivi dans « Easy MCP en marche »." }
    }
    default { @{ ok = $false; message = "Action inconnue : $($Corps.nom)" } }
  }
}

function Get-ConfigInterface {
  $v = Get-Reglages
  $champs = foreach ($c in $Champs) {
    $k = "$($c.Fichier):$($c.Cle)"
    [ordered]@{ k = $k; groupe = $c.Groupe; libelle = $c.Libelle; aide = $c.Aide; type = $c.Type; min = $c.Min; max = $c.Max
      choix = @(if ($c.Choix) { foreach ($cle in $c.Choix.Keys) { @{ v = $cle; l = $c.Choix[$cle] } } }); valeur = $v[$k] }
  }
  $reg = Get-ReglagesSuperviseur; $dernier = (Get-Interface).dernierDossier
  # Dernier dossier choisi d'abord (même jamais allumé), puis les récents, puis le dossier de travail.
  @{ champs = @($champs); themes = @($Themes | ForEach-Object { @{ id = $_.id; nom = $_.nom } }); theme = (Get-ThemeChoisi $Themes).id
     dossier = "$dernier"
     recents = @(@(Get-DossiersRecents) + @($reg.dossierTravail) | Where-Object { $_ } | Select-Object -Unique) }
}

# Enregistrement automatique champ par champ : la page envoie seulement ce qui a changé.
function Save-Interface($Corps) {
  $textes = [ordered]@{}; foreach ($p in $Corps.PSObject.Properties) { $textes[$p.Name] = [string]$p.Value }
  try { $err = Save-Reglages $textes } catch { $err = @("Enregistrement impossible : $($_.Exception.Message)") }
  if ($err.Count) { return @{ ok = $false; erreurs = @($err) } }
  $dem = ''
  if ($textes.Contains('bac:superviseur.demarrageWindows')) {
    try { $dem = " Icône avec Windows : $(Set-DemarrageWindows ($textes['bac:superviseur.demarrageWindows'] -eq 'True'))." } catch { return @{ ok = $false; erreurs = @("Icône avec Windows non réglée : $($_.Exception.Message)") } }
  }
  @{ ok = $true; message = "Enregistré.$dem" }
}

function Save-Memoire($Corps) {
  if ($null -ne $Corps.dossier) { Set-Interface 'dernierDossier' ([string]$Corps.dossier) }
  if ($Corps.fenetre) { $f = $Corps.fenetre; Set-Interface 'fenetre' ([ordered]@{ largeur = [int]$f.largeur; hauteur = [int]$f.hauteur; x = [int]$f.x; y = [int]$f.y }) }
  @{ ok = $true }
}

# ---- Easy MCP en marche (à la place de son tableau de bord) : server.js laisse ~\.easy-mcp\admin-<port>.json ----------
function Get-EasyMcpEnMarche {
  foreach ($f in Get-ChildItem (Join-Path $HOME '.easy-mcp') -Filter 'admin-*.json' -ErrorAction SilentlyContinue) {   # dossier absent = rien ne tourne
    $a = Read-JsonOuNull $f.FullName
    if ($a -and $a.admin -and (Test-ProcessusVivant $a.pid)) { return $a }
  }
}
function Invoke-EasyMcp([string]$Route, $Corps) {
  $a = Get-EasyMcpEnMarche; if (-not $a) { return $null }
  $p = @{ Uri = "http://127.0.0.1:$($a.port)/api/$Route"; Headers = @{ 'X-Easy-Mcp-Admin' = $a.admin }; TimeoutSec = 5 }
  if ($null -ne $Corps) { $p.Method = 'Post'; $p.ContentType = 'application/json'; $p.Body = ($Corps | ConvertTo-Json -Compress) }
  Invoke-RestMethod @p
}
function Get-EtatEasyMcp {
  try { $d = Invoke-EasyMcp 'dashboard' $null } catch { return @{ enMarche = $false; erreur = "Easy MCP ne répond pas : $($_.Exception.Message)" } }
  if (-not $d) { return @{ enMarche = $false } }
  @{ enMarche = $true; dossier = $d.project; lien = $d.mcpUrl; tunnel = $d.tunnelMode; tunnelErreur = $d.tunnelError; minutes = [math]::Floor($d.uptimeSec / 60)
     appels = $d.totalCalls; erreurs = $d.totalErrors; lectureSeule = $d.readOnly; shell = -not $d.disableShell; horsDossier = $d.skipJail
     taches = @($d.jobs | Where-Object { $_.status -eq 'running' } | ForEach-Object { @{ id = $_.id; commande = $_.command } })
     derniers = @($d.recentCalls | Select-Object -First 8 | ForEach-Object { @{ heure = ([datetime]$_.ts).ToLocalTime().ToString('HH:mm:ss'); outil = $_.tool; ok = $_.ok; ms = $_.ms; cible = $_.cible } })
     enCours = @($d.activeCalls | ForEach-Object { @{ id = $_.id; outil = $_.tool; cible = $_.cible } })
     changements = @($d.changes | ForEach-Object { @{ id = $_.id; heure = ([datetime]$_.ts).ToLocalTime().ToString('HH:mm:ss'); resume = $_.summary; annule = $_.undone } }) }
}
function Set-ReglageEasyMcp($Corps) {
  $c = @{}; foreach ($k in 'readOnly', 'disableShell', 'skipJail') { if ($Corps.$k -is [bool]) { $c[$k] = $Corps.$k } }
  if (-not $c.Count) { return @{ ok = $false; message = 'Réglage inconnu.' } }
  try { $r = Invoke-EasyMcp 'settings' $c } catch { return @{ ok = $false; message = "Easy MCP ne répond pas : $($_.Exception.Message)" } }
  if (-not $r) { return @{ ok = $false; message = 'Easy MCP ne tourne pas.' } }
  Write-JournalSuperviseur "interface web : Easy MCP réglé ($(($c.Keys | ForEach-Object { "$_=$($c[$_])" }) -join ', '))"
  @{ ok = $true; message = 'Pris en compte tout de suite.' }
}

# ---- HTTP -----------------------------------------------------------------------------------------------------------------
function Send-Octets($Ctx, [int]$Code, [byte[]]$Octets, [string]$Type) {
  $r = $Ctx.Response; $r.StatusCode = $Code; $r.ContentType = $Type
  $r.Headers['Cache-Control'] = 'no-store'; $r.Headers['X-Content-Type-Options'] = 'nosniff'
  $r.Headers['Content-Security-Policy'] = "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src http://127.0.0.1:*; media-src 'self' blob:"
  $r.OutputStream.Write($Octets, 0, $Octets.Length)
}
function Send-Json($Ctx, [int]$Code, $Objet) { Send-Octets $Ctx $Code ([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $Objet -Depth 8 -Compress))) 'application/json; charset=utf-8' }

function Invoke-Requete($Ctx) {
  $req = $Ctx.Request; $chemin = $req.Url.AbsolutePath
  if ($req.Headers['Host'] -ne "127.0.0.1:$Port") { return Send-Json $Ctx 403 @{ erreur = 'hôte refusé' } }   # contre les sites qui visent le port local
  if ($Pages.ContainsKey($chemin) -and $req.HttpMethod -eq 'GET') {
    $f = Join-Path $PSScriptRoot $Pages[$chemin]
    return Send-Octets $Ctx 200 ([IO.File]::ReadAllBytes($f)) $Mimes[[IO.Path]::GetExtension($f)]
  }
  if (-not $chemin.StartsWith('/api/')) { return Send-Json $Ctx 404 @{ erreur = 'introuvable' } }
  if ($req.Headers['X-Token'] -ne $Jeton) { return Send-Json $Ctx 401 @{ erreur = 'jeton refusé' } }
  $corps = if ($req.HttpMethod -eq 'POST') { $t = [IO.StreamReader]::new($req.InputStream, [Text.Encoding]::UTF8).ReadToEnd(); if ($t) { $t | ConvertFrom-Json } }
  switch ($chemin) {
    '/api/etat'     { Send-Json $Ctx 200 (Get-EtatInterface) }
    '/api/config'   { Send-Json $Ctx 200 (Get-ConfigInterface) }
    '/api/reglages' { Send-Json $Ctx 200 (Save-Interface $corps) }
    '/api/mcp'      { Send-Json $Ctx 200 (Get-EtatEasyMcp) }
    '/api/scene'    {   # relayée telle quelle : le contenu des fichiers ne repasse pas par ConvertFrom-Json
      $a = Get-EasyMcpEnMarche; if (-not $a) { return Send-Json $Ctx 200 @{ seq = 0; evenements = @(); absent = $true } }
      $q = "depuis=$([int]$req.QueryString['depuis'])&arbre=$(if ($req.QueryString['arbre'] -eq '1') { 1 } else { 0 })"
      try { $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$($a.port)/api/scene?$q" -Headers @{ 'X-Easy-Mcp-Admin' = $a.admin } -TimeoutSec 5 }
      catch { return Send-Json $Ctx 200 @{ seq = 0; evenements = @(); erreur = "Easy MCP ne répond pas : $($_.Exception.Message)" } }
      Send-Octets $Ctx 200 $r.RawContentStream.ToArray() 'application/json; charset=utf-8'
    }
    '/api/mcp-reglage' { Send-Json $Ctx 200 (Set-ReglageEasyMcp $corps) }
    '/api/mcp-arreter' {
      try { $r = Invoke-EasyMcp 'stop-job' @{ id = [string]$corps.id } } catch { return Send-Json $Ctx 200 @{ ok = $false; message = "Tâche non arrêtée : $($_.Exception.Message)" } }
      Send-Json $Ctx 200 @{ ok = [bool]$r.success; message = $(if ($r.success) { 'Tâche arrêtée.' } else { 'Tâche introuvable.' }) }
    }
    '/api/mcp-annuler' {
      try { $r = Invoke-EasyMcp 'undo' @{ id = [int]$corps.id } } catch { return Send-Json $Ctx 200 @{ ok = $false; message = "Rien d'annulé : $($_.Exception.Message)" } }
      if ($r.success) { Write-JournalSuperviseur "interface web : changement #$($corps.id) annulé" }
      Send-Json $Ctx 200 @{ ok = [bool]$r.success; message = $(if ($r.success) { $r.message } else { "Rien d'annulé : $($r.error)" }) }
    }
    '/api/memoire'  { Send-Json $Ctx 200 (Save-Memoire $corps) }
    '/api/action'   { Send-Json $Ctx 200 (Invoke-Action $corps) }
    '/api/parcourir' { if ($corps.type -notin 'dossier', 'fichier') { return Send-Json $Ctx 400 @{ erreur = 'type inconnu' } }; Send-Json $Ctx 200 @{ id = (Start-Parcourir $corps.type ([string]$corps.depart)) } }
    '/api/parcourir-resultat' { Send-Json $Ctx 200 (Get-Parcourir ([string]$corps.id)) }
    '/api/theme'    {
      if (-not ($Themes | Where-Object { $_.id -eq $corps.id })) { return Send-Json $Ctx 400 @{ erreur = 'thème inconnu' } }
      Set-ThemeChoisi $corps.id; Send-Json $Ctx 200 @{ ok = $true }
    }
    default { Send-Json $Ctx 404 @{ erreur = 'introuvable' } }
  }
}

$http = [Net.HttpListener]::new(); $http.Prefixes.Add("http://127.0.0.1:$Port/"); $http.Start()
@{ pid = $PID; port = $Port; token = $Jeton } | ConvertTo-Json | Set-Content $FichierServeur -Encoding utf8
Write-JournalSuperviseur "interface web lancée sur le port $Port"
$url = "http://127.0.0.1:$Port/?t=$Jeton"
if ($SansNavigateur) { Write-Output $url } else { Open-Fenetre $url }
# Arrêt : quand plus aucune fenêtre « Easy MCP » n'existe (vérifié toutes les 10 s). Le silence du sondage ne compte pas :
# Edge endort les onglets cachés (plus aucun sondage) alors que la fenêtre est toujours là. Sans navigateur (tests) : 10 min.
$Depart = Get-Date; $VuLe = Get-Date; $ProchainControle = (Get-Date).AddSeconds(10)
# Toutes les fenêtres visibles du bureau (pas seulement la principale de chaque processus : Edge n'en expose qu'une).
Add-Type -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices;
public static class FenetresEasyMcp {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  public static bool Existe(string debut) {
    bool trouve = false;
    EnumWindows((h, l) => { if (IsWindowVisible(h)) { var s = new StringBuilder(256); GetWindowText(h, s, 256); if (s.ToString().StartsWith(debut)) { trouve = true; return false; } } return true; }, IntPtr.Zero);
    return trouve;
  }
}
"@
function Test-FenetreOuverte { [FenetresEasyMcp]::Existe('Easy MCP') }
try {
  :boucle while ($true) {
    $tache = $http.GetContextAsync()
    while (-not $tache.Wait(2000)) {
      if ($SansNavigateur) { if (((Get-Date) - $Depart).TotalMinutes -gt 10) { break boucle }; continue }
      if ((Get-Date) -lt $ProchainControle) { continue }
      $ProchainControle = (Get-Date).AddSeconds(10)
      if (Test-FenetreOuverte) { $VuLe = Get-Date } elseif (((Get-Date) - $VuLe).TotalSeconds -gt $Delais.sansFenetreSecondes) { break boucle }
    }
    $ctx = $tache.Result
    # Un client qui coupe en plein envoi (fenêtre fermée, onglet endormi, rechargement) fait échouer l'écriture ou la fermeture :
    # ça ne doit jamais arrêter le serveur.
    try { Invoke-Requete $ctx } catch { try { Send-Json $ctx 500 @{ erreur = $_.Exception.Message } } catch { Write-JournalSuperviseur "interface web : réponse perdue ($($_.Exception.Message))" } }
    try { $ctx.Response.Close() } catch { Write-JournalSuperviseur "interface web : connexion coupée par le navigateur ($($_.Exception.Message))" }
  }
} finally {
  $http.Stop(); if (Test-Path -LiteralPath $FichierServeur) { Remove-Item -LiteralPath $FichierServeur }
  Write-JournalSuperviseur 'interface web arrêtée (fenêtre fermée)'
}
