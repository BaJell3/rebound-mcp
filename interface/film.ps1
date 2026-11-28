# Re-encodes a studio recording (<Dossier>\source) into a clean, lightweight, VFR H.264 <Dossier>\film.mp4.
# Order: GPU H.264 (NVENC, AMF, QSV) then CPU libx264. H.264 plays natively in every browser/Windows/Discord
# without missing HEVC/AV1 extensions, encodes fast, and stays small with variable framerate on screen/UI recordings.
param([Parameter(Mandatory)][string]$Dossier)
$ErrorActionPreference = 'Stop'
$Encodeurs = [ordered]@{
  h264_nvenc = '-preset', 'p5', '-rc', 'vbr', '-cq', '26', '-b:v', '0', '-maxrate', '6M', '-bufsize', '12M', '-profile:v', 'high', '-g', '120'
  h264_amf   = '-quality', 'balanced', '-rc', 'cqp', '-qp_i', '26', '-qp_p', '28', '-profile:v', 'high', '-g', '120'
  h264_qsv   = '-preset', 'medium', '-global_quality', '26', '-profile:v', 'high', '-g', '120'
  libx264    = '-preset', 'veryfast', '-crf', '25', '-maxrate', '6M', '-bufsize', '12M', '-profile:v', 'high', '-tune', 'animation', '-g', '120'
}
$source = Join-Path $Dossier 'source'; $sortie = Join-Path $Dossier 'film.mp4'
$taille = "$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 $source)".Trim()
if ($taille -notmatch '^(\d+),(\d+)') { [Console]::Error.WriteLine('unreadable recording'); exit 1 }
$l = [int]([math]::Ceiling([int]$Matches[1] / 2) * 2); $h = [int]([math]::Ceiling([int]$Matches[2] / 2) * 2)
# Fit every frame into even dimensions (handles mid-recording window resizes) and force yuv420p for universal playback.
$filtre = "scale=${l}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${l}:${h}:-1:-1,format=yuv420p"
foreach ($e in $Encodeurs.Keys) {
  $options = $Encodeurs[$e]
  $erreur = ffmpeg -v error -y -fflags +genpts -i $source -an -vf $filtre -fps_mode vfr -c:v $e @options -movflags +faststart $sortie 2>&1
  if ($LASTEXITCODE -eq 0) { $e; exit 0 }
}
[Console]::Error.WriteLine("no video encoder worked: $($erreur | Select-Object -Last 1)"); exit 1
