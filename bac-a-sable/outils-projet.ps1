# Prépare sur le PC les outils Linux d'un projet pour le bac à sable : la boîte les voit dans /outils/bin, sur son PATH
# (monté en lecture seule par boite.ps1). La boîte n'a ni ces outils ni toujours accès aux versions GitHub (séance du
# 2026-11-27) : le PC les télécharge une fois. Outils : ceux du rokit.toml du dossier ou de ses sous-dossiers directs,
# plus pwsh. Déjà présents dans la même version = rien téléchargé. Sortie : une ligne par outil ; échec = exception.
param([Parameter(Mandatory)][string]$Dossier, [Parameter(Mandatory)][string]$Cible)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$bin = Join-Path $Cible 'bin'; $cache = Join-Path $Cible 'cache'
New-Item -ItemType Directory -Force $bin, $cache | Out-Null
$manifeste = Join-Path $Cible 'outils.json'
$deja = @{}; if (Test-Path $manifeste) { (Get-Content $manifeste -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $deja[$_.Name] = $_.Value } }
$entetes = @{ 'User-Agent' = 'easy-mcp-bac-a-sable'; Accept = 'application/vnd.github+json' }

function Get-Version([string]$Depot, [string]$Version) {
  foreach ($tag in "v$Version", $Version) {
    try { return Invoke-RestMethod "https://api.github.com/repos/$Depot/releases/tags/$tag" -Headers $entetes }
    catch { if ($_.Exception.Response.StatusCode.value__ -ne 404) { throw "versions GitHub de $Depot illisibles : $($_.Exception.Message)" } }
  }
  throw "version $Version introuvable pour $Depot"
}
# Archive Linux x86-64 (glibc) : ni ARM, ni musl, ni variante « light » ; le nom qui dit x86_64 passe devant.
function Select-ArchiveLinux($Assets, [string]$Extension) {
  $c = @($Assets | Where-Object { $_.name -match 'linux' -and $_.name.EndsWith($Extension) -and $_.name -notmatch 'aarch64|arm|i686|musl|light' })
  $c = @($c | Sort-Object @{ e = { $_.name -notmatch 'x86_64|x64|amd64' } }, @{ e = { $_.name.Length } })
  if (-not $c) { throw "aucune archive Linux x86-64 parmi : $(($Assets.name) -join ', ')" }
  $c[0]
}
function Save-Archive($Asset) {
  $f = Join-Path $cache $Asset.name
  if (-not (Test-Path $f)) { Invoke-WebRequest -UseBasicParsing $Asset.browser_download_url -OutFile "$f.part" -Headers @{ 'User-Agent' = $entetes['User-Agent'] }; Move-Item "$f.part" $f }
  $f
}

$outils = [ordered]@{}
$tomls = @(Get-Item -LiteralPath (Join-Path $Dossier 'rokit.toml') -ErrorAction SilentlyContinue) + @(Get-ChildItem -LiteralPath $Dossier -Directory -ErrorAction SilentlyContinue | ForEach-Object { Get-Item -LiteralPath (Join-Path $_.FullName 'rokit.toml') -ErrorAction SilentlyContinue })
foreach ($t in $tomls | Where-Object { $_ }) {
  foreach ($l in Get-Content -LiteralPath $t.FullName) { if ($l -match '^\s*([\w.-]+)\s*=\s*"([\w.-]+/[\w.-]+)@([\w.+-]+)"') { $outils[$Matches[1]] = "$($Matches[2])@$($Matches[3])" } }
}
foreach ($nom in $outils.Keys) {
  $spec = $outils[$nom]
  if ($deja[$nom] -eq $spec) { Write-Host "  $nom : déjà prêt ($spec)"; continue }
  $depot, $version = $spec -split '@'
  $zip = Save-Archive (Select-ArchiveLinux (Get-Version $depot $version).assets '.zip')
  $tmp = Join-Path $cache "x-$nom"; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp
  $exe = @(Get-ChildItem $tmp -Recurse -File | Where-Object { -not $_.Extension -or $_.Extension -eq '.bin' })
  if ($exe.Count -ne 1) { throw "$nom : archive inattendue ($(($exe.Name) -join ', '))" }
  Copy-Item $exe[0].FullName (Join-Path $bin $nom.ToLower()) -Force   # nom en minuscules : Linux distingue la casse (StyLua → stylua)
  Remove-Item -Recurse -Force $tmp
  $deja[$nom] = $spec; Write-Host "  $nom : $spec prêt"
}
# pwsh : dernière version stable de PowerShell, lancée par un petit script (son dossier garde ses bibliothèques).
$ps = Invoke-RestMethod 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers $entetes
if ($deja['pwsh'] -ne $ps.tag_name) {
  $tgz = Save-Archive (Select-ArchiveLinux $ps.assets '.tar.gz')
  $dest = Join-Path $Cible 'pwsh'; Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue; New-Item -ItemType Directory $dest | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xzf $tgz -C $dest; if ($LASTEXITCODE -ne 0) { throw "pwsh : extraction en échec (code $LASTEXITCODE)" }
  [IO.File]::WriteAllText((Join-Path $bin 'pwsh'), "#!/bin/sh`nexec /outils/pwsh/pwsh `"`$@`"`n")
  $deja['pwsh'] = $ps.tag_name; Write-Host "  pwsh : $($ps.tag_name) prêt"
} else { Write-Host "  pwsh : déjà prêt ($($ps.tag_name))" }
$deja | ConvertTo-Json | Set-Content $manifeste -Encoding utf8
