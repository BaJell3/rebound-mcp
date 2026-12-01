# Guided installer for "Gemini Sandbox". Compatible with Windows PowerShell 5.1 (launched by INSTALLER.cmd).
# Resumable: each completed step is recorded; re-running INSTALLER.cmd resumes at the first incomplete step.
param([switch]$Verifier, [string]$BureauTest)   # -Verifier: check without installing or modifying; -BureauTest: shortcuts & guide path override (tests)
# 'Continue': in PowerShell 5.1, 'Stop' turns any stderr line from a native exe (2>&1) into a terminating error;
# each step checks its own result and calls Echec.
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$Paquet = Split-Path $PSScriptRoot
. (Join-Path $Paquet 'reglages\donnees.ps1')
$Base = Join-Path $env:LOCALAPPDATA 'BacASable'
$App = Join-Path $Base 'app'
$EtatFichier = Join-Path $Base 'installation.txt'
New-Item -ItemType Directory -Force $Base | Out-Null
Start-Transcript -Path (Join-Path $Base 'installation.log') -Append | Out-Null
$Docker = 'C:\Program Files\Docker\Docker\resources\bin\docker.exe'
$DockerDesktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
$Tailscale = 'C:\Program Files\Tailscale\tailscale.exe'
$Port = 9494
$Bureau = if ($BureauTest) { New-Item -ItemType Directory -Force $BureauTest | Out-Null; $BureauTest } else { [Environment]::GetFolderPath('Desktop') }

function Titre($t) { Write-Host ''; Write-Host ('=' * 70) -ForegroundColor DarkCyan; Write-Host "  $t" -ForegroundColor Cyan; Write-Host ('=' * 70) -ForegroundColor DarkCyan }
function Ok($t) { Write-Host "  [OK] $t" -ForegroundColor Green }
function Info($t) { Write-Host "  $t" }
function Attention($t) { Write-Host "  /!\ $t" -ForegroundColor Yellow }
function Echec($t) {
  Write-Host ''; Write-Host "  $(Get-Texte 'inst.problem' @{ msg = $t })" -ForegroundColor Red
  Write-Host "  $(Get-Texte 'inst.problem_hint')" -ForegroundColor Red
  Write-Host "  $(Get-Texte 'inst.full_log' @{ path = (Join-Path $Base 'installation.log') })"
  Stop-Transcript | Out-Null; Read-Host "`n  $(Get-Texte 'inst.press_enter_close')"; exit 1
}
function Geste($t) { Write-Host ''; Write-Host "  $(Get-Texte 'inst.action_prefix' @{ msg = $t })" -ForegroundColor Magenta }
function Entree($t) { if (-not $t) { $t = Get-Texte 'inst.press_enter_done' }; [void](Read-Host "  $t") }
function OuiNon($q, $defaut) {
  $s = if ($defaut) { Get-Texte 'inst.yn_yes' } else { Get-Texte 'inst.yn_no' }
  $r = Read-Host "  $q $s"
  if (-not $r) { return $defaut }
  return ($r -match '^[oOyY]')
}
function Fait($nom) { (Test-Path $EtatFichier) -and ((Get-Content $EtatFichier) -contains $nom) }
function Marquer($nom) { if (-not $Verifier) { Add-Content $EtatFichier $nom } }
function Rafraichir-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Get-WingetExe {
  $w = Get-Command winget -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($w) { return $w.Source }
  $p = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\winget.exe'
  if (Test-Path $p) { return $p }
  return $null
}
# Run a command with a timeout; returns combined stdout + stderr. Never hangs the installer.
function Sortie-Avec-Delai($exe, [string[]]$argv, $secondes) {
  $o = [IO.Path]::GetTempFileName(); $e = [IO.Path]::GetTempFileName()
  $p = Start-Process $exe -ArgumentList $argv -NoNewWindow -PassThru -RedirectStandardOutput $o -RedirectStandardError $e
  if (-not $p.WaitForExit($secondes * 1000)) { try { $p.Kill() } catch {} }
  $t = (Get-Content $o, $e -Raw -ErrorAction SilentlyContinue) -join "`n"
  Remove-Item $o, $e -ErrorAction SilentlyContinue
  return $t
}
function Installer-Paquet($id, $nom, [scriptblock]$present) {
  if (& $present) { Ok (Get-Texte 'inst.pkg_installed_already' @{ name = $nom }); return }
  if ($Verifier) { Attention (Get-Texte 'inst.pkg_missing' @{ name = $nom }); return }
  $w = Get-WingetExe
  if (-not $w) { Echec (Get-Texte 'inst.winget_missing_store') }
  if (-not (OuiNon (Get-Texte 'inst.pkg_ask' @{ name = $nom }) $true)) { Echec (Get-Texte 'inst.pkg_required' @{ name = $nom }) }
  Info (Get-Texte 'inst.pkg_installing' @{ name = $nom })
  & $w install --id $id -e --source winget --accept-package-agreements --accept-source-agreements --silent
  Rafraichir-Path
  if (-not (& $present)) { Echec (Get-Texte 'inst.pkg_failed' @{ name = $nom; code = $LASTEXITCODE }) }
  Ok (Get-Texte 'inst.pkg_ok' @{ name = $nom })
}

