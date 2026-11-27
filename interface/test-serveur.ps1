# Test du serveur de l'interface (sans fenêtre, sans toucher aux vrais réglages ni au bac à sable). Code 1 si un échec.
# Ferme le serveur d'une session précédente, en lance un en mode test, le malmène (jeton, hôte, connexions coupées en plein vol).
$serveur = Join-Path $PSScriptRoot 'serveur.ps1'
$etatFichier = Join-Path $env:LOCALAPPDATA 'easy-mcp-interface.json'
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add($(if ($c) { 'OK    ' } else { 'ECHEC ' }) + $n) }
if (Test-Path $etatFichier) { $v = Get-Content $etatFichier -Raw | ConvertFrom-Json; Stop-Process -Id $v.pid -Force -ErrorAction SilentlyContinue; Remove-Item $etatFichier -ErrorAction SilentlyContinue }
$p = Start-Process pwsh -ArgumentList '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', "`"$serveur`"", '-SansNavigateur' -WindowStyle Hidden -PassThru
for ($i = 0; $i -lt 20 -and -not (Test-Path $etatFichier); $i++) { Start-Sleep 1 }
try {
  $s = Get-Content $etatFichier -Raw | ConvertFrom-Json; $base = "http://127.0.0.1:$($s.port)"; $h = @{ 'X-Token' = $s.token }
  Ok 'état lisible avec le jeton' ((Invoke-RestMethod "$base/api/etat" -Headers $h -TimeoutSec 10).etat -in 'eteint', 'allume', 'allumage', 'extinction', 'nettoyage', 'erreur')
  $code = try { Invoke-RestMethod "$base/api/etat" -TimeoutSec 10 | Out-Null; 200 } catch { [int]$_.Exception.Response.StatusCode }
  Ok 'sans jeton : refusé (401)' ($code -eq 401)
  $tcp = [Net.Sockets.TcpClient]::new('127.0.0.1', $s.port); $f = $tcp.GetStream()
  $b = [Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.1`r`nHost: evil.example`r`nConnection: close`r`n`r`n"); $f.Write($b, 0, $b.Length)
  $rep = [IO.StreamReader]::new($f).ReadToEnd(); $tcp.Close()
  Ok 'mauvais nom d''hôte : refusé (403)' ($rep -match '^HTTP/1.1 403')
  foreach ($page in '/', '/app.js', '/app.css', '/themes.css') { Ok "page $page servie" ((Invoke-WebRequest "$base$page" -TimeoutSec 10).StatusCode -eq 200) }
  # Régression : un navigateur qui coupe en plein envoi arrêtait tout le serveur.
  1..40 | ForEach-Object {
    $c = [Net.Sockets.TcpClient]::new('127.0.0.1', $s.port); $g = $c.GetStream()
    $q = [Text.Encoding]::ASCII.GetBytes("GET /api/config HTTP/1.1`r`nHost: 127.0.0.1:$($s.port)`r`nX-Token: $($s.token)`r`n`r`n"); $g.Write($q, 0, $q.Length)
    $c.Client.LingerState = [Net.Sockets.LingerOption]::new($true, 0); $c.Close()
  }
  Start-Sleep 1
  Ok 'serveur vivant après 40 connexions coupées en vol' ((Invoke-RestMethod "$base/api/config" -Headers $h -TimeoutSec 10).champs.Count -gt 5)
  $id = (Invoke-RestMethod "$base/api/parcourir" -Method Post -Headers $h -Body '{"type":"dossier","depart":""}' -ContentType 'application/json').id
  Start-Sleep 2
  $sw = [Diagnostics.Stopwatch]::StartNew(); Invoke-RestMethod "$base/api/etat" -Headers $h -TimeoutSec 5 | Out-Null
  Ok 'serveur répond pendant que la boîte Parcourir est ouverte' ($sw.ElapsedMilliseconds -lt 3000)
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match [regex]::Escape("easy-mcp-parcourir-$id") } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep 1
  $r = Invoke-RestMethod "$base/api/parcourir-resultat" -Method Post -Headers $h -Body "{`"id`":`"$id`"}" -ContentType 'application/json'
  Ok 'boîte fermée sans choix : résultat vide, serveur intact' ($r.fini -and -not $r.chemin)
} finally { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; Remove-Item $etatFichier -ErrorAction SilentlyContinue }
$res
if ($res -match '^ECHEC' -or -not $res.Count) { exit 1 }
