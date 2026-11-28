# Builds the shareable zip package (code + agent guide), without personal config, design notes or jury files.
# Refuses the package if any personal pattern is found (list passed via parameter, never included in the package).
param([string]$Sortie = (Join-Path $env:TEMP 'easy-mcp-bac-a-sable.zip'), [string[]]$MotifsInterdits = @())
$ErrorActionPreference = 'Stop'
# If no list passed: ~/.easy-mcp/motifs-paquet.txt (kept outside package); missing list = refuse, never ship unchecked.
if (-not $MotifsInterdits) {
  $f = Join-Path $HOME '.easy-mcp\motifs-paquet.txt'
  if (-not (Test-Path $f)) { throw "Personal patterns file missing ($f): package not built." }
  $MotifsInterdits = @(Get-Content $f -Encoding utf8 | ForEach-Object { $_.Trim() } | Where-Object { $_ -and -not $_.StartsWith('#') })
}
$src = Split-Path $PSScriptRoot
$tmp = Join-Path $env:TEMP "paquet-bac-a-sable-$(Get-Random)"
$fichiers = 'LISEZ-MOI.txt', 'README-WINDOWS.txt', 'INSTALLER.cmd', 'installer\installer.ps1', 'LICENSE', 'README.md', 'CHANGELOG.md', 'server.js', 'easy-mcp.js', 'easy-mcp.bat', 'package.json',
  'test-durci.js', 'test-historique.js', 'test-git-lecture.js', 'test-fermeture.ps1', 'test-multi.js', 'test-bac-a-sable.js', 'test-batch.js', 'test-correctifs.js', 'test-scene.js', 'test-langue.js', 'test-compat-agents.js', 'test-multisession.js', 'test-rust.js', 'GUIDE-AGENT-bac-a-sable.md',
  'bac-a-sable\boite.ps1', 'bac-a-sable\outils-projet.ps1', 'bac-a-sable\allumer.ps1', 'bac-a-sable\eteindre.ps1', 'bac-a-sable\changer-cle.ps1', 'bac-a-sable\tester.ps1', 'bac-a-sable\mesurer-charge.ps1',
  'bac-a-sable\config.exemple.json', 'bac-a-sable\garde\Dockerfile', 'bac-a-sable\garde\regles.sh',
  'reglages\donnees.ps1', 'reglages\themes.json', 'reglages\test-donnees.ps1',
  'interface\serveur.ps1', 'interface\index.html', 'interface\app.js', 'interface\scene-logique.js', 'interface\app.css', 'interface\themes.css', 'interface\textes.json', 'interface\film.ps1', 'interface\test-serveur.ps1',
  'superviseur\logique.ps1', 'superviseur\superviseur.ps1', 'superviseur\test-logique.ps1'
foreach ($f in $fichiers) { $d = Join-Path $tmp $f; New-Item -ItemType Directory -Force (Split-Path $d) | Out-Null; Copy-Item (Join-Path $src $f) $d }
$fuites = foreach ($m in $MotifsInterdits) { Get-ChildItem $tmp -Recurse -File | Select-String -SimpleMatch -Pattern $m | ForEach-Object { "$($_.Path.Substring($tmp.Length + 1)):$($_.LineNumber) contains a forbidden pattern" } }
if ($fuites) { $fuites; Remove-Item $tmp -Recurse -Force; throw 'Package refused: personal data found.' }
if (Test-Path $Sortie) { Remove-Item $Sortie }
Compress-Archive -Path (Join-Path $tmp '*') -DestinationPath $Sortie
Remove-Item $tmp -Recurse -Force
Write-Host "Package: $Sortie ($([math]::Round((Get-Item $Sortie).Length / 1KB)) KB, $($fichiers.Count) files, $($MotifsInterdits.Count) patterns checked)"