Clear-Host
Titre (Get-Texte 'inst.banner_title')
Info (Get-Texte 'inst.banner_1')
Info (Get-Texte 'inst.banner_2')
Info (Get-Texte 'inst.banner_3')
Info ''
Info (Get-Texte 'inst.banner_4')
Info (Get-Texte 'inst.banner_5')
if ($Verifier) { Attention (Get-Texte 'inst.verify_mode') }
Entree (Get-Texte 'inst.start_prompt')

# 0: Check Gemini connector eligibility first (avoid 40 minutes of setup if unavailable)
if (-not (Fait 'gemini-possible') -and -not $Verifier) {
  Titre (Get-Texte 'inst.s0.title')
  Info (Get-Texte 'inst.s0.info1')
  Info (Get-Texte 'inst.s0.info2')
  Info (Get-Texte 'inst.s0.info3')
  Start-Process 'https://gemini.google.com/customize/connectors'
  Geste (Get-Texte 'inst.s0.gesture')
  if (-not (OuiNon (Get-Texte 'inst.s0.ask') $true)) { Echec (Get-Texte 'inst.s0.fail') }
  Marquer 'gemini-possible'
}

# 1: PC checks
Titre (Get-Texte 'inst.s1.title')
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
Info (Get-Texte 'inst.s1.os' @{ caption = $os.Caption; build = $build })
if (-not [Environment]::Is64BitOperatingSystem) { Echec (Get-Texte 'inst.s1.win64') }
if ($build -lt 19045) { Echec (Get-Texte 'inst.s1.winver') }
$ram = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
if ($ram -lt 12) { Echec (Get-Texte 'inst.s1.ram_fail' @{ ram = $ram }) } else { Ok (Get-Texte 'inst.s1.ram_ok' @{ ram = $ram }) }
$virt = (Get-CimInstance Win32_Processor | Select-Object -First 1).VirtualizationFirmwareEnabled
$hyper = (Get-CimInstance Win32_ComputerSystem).HypervisorPresent
if (-not $virt -and -not $hyper) { Echec (Get-Texte 'inst.s1.virt_fail') }
Ok (Get-Texte 'inst.s1.virt_ok')
$libre = [math]::Round((Get-PSDrive C).Free / 1GB)
if ($libre -lt 15) { Echec (Get-Texte 'inst.s1.disk_fail' @{ free = $libre }) } else { Ok (Get-Texte 'inst.s1.disk_ok' @{ free = $libre }) }

# 2: DNS filter check
Titre (Get-Texte 'inst.s2.title')
Info (Get-Texte 'inst.s2.info')
$sites = 'pkgs.tailscale.com', 'login.tailscale.com', 'controlplane.tailscale.com', 'derp1.tailscale.com', 'registry-1.docker.io', 'production.cloudflare.docker.com', 'deb.debian.org', 'registry.npmjs.org', 'pypi.org', 'gemini.google.com', 'cdn.winget.microsoft.com'
$bloques = @()
foreach ($s in $sites) {
  try { $ip = (Resolve-DnsName $s -Type A -DnsOnly -ErrorAction Stop | Where-Object IPAddress | Select-Object -First 1).IPAddress } catch { $ip = $null }
  if (-not $ip -or $ip -eq '0.0.0.0' -or $ip -like '127.*') { $bloques += $s }
}
if ($bloques) {
  Attention (Get-Texte 'inst.s2.blocked' @{ sites = ($bloques -join ', ') })
  Info (Get-Texte 'inst.s2.allow1')
  Info (Get-Texte 'inst.s2.allow2')
  if (-not (OuiNon (Get-Texte 'inst.s2.ask') $false)) { Echec (Get-Texte 'inst.s2.fail') }
} else { Ok (Get-Texte 'inst.s2.ok') }

