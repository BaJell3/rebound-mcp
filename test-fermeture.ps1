# Test réel : fermer la fenêtre noire d'Easy MCP (mode bac à sable) lance l'extinction. Sans Docker : le script
# d'extinction est remplacé par un témoin qui écrit un fichier. Code 1 si un échec.
$ErrorActionPreference = 'Stop'
$tmp = Join-Path $env:TEMP "easymcp-fermeture-$(Get-Random)"; New-Item -ItemType Directory $tmp | Out-Null
$temoin = Join-Path $tmp 'extinction-lancee.txt'
"Set-Content -LiteralPath '$temoin' -Value 'ok'" | Set-Content (Join-Path $tmp 'temoin.ps1')
$titre = "EasyMcpFermeture$(Get-Random)"
$env:EASY_MCP_TOKEN = 'g' * 48; $env:EASY_MCP_TUNNEL = 'none'; $env:EASY_MCP_SANDBOX = 'conteneur-de-test'
$env:EASY_MCP_SCRIPT_EXTINCTION = Join-Path $tmp 'temoin.ps1'
$serveur = Join-Path $PSScriptRoot 'server.js'
# Console à soi (start) : la fermer envoie à node le même signal que l'auteur qui ferme la fenêtre noire.
Start-Process cmd.exe -ArgumentList '/c', "start `"$titre`" node `"$serveur`" `"$tmp`" --port 9540 --no-open" -WindowStyle Hidden
$pret = $false; for ($k = 0; $k -lt 30 -and -not $pret; $k++) { Start-Sleep -Milliseconds 300; $pret = [bool](Get-NetTCPConnection -LocalPort 9540 -State Listen -ErrorAction SilentlyContinue) }
& taskkill /FI "WINDOWTITLE eq $titre*" | Out-Null       # sans /F : fermeture normale de la fenêtre
for ($k = 0; $k -lt 30 -and -not (Test-Path $temoin); $k++) { Start-Sleep -Milliseconds 300 }
$ok1 = $pret; $ok2 = Test-Path $temoin
$reste = Get-NetTCPConnection -LocalPort 9540 -State Listen -ErrorAction SilentlyContinue
if ($reste) { Stop-Process -Id $reste.OwningProcess -Force }
Remove-Item $tmp -Recurse -Force
"$(if ($ok1) { 'OK   ' } else { 'ECHEC' }) Easy MCP lancé dans sa fenêtre"
"$(if ($ok2) { 'OK   ' } else { 'ECHEC' }) fenêtre fermée → extinction du bac à sable lancée"
if (-not ($ok1 -and $ok2)) { exit 1 }
