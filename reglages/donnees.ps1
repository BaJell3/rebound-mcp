# Réglages d'Easy MCP et du bac à sable : liste des champs, lecture, contrôle, écriture (aucun affichage ici).
# Ajouter un réglage = ajouter une ligne à $Champs.

$ReglagesFichiers = @{
  easy = Join-Path $HOME '.easy-mcp\config.json'                          # lu par server.js (loadConfig)
  bac  = Join-Path (Split-Path $PSScriptRoot) 'bac-a-sable\config.json'    # lu par bac-a-sable\boite.ps1
}
$ReglagesRecents = Join-Path $HOME '.easy-mcp\recent-projects.json'        # écrit par server.js (saveRecents)

function Test-Registre([string]$p) {
  try { $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json } catch { return "Le fichier n'est pas un JSON lisible : $($_.Exception.Message)" }
  if ($null -eq $j.outils) { return "Le fichier n'a pas de liste « outils » : ce n'est pas un registre d'outils." }
}

$Champs = @(
  @{ Fichier = 'easy'; Cle = 'registre'; Groupe = 'Easy MCP'; Libelle = 'Liste des outils envoyée à Gemini'; Type = 'fichier'; Requis = $false
     Aide = 'Registre lu à chaque connexion ; vide = seulement la consigne « lis AGENTS.md ».'; Verifie = ${function:Test-Registre} }
  @{ Fichier = 'easy'; Cle = 'driveGemini'; Groupe = 'Easy MCP'; Libelle = 'Dossier Drive tenu par Gemini'; Type = 'texte'; Requis = $false; Motif = '^[^\\/:*?"<>|]{1,80}$'
     Aide = 'Gemini y recopie les notes de chaque projet (un sous-dossier par projet, racine du Drive) ; absent = IA-Projets. Lu à chaque connexion.' }
  @{ Fichier = 'easy'; Cle = 'lecture.competences'; Groupe = 'Easy MCP'; Libelle = 'Dossier prêté en lecture : @competences'; Type = 'dossier'; Requis = $false
     Aide = 'Gemini le lit (jamais n''écrit) sous @competences ; vide = non prêté. Pris au prochain lancement.' }
  @{ Fichier = 'easy'; Cle = 'lecture.partage'; Groupe = 'Easy MCP'; Libelle = 'Dossier prêté en lecture : @partage'; Type = 'dossier'; Requis = $false
     Aide = 'Lu sous @partage ; vide = non prêté.' }
  @{ Fichier = 'easy'; Cle = 'lecture.autre'; Groupe = 'Easy MCP'; Libelle = 'Dossier prêté en lecture : @autre'; Type = 'dossier'; Requis = $false
     Aide = 'Un dossier de plus, lu sous @autre ; vide = non prêté.' }
  @{ Fichier = 'easy'; Cle = 'tunnel'; Groupe = 'Easy MCP'; Libelle = 'Passage par Internet'; Type = 'choix'; Requis = $true
     Choix = [ordered]@{ funnel = 'Tailscale Funnel (adresse fixe)'; cloudflare = 'Cloudflare (adresse qui change)'; none = 'Aucun (local seulement)' }
     Aide = 'Pris au prochain lancement.' }
  @{ Fichier = 'bac'; Cle = 'superviseur.extinctionAuto'; Groupe = 'Automatique'; Libelle = 'Éteindre seul si Gemini ne fait rien'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'Docker et WSL arrêtés : la mémoire revient aux jeux. Avertissement 1 min avant.' }
  @{ Fichier = 'bac'; Cle = 'superviseur.delaiMinutes'; Groupe = 'Automatique'; Libelle = 'Après (minutes sans appel)'; Type = 'nombre'; Requis = $true; Min = 2; Max = 240; Defaut = 15
     Aide = 'Une tâche longue lancée par Gemini compte comme activité.' }
  @{ Fichier = 'bac'; Cle = 'superviseur.demarrageWindows'; Groupe = 'Automatique'; Libelle = 'Icône lancée avec Windows'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'Icône près de l''horloge (le bac à sable, lui, reste éteint jusqu''à ce que tu l''allumes).' }
  @{ Fichier = 'bac'; Cle = 'dossierTravail'; Groupe = 'Bac à sable'; Libelle = 'Dossier de travail (synchro Drive)'; Type = 'dossier'; Requis = $true
     Aide = 'Proposé en premier à l''allumage ; seul dossier copié sur Drive.' }
  @{ Fichier = 'bac'; Cle = 'drive.distant'; Groupe = 'Bac à sable'; Libelle = 'Copie sur Google Drive (rclone)'; Type = 'texte'; Requis = $false
     Motif = '^[\w.-]+:[^\s]*$'; Aide = 'Forme « remote:dossier » ; vide = pas de synchro.' }
  @{ Fichier = 'bac'; Cle = 'drive.sauvegardes'; Groupe = 'Bac à sable'; Libelle = 'Dossier des sauvegardes'; Type = 'dossier'; Requis = $true
     Aide = 'Fichiers remplacés ou supprimés par la synchro.' }
  @{ Fichier = 'bac'; Cle = 'drive.maxSuppressions'; Groupe = 'Bac à sable'; Libelle = 'Suppressions max par synchro'; Type = 'nombre'; Requis = $true; Min = 0; Max = 100000
     Aide = 'Au-delà, la synchro s''arrête au lieu de tout effacer.' }
  @{ Fichier = 'bac'; Cle = 'cpus'; Groupe = 'Bac à sable'; Libelle = 'Processeurs'; Type = 'nombre'; Requis = $true; Min = 1; Max = [Environment]::ProcessorCount
     Aide = "Cœurs prêtés au bac à sable (machine : $([Environment]::ProcessorCount))." }
  @{ Fichier = 'bac'; Cle = 'memoire'; Groupe = 'Bac à sable'; Libelle = 'Mémoire'; Type = 'texte'; Requis = $true; Motif = '^\d+[mg]$'
     Aide = 'Ex. 6g ou 4096m.' }
  @{ Fichier = 'bac'; Cle = 'port'; Groupe = 'Bac à sable'; Libelle = 'Port local'; Type = 'nombre'; Requis = $true; Min = 1024; Max = 65535
     Aide = 'Port du serveur du bac à sable.' }
  @{ Fichier = 'bac'; Cle = 'image'; Groupe = 'Bac à sable'; Libelle = 'Image Docker'; Type = 'texte'; Requis = $true; Motif = '^[\w./:-]+$'
     Aide = 'Changer d''image refait le bac à sable au prochain allumage.' }
)

