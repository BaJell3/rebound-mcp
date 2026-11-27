# Test des réglages sur des copies jetables (jamais les vrais config.json). Sortie : OK/ECHEC par contrôle, code 1 si un échec.
. (Join-Path $PSScriptRoot 'donnees.ps1')
$tmp = New-Item -ItemType Directory (Join-Path $env:TEMP "reglages-test-$(Get-Random)")
$ReglagesFichiers = @{ easy = "$tmp\easy.json"; bac = "$tmp\bac.json" }
'{"tunnel":"funnel","lastSeenReleaseId":7}' | Set-Content "$tmp\easy.json"
'{"dossierTravail":"x","image":"node:22","cpus":2,"memoire":"6g","port":9494,"drive":{"distant":"","sauvegardes":"y","maxSuppressions":50},"conteneurGarde":"g"}' | Set-Content "$tmp\bac.json"
'{"outils":[]}' | Set-Content "$tmp\registre.json"; '{"autre":1}' | Set-Content "$tmp\pas-registre.json"
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add(($(if ($c) { 'OK   ' } else { 'ECHEC' })) + " $n") }

$v = Get-Reglages
Ok 'lecture : tunnel et clé imbriquée' ($v['easy:tunnel'] -eq 'funnel' -and $v['bac:drive.maxSuppressions'] -eq '50')

$bon = [ordered]@{ 'easy:registre' = "$tmp\registre.json"; 'easy:tunnel' = 'none'; 'bac:dossierTravail' = "$tmp"; 'bac:drive.distant' = 'drive:bac'
  'bac:drive.sauvegardes' = '%TEMP%'; 'bac:drive.maxSuppressions' = '10'; 'bac:cpus' = '1'; 'bac:memoire' = '4g'; 'bac:port' = '9500'; 'bac:image' = 'node:22-bookworm' }
