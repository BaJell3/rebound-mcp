# Sandbox tray icon: status, start on a folder, stop, auto-shutdown.
# Decisions: logique.ps1 (tested by test-logique.ps1). Start and stop run in hidden child processes so the icon never freezes.
# Single supervisor instance enforced by mutex.
. (Join-Path $PSScriptRoot 'logique.ps1')
. (Join-Path $SupRacine 'reglages\donnees.ps1')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$mutex = [Threading.Mutex]::new($false, 'Local\EasyMcpBacASableSuperviseur')
if (-not $mutex.WaitOne(0)) { exit 0 }

$Bac = Join-Path $SupRacine 'bac-a-sable'
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$DelaisOperation = @{ allumage = 10; extinction = 5 }   # minutes before aborting a stuck operation
$Sup = @{ operation = ''; processus = $null; debut = $null; journalOp = $null; avertiLe = $null; memAvant = $null; erreur = '' }

function New-Rond([Drawing.Color]$Couleur) {
  $b = [Drawing.Bitmap]::new(16, 16); $g = [Drawing.Graphics]::FromImage($b)
  $g.SmoothingMode = 'AntiAlias'; $g.FillEllipse([Drawing.SolidBrush]::new($Couleur), 1, 1, 14, 14)
  $g.DrawEllipse([Drawing.Pens]::Black, 1, 1, 14, 14); $g.Dispose()
  [Drawing.Icon]::FromHandle($b.GetHicon())
}
$Icones = @{ eteint = New-Rond ([Drawing.Color]::Gray); allume = New-Rond ([Drawing.Color]::LimeGreen)
  allumage = New-Rond ([Drawing.Color]::Orange); extinction = New-Rond ([Drawing.Color]::Orange)
  abandonne = New-Rond ([Drawing.Color]::Orange); erreur = New-Rond ([Drawing.Color]::Red) }

$Icone = [Windows.Forms.NotifyIcon]@{ Icon = $Icones.eteint; Text = (Get-Texte 'tray.title'); Visible = $true }
function Show-Bulle([string]$Texte, [string]$Type = 'Info') { $Icone.ShowBalloonTip(10000, (Get-Texte 'tray.title'), $Texte, $Type) }

function Start-Operation([string]$Nom, [string[]]$Arguments) {
  $script = if ($Nom -eq 'allumage') { 'allumer.ps1' } else { 'eteindre.ps1' }
  $Sup.journalOp = Join-Path $env:LOCALAPPDATA "easy-mcp-$Nom.log"
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac $script)`"", '-SansPause') + $Arguments
  $Sup.memAvant = Get-MemoireLibreGo
  $Sup.processus = Start-Process $Pwsh -ArgumentList $a -WindowStyle Hidden -PassThru -RedirectStandardOutput $Sup.journalOp -RedirectStandardError "$($Sup.journalOp).err"
  $Sup.operation = $Nom; $Sup.debut = Get-Date; $Sup.erreur = ''
  Write-JournalSuperviseur "$Nom started ($($Arguments -join ' ')); free memory $($Sup.memAvant) GB"
  Update-Superviseur
}

function Get-EtatLibelle([string]$Cle) {
  switch ($Cle) {
    'eteint'    { Get-Texte 'tray.state.eteint' }
    'allume'    { Get-Texte 'tray.state.allume' }
    'allumage'  { Get-Texte 'tray.state.allumage' }
    'extinction'{ Get-Texte 'tray.state.extinction' }
    'abandonne' { Get-Texte 'tray.state.abandonne' }
    default     { Get-Texte 'tray.state.erreur' }
  }
}

function Start-Allumage([string]$Dossier) {
  if (Read-JsonOuNull $SupFichiers.etatBoite) { Show-Bulle (Get-Texte 'tray.already_running'); return }
  if ($Sup.operation) { Show-Bulle (Get-Texte 'tray.wait_op' @{ state = (Get-EtatLibelle $Sup.operation) }); return }
  Start-Operation 'allumage' @('-Dossier', "`"$Dossier`"")
}
function Start-Extinction([string]$Raison) {
  if ($Sup.operation -eq 'extinction') { return }
  if ($Sup.operation -eq 'allumage') { Stop-Operation }
  Write-JournalSuperviseur "shutdown: $Raison"
  Start-Operation 'extinction' @()
}
function Stop-Operation { if ($Sup.processus -and -not $Sup.processus.HasExited) { & taskkill /PID $Sup.processus.Id /T /F 2>&1 | Out-Null } }