function Read-ReglagesFichier([string]$Cle) {
  $f = $ReglagesFichiers[$Cle]
  if (-not (Test-Path -LiteralPath $f)) { return [pscustomobject]@{} }
  Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
}

function Get-Valeur($Objet, [string]$Chemin) {
  foreach ($p in $Chemin.Split('.')) { if ($null -eq $Objet) { return $null }; $Objet = $Objet.$p }
  $Objet
}

function Set-Valeur($Objet, [string]$Chemin, $Valeur) {
  $parts = $Chemin.Split('.')
  for ($i = 0; $i -lt $parts.Count - 1; $i++) {
    if ($null -eq $Objet.($parts[$i])) { $Objet | Add-Member -NotePropertyName $parts[$i] -NotePropertyValue ([pscustomobject]@{}) -Force }
    $Objet = $Objet.($parts[$i])
  }
  $Objet | Add-Member -NotePropertyName $parts[-1] -NotePropertyValue $Valeur -Force
}

# Valeurs actuelles, en texte, indexées par "fichier:clé".
function Get-Reglages {
  $objets = @{ easy = Read-ReglagesFichier 'easy'; bac = Read-ReglagesFichier 'bac' }
  $r = [ordered]@{}
  foreach ($c in $Champs) {
    $v = Get-Valeur $objets[$c.Fichier] $c.Cle
    if ($null -eq $v) { $v = $c.Defaut }
    $r["$($c.Fichier):$($c.Cle)"] = if ($null -eq $v) { '' } else { [string]$v }
  }
  $r
}

