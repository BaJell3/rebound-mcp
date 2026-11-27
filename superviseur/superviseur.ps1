# Icône du bac à sable dans la zone de notification : état, allumer sur un dossier, éteindre, extinction automatique.
# Décisions : logique.ps1 (testées par test-logique.ps1). Allumage et extinction tournent dans des processus cachés à part :
# l'icône ne gèle jamais. Un seul superviseur à la fois (mutex).
. (Join-Path $PSScriptRoot 'logique.ps1')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$mutex = [Threading.Mutex]::new($false, 'Local\EasyMcpBacASableSuperviseur')
if (-not $mutex.WaitOne(0)) { exit 0 }

$Bac = Join-Path $SupRacine 'bac-a-sable'
$Pwsh = (Get-Command pwsh -ErrorAction Stop).Source
$DelaisOperation = @{ allumage = 10; extinction = 5 }   # minutes avant d'abandonner une opération bloquée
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
$Libelles = @{ eteint = 'éteint'; allume = 'allumé'; allumage = 'allumage…'; extinction = 'extinction…'; abandonne = 'nettoyage…'; erreur = 'erreur (voir le journal)' }

$Icone = [Windows.Forms.NotifyIcon]@{ Icon = $Icones.eteint; Text = 'Bac à sable'; Visible = $true }
function Show-Bulle([string]$Texte, [string]$Type = 'Info') { $Icone.ShowBalloonTip(10000, 'Bac à sable', $Texte, $Type) }

function Start-Operation([string]$Nom, [string[]]$Arguments) {
  $script = if ($Nom -eq 'allumage') { 'allumer.ps1' } else { 'eteindre.ps1' }
  $Sup.journalOp = Join-Path $env:LOCALAPPDATA "easy-mcp-$Nom.log"
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac $script)`"", '-SansPause') + $Arguments
  $Sup.memAvant = Get-MemoireLibreGo
  $Sup.processus = Start-Process $Pwsh -ArgumentList $a -WindowStyle Hidden -PassThru -RedirectStandardOutput $Sup.journalOp -RedirectStandardError "$($Sup.journalOp).err"
  $Sup.operation = $Nom; $Sup.debut = Get-Date; $Sup.erreur = ''
  Write-JournalSuperviseur "$Nom lancé ($($Arguments -join ' ')) ; mémoire libre $($Sup.memAvant) Go"
  Update-Superviseur
}

function Start-Allumage([string]$Dossier) {
  if (Read-JsonOuNull $SupFichiers.etatBoite) { Show-Bulle 'Le bac à sable est déjà allumé.'; return }
  if ($Sup.operation) { Show-Bulle "Attends la fin : $($Libelles[$Sup.operation])"; return }
  Start-Operation 'allumage' @('-Dossier', "`"$Dossier`"")
}
function Start-Extinction([string]$Raison) {
  if ($Sup.operation -eq 'extinction') { return }
  if ($Sup.operation -eq 'allumage') { Stop-Operation }
  Write-JournalSuperviseur "extinction : $Raison"
  Start-Operation 'extinction' @()
}
function Stop-Operation { if ($Sup.processus -and -not $Sup.processus.HasExited) { & taskkill /PID $Sup.processus.Id /T /F 2>&1 | Out-Null } }

function Complete-Operation {
  $p = $Sup.processus; $nom = $Sup.operation
  $Sup.processus = $null; $Sup.operation = ''
  if ($p.ExitCode -eq 0) {
    if ($nom -eq 'allumage') { Show-Bulle 'Allumé. Lien MCP copié dans le presse-papiers.'; Write-JournalSuperviseur 'allumage réussi' }
    else { $m = Get-MemoireLibreGo; Show-Bulle "Éteint. Mémoire libre : $($Sup.memAvant) → $m Go."; Write-JournalSuperviseur "extinction réussie ; mémoire libre $($Sup.memAvant) → $m Go" }
    return
  }
  $Sup.erreur = "$nom en échec (code $($p.ExitCode)) : $($Sup.journalOp)"
  Write-JournalSuperviseur $Sup.erreur
  if ($nom -eq 'allumage') { Show-Bulle 'L''allumage a échoué : je nettoie (extinction).' 'Warning'; Start-Extinction 'après un allumage raté' }
  else { Show-Bulle 'L''extinction n''est pas complète : voir le journal (menu).' 'Error' }
}