# 3: CLI tools
Titre (Get-Texte 'inst.s3.title')
if (-not (Get-WingetExe)) {
  if (-not $Verifier) { Start-Process 'ms-windows-store://pdp/?ProductId=9NBLGGH4NNS1' }
  Echec (Get-Texte 'inst.s3.winget_fail')
}
Ok (Get-Texte 'inst.s3.winget_ok')
Installer-Paquet 'Microsoft.PowerShell' 'PowerShell 7' { [bool](Get-Command pwsh -ErrorAction SilentlyContinue) }
Installer-Paquet 'OpenJS.NodeJS.LTS' 'Node.js' { [bool](Get-Command node -ErrorAction SilentlyContinue) }
Installer-Paquet 'Tailscale.Tailscale' 'Tailscale' { Test-Path $Tailscale }

# 4: WSL
Titre (Get-Texte 'inst.s4.title')
$null = & wsl.exe --status 2>&1
if ($LASTEXITCODE -eq 0) { Ok (Get-Texte 'inst.s4.ok') }
elseif ($Verifier) { Attention (Get-Texte 'inst.s4.missing') }
else {
  Info (Get-Texte 'inst.s4.info')
  if (-not (OuiNon (Get-Texte 'inst.s4.ask') $true)) { Echec (Get-Texte 'inst.s4.fail') }
  Start-Process wsl.exe -ArgumentList '--install', '--no-distribution' -Verb RunAs -Wait
  Geste (Get-Texte 'inst.s4.reboot')
  Stop-Transcript | Out-Null; Read-Host "`n  $(Get-Texte 'inst.press_enter_close')"; exit 0
}

# 5: Docker Desktop
Titre (Get-Texte 'inst.s5.title')
Installer-Paquet 'Docker.DockerDesktop' 'Docker Desktop' { Test-Path $Docker }
if (-not $Verifier) {
  $null = & $Docker info 2>&1
  if ($LASTEXITCODE -ne 0) {
    Start-Process $DockerDesktop
    Geste (Get-Texte 'inst.s5.gesture')
    Info (Get-Texte 'inst.s5.info1')
    Info (Get-Texte 'inst.s5.info2')
    $pret = $false
    for ($i = 0; $i -lt 100 -and -not $pret; $i++) { Start-Sleep 3; $null = & $Docker info 2>&1; $pret = ($LASTEXITCODE -eq 0) }
    if (-not $pret) { Echec (Get-Texte 'inst.s5.fail') }
  }
  Ok (Get-Texte 'inst.s5.ok')
}

# 6: Copy program files
Titre (Get-Texte 'inst.s6.title')
if (-not $Verifier) {
  New-Item -ItemType Directory -Force $App | Out-Null
  Get-ChildItem $Paquet -Force | Where-Object { $_.Name -ne 'installer' -and $_.Name -ne 'INSTALLER.cmd' } | ForEach-Object { Copy-Item $_.FullName $App -Recurse -Force }
  $cfgFichier = Join-Path $App 'bac-a-sable\config.json'
  if (-not (Test-Path $cfgFichier)) { Copy-Item (Join-Path $App 'bac-a-sable\config.exemple.json') $cfgFichier }
}
$cfgFichier = Join-Path $App 'bac-a-sable\config.json'
if (-not (Test-Path $cfgFichier)) { Echec (Get-Texte 'inst.s6.fail') }
$Cfg = Get-Content $cfgFichier -Raw | ConvertFrom-Json
$Port = $Cfg.port
$Travail = [Environment]::ExpandEnvironmentVariables($Cfg.dossierTravail)
New-Item -ItemType Directory -Force $Travail | Out-Null
Ok (Get-Texte 'inst.s6.ok_app' @{ path = $App })
Ok (Get-Texte 'inst.s6.ok_work' @{ path = $Travail })