function Complete-Operation {
  $p = $Sup.processus; $nom = $Sup.operation
  $Sup.processus = $null; $Sup.operation = ''
  if ($p.ExitCode -eq 0) {
    if ($nom -eq 'allumage') { Show-Bulle (Get-Texte 'tray.started'); Write-JournalSuperviseur 'startup succeeded' }
    else { $m = Get-MemoireLibreGo; Show-Bulle (Get-Texte 'tray.stopped' @{ before = $Sup.memAvant; after = $m }); Write-JournalSuperviseur "shutdown succeeded; free memory $($Sup.memAvant) -> $m GB" }
    return
  }
  $Sup.erreur = "$nom failed (exit code $($p.ExitCode)): $($Sup.journalOp)"
  Write-JournalSuperviseur $Sup.erreur
  if ($nom -eq 'allumage') { Show-Bulle (Get-Texte 'tray.start_failed') 'Warning'; Start-Extinction 'after failed startup' }
  else { Show-Bulle (Get-Texte 'tray.stop_incomplete') 'Error' }
}

function Update-MenuLangue {
  $MenuAllumer.Text = Get-Texte 'tray.menu.start_on'
  $MenuEteindre.Text = Get-Texte 'tray.menu.stop'
  $MenuGarder.Text = Get-Texte 'tray.menu.keep_1h'
  $MenuLien.Text = Get-Texte 'tray.menu.copy_link'
  $MenuCle.Text = Get-Texte 'tray.menu.rotate_key'
  $MenuReglages.Text = Get-Texte 'tray.menu.settings'
  $MenuJournal.Text = Get-Texte 'tray.menu.log'
  $MenuQuitter.Text = Get-Texte 'tray.menu.quit'
}

