# Rotates the MCP link token (if compromised). The new link must be re-pasted in Gemini connectors.
. (Join-Path $PSScriptRoot 'boite.ps1')
if (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue) {
  Write-Host 'The sandbox is running: stop it first, then run this again.' -ForegroundColor Yellow
} else {
  $f = Join-Path $HOME '.easy-mcp\token'
  $b = [byte[]]::new(24); [System.Security.Cryptography.RandomNumberGenerator]::Fill($b)
  Set-Content $f (($b | ForEach-Object { $_.ToString('x2') }) -join '') -NoNewline -Encoding ascii
  Write-Host 'New key generated. On next startup, the new link will be copied to your clipboard:' -ForegroundColor Green
  Write-Host 'replace the old URL in Gemini (gemini.google.com/customize/connectors).'
}
Read-Host "`nPress Enter to close this window"
