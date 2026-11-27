# Change la clé du lien MCP (en cas de doute). Le nouveau lien devra être recollé dans les connecteurs Gemini.
. (Join-Path $PSScriptRoot 'boite.ps1')
if (Get-NetTCPConnection -LocalPort $Cfg.port -State Listen -ErrorAction SilentlyContinue) {
  Write-Host 'Le bac à sable est allumé : éteins-le d''abord, puis relance ce raccourci.' -ForegroundColor Yellow
} else {
  $f = Join-Path $HOME '.easy-mcp\token'
  $b = [byte[]]::new(24); [System.Security.Cryptography.RandomNumberGenerator]::Fill($b)
  Set-Content $f (($b | ForEach-Object { $_.ToString('x2') }) -join '') -NoNewline -Encoding ascii
  Write-Host 'Nouvelle clé créée. Au prochain allumage, le nouveau lien sera copié dans le presse-papiers :' -ForegroundColor Green
  Write-Host 'remplace l''ancien dans Gemini (gemini.google.com/customize/connectors).'
}
Read-Host "`nEntrée pour fermer cette fenêtre"
