# Settings tests on disposable copies (never real config.json). Output: OK/FAIL per check, exit code 1 on failure.
. (Join-Path $PSScriptRoot 'donnees.ps1')
$tmp = New-Item -ItemType Directory (Join-Path $env:TEMP "reglages-test-$(Get-Random)")
$ReglagesFichiers = @{ easy = "$tmp\easy.json"; bac = "$tmp\bac.json" }
'{"tunnel":"funnel","lastSeenReleaseId":7}' | Set-Content "$tmp\easy.json"
'{"dossierTravail":"x","image":"node:22","cpus":2,"memoire":"6g","port":9494,"drive":{"distant":"","sauvegardes":"y","maxSuppressions":50},"conteneurGarde":"g"}' | Set-Content "$tmp\bac.json"
'{"outils":[]}' | Set-Content "$tmp\registre.json"; '{"other":1}' | Set-Content "$tmp\not-registry.json"
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add(($(if ($c) { 'OK   ' } else { 'FAIL ' })) + " $n") }

$v = Get-Reglages
Ok 'read: tunnel and nested key' ($v['easy:tunnel'] -eq 'funnel' -and $v['bac:drive.maxSuppressions'] -eq '50')

$bon = [ordered]@{ 'easy:registre' = "$tmp\registre.json"; 'easy:tunnel' = 'none'; 'bac:dossierTravail' = "$tmp"; 'bac:drive.distant' = 'drive:bac'
  'bac:drive.sauvegardes' = '%TEMP%'; 'bac:drive.maxSuppressions' = '10'; 'bac:cpus' = '1'; 'bac:memoire' = '4g'; 'bac:port' = '9500'; 'bac:image' = 'node:22-bookworm' }
