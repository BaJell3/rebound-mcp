# Real test: closing the Easy MCP console window (sandbox mode) triggers shutdown. Without Docker: the shutdown
# script is replaced with a witness script that writes a file. Exit code 1 on failure.
$ErrorActionPreference = 'Stop'
$tmp = Join-Path $env:TEMP "easymcp-fermeture-$(Get-Random)"; New-Item -ItemType Directory $tmp | Out-Null
$temoin = Join-Path $tmp 'shutdown-launched.txt'
"Set-Content -LiteralPath '$temoin' -Value 'ok'" | Set-Content (Join-Path $tmp 'temoin.ps1')
$titre = "EasyMcpClose$(Get-Random)"
$env:EASY_MCP_TOKEN = 'g' * 48; $env:EASY_MCP_TUNNEL = 'none'; $env:EASY_MCP_SANDBOX = 'test-container'
$env:EASY_MCP_SCRIPT_EXTINCTION = Join-Path $tmp 'temoin.ps1'
$serveur = Join-Path $PSScriptRoot 'server.js'
# Dedicated console (start): closing it sends node the same signal as closing the console window manually.
Start-Process cmd.exe -ArgumentList '/c', "start `"$titre`" node `"$serveur`" `"$tmp`" --port 9540 --no-open" -WindowStyle Hidden
$pret = $false; for ($k = 0; $k -lt 30 -and -not $pret; $k++) { Start-Sleep -Milliseconds 300; $pret = [bool](Get-NetTCPConnection -LocalPort 9540 -State Listen -ErrorAction SilentlyContinue) }
& taskkill /FI "WINDOWTITLE eq $titre*" | Out-Null       # without /F: normal window close
for ($k = 0; $k -lt 30 -and -not (Test-Path $temoin); $k++) { Start-Sleep -Milliseconds 300 }
$ok1 = $pret; $ok2 = Test-Path $temoin
$reste = Get-NetTCPConnection -LocalPort 9540 -State Listen -ErrorAction SilentlyContinue
if ($reste) { Stop-Process -Id $reste.OwningProcess -Force }
Remove-Item $tmp -Recurse -Force
"$(if ($ok1) { 'OK   ' } else { 'FAIL ' }) Easy MCP launched in its console window"
"$(if ($ok2) { 'OK   ' } else { 'FAIL ' }) console window closed -> sandbox shutdown launched"
if (-not ($ok1 -and $ok2)) { exit 1 }
