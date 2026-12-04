# Re-encodes a studio recording (<Dossier>\source) into a clean, lightweight, VFR H.264 <Dossier>\film.mp4.
# Prefers libx264 with mpdecimate + animation tuning for ultra-compact UI/code recordings, then GPU H.264 fallbacks.
param([Parameter(Mandatory)][string]$Dossier)
$ErrorActionPreference = 'Stop'
$Encodeurs = [ordered]@{
  libx264    = '-preset', 'fast', '-crf', '28', '-maxrate', '2500k', '-bufsize', '5000k', '-profile:v', 'high', '-tune', 'animation', '-g', '240'
  h264_nvenc = '-preset', 'p5', '-rc', 'vbr', '-cq', '30', '-b:v', '0', '-maxrate', '2500k', '-bufsize', '5000k', '-profile:v', 'high', '-g', '240'
  h264_amf   = '-quality', 'quality', '-rc', 'cqp', '-qp_i', '30', '-qp_p', '32', '-profile:v', 'high', '-g', '240'
  h264_qsv   = '-preset', 'medium', '-global_quality', '30', '-profile:v', 'high', '-g', '240'
}
$source = Join-Path $Dossier 'source'; $sortie = Join-Path $Dossier 'film.mp4'
$taille = "$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 $source)".Trim()
if ($taille -notmatch '^(\d+),(\d+)') { [Console]::Error.WriteLine('unreadable recording'); exit 1 }
$l = [int]([math]::Ceiling([int]$Matches[1] / 2) * 2); $h = [int]([math]::Ceiling([int]$Matches[2] / 2) * 2)
# Drop identical static frames (mpdecimate), fit every frame into even dimensions, and force yuv420p for universal playback.
$filtre = "mpdecimate,scale=${l}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${l}:${h}:-1:-1,format=yuv420p"
foreach ($e in $Encodeurs.Keys) {
  $options = $Encodeurs[$e]
  $erreur = ffmpeg -v error -y -fflags +genpts -i $source -an -vf $filtre -fps_mode vfr -c:v $e @options -movflags +faststart $sortie 2>&1
  if ($LASTEXITCODE -eq 0) { $e; exit 0 }
}
[Console]::Error.WriteLine("no video encoder worked: $($erreur | Select-Object -Last 1)"); exit 1