# Contrôle une saisie : renvoie @{ Valeur = <valeur à écrire> } ou @{ Erreur = <message> }.
function Test-Champ($Champ, [string]$Texte) {
  $t = $Texte.Trim()
  if (-not $t) { if ($Champ.Requis) { return @{ Erreur = "$($Champ.Libelle) : obligatoire." } }; return @{ Valeur = '' } }
  switch ($Champ.Type) {
    'dossier' { $p = [Environment]::ExpandEnvironmentVariables($t); if (-not (Test-Path -LiteralPath $p -PathType Container)) { return @{ Erreur = "$($Champ.Libelle) : dossier introuvable ($p)." } }; $v = (Resolve-Path -LiteralPath $p).Path }
    'fichier' { $p = [Environment]::ExpandEnvironmentVariables($t); if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return @{ Erreur = "$($Champ.Libelle) : fichier introuvable ($p)." } }; $v = (Resolve-Path -LiteralPath $p).Path.Replace('\', '/') }
    'nombre'  { $n = 0; if (-not [int]::TryParse($t, [ref]$n) -or $n -lt $Champ.Min -or $n -gt $Champ.Max) { return @{ Erreur = "$($Champ.Libelle) : nombre entier entre $($Champ.Min) et $($Champ.Max) attendu." } }; $v = $n }
    'choix'   { if (-not $Champ.Choix.Contains($t)) { return @{ Erreur = "$($Champ.Libelle) : choix inconnu ($t)." } }; $v = $t }
    'oui-non' { if ($t -notin 'True', 'False') { return @{ Erreur = "$($Champ.Libelle) : oui ou non attendu." } }; $v = $t -eq 'True' }
    default   { $v = $t }
  }
  if ($Champ.Motif -and "$v" -notmatch $Champ.Motif) { return @{ Erreur = "$($Champ.Libelle) : forme attendue — $($Champ.Aide)" } }
  if ($Champ.Verifie) { $e = & $Champ.Verifie $v; if ($e) { return @{ Erreur = "$($Champ.Libelle) : $e" } } }
  @{ Valeur = $v }
}

# Contrôle toutes les saisies (hashtable "fichier:clé" → texte) ; n'écrit rien s'il y a une erreur.
# Renvoie la liste des erreurs (vide = enregistré). Chaque fichier modifié garde sa version d'avant en .bak.
function Save-Reglages($Saisies) {
  $erreurs = [Collections.Generic.List[string]]::new(); $valeurs = @{}
  foreach ($c in $Champs) {
    $k = "$($c.Fichier):$($c.Cle)"; if (-not $Saisies.Contains($k)) { continue }
    $r = Test-Champ $c $Saisies[$k]; if ($r.Erreur) { $erreurs.Add($r.Erreur) } else { $valeurs[$k] = $r.Valeur }
  }
  if ($erreurs.Count) { return , $erreurs }
  foreach ($f in 'easy', 'bac') {
    $mine = $Champs | Where-Object { $_.Fichier -eq $f -and $valeurs.ContainsKey("${f}:$($_.Cle)") }
    if (-not $mine) { continue }
    $o = Read-ReglagesFichier $f
    foreach ($c in $mine) { Set-Valeur $o $c.Cle $valeurs["${f}:$($c.Cle)"] }
    $chemin = $ReglagesFichiers[$f]
    New-Item -ItemType Directory -Force (Split-Path $chemin) | Out-Null
    if (Test-Path -LiteralPath $chemin) { Copy-Item -LiteralPath $chemin "$chemin.bak" -Force }
    [IO.File]::WriteAllText($chemin, ($o | ConvertTo-Json -Depth 10) + "`n", [Text.UTF8Encoding]::new($false))
  }
  , $erreurs
}

function Add-DossierRecent([string]$Dossier) {  # même liste et même limite (10) que server.js
  $l = @($Dossier) + @(Get-DossiersRecents | Where-Object { $_ -ne $Dossier }) | Select-Object -First 10
  New-Item -ItemType Directory -Force (Split-Path $ReglagesRecents) | Out-Null
  [IO.File]::WriteAllText($ReglagesRecents, (ConvertTo-Json @($l)), [Text.UTF8Encoding]::new($false))
}

function Get-DossiersRecents {
  if (-not (Test-Path -LiteralPath $ReglagesRecents)) { return @() }
  @(Get-Content -LiteralPath $ReglagesRecents -Raw | ConvertFrom-Json) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }
}