function Update-Superviseur {
  try {
    Update-MenuLangue
    if ($Sup.processus) {
      if ($Sup.processus.HasExited) { Complete-Operation }
      elseif ((Get-Date) - $Sup.debut -gt [TimeSpan]::FromMinutes($DelaisOperation[$Sup.operation])) {
        $nom = $Sup.operation; Stop-Operation; $Sup.processus = $null; $Sup.operation = ''
        $Sup.erreur = "$nom stuck for more than $($DelaisOperation[$nom]) min, killed"; Write-JournalSuperviseur $Sup.erreur
        if ($nom -eq 'allumage') { Start-Extinction 'startup stuck' } else { Show-Bulle (Get-Texte 'tray.stop_stuck') 'Error' }
      }
    }
    $reg = Get-ReglagesSuperviseur
    $etat = Read-JsonOuNull $SupFichiers.etatBoite
    $act = Get-Activite $reg.port
    $g = Read-JsonOuNull $SupFichiers.etatSup
    $d = Get-DecisionSuperviseur -Maintenant (Get-Date) -Operation $Sup.operation -EtatBoite $etat -Activite $act `
      -ServeurVivant ($act -and (Test-ProcessusVivant $act.pid)) -Reglages $reg -GarderJusqua $(if ($g) { ConvertTo-Date $g.garderJusqua }) -AvertiLe $Sup.avertiLe
    switch ($d.Action) {
      'avertir'  { $Sup.avertiLe = Get-Date; Show-Bulle (Get-Texte 'tray.idle_warn'); Write-JournalSuperviseur 'idle shutdown warning' }
      'eteindre' { Start-Extinction "idle for $($reg.delaiMinutes) min" ; return }
      'nettoyer' { Start-Extinction 'server stopped without clean shutdown (crash or window closed)'; return }
    }
    $cle = if ($Sup.erreur -and $d.Etat -eq 'eteint') { 'erreur' } else { $d.Etat }
    $Icone.Icon = $Icones[$cle]
    $txt = Get-Texte 'tray.tooltip' @{ state = (Get-EtatLibelle $cle) }
    if ($d.Etat -eq 'allume' -and $reg.extinctionAuto -and $null -ne $d.ResteMinutes) { $txt += Get-Texte 'tray.tooltip_auto' @{ min = [math]::Max(0, [math]::Ceiling($d.ResteMinutes)) } }
    $Icone.Text = $txt.Substring(0, [math]::Min(63, $txt.Length))
    $MenuEtat.Text = $txt; $MenuEteindre.Enabled = $d.Etat -in 'allume', 'allumage', 'abandonne' -or [bool]$etat
    $MenuAllumer.Enabled = -not $etat -and -not $Sup.operation; $MenuGarder.Enabled = $d.Etat -eq 'allume'; $MenuLien.Enabled = $d.Etat -eq 'allume'
  } catch { Write-JournalSuperviseur "supervisor error: $($_.Exception.Message)"; $Icone.Icon = $Icones.erreur; $Icone.Text = (Get-Texte 'tray.tooltip_err').Substring(0, [math]::Min(63, (Get-Texte 'tray.tooltip_err').Length)) }
}

# Tray menu
$Menu = [Windows.Forms.ContextMenuStrip]::new()
$MenuEtat = $Menu.Items.Add((Get-Texte 'tray.title')); $MenuEtat.Enabled = $false
[void]$Menu.Items.Add('-')
$MenuAllumer = [Windows.Forms.ToolStripMenuItem]::new((Get-Texte 'tray.menu.start_on')); [void]$Menu.Items.Add($MenuAllumer)
$MenuAllumer.Add_DropDownOpening({
  $MenuAllumer.DropDownItems.Clear()
  $reg = Get-ReglagesSuperviseur
  $liste = @($reg.dossierTravail) + @(if (Test-Path $SupFichiers.recents) { Get-Content $SupFichiers.recents -Raw | ConvertFrom-Json })
  foreach ($dos in ($liste | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)) {
    $texte = if ($dos -eq $reg.dossierTravail) { "$dos$(Get-Texte 'tray.menu.work_suffix')" } else { $dos }
    $it = $MenuAllumer.DropDownItems.Add($texte); $it.Tag = $dos; $it.Add_Click({ Start-Allumage $this.Tag })
  }
  [void]$MenuAllumer.DropDownItems.Add('-')
  $autre = $MenuAllumer.DropDownItems.Add((Get-Texte 'tray.menu.other_folder'))
  $autre.Add_Click({ $f = [Windows.Forms.FolderBrowserDialog]@{ Description = (Get-Texte 'tray.menu.folder_prompt'); UseDescriptionForTitle = $true }; if ($f.ShowDialog() -eq 'OK') { Start-Allumage $f.SelectedPath } })
})
[void]$MenuAllumer.DropDownItems.Add('…')   # dropdown won't open without at least one item
$MenuEteindre = $Menu.Items.Add((Get-Texte 'tray.menu.stop')); $MenuEteindre.Add_Click({ Start-Extinction 'requested from tray icon' })
$MenuGarder = $Menu.Items.Add((Get-Texte 'tray.menu.keep_1h'))
$MenuGarder.Add_Click({
  @{ garderJusqua = (Get-Date).AddHours(1).ToString('s') } | ConvertTo-Json | Set-Content $SupFichiers.etatSup -Encoding utf8
  $Sup.avertiLe = $null; Write-JournalSuperviseur 'kept running 1 h'; Show-Bulle (Get-Texte 'tray.menu.kept_until' @{ time = (Get-Date).AddHours(1).ToString('HH:mm') }); Update-Superviseur
})
$MenuLien = $Menu.Items.Add((Get-Texte 'tray.menu.copy_link'))
$MenuLien.Add_Click({ $l = Get-LienMcp; if ($l) { Set-Clipboard $l; Show-Bulle (Get-Texte 'tray.menu.link_copied') } else { Show-Bulle (Get-Texte 'tray.menu.link_missing') 'Warning' } })
[void]$Menu.Items.Add('-')
$MenuCle = $Menu.Items.Add((Get-Texte 'tray.menu.rotate_key')); $MenuCle.Add_Click({ Start-Process $Pwsh -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac 'changer-cle.ps1')`"" })
$MenuReglages = $Menu.Items.Add((Get-Texte 'tray.menu.settings')); $MenuReglages.Add_Click({ Start-Process $Pwsh -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $SupRacine 'interface\serveur.ps1')`"" })
$MenuJournal = $Menu.Items.Add((Get-Texte 'tray.menu.log')); $MenuJournal.Add_Click({ if (Test-Path $SupFichiers.journal) { Start-Process notepad.exe $SupFichiers.journal } })
[void]$Menu.Items.Add('-')
$MenuQuitter = $Menu.Items.Add((Get-Texte 'tray.menu.quit')); $MenuQuitter.Add_Click({ $Icone.Visible = $false; [Windows.Forms.Application]::Exit() })
$Icone.ContextMenuStrip = $Menu
$Icone.Add_MouseClick({ if ($_.Button -eq 'Left') { Show-Bulle $MenuEtat.Text } })

$reg = Get-ReglagesSuperviseur
try { $fait = Set-DemarrageWindows ([bool]$reg.demarrageWindows); Write-JournalSuperviseur "supervisor started; Windows startup: $fait; free memory $(Get-MemoireLibreGo) GB" }
catch { Write-JournalSuperviseur "failed to configure Windows startup: $($_.Exception.Message)" }
$Minuterie = [Windows.Forms.Timer]@{ Interval = 15000 }
$Minuterie.Add_Tick({ Update-Superviseur })
$Minuterie.Start()
Update-Superviseur
[Windows.Forms.Application]::Run()
$Icone.Dispose(); $mutex.ReleaseMutex()
