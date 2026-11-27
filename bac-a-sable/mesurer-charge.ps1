# Mesure que le plafond tient : 16 boucles de calcul + 8 Go demandés dans la boîte ; attendu ≈ 400 % de processeur au plus, mémoire ≤ 6 Go.
param([switch]$GarderDocker)
. (Join-Path $PSScriptRoot 'boite.ps1')
try {
  Start-MoteurDocker
  Start-Conteneurs
  & $Docker exec -d $Cfg.conteneurTravail sh -c 'for i in $(seq 16); do (while :; do :; done) & done; wait'
  & $Docker exec -d $Cfg.conteneurTravail node -e 'const a=[]; setInterval(()=>{ try { a.push(Buffer.alloc(256*1024*1024,1)); } catch(e){} }, 300)'
  Start-Sleep 12
  1..10 | ForEach-Object { & $Docker stats --no-stream --format '{{.Name}} CPU={{.CPUPerc}} MEM={{.MemUsage}}' $Cfg.conteneurTravail; Start-Sleep 4 }
  $alive = & $Docker exec $Cfg.conteneurTravail sh -c 'ps -eo args | grep -c "^node -e"'
  Write-Host "Processus gourmand encore vivant : $alive ; noyau : $(& $Docker exec $Cfg.conteneurTravail sh -c 'cat /sys/fs/cgroup/memory.events 2>/dev/null | tr ''\n'' '' ''')"
  $oom = & $Docker inspect -f '{{.State.OOMKilled}}' $Cfg.conteneurTravail
  Write-Host "Conteneur tué pour mémoire : $oom (le processus gourmand peut être tué seul, sans tuer la boîte)"
  $nproc = & $Docker exec $Cfg.conteneurTravail nproc
  Write-Host "nproc vu dans la boîte : $nproc"
} finally { Remove-Conteneurs }