$e = Save-Reglages $bon
$easy = Get-Content "$tmp\easy.json" -Raw | ConvertFrom-Json; $bac = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'enregistrement valide sans erreur' ($e.Count -eq 0)
Ok 'clés inconnues gardées (lastSeenReleaseId, conteneurGarde)' ($easy.lastSeenReleaseId -eq 7 -and $bac.conteneurGarde -eq 'g')
Ok 'nombre écrit en nombre, clé imbriquée écrite' ($bac.cpus -is [long] -or $bac.cpus -is [int])
Ok 'clé imbriquée écrite' ($bac.drive.maxSuppressions -eq 10 -and $bac.drive.distant -eq 'drive:bac')
Ok '%TEMP% développé en chemin réel' ($bac.drive.sauvegardes -eq (Resolve-Path $env:TEMP).Path)
Ok 'registre en chemin à barres obliques (lu par Node)' ($easy.registre -eq "$tmp\registre.json".Replace('\', '/'))
Ok 'sauvegarde .bak écrite' (Test-Path "$tmp\bac.json.bak")

$avant = Get-Content "$tmp\bac.json" -Raw
foreach ($cas in @(
  @{ k = 'bac:cpus'; v = '999'; n = 'trop de processeurs' }, @{ k = 'bac:memoire'; v = '6 Go'; n = 'mémoire mal écrite' },
  @{ k = 'bac:dossierTravail'; v = "$tmp\absent"; n = 'dossier absent' }, @{ k = 'easy:registre'; v = "$tmp\pas-registre.json"; n = 'fichier qui n''est pas un registre' },
  @{ k = 'bac:port'; v = '80'; n = 'port réservé' }, @{ k = 'bac:drive.distant'; v = 'sans deux points'; n = 'distant rclone mal écrit' },
  @{ k = 'bac:image'; v = ''; n = 'champ obligatoire vide' }, @{ k = 'easy:tunnel'; v = 'ftp'; n = 'choix inconnu' })) {
  $s = [ordered]@{} + $bon; $s[$cas.k] = $cas.v
  $e = Save-Reglages $s
  Ok "refusé : $($cas.n)" ($e.Count -eq 1)
}
Ok 'aucune écriture quand une saisie est refusée' ((Get-Content "$tmp\bac.json" -Raw) -eq $avant)
$s = [ordered]@{} + $bon; $s['easy:registre'] = ''; [void](Save-Reglages $s)
Ok 'registre vide accepté (consigne seule)' ((Get-Content "$tmp\easy.json" -Raw | ConvertFrom-Json).registre -eq '')

$v = Get-Reglages
Ok 'valeur absente → défaut (extinction auto oui, 15 min)' ($v['bac:superviseur.extinctionAuto'] -eq 'True' -and $v['bac:superviseur.delaiMinutes'] -eq '15')
$s = [ordered]@{} + $bon; $s['bac:superviseur.extinctionAuto'] = 'False'; $s['bac:superviseur.delaiMinutes'] = '30'; $e = Save-Reglages $s
$b2 = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'oui-non écrit en booléen dans un objet créé' ($e.Count -eq 0 -and $b2.superviseur.extinctionAuto -eq $false -and $b2.superviseur.delaiMinutes -eq 30)
$s['bac:superviseur.delaiMinutes'] = '1'; Ok 'délai sous 2 min refusé' ((Save-Reglages $s).Count -eq 1)

$ReglagesRecents = "$tmp\recents.json"
New-Item -ItemType Directory "$tmp\a", "$tmp\b" | Out-Null
Add-DossierRecent "$tmp\a"; Add-DossierRecent "$tmp\b"; Add-DossierRecent "$tmp\a"
$l = @(Get-DossiersRecents)
Ok 'dossiers récents : dernier en tête, sans doublon' ($l.Count -eq 2 -and $l[0] -eq "$tmp\a" -and $l[1] -eq "$tmp\b")

# Thèmes : fichier réel valide, choix mémorisé (sur une copie), thème invalide refusé.
$ThemeChoixFichier = "$tmp\interface.json"
$th = Get-Themes
Ok 'thèmes : fichier livré valide, plusieurs thèmes' ($th.Count -ge 6)
Ok 'thèmes : sans choix → le premier' ((Get-ThemeChoisi $th).id -eq $th[0].id)
Set-ThemeChoisi $th[2].id
Ok 'thèmes : choix mémorisé relu' ((Get-ThemeChoisi $th).id -eq $th[2].id)
Set-ThemeChoisi 'inconnu'
Ok 'thèmes : thème supprimé → le premier' ((Get-ThemeChoisi $th).id -eq $th[0].id)
$ThemesFichier = "$tmp\themes-casse.json"
'{"themes":[{"id":"Mauvais Id","nom":"X"}]}' | Set-Content $ThemesFichier
$e = try { Get-Themes; '' } catch { $_.Exception.Message }
Ok 'thèmes : id invalide refusé' ($e -match 'id absent ou invalide')

# Mémoire de la fenêtre : dossier et place retenus avec le thème, valeurs absurdes ignorées.
Set-Interface 'dernierDossier' "$tmp\b"; Set-Interface 'fenetre' ([ordered]@{ largeur = 900; hauteur = 700; x = 10; y = 20 })
$m = Get-Interface; $fe = Get-FenetreMemorisee
Ok 'mémoire : dossier, fenêtre et thème gardés ensemble' ($m.dernierDossier -eq "$tmp\b" -and $fe.largeur -eq 900 -and $fe.y -eq 20 -and $m.theme)
Set-Interface 'fenetre' ([ordered]@{ largeur = 5; hauteur = 5; x = 0; y = 0 })
Ok 'mémoire : fenêtre minuscule ignorée' ($null -eq (Get-FenetreMemorisee))
'pas du json' | Set-Content $ThemeChoixFichier
Ok 'mémoire : fichier abîmé → vide, sans planter' ($null -eq (Get-Interface).dernierDossier)

# Enregistrement champ par champ + retour à l'ouverture.
Save-Instantane
$e = Save-Reglages ([ordered]@{ 'bac:cpus' = '1' }); $b3 = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'un seul champ enregistré, les autres intacts' ($e.Count -eq 0 -and $b3.cpus -eq 1 -and $b3.memoire -eq '4g' -and $b3.superviseur.delaiMinutes -eq 30)
[void](Save-Reglages ([ordered]@{ 'bac:memoire' = '2g' }))
Ok 'retour à l''ouverture : 2 fichiers remis' ((Restore-Instantane) -eq 2 -and (Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json).memoire -eq '4g')

Remove-Item $tmp -Recurse -Force
$res
if ($res -match '^ECHEC') { exit 1 }