function Update-Superviseur {
  try {
    if ($Sup.processus) {
      if ($Sup.processus.HasExited) { Complete-Operation }
      elseif ((Get-Date) - $Sup.debut -gt [TimeSpan]::FromMinutes($DelaisOperation[$Sup.operation])) {
        $nom = $Sup.operation; Stop-Operation; $Sup.processus = $null; $Sup.operation = ''
        $Sup.erreur = "$nom bloqué plus de $($DelaisOperation[$nom]) min, arrêté"; Write-JournalSuperviseur $Sup.erreur
        if ($nom -eq 'allumage') { Start-Extinction 'allumage bloqué' } else { Show-Bulle "L'extinction est bloquée : voir le journal." 'Error' }
      }
    }
    $reg = Get-ReglagesSuperviseur
    $etat = Read-JsonOuNull $SupFichiers.etatBoite
    $act = Get-Activite $reg.port
    $g = Read-JsonOuNull $SupFichiers.etatSup
    $d = Get-DecisionSuperviseur -Maintenant (Get-Date) -Operation $Sup.operation -EtatBoite $etat -Activite $act `
      -ServeurVivant ($act -and (Test-ProcessusVivant $act.pid)) -Reglages $reg -GarderJusqua $(if ($g) { ConvertTo-Date $g.garderJusqua }) -AvertiLe $Sup.avertiLe
    switch ($d.Action) {
      'avertir'  { $Sup.avertiLe = Get-Date; Show-Bulle 'Gemini n''a rien fait depuis un moment : extinction dans 1 minute. Menu : « Garder allumé 1 h ».'; Write-JournalSuperviseur 'avertissement d''extinction' }
      'eteindre' { Start-Extinction "inactif depuis $($reg.delaiMinutes) min" ; return }
      'nettoyer' { Start-Extinction 'serveur arrêté sans extinction (arrêt brutal ou fenêtre fermée)'; return }
    }
    $cle = if ($Sup.erreur -and $d.Etat -eq 'eteint') { 'erreur' } else { $d.Etat }
    $Icone.Icon = $Icones[$cle]
    $txt = "Bac à sable : $($Libelles[$cle])"
    if ($d.Etat -eq 'allume' -and $reg.extinctionAuto -and $null -ne $d.ResteMinutes) { $txt += " ; arrêt dans $([math]::Max(0, [math]::Ceiling($d.ResteMinutes))) min" }
    $Icone.Text = $txt.Substring(0, [math]::Min(63, $txt.Length))
    $MenuEtat.Text = $txt; $MenuEteindre.Enabled = $d.Etat -in 'allume', 'allumage', 'abandonne' -or [bool]$etat
    $MenuAllumer.Enabled = -not $etat -and -not $Sup.operation; $MenuGarder.Enabled = $d.Etat -eq 'allume'; $MenuLien.Enabled = $d.Etat -eq 'allume'
  } catch { Write-JournalSuperviseur "erreur du superviseur : $($_.Exception.Message)"; $Icone.Icon = $Icones.erreur; $Icone.Text = 'Bac à sable : erreur (voir le journal)' }
}

# Menu
$Menu = [Windows.Forms.ContextMenuStrip]::new()
$MenuEtat = $Menu.Items.Add('Bac à sable'); $MenuEtat.Enabled = $false
[void]$Menu.Items.Add('-')
$MenuAllumer = [Windows.Forms.ToolStripMenuItem]::new('Allumer sur…'); [void]$Menu.Items.Add($MenuAllumer)
$MenuAllumer.Add_DropDownOpening({
  $MenuAllumer.DropDownItems.Clear()
  $reg = Get-ReglagesSuperviseur
  $liste = @($reg.dossierTravail) + @(if (Test-Path $SupFichiers.recents) { Get-Content $SupFichiers.recents -Raw | ConvertFrom-Json })
  foreach ($dos in ($liste | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) } | Select-Object -Unique)) {
    $texte = if ($dos -eq $reg.dossierTravail) { "$dos  (dossier de travail, synchro Drive)" } else { $dos }
    $it = $MenuAllumer.DropDownItems.Add($texte); $it.Tag = $dos; $it.Add_Click({ Start-Allumage $this.Tag })
  }
  [void]$MenuAllumer.DropDownItems.Add('-')
  $autre = $MenuAllumer.DropDownItems.Add('Autre dossier…')
  $autre.Add_Click({ $f = [Windows.Forms.FolderBrowserDialog]@{ Description = 'Dossier à partager avec Gemini'; UseDescriptionForTitle = $true }; if ($f.ShowDialog() -eq 'OK') { Start-Allumage $f.SelectedPath } })
})
[void]$MenuAllumer.DropDownItems.Add('…')   # sans élément, le sous-menu ne s'ouvre pas
$MenuEteindre = $Menu.Items.Add('Éteindre'); $MenuEteindre.Add_Click({ Start-Extinction 'demandée depuis l''icône' })
$MenuGarder = $Menu.Items.Add('Garder allumé 1 h')
$MenuGarder.Add_Click({
  @{ garderJusqua = (Get-Date).AddHours(1).ToString('s') } | ConvertTo-Json | Set-Content $SupFichiers.etatSup -Encoding utf8
  $Sup.avertiLe = $null; Write-JournalSuperviseur 'gardé allumé 1 h'; Show-Bulle "Gardé allumé jusqu'à $((Get-Date).AddHours(1).ToString('HH:mm'))."; Update-Superviseur
})
$MenuLien = $Menu.Items.Add('Copier le lien MCP')
$MenuLien.Add_Click({ $l = Get-LienMcp; if ($l) { Set-Clipboard $l; Show-Bulle 'Lien MCP copié.' } else { Show-Bulle 'Lien introuvable : Funnel n''est pas allumé.' 'Warning' } })
[void]$Menu.Items.Add('-')
$Menu.Items.Add('Changer la clé…').Add_Click({ Start-Process $Pwsh -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $Bac 'changer-cle.ps1')`"" })
$Menu.Items.Add('Réglages…').Add_Click({ Start-Process $Pwsh -ArgumentList '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $SupRacine 'interface\serveur.ps1')`"" })
$Menu.Items.Add('Journal').Add_Click({ if (Test-Path $SupFichiers.journal) { Start-Process notepad.exe $SupFichiers.journal } })
[void]$Menu.Items.Add('-')
$Menu.Items.Add('Quitter l''icône (le bac à sable reste tel quel)').Add_Click({ $Icone.Visible = $false; [Windows.Forms.Application]::Exit() })
$Icone.ContextMenuStrip = $Menu
$Icone.Add_MouseClick({ if ($_.Button -eq 'Left') { Show-Bulle $MenuEtat.Text } })

$reg = Get-ReglagesSuperviseur
try { $fait = Set-DemarrageWindows ([bool]$reg.demarrageWindows); Write-JournalSuperviseur "superviseur lancé ; démarrage avec Windows : $fait ; mémoire libre $(Get-MemoireLibreGo) Go" }
catch { Write-JournalSuperviseur "démarrage avec Windows non réglé : $($_.Exception.Message)" }
$Minuterie = [Windows.Forms.Timer]@{ Interval = 15000 }
$Minuterie.Add_Tick({ Update-Superviseur })
$Minuterie.Start()
Update-Superviseur
[Windows.Forms.Application]::Run()
$Icone.Dispose(); $mutex.ReleaseMutex()
