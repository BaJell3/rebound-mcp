# Web UI server test (headless, without touching real settings or sandbox). Exit code 1 on failure.
# Uses isolated LOCALAPPDATA and USERPROFILE/HOME so live user UI and interface.json are never touched.
$serveur = Join-Path $PSScriptRoot 'serveur.ps1'
$localReel = $env:LOCALAPPDATA
$profileReel = $env:USERPROFILE
$homeReel = $env:HOME
$tmpRoot = Join-Path $env:TEMP "easy-mcp-test-ui-$(Get-Random)"
$env:LOCALAPPDATA = Join-Path $tmpRoot 'local'
$env:USERPROFILE = Join-Path $tmpRoot 'home'
$env:HOME = $env:USERPROFILE
New-Item -ItemType Directory $env:LOCALAPPDATA, $env:USERPROFILE | Out-Null
$etatFichier = Join-Path $env:LOCALAPPDATA 'easy-mcp-interface.json'
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add($(if ($c) { 'OK    ' } else { 'FAIL  ' }) + $n) }
$p = Start-Process pwsh -ArgumentList '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', "`"$serveur`"", '-SansNavigateur' -WindowStyle Hidden -PassThru
for ($i = 0; $i -lt 100 -and -not (Test-Path $etatFichier); $i++) { Start-Sleep -Milliseconds 150 }
try {
  $s = Get-Content $etatFichier -Raw | ConvertFrom-Json; $base = "http://127.0.0.1:$($s.port)"; $h = @{ 'X-Token' = $s.token }
  Ok 'state readable with token' ((Invoke-RestMethod "$base/api/etat" -Headers $h -TimeoutSec 10).etat -in 'eteint', 'allume', 'allumage', 'extinction', 'nettoyage', 'erreur')
  $code = try { Invoke-RestMethod "$base/api/etat" -TimeoutSec 10 | Out-Null; 200 } catch { [int]$_.Exception.Response.StatusCode }
  Ok 'without token: refused (401)' ($code -eq 401)
  $tcp = [Net.Sockets.TcpClient]::new('127.0.0.1', $s.port); $f = $tcp.GetStream()
  $b = [Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.1`r`nHost: evil.example`r`nConnection: close`r`n`r`n"); $f.Write($b, 0, $b.Length)
  $rep = [IO.StreamReader]::new($f).ReadToEnd(); $tcp.Close()
  Ok 'bad Host header: refused (403)' ($rep -match '^HTTP/1.1 403')
  foreach ($page in '/', '/app.js', '/app.css', '/themes.css', '/textes.json') {
    $r = Invoke-WebRequest "$base$page" -TimeoutSec 10
    Ok "page $page served" ($r.StatusCode -eq 200)
  }
  $tx = Invoke-RestMethod "$base/textes.json" -TimeoutSec 10
  Ok '/textes.json valid JSON with fr and en' ($null -ne $tx.fr -and $null -ne $tx.en)
  $cfg = Invoke-RestMethod "$base/api/config" -Headers $h -TimeoutSec 10
  Ok '/api/config returns langue and translated field labels' ($cfg.langue -in 'fr', 'en' -and $cfg.champs[0].libelle -notmatch '^cfg\.')
  $lr = Invoke-RestMethod "$base/api/langue" -Method Post -Headers $h -Body '{"langue":"en"}' -ContentType 'application/json' -TimeoutSec 10
  $cfgEn = Invoke-RestMethod "$base/api/config" -Headers $h -TimeoutSec 10
  Ok '/api/langue switches to en and /api/config reflects it' ($lr.ok -and $cfgEn.langue -eq 'en' -and $cfgEn.champs[0].libelle -eq $tx.en.'cfg.registry.label')
  $lrFr = Invoke-RestMethod "$base/api/langue" -Method Post -Headers $h -Body '{"langue":"fr"}' -ContentType 'application/json' -TimeoutSec 10
  $cfgFr = Invoke-RestMethod "$base/api/config" -Headers $h -TimeoutSec 10
  Ok '/api/langue switches to fr and /api/config reflects it' ($lrFr.ok -and $cfgFr.langue -eq 'fr' -and $cfgFr.champs[0].libelle -eq $tx.fr.'cfg.registry.label')
  $badLang = try { Invoke-RestMethod "$base/api/langue" -Method Post -Headers $h -Body '{"langue":"xx"}' -ContentType 'application/json' -TimeoutSec 10 | Out-Null; 200 } catch { [int]$_.Exception.Response.StatusCode }
  Ok '/api/langue rejects unknown language (400)' ($badLang -eq 400)
  # Regression: a browser disconnecting mid-response previously stopped the whole server.
  1..40 | ForEach-Object {
    $c = [Net.Sockets.TcpClient]::new('127.0.0.1', $s.port); $g = $c.GetStream()
    $q = [Text.Encoding]::ASCII.GetBytes("GET /api/config HTTP/1.1`r`nHost: 127.0.0.1:$($s.port)`r`nX-Token: $($s.token)`r`n`r`n"); $g.Write($q, 0, $q.Length)
    $c.Client.LingerState = [Net.Sockets.LingerOption]::new($true, 0); $c.Close()
  }
  Start-Sleep -Milliseconds 150
  Ok 'server alive after 40 aborted connections' ((Invoke-RestMethod "$base/api/config" -Headers $h -TimeoutSec 10).champs.Count -gt 5)
  $id = (Invoke-RestMethod "$base/api/parcourir" -Method Post -Headers $h -Body '{"type":"dossier","depart":""}' -ContentType 'application/json').id
  $dlgProc = $null
  for ($i = 0; $i -lt 30 -and -not $dlgProc; $i++) {
    Start-Sleep -Milliseconds 150
    $dlgProc = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match [regex]::Escape("easy-mcp-parcourir-$id") }
  }
  $sw = [Diagnostics.Stopwatch]::StartNew(); Invoke-RestMethod "$base/api/etat" -Headers $h -TimeoutSec 5 | Out-Null
  Ok 'server responds while Browse dialog is open' ($sw.ElapsedMilliseconds -lt 3000)
  if ($dlgProc) { $dlgProc | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }
  $r = $null
  for ($i = 0; $i -lt 30; $i++) {
    $r = Invoke-RestMethod "$base/api/parcourir-resultat" -Method Post -Headers $h -Body "{`"id`":`"$id`"}" -ContentType 'application/json'
    if ($r.fini) { break }
    Start-Sleep -Milliseconds 100
  }
  Ok 'dialog closed without choice: empty result, server intact' ($r.fini -and -not $r.chemin)
  if (Get-Command ffmpeg -ErrorAction SilentlyContinue) {
    function Send-Film([string]$Fichier) {
      $id = (Invoke-RestMethod "$base/api/film" -Method Post -Headers $h -InFile $Fichier -ContentType 'application/octet-stream' -TimeoutSec 20).id
      for ($i = 0; $i -lt 200; $i++) {
        Start-Sleep -Milliseconds 150
        $e = Invoke-RestMethod "$base/api/film-etat" -Method Post -Headers $h -Body "{`"id`":`"$id`"}" -ContentType 'application/json' -TimeoutSec 10
        if ($e.fini) { break }
      }
      @{ id = $id; etat = $e }
    }
    $tmp = Join-Path $tmpRoot 'film'; New-Item -ItemType Directory $tmp | Out-Null
    ffmpeg -v error -f lavfi -i 'testsrc2=s=320x180:d=0.5:r=20' -c:v libvpx -b:v 500k -f webm (Join-Path $tmp 'take')
    $bon = Send-Film (Join-Path $tmp 'take')
    Ok "recording re-encoded ($($bon.etat.encodeur))" ($bon.etat.ok -and $bon.etat.encodeur)
    Invoke-WebRequest "$base/api/film-fichier?id=$($bon.id)" -Headers $h -OutFile (Join-Path $tmp 'film.mp4') -TimeoutSec 20
    $vu = "$(ffprobe -v error -select_streams v:0 -count_frames -show_entries stream=codec_name,nb_read_frames -of csv=p=0 (Join-Path $tmp 'film.mp4'))".Trim()
    Ok "re-encoded video served, all frames kept ($vu)" ($vu -match '^(av1|hevc|h264),10\b')
    Ok 'temporary files removed after download' (-not (Test-Path (Join-Path $env:TEMP "easy-mcp-film-$($bon.id)")))
    Set-Content (Join-Path $tmp 'bad') 'not a video'
    $rate = Send-Film (Join-Path $tmp 'bad')
    Ok 'unreadable recording: failure reported' ($rate.etat.fini -and -not $rate.etat.ok -and $rate.etat.erreur)
  } else { $res.Add('SKIP  recording round trip: ffmpeg not installed') }
} finally {
  Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  $env:LOCALAPPDATA = $localReel
  $env:USERPROFILE = $profileReel
  if ($null -eq $homeReel) { Remove-Item Env:HOME -ErrorAction SilentlyContinue } else { $env:HOME = $homeReel }
  Remove-Item $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}
$res
if ($res -match '^FAIL' -or -not $res.Count) { exit 1 }
