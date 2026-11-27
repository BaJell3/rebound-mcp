# Prepares Linux project tools on the PC for the sandbox: the container sees them in /outils/bin on its PATH
# (mounted read-only by boite.ps1). Downloads once on the host: tools from rokit.toml in the shared folder or its direct
# subfolders, plus pwsh. Already at the same version = skipped. Output: one line per tool; failure = throw.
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
    catch { if ($_.Exception.Response.StatusCode.value__ -ne 404) { throw "GitHub releases unreadable for ${Depot}: $($_.Exception.Message)" } }
  }
  throw "version $Version not found for $Depot"
}
# Linux x86-64 (glibc) archive: skip ARM, musl, or "light" variants; prefer names explicitly containing x86_64/x64/amd64.
function Select-ArchiveLinux($Assets, [string]$Extension) {
  $c = @($Assets | Where-Object { $_.name -match 'linux' -and $_.name.EndsWith($Extension) -and $_.name -notmatch 'aarch64|arm|i686|musl|light' })
  $c = @($c | Sort-Object @{ e = { $_.name -notmatch 'x86_64|x64|amd64' } }, @{ e = { $_.name.Length } })
  if (-not $c) { throw "no Linux x86-64 archive among: $(($Assets.name) -join ', ')" }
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
  if ($deja[$nom] -eq $spec) { Write-Host "  $nom : already ready ($spec)"; continue }
  $depot, $version = $spec -split '@'
  $zip = Save-Archive (Select-ArchiveLinux (Get-Version $depot $version).assets '.zip')
  $tmp = Join-Path $cache "x-$nom"; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp
  $exe = @(Get-ChildItem $tmp -Recurse -File | Where-Object { -not $_.Extension -or $_.Extension -eq '.bin' })
  if ($exe.Count -ne 1) { throw "$nom : unexpected archive ($(($exe.Name) -join ', '))" }
  Copy-Item $exe[0].FullName (Join-Path $bin $nom.ToLower()) -Force   # lowercase name: Linux is case-sensitive (StyLua -> stylua)
  Remove-Item -Recurse -Force $tmp
  $deja[$nom] = $spec; Write-Host "  $nom : $spec ready"
}
# pwsh: latest stable PowerShell release, launched via a wrapper script so its directory keeps its libraries.
$ps = Invoke-RestMethod 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers $entetes
if ($deja['pwsh'] -ne $ps.tag_name) {
  $tgz = Save-Archive (Select-ArchiveLinux $ps.assets '.tar.gz')
  $dest = Join-Path $Cible 'pwsh'; Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue; New-Item -ItemType Directory $dest | Out-Null
  & "$env:SystemRoot\System32\tar.exe" -xzf $tgz -C $dest; if ($LASTEXITCODE -ne 0) { throw "pwsh: extraction failed (exit code $LASTEXITCODE)" }
  [IO.File]::WriteAllText((Join-Path $bin 'pwsh'), "#!/bin/sh`nexec /outils/pwsh/pwsh `"`$@`"`n")
  $deja['pwsh'] = $ps.tag_name; Write-Host "  pwsh : $($ps.tag_name) ready"
} else { Write-Host "  pwsh : already ready ($($ps.tag_name))" }
$deja | ConvertTo-Json | Set-Content $manifeste -Encoding utf8