# 7: Tailscale & Funnel
Titre (Get-Texte 'inst.s7.title')
$etatTs = $null
try { $etatTs = (& $Tailscale status --json 2>$null | Out-String | ConvertFrom-Json).BackendState } catch {}
if ($etatTs -ne 'Running') {
  if ($Verifier) { Attention (Get-Texte 'inst.s7.missing') } else {
    Info (Get-Texte 'inst.s7.info')
    $t = Sortie-Avec-Delai $Tailscale @('login', '--timeout=5s') 10
    if ($t -match '(https://login\.tailscale\.com/\S+)') { Start-Process $Matches[1] } else { Start-Process 'https://login.tailscale.com/start' }
    Geste (Get-Texte 'inst.s7.gesture')
    $ok = $false
    for ($i = 0; $i -lt 200 -and -not $ok; $i++) { Start-Sleep 3; try { $ok = ((& $Tailscale status --json 2>$null | Out-String | ConvertFrom-Json).BackendState -eq 'Running') } catch {} }
    if (-not $ok) { Echec (Get-Texte 'inst.s7.fail') }
  }
}
if ($Verifier -and $etatTs -ne 'Running') {} else { Ok (Get-Texte 'inst.s7.ok') }
if (-not (Fait 'funnel')) {
  if ($Verifier) { Attention (Get-Texte 'inst.s7.funnel_missing') } else {
    $env:Path = "$(Split-Path $Tailscale);$env:Path"
    $t = Sortie-Avec-Delai $Tailscale @('funnel', '--bg', "$Port") 20
    if ($t -match 'not enabled' -and $t -match '(https://login\.tailscale\.com/\S+)') {
      Start-Process $Matches[1]
      Geste (Get-Texte 'inst.s7.funnel_gesture')
      Entree
      $t = Sortie-Avec-Delai $Tailscale @('funnel', '--bg', "$Port") 20
    }
    if ($t -notmatch 'https://\S+\.ts\.net') { Write-Host $t; Echec (Get-Texte 'inst.s7.funnel_fail') }
    & $Tailscale funnel reset 2>&1 | Out-Null
    Marquer 'funnel'
  }
}
Ok (Get-Texte 'inst.s7.funnel_ok')

# 8: Security & sandbox checks
Titre (Get-Texte 'inst.s8.title')
if (Fait 'tests') { Ok (Get-Texte 'inst.s8.done') } elseif ($Verifier) { Attention (Get-Texte 'inst.s8.pending') } else {
  Push-Location $App
  Info (Get-Texte 'inst.s8.srv_info')
  $r1 = & node test-durci.js 2>&1 | Out-String
  $r2 = & node test-multi.js 2>&1 | Out-String
  Pop-Location
  if ($r1 -match 'ECHEC|FAIL' -or ([regex]::Matches($r1, '(?m)^OK ')).Count -lt 15) { Write-Host $r1; Echec (Get-Texte 'inst.s8.srv_fail') }
  if ($r2 -match 'ECHEC|FAIL') { Write-Host $r2; Echec (Get-Texte 'inst.s8.multi_fail') }
  Ok (Get-Texte 'inst.s8.srv_ok')
  Info (Get-Texte 'inst.s8.box_info')
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\tester.ps1')
  if ($LASTEXITCODE -ne 0) { Echec (Get-Texte 'inst.s8.box_fail') }
  Ok (Get-Texte 'inst.s8.box_ok')
  Marquer 'tests'
}