$e = Save-Reglages $bon
$easy = Get-Content "$tmp\easy.json" -Raw | ConvertFrom-Json; $bac = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'valid save without error' ($e.Count -eq 0)
Ok 'unknown keys preserved (lastSeenReleaseId, conteneurGarde)' ($easy.lastSeenReleaseId -eq 7 -and $bac.conteneurGarde -eq 'g')
Ok 'number saved as number, nested key saved' ($bac.cpus -is [long] -or $bac.cpus -is [int])
Ok 'nested key saved' ($bac.drive.maxSuppressions -eq 10 -and $bac.drive.distant -eq 'drive:bac')
Ok '%TEMP% expanded to real path' ($bac.drive.sauvegardes -eq (Resolve-Path $env:TEMP).Path)
Ok 'registry saved with forward slashes (read by Node)' ($easy.registre -eq "$tmp\registre.json".Replace('\', '/'))
Ok '.bak backup written' (Test-Path "$tmp\bac.json.bak")

$ThemeChoixFichier = "$tmp\interface.json"
Set-Interface 'langue' 'en'
$avant = Get-Content "$tmp\bac.json" -Raw
foreach ($cas in @(
  @{ k = 'bac:cpus'; v = '999'; n = 'too many CPUs' }, @{ k = 'bac:memoire'; v = '6 GB'; n = 'invalid memory format' },
  @{ k = 'bac:dossierTravail'; v = "$tmp\missing"; n = 'missing folder' }, @{ k = 'easy:registre'; v = "$tmp\not-registry.json"; n = 'file is not a registry' },
  @{ k = 'bac:port'; v = '80'; n = 'reserved port' }, @{ k = 'bac:drive.distant'; v = 'no colon'; n = 'invalid rclone remote' },
  @{ k = 'bac:image'; v = ''; n = 'required field empty' }, @{ k = 'easy:tunnel'; v = 'ftp'; n = 'unknown choice' },
  @{ k = 'bac:moteur'; v = 'hyperv'; n = 'unknown sandbox engine' }, @{ k = 'bac:wslReseau'; v = 'lan'; n = 'unknown wsl network mode' },
  @{ k = 'bac:wslDistro'; v = 'bad distro!'; n = 'invalid wsl distro name' })) {
  $s = [ordered]@{} + $bon; $s[$cas.k] = $cas.v
  $e = Save-Reglages $s
  Ok "rejected: $($cas.n)" ($e.Count -eq 1)
}
Ok 'nothing written when an input is rejected' ((Get-Content "$tmp\bac.json" -Raw) -eq $avant)
$s = [ordered]@{} + $bon; $s['easy:registre'] = ''; [void](Save-Reglages $s)
Ok 'empty registry accepted (instructions only)' ((Get-Content "$tmp\easy.json" -Raw | ConvertFrom-Json).registre -eq '')

$v = Get-Reglages
Ok 'missing value -> default (auto-off true, 15 min)' ($v['bac:superviseur.extinctionAuto'] -eq 'True' -and $v['bac:superviseur.delaiMinutes'] -eq '15')
$s = [ordered]@{} + $bon; $s['bac:superviseur.extinctionAuto'] = 'False'; $s['bac:superviseur.delaiMinutes'] = '30'; $e = Save-Reglages $s
$b2 = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'boolean saved inside newly created object' ($e.Count -eq 0 -and $b2.superviseur.extinctionAuto -eq $false -and $b2.superviseur.delaiMinutes -eq 30)
$s['bac:superviseur.delaiMinutes'] = '1'; Ok 'delay under 2 min rejected' ((Save-Reglages $s).Count -eq 1)

$ReglagesRecents = "$tmp\recents.json"
New-Item -ItemType Directory "$tmp\a", "$tmp\b" | Out-Null
Add-DossierRecent "$tmp\a"; Add-DossierRecent "$tmp\b"; Add-DossierRecent "$tmp\a"
$l = @(Get-DossiersRecents)
Ok 'recent folders: latest first, deduplicated' ($l.Count -eq 2 -and $l[0] -eq "$tmp\a" -and $l[1] -eq "$tmp\b")

# Themes: valid shipped file, stored choice (on a copy), invalid theme rejected.
$th = Get-Themes
Ok 'themes: shipped file valid, multiple themes' ($th.Count -ge 6)
Ok 'themes: no choice -> first theme' ((Get-ThemeChoisi $th).id -eq $th[0].id)
Set-ThemeChoisi $th[2].id
Ok 'themes: stored choice reloaded' ((Get-ThemeChoisi $th).id -eq $th[2].id)
Set-ThemeChoisi 'unknown'
Ok 'themes: deleted theme -> first theme' ((Get-ThemeChoisi $th).id -eq $th[0].id)
$ThemesFichier = "$tmp\themes-broken.json"
'{"themes":[{"id":"Bad Id","nom":"X"}]}' | Set-Content $ThemesFichier
$e = try { Get-Themes; '' } catch { $_.Exception.Message }
Ok 'themes: invalid id rejected' ($e -match 'missing or invalid id')

# Language & Get-Texte: explicit fr/en, fallback to culture when absent, placeholder substitution.
$txObj = [IO.File]::ReadAllText((Join-Path (Split-Path $PSScriptRoot) 'interface\textes.json'), [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
Set-Interface 'langue' 'fr'
Ok 'language: stored fr read back' ((Get-Langue) -eq 'fr')
Ok 'Get-Texte fr with vars' ((Get-Texte 'srv.detail.free_mem' @{ gb = 8 }) -eq $txObj.fr.'srv.detail.free_mem'.Replace('{gb}', '8'))
Set-Interface 'langue' 'en'
Ok 'language: stored en read back' ((Get-Langue) -eq 'en')
Ok 'Get-Texte en with vars' ((Get-Texte 'srv.detail.free_mem' @{ gb = 8 }) -eq $txObj.en.'srv.detail.free_mem'.Replace('{gb}', '8'))
Set-Interface 'langue' 'zz'
$expectedDefault = if ((Get-Culture).TwoLetterISOLanguageName -eq 'fr') { 'fr' } else { 'en' }
Ok 'language: invalid value falls back to Windows culture' ((Get-Langue) -eq $expectedDefault)

# Window memory: folder, bounds and theme kept together, absurd values ignored.
Set-Interface 'dernierDossier' "$tmp\b"; Set-Interface 'fenetre' ([ordered]@{ largeur = 900; hauteur = 700; x = 10; y = 20 })
$m = Get-Interface; $fe = Get-FenetreMemorisee
Ok 'memory: folder, bounds and theme kept together' ($m.dernierDossier -eq "$tmp\b" -and $fe.largeur -eq 900 -and $fe.y -eq 20 -and $m.theme)
Set-Interface 'fenetre' ([ordered]@{ largeur = 5; hauteur = 5; x = 0; y = 0 })
Ok 'memory: tiny window ignored' ($null -eq (Get-FenetreMemorisee))
'not json' | Set-Content $ThemeChoixFichier
Ok 'memory: damaged file -> empty without crashing' ($null -eq (Get-Interface).dernierDossier)
Ok 'language: absent file falls back to Windows culture' ((Get-Langue) -eq $expectedDefault)

# Dynamic external read-only folders list (easy:lecture).
$ext1 = Join-Path $tmp 'ext1'; $ext2 = Join-Path $tmp 'ext2'; New-Item -ItemType Directory $ext1, $ext2 | Out-Null
$e = Save-Reglages ([ordered]@{ 'easy:lecture' = (@{ docs = $ext1; notes = $ext2 } | ConvertTo-Json -Compress) })
$ez = Get-Content "$tmp\easy.json" -Raw | ConvertFrom-Json
Ok 'lecture: dynamic multi-folder list saved' ($e.Count -eq 0 -and $ez.lecture.docs -eq (Resolve-Path $ext1).Path -and $ez.lecture.notes -eq (Resolve-Path $ext2).Path)
$eBadAlias = Save-Reglages ([ordered]@{ 'easy:lecture' = (@{ 'bad alias!' = $ext1 } | ConvertTo-Json -Compress) })
Ok 'lecture: invalid alias rejected' ($eBadAlias.Count -eq 1)
$eBadDir = Save-Reglages ([ordered]@{ 'easy:lecture' = (@{ docs = "$tmp\nope" } | ConvertTo-Json -Compress) })
Ok 'lecture: missing external folder rejected' ($eBadDir.Count -eq 1)

# Field-by-field save + restore initial snapshot.
Save-Instantane
$e = Save-Reglages ([ordered]@{ 'bac:cpus' = '1' }); $b3 = Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json
Ok 'single field saved, others intact' ($e.Count -eq 0 -and $b3.cpus -eq 1 -and $b3.memoire -eq '4g' -and $b3.superviseur.delaiMinutes -eq 30)
[void](Save-Reglages ([ordered]@{ 'bac:memoire' = '2g' }))
Ok 'restore initial snapshot: 2 files restored' ((Restore-Instantane) -eq 2 -and (Get-Content "$tmp\bac.json" -Raw | ConvertFrom-Json).memoire -eq '4g')

Remove-Item $tmp -Recurse -Force
$res
if ($res -match '^FAIL') { exit 1 }
