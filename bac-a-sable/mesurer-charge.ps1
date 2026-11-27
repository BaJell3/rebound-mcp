# Stress test: 16 busy loops + 8 GB allocated inside the box; expected <= ~400% CPU, memory <= 6 GB.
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
  Write-Host "Memory-hog process still alive: $alive; kernel: $(& $Docker exec $Cfg.conteneurTravail sh -c 'cat /sys/fs/cgroup/memory.events 2>/dev/null | tr ''\n'' '' ''')"
  $oom = & $Docker inspect -f '{{.State.OOMKilled}}' $Cfg.conteneurTravail
  Write-Host "Container OOMKilled: $oom (the hog process can be killed alone without killing the box)"
  $nproc = & $Docker exec $Cfg.conteneurTravail nproc
  Write-Host "nproc seen inside box: $nproc"
} finally { Remove-Conteneurs }