# 9: Desktop shortcut & startup tray icon
Titre (Get-Texte 'inst.s9.title')
if (-not $Verifier) {
  $pw = (Get-Command pwsh).Source
  $desk = $Bureau
  $ws = New-Object -ComObject WScript.Shell
  $l = $ws.CreateShortcut((Join-Path $desk 'rebound-mcp.lnk'))   # single shortcut: unified window (status, actions, settings)
  $l.TargetPath = $pw
  $l.Arguments = "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $App 'interface\serveur.ps1')`""
  $l.WorkingDirectory = Join-Path $App 'interface'
  $l.IconLocation = Join-Path $App 'rust\icone.ico'
  $l.Save()
  . (Join-Path $App 'superviseur\logique.ps1')
  [void](Set-DemarrageWindows $true)
  Start-Process $pw -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $App 'superviseur\superviseur.ps1')`""
}
Ok (Get-Texte 'inst.s9.ok')

# 10: Connect Gemini
Titre (Get-Texte 'inst.s10.title')
if (Fait 'gemini') { Ok (Get-Texte 'inst.s10.done') } elseif ($Verifier) { Attention (Get-Texte 'inst.s10.pending') } else {
  Info (Get-Texte 'inst.s10.starting')
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\allumer.ps1') -SansPause
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) { Echec (Get-Texte 'inst.s10.start_fail') }
  Attention (Get-Texte 'inst.s10.warn')
  Start-Process 'https://gemini.google.com/customize/connectors'
  Geste (Get-Texte 'inst.s10.gesture1')
  Info (Get-Texte 'inst.s10.wait_dns')
  Entree
  $preuve = Join-Path $Travail (Get-Texte 'inst.s10.proof_file')
  Remove-Item $preuve -ErrorAction SilentlyContinue
  Geste (Get-Texte 'inst.s10.gesture2')
  Write-Host (Get-Texte 'inst.s10.prompt_line') -ForegroundColor White
  Info (Get-Texte 'inst.s10.allow_info')
  Info (Get-Texte 'inst.s10.waiting')
  $vu = $false
  for ($i = 0; $i -lt 200 -and -not $vu; $i++) { Start-Sleep 3; $vu = (Test-Path $preuve) }
  if (-not $vu) { Echec (Get-Texte 'inst.s10.fail') }
  Ok (Get-Texte 'inst.s10.ok' @{ text = (Get-Content $preuve -Raw).Trim() })
  Marquer 'gemini'
}

# 11: Optional Google Drive sync
Titre (Get-Texte 'inst.s11.title')
if ($Cfg.drive.distant) { Ok (Get-Texte 'inst.s11.configured' @{ remote = $Cfg.drive.distant }) }
elseif ($Verifier) { Info (Get-Texte 'inst.s11.not_configured') }
elseif (OuiNon (Get-Texte 'inst.s11.ask') $false) {
  Installer-Paquet 'Rclone.Rclone' 'rclone' { [bool](Get-Command rclone -ErrorAction SilentlyContinue) }
  $argsCfg = @('config', 'create', 'bac', 'drive', 'scope=drive', 'config_is_local=true')
  Info (Get-Texte 'inst.s11.key_info1')
  Info (Get-Texte 'inst.s11.key_info2')
  if (OuiNon (Get-Texte 'inst.s11.ask_key') $true) {
    Start-Process (Join-Path $Paquet (Get-Texte 'inst.guide_ref'))
    Start-Process 'https://console.cloud.google.com'
    $id = Read-Host (Get-Texte 'inst.s11.paste_id')
    $sec = Read-Host (Get-Texte 'inst.s11.paste_secret')
    if ($id -and $sec) { $argsCfg += "client_id=$id", "client_secret=$sec" }
  }
  Geste (Get-Texte 'inst.s11.gesture')
  & rclone @argsCfg
  & rclone mkdir 'bac:bac-a-sable'
  if ($LASTEXITCODE -ne 0) { Echec (Get-Texte 'inst.s11.fail') }
  $Cfg.drive.distant = 'bac:bac-a-sable'
  $Cfg | ConvertTo-Json -Depth 5 | Set-Content $cfgFichier -Encoding UTF8
  Ok (Get-Texte 'inst.s11.ok')
} else { Info (Get-Texte 'inst.s11.skip') }

$guideName = Get-Texte 'inst.desktop_guide_name'
if (-not $Verifier) {
  Titre (Get-Texte 'inst.stop_title')
  & pwsh -NoProfile -File (Join-Path $App 'bac-a-sable\eteindre.ps1') -SansPause
  $mode = Get-Texte 'inst.desktop_guide' @{ work = $Travail; log = (Join-Path $Base 'installation.log') }
  [IO.File]::WriteAllText((Join-Path $Bureau $guideName), $mode + "`r`n", [Text.UTF8Encoding]::new($true))
}
Titre (Get-Texte 'inst.done_title')
Info (Get-Texte 'inst.done_info' @{ name = $guideName })
Stop-Transcript | Out-Null
Read-Host "`n  $(Get-Texte 'inst.press_enter_close')"
