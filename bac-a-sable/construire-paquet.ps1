# Construit le paquet partageable (code + guide pour agent), sans config personnelle, notes de conception ni jury.
# Puis refuse le paquet si un motif personnel y traîne (liste passée en paramètre, jamais écrite dans le paquet).
param([string]$Sortie = (Join-Path $env:TEMP 'easy-mcp-bac-a-sable.zip'), [string[]]$MotifsInterdits = @())
$ErrorActionPreference = 'Stop'
# Sans liste passée : ~/.easy-mcp/motifs-paquet.txt (gardée hors du paquet) ; aucune liste = refus, jamais un paquet non contrôlé.
if (-not $MotifsInterdits) {
  $f = Join-Path $HOME '.easy-mcp\motifs-paquet.txt'
  if (-not (Test-Path $f)) { throw "Liste des motifs personnels absente ($f) : paquet non construit." }
  $MotifsInterdits = @(Get-Content $f -Encoding utf8 | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
}
$src = Split-Path $PSScriptRoot
$tmp = Join-Path $env:TEMP "paquet-bac-a-sable-$(Get-Random)"
$fichiers = 'LISEZ-MOI.txt', 'INSTALLER.cmd', 'installer\installer.ps1', 'LICENSE', 'README.md', 'server.js', 'easy-mcp.js', 'easy-mcp.bat', 'package.json', 'test-durci.js', 'test-historique.js', 'test-git-lecture.js', 'test-fermeture.ps1', 'test-multi.js', 'test-bac-a-sable.js', 'test-batch.js', 'test-correctifs.js', 'test-scene.js', 'GUIDE-AGENT-bac-a-sable.md',
  'bac-a-sable\boite.ps1', 'bac-a-sable\outils-projet.ps1', 'bac-a-sable\allumer.ps1', 'bac-a-sable\eteindre.ps1', 'bac-a-sable\changer-cle.ps1', 'bac-a-sable\tester.ps1', 'bac-a-sable\mesurer-charge.ps1',
  'bac-a-sable\config.exemple.json', 'bac-a-sable\garde\Dockerfile', 'bac-a-sable\garde\regles.sh',
  'reglages\donnees.ps1', 'reglages\themes.json', 'reglages\test-donnees.ps1',
  'interface\serveur.ps1', 'interface\index.html', 'interface\app.js', 'interface\scene-logique.js', 'interface\app.css', 'interface\themes.css', 'interface\test-serveur.ps1', 'superviseur\logique.ps1', 'superviseur\superviseur.ps1', 'superviseur\test-logique.ps1'
foreach ($f in $fichiers) { $d = Join-Path $tmp $f; New-Item -ItemType Directory -Force (Split-Path $d) | Out-Null; Copy-Item (Join-Path $src $f) $d }
$fuites = foreach ($m in $MotifsInterdits) { Get-ChildItem $tmp -Recurse -File | Select-String -SimpleMatch -Pattern $m | ForEach-Object { "$($_.Path.Substring($tmp.Length + 1)):$($_.LineNumber) contient un motif interdit" } }
if ($fuites) { $fuites; Remove-Item $tmp -Recurse -Force; throw 'Paquet refusé : données personnelles trouvées.' }
if (Test-Path $Sortie) { Remove-Item $Sortie }
Compress-Archive -Path (Join-Path $tmp '*') -DestinationPath $Sortie
Remove-Item $tmp -Recurse -Force
Write-Host "Paquet : $Sortie ($([math]::Round((Get-Item $Sortie).Length / 1KB)) Ko, $($fichiers.Count) fichiers, $($MotifsInterdits.Count) motifs contrôlés)"