# ---- Thèmes de l'interface : palettes dans themes.json, choix mémorisé dans ~\.easy-mcp\interface.json ----
$ThemesFichier = Join-Path $PSScriptRoot 'themes.json'
$ThemeChoixFichier = Join-Path $HOME '.easy-mcp\interface.json'

# Liste des thèmes (id + nom ; l'habillage est dans interface	hemes.css) ; échec explicite si le fichier est illisible ou incomplet.
function Get-Themes {
  $liste = @((Get-Content -LiteralPath $ThemesFichier -Raw | ConvertFrom-Json).themes)
  if (-not $liste.Count) { throw "themes.json : aucun thème." }
  foreach ($th in $liste) {
    if ("$($th.id)" -notmatch '^[a-z0-9-]+$' -or -not $th.nom) { throw "themes.json : un thème a un id absent ou invalide (a-z, 0-9, tiret) ou n'a pas de nom." }
  }
  $liste
}

# Thème mémorisé ; sans choix valide (fichier absent, thème supprimé) : le premier de la liste.
function Get-ThemeChoisi($Themes) {
  $id = $null
  if (Test-Path -LiteralPath $ThemeChoixFichier) { try { $id = (Get-Content -LiteralPath $ThemeChoixFichier -Raw | ConvertFrom-Json).theme } catch { $id = $null } }
  $t = $Themes | Where-Object { $_.id -eq $id } | Select-Object -First 1
  if ($t) { $t } else { $Themes[0] }
}

function Set-ThemeChoisi([string]$Id) { Set-Interface 'theme' $Id }

# ---- Mémoire de la fenêtre (même fichier que le thème) : dernier dossier choisi, taille et place de la fenêtre ----
function Get-Interface {
  if (-not (Test-Path -LiteralPath $ThemeChoixFichier)) { return [pscustomobject]@{} }
  try { Get-Content -LiteralPath $ThemeChoixFichier -Raw | ConvertFrom-Json } catch { [pscustomobject]@{} }   # fichier abîmé : on repart à vide (thème par défaut)
}
function Set-Interface([string]$Cle, $Valeur) {
  New-Item -ItemType Directory -Force (Split-Path $ThemeChoixFichier) | Out-Null
  $o = Get-Interface
  $o | Add-Member -NotePropertyName $Cle -NotePropertyValue $Valeur -Force
  [IO.File]::WriteAllText($ThemeChoixFichier, ($o | ConvertTo-Json -Depth 4) + "`n", [Text.UTF8Encoding]::new($false))
}
# Fenêtre mémorisée, bornée à des valeurs plausibles ; $null si rien de valable.
function Get-FenetreMemorisee {
  $f = (Get-Interface).fenetre; if (-not $f) { return $null }
  $l = [int]$f.largeur; $h = [int]$f.hauteur
  if ($l -lt 480 -or $h -lt 400 -or $l -gt 8000 -or $h -gt 8000) { return $null }
  @{ largeur = $l; hauteur = $h; x = [int]$f.x; y = [int]$f.y }
}

# ---- Instantané à l'ouverture : l'enregistrement est automatique, on peut donc revenir à l'état d'avant la séance ----
function Save-Instantane { foreach ($f in $ReglagesFichiers.Values) { if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f "$f.ouverture" -Force } } }
function Restore-Instantane {
  $n = 0
  foreach ($f in $ReglagesFichiers.Values) { if (Test-Path -LiteralPath "$f.ouverture") { if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f "$f.bak" -Force };Copy-Item -LiteralPath "$f.ouverture" $f -Force; $n++ } }
  $n
}
