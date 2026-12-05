# Easy MCP and sandbox settings: field definitions, load, validation, save (no UI output here).
# Add a setting = add one entry to $Champs.

$ReglagesFichiers = @{
  easy = Join-Path $HOME '.easy-mcp\config.json'                          # read by server.js (loadConfig)
  bac  = Join-Path (Split-Path $PSScriptRoot) 'bac-a-sable\config.json'    # read by bac-a-sable\boite.ps1
}
$ReglagesRecents = Join-Path $HOME '.easy-mcp\recent-projects.json'        # written by server.js (saveRecents)
$TextesFichier = Join-Path (Split-Path $PSScriptRoot) 'interface\textes.json'
$script:TextesCache = $null

function Get-Langue {
  $l = (Get-Interface).langue
  if ($l -in 'fr', 'en') { return $l }
  if ((Get-Culture).TwoLetterISOLanguageName -eq 'fr') { 'fr' } else { 'en' }
}

function Get-Texte([string]$Cle, [hashtable]$Vars = @{}) {
  if (-not $script:TextesCache) {
    $script:TextesCache = [IO.File]::ReadAllText($TextesFichier, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json
  }
  $lang = Get-Langue
  $dict = $script:TextesCache.$lang
  $t = if ($dict) { $dict.$Cle } else { $null }
  if ($null -eq $t) { $t = $script:TextesCache.en.$Cle }
  if ($null -eq $t) { return $Cle }
  $s = [string]$t
  foreach ($k in $Vars.Keys) { $s = $s.Replace("{$k}", [string]$Vars[$k]) }
  $s
}

function Test-Registre([string]$p) {
  try { $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json } catch { return (Get-Texte 'err.registry_json' @{ err = $_.Exception.Message }) }
  if ($null -eq $j.outils) { return (Get-Texte 'err.registry_list') }
}

$Champs = @(
  @{ Fichier = 'easy'; Cle = 'registre'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.registry.label'; Type = 'fichier'; Requis = $false
     Aide = 'cfg.registry.help'; Verifie = ${function:Test-Registre} }
  @{ Fichier = 'easy'; Cle = 'driveGemini'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.drive_gemini.label'; Type = 'texte'; Requis = $false; Motif = '^[^\\/:*?"<>|]{1,80}$'
     Aide = 'cfg.drive_gemini.help' }
  @{ Fichier = 'easy'; Cle = 'lecture'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.read_folders.label'; Type = 'dossiers-map'; Requis = $false
     Aide = 'cfg.read_folders.help' }
  @{ Fichier = 'easy'; Cle = 'tunnel'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.tunnel.label'; Type = 'choix'; Requis = $true
     Choix = [ordered]@{ funnel = 'cfg.tunnel.funnel'; cloudflare = 'cfg.tunnel.cloudflare'; none = 'cfg.tunnel.none' }
     Aide = 'cfg.tunnel.help' }
  @{ Fichier = 'easy'; Cle = 'portFunnel'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.funnel_port.label'; Type = 'choix'; Requis = $true; Defaut = 'auto'
     Choix = [ordered]@{ auto = 'cfg.funnel_port.auto'; '443' = 'cfg.funnel_port.443'; '8443' = 'cfg.funnel_port.8443'; '10000' = 'cfg.funnel_port.10000' }
     Aide = 'cfg.funnel_port.help' }
  @{ Fichier = 'easy'; Cle = 'budgetAppelMs'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.budget_ms.label'; Type = 'nombre'; Requis = $true; Min = 3000; Max = 60000; Defaut = 15000
     Aide = 'cfg.budget_ms.help' }
  @{ Fichier = 'easy'; Cle = 'historyMaxChanges'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.history_max.label'; Type = 'nombre'; Requis = $true; Min = 10; Max = 10000; Defaut = 1000
     Aide = 'cfg.history_max.help' }
  @{ Fichier = 'easy'; Cle = 'disableShell'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.disable_shell.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.disable_shell.help' }
  @{ Fichier = 'easy'; Cle = 'readOnly'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.read_only.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.read_only.help' }
  @{ Fichier = 'easy'; Cle = 'trustMode'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.trust_mode.label'; Type = 'choix'; Requis = $true; Defaut = 'standard'
     Choix = [ordered]@{ standard = 'cfg.trust_mode.standard'; undoable = 'cfg.trust_mode.undoable'; full = 'cfg.trust_mode.full' }
     Aide = 'cfg.trust_mode.help' }
  @{ Fichier = 'easy'; Cle = 'allowOauth'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.allow_oauth.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.allow_oauth.help' }
  @{ Fichier = 'easy'; Cle = 'allowPrivateNetwork'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.allow_private_net.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.allow_private_net.help' }
  @{ Fichier = 'easy'; Cle = 'skipJail'; Groupe = 'cfg.group.easy'; Libelle = 'cfg.skip_jail.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.skip_jail.help' }
  @{ Fichier = 'easy'; Cle = 'rules.autoDiscoverSkills'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.auto_skills.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.auto_skills.help' }
  @{ Fichier = 'easy'; Cle = 'rules.blockUnsafeGit'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.unsafe_git.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.unsafe_git.help' }
  @{ Fichier = 'easy'; Cle = 'rules.allowSecretFiles'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.allow_secret_files.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.allow_secret_files.help' }
  @{ Fichier = 'easy'; Cle = 'rules.allowUnsafeHostGit'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.allow_unsafe_host_git.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.allow_unsafe_host_git.help' }
  @{ Fichier = 'easy'; Cle = 'rules.skillDirs'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.skill_dirs.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.skill_dirs.help' }
  @{ Fichier = 'easy'; Cle = 'rules.autoDiscoverMcp'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.auto_mcp.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.auto_mcp.help' }
  @{ Fichier = 'easy'; Cle = 'rules.mcpConfigFiles'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.mcp_config_files.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.mcp_config_files.help' }
  @{ Fichier = 'easy'; Cle = 'rules.ocrExternalImages'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.ocr_ext_images.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.ocr_ext_images.help' }
  @{ Fichier = 'easy'; Cle = 'rules.passExternalImages'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.pass_ext_images.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.pass_ext_images.help' }
  @{ Fichier = 'easy'; Cle = 'rules.blockedPaths'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.blocked_paths.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.blocked_paths.help' }
  @{ Fichier = 'easy'; Cle = 'rules.readOnlyFiles'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.readonly_files.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.readonly_files.help' }
  @{ Fichier = 'easy'; Cle = 'rules.warnOnRead'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.warn_on_read.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.warn_on_read.help' }
  @{ Fichier = 'easy'; Cle = 'rules.blockedCommands'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.blocked_commands.label'; Type = 'liste'; Requis = $false
     Aide = 'cfg.blocked_commands.help' }
  @{ Fichier = 'easy'; Cle = 'rules.preToolHook'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.pre_hook.label'; Type = 'texte'; Requis = $false
     Aide = 'cfg.pre_hook.help' }
  @{ Fichier = 'easy'; Cle = 'rules.instructionsFile'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.instructions_file.label'; Type = 'fichier'; Requis = $false
     Aide = 'cfg.instructions_file.help' }
  @{ Fichier = 'easy'; Cle = 'rules.extraInstructions'; Groupe = 'cfg.group.rules'; Libelle = 'cfg.extra_instructions.label'; Type = 'texte-long'; Requis = $false
     Aide = 'cfg.extra_instructions.help' }
  @{ Fichier = 'bac'; Cle = 'superviseur.extinctionAuto'; Groupe = 'cfg.group.auto'; Libelle = 'cfg.auto_off.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.auto_off.help' }
  @{ Fichier = 'bac'; Cle = 'superviseur.delaiMinutes'; Groupe = 'cfg.group.auto'; Libelle = 'cfg.idle_min.label'; Type = 'nombre'; Requis = $true; Min = 2; Max = 240; Defaut = 15
     Aide = 'cfg.idle_min.help' }
  @{ Fichier = 'bac'; Cle = 'superviseur.demarrageWindows'; Groupe = 'cfg.group.auto'; Libelle = 'cfg.win_startup.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.win_startup.help' }
  @{ Fichier = 'easy'; Cle = 'ui.trayIcon'; Groupe = 'cfg.group.auto'; Libelle = 'cfg.tray_icon.label'; Type = 'oui-non'; Requis = $true; Defaut = $true
     Aide = 'cfg.tray_icon.help' }
  @{ Fichier = 'bac'; Cle = 'dossierTravail'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.work_dir.label'; Type = 'dossier'; Requis = $true
     Aide = 'cfg.work_dir.help' }
  @{ Fichier = 'bac'; Cle = 'moteur'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.sandbox_engine.label'; Type = 'choix'; Requis = $true; Defaut = 'docker'
     Choix = [ordered]@{ docker = 'cfg.sandbox_engine.docker'; 'wsl-bwrap' = 'cfg.sandbox_engine.wsl_bwrap' }
     Aide = 'cfg.sandbox_engine.help' }
  @{ Fichier = 'bac'; Cle = 'wslDistro'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.sandbox_wsl_distro.label'; Type = 'texte'; Requis = $true; Defaut = 'rebound-sandbox'; Motif = '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$'
     Aide = 'cfg.sandbox_wsl_distro.help' }
  @{ Fichier = 'bac'; Cle = 'wslReseau'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.sandbox_wsl_net.label'; Type = 'choix'; Requis = $true; Defaut = 'none'
     Choix = [ordered]@{ none = 'cfg.sandbox_wsl_net.none'; shared = 'cfg.sandbox_wsl_net.shared' }
     Aide = 'cfg.sandbox_wsl_net.help' }
  @{ Fichier = 'bac'; Cle = 'outils'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.tools_dir.label'; Type = 'dossier'; Requis = $false
     Aide = 'cfg.tools_dir.help' }
  @{ Fichier = 'bac'; Cle = 'drive.distant'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.rclone_remote.label'; Type = 'texte'; Requis = $false
     Motif = '^[\w.-]+:[^\s]*$'; Aide = 'cfg.rclone_remote.help' }
  @{ Fichier = 'bac'; Cle = 'drive.sauvegardes'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.backups_dir.label'; Type = 'dossier'; Requis = $true
     Aide = 'cfg.backups_dir.help' }
  @{ Fichier = 'bac'; Cle = 'drive.maxSuppressions'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.max_deletes.label'; Type = 'nombre'; Requis = $true; Min = 0; Max = 100000
     Aide = 'cfg.max_deletes.help' }
  @{ Fichier = 'bac'; Cle = 'cpus'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.cpus.label'; Type = 'nombre'; Requis = $true; Min = 1; Max = [Environment]::ProcessorCount
     Aide = 'cfg.cpus.help'; AideVars = @{ cpus = [Environment]::ProcessorCount } }
  @{ Fichier = 'bac'; Cle = 'memoire'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.memory.label'; Type = 'texte'; Requis = $true; Motif = '^\d+[mg]$'
     Aide = 'cfg.memory.help' }
  @{ Fichier = 'bac'; Cle = 'port'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.port.label'; Type = 'nombre'; Requis = $true; Min = 1024; Max = 65535
     Aide = 'cfg.port.help' }
  @{ Fichier = 'bac'; Cle = 'image'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.image.label'; Type = 'texte'; Requis = $true; Motif = '^[\w./:-]+$'
     Aide = 'cfg.image.help' }
  @{ Fichier = 'bac'; Cle = 'conteneurTravail'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.work_container.label'; Type = 'texte'; Requis = $true; Defaut = 'bas-travail'; Motif = '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$'
     Aide = 'cfg.work_container.help' }
  @{ Fichier = 'bac'; Cle = 'conteneurGarde'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.guard_container.label'; Type = 'texte'; Requis = $true; Defaut = 'bas-garde'; Motif = '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$'
     Aide = 'cfg.guard_container.help' }
  @{ Fichier = 'bac'; Cle = 'volumeCaches'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.caches_volume.label'; Type = 'texte'; Requis = $true; Defaut = 'bas-caches'; Motif = '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$'
     Aide = 'cfg.caches_volume.help' }
  @{ Fichier = 'bac'; Cle = 'autoriserReseauLocal'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.sandbox_allow_lan.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.sandbox_allow_lan.help' }
  @{ Fichier = 'bac'; Cle = 'worktreeParSeance'; Groupe = 'cfg.group.sandbox'; Libelle = 'cfg.sandbox_worktree.label'; Type = 'oui-non'; Requis = $true; Defaut = $false
     Aide = 'cfg.sandbox_worktree.help' }
)

function Read-ReglagesFichier([string]$Cle) {
  $f = $ReglagesFichiers[$Cle]
  if (-not (Test-Path -LiteralPath $f)) { return [pscustomobject]@{} }
  Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
}

function Get-Valeur($Objet, [string]$Chemin) {
  foreach ($p in $Chemin.Split('.')) { if ($null -eq $Objet) { return $null }; $Objet = $Objet.$p }
  $Objet
}

function Set-Valeur($Objet, [string]$Chemin, $Valeur) {
  $parts = $Chemin.Split('.')
  for ($i = 0; $i -lt $parts.Count - 1; $i++) {
    if ($null -eq $Objet.($parts[$i])) { $Objet | Add-Member -NotePropertyName $parts[$i] -NotePropertyValue ([pscustomobject]@{}) -Force }
    $Objet = $Objet.($parts[$i])
  }
  $Objet | Add-Member -NotePropertyName $parts[-1] -NotePropertyValue $Valeur -Force
}

# Current values as text, indexed by "file:key".
function Get-Reglages {
  $objets = @{ easy = Read-ReglagesFichier 'easy'; bac = Read-ReglagesFichier 'bac' }
  $r = [ordered]@{}
  foreach ($c in $Champs) {
    $v = Get-Valeur $objets[$c.Fichier] $c.Cle
    if ($null -eq $v) { $v = $c.Defaut }
    if ($c.Type -eq 'dossiers-map') {
      $map = [ordered]@{}
      if ($v -and $v.PSObject) {
        foreach ($prop in $v.PSObject.Properties) {
          $pv = [string]$prop.Value
          if ($prop.Name -and $pv.Trim()) { $map[$prop.Name] = $pv.Trim() }
        }
      }
      $r["$($c.Fichier):$($c.Cle)"] = if ($map.Count) { ($map | ConvertTo-Json -Compress) } else { '{}' }
    } elseif ($c.Type -eq 'liste') {
      $items = @($v | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
      $r["$($c.Fichier):$($c.Cle)"] = $items -join ', '
    } else {
      $r["$($c.Fichier):$($c.Cle)"] = if ($null -eq $v) { '' } else { [string]$v }
    }
  }
  $r
}

# Validate one input: returns @{ Valeur = <value to write> } or @{ Erreur = <message> }.
function Test-Champ($Champ, [string]$Texte) {
  $t = $Texte.Trim()
  $lib = Get-Texte $Champ.Libelle
  $aideVars = if ($Champ.AideVars) { $Champ.AideVars } else { @{} }
  $aide = Get-Texte $Champ.Aide $aideVars
  if (-not $t) { if ($Champ.Requis) { return @{ Erreur = (Get-Texte 'err.field_required' @{ label = $lib }) } }; if ($Champ.Type -eq 'liste') { return @{ Valeur = @() } }; return @{ Valeur = '' } }
  switch ($Champ.Type) {
    'liste'   { $v = @($t -split '[,;]' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
    'dossier' { $p = [Environment]::ExpandEnvironmentVariables($t); if (-not (Test-Path -LiteralPath $p -PathType Container)) { return @{ Erreur = (Get-Texte 'err.field_dir_not_found' @{ label = $lib; path = $p }) } }; $v = (Resolve-Path -LiteralPath $p).Path }
    'fichier' { $p = [Environment]::ExpandEnvironmentVariables($t); if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return @{ Erreur = (Get-Texte 'err.field_file_not_found' @{ label = $lib; path = $p }) } }; $v = (Resolve-Path -LiteralPath $p).Path.Replace('\', '/') }
    'nombre'  { $n = 0; if (-not [int]::TryParse($t, [ref]$n) -or $n -lt $Champ.Min -or $n -gt $Champ.Max) { return @{ Erreur = (Get-Texte 'err.field_int_range' @{ label = $lib; min = $Champ.Min; max = $Champ.Max }) } }; $v = $n }
    'choix'   { if (-not $Champ.Choix.Contains($t)) { return @{ Erreur = (Get-Texte 'err.field_unknown_choice' @{ label = $lib; val = $t }) } }; $v = $t }
    'oui-non' { if ($t -notin 'True', 'False') { return @{ Erreur = (Get-Texte 'err.field_bool' @{ label = $lib }) } }; $v = $t -eq 'True' }
    'dossiers-map' {
      $map = [ordered]@{}
      if ($t -and $t -ne '{}') {
        try { $obj = $t | ConvertFrom-Json } catch { return @{ Erreur = (Get-Texte 'err.field_custom' @{ label = $lib; err = $_.Exception.Message }) } }
        foreach ($prop in $obj.PSObject.Properties) {
          $a = ([string]$prop.Name).Trim()
          $raw = ([string]$prop.Value).Trim()
          if (-not $a -and -not $raw) { continue }
          if ($a -notmatch '^[A-Za-z0-9_.-]{1,40}$') { return @{ Erreur = (Get-Texte 'err.field_alias_invalid' @{ label = $lib; alias = $a }) } }
          $p = [Environment]::ExpandEnvironmentVariables($raw)
          if (-not $p -or -not (Test-Path -LiteralPath $p -PathType Container)) { return @{ Erreur = (Get-Texte 'err.field_dir_not_found' @{ label = $lib; path = $p }) } }
          $map[$a] = (Resolve-Path -LiteralPath $p).Path
        }
      }
      $v = $map
    }
    default   { $v = $t }
  }
  if ($Champ.Motif -and "$v" -notmatch $Champ.Motif) { return @{ Erreur = (Get-Texte 'err.field_pattern' @{ label = $lib; help = $aide }) } }
  if ($Champ.Verifie) { $e = & $Champ.Verifie $v; if ($e) { return @{ Erreur = (Get-Texte 'err.field_custom' @{ label = $lib; err = $e }) } } }
  @{ Valeur = $v }
}

# Validate all inputs (hashtable "file:key" -> text); writes nothing on error.
# Returns list of errors (empty = saved). Each modified file keeps a .bak copy of the previous version.
function Save-Reglages($Saisies) {
  $erreurs = [Collections.Generic.List[string]]::new(); $valeurs = @{}
  foreach ($c in $Champs) {
    $k = "$($c.Fichier):$($c.Cle)"; if (-not $Saisies.Contains($k)) { continue }
    $r = Test-Champ $c $Saisies[$k]; if ($r.Erreur) { $erreurs.Add($r.Erreur) } else { $valeurs[$k] = $r.Valeur }
  }
  if ($erreurs.Count) { return , $erreurs }
  foreach ($f in 'easy', 'bac') {
    $mine = $Champs | Where-Object { $_.Fichier -eq $f -and $valeurs.ContainsKey("${f}:$($_.Cle)") }
    if (-not $mine) { continue }
    $o = Read-ReglagesFichier $f
    foreach ($c in $mine) { Set-Valeur $o $c.Cle $valeurs["${f}:$($c.Cle)"] }
    $chemin = $ReglagesFichiers[$f]
    New-Item -ItemType Directory -Force (Split-Path $chemin) | Out-Null
    if (Test-Path -LiteralPath $chemin) { Copy-Item -LiteralPath $chemin "$chemin.bak" -Force }
    [IO.File]::WriteAllText($chemin, ($o | ConvertTo-Json -Depth 10) + "`n", [Text.UTF8Encoding]::new($false))
  }
  , $erreurs
}

function Add-DossierRecent([string]$Dossier) {  # same list and limit (10) as server.js
  $l = @($Dossier) + @(Get-DossiersRecents | Where-Object { $_ -ne $Dossier }) | Select-Object -First 10
  New-Item -ItemType Directory -Force (Split-Path $ReglagesRecents) | Out-Null
  [IO.File]::WriteAllText($ReglagesRecents, (ConvertTo-Json @($l)), [Text.UTF8Encoding]::new($false))
}

function Get-DossiersRecents {
  if (-not (Test-Path -LiteralPath $ReglagesRecents)) { return @() }
  @(Get-Content -LiteralPath $ReglagesRecents -Raw | ConvertFrom-Json) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Container) }
}

# ---- UI themes: palettes in themes.json, chosen id stored in ~\.easy-mcp\interface.json ----
$ThemesFichier = Join-Path $PSScriptRoot 'themes.json'
$ThemeChoixFichier = Join-Path $HOME '.easy-mcp\interface.json'

# List of themes (id + name; styling is in interface/themes.css); throws explicitly if unreadable or incomplete.
function Get-Themes {
  $liste = @((Get-Content -LiteralPath $ThemesFichier -Raw | ConvertFrom-Json).themes)
  if (-not $liste.Count) { throw "themes.json: no themes." }
  foreach ($th in $liste) {
    if ("$($th.id)" -notmatch '^[a-z0-9-]+$' -or -not $th.nom) { throw "themes.json: a theme has a missing or invalid id (a-z, 0-9, hyphen) or no name." }
  }
  $liste
}

# Stored theme; if no valid choice (missing file, removed theme), falls back to the first one.
function Get-ThemeChoisi($Themes) {
  $id = $null
  if (Test-Path -LiteralPath $ThemeChoixFichier) { try { $id = (Get-Content -LiteralPath $ThemeChoixFichier -Raw | ConvertFrom-Json).theme } catch { $id = $null } }
  $t = $Themes | Where-Object { $_.id -eq $id } | Select-Object -First 1
  if ($t) { $t } else { $Themes[0] }
}

function Set-ThemeChoisi([string]$Id) { Set-Interface 'theme' $Id }

# ---- Window state (same file as theme): last chosen folder, window size and position, language ----
function Get-Interface {
  if (-not (Test-Path -LiteralPath $ThemeChoixFichier)) { return [pscustomobject]@{} }
  try { Get-Content -LiteralPath $ThemeChoixFichier -Raw | ConvertFrom-Json } catch { [pscustomobject]@{} }   # damaged file: reset to empty
}
function Set-Interface([string]$Cle, $Valeur) {
  New-Item -ItemType Directory -Force (Split-Path $ThemeChoixFichier) | Out-Null
  $o = Get-Interface
  $o | Add-Member -NotePropertyName $Cle -NotePropertyValue $Valeur -Force
  [IO.File]::WriteAllText($ThemeChoixFichier, ($o | ConvertTo-Json -Depth 4) + "`n", [Text.UTF8Encoding]::new($false))
}
# Stored window bounds, clamped to plausible values; $null if invalid.
function Get-FenetreMemorisee {
  $f = (Get-Interface).fenetre; if (-not $f) { return $null }
  $l = [int]$f.largeur; $h = [int]$f.hauteur
  if ($l -lt 480 -or $h -lt 400 -or $l -gt 8000 -or $h -gt 8000) { return $null }
  @{ largeur = $l; hauteur = $h; x = [int]$f.x; y = [int]$f.y }
}

# ---- Initial snapshot on open: auto-save allows restoring to the state before this session ----
function Save-Instantane { foreach ($f in $ReglagesFichiers.Values) { if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f "$f.ouverture" -Force } } }
function Restore-Instantane {
  $n = 0
  foreach ($f in $ReglagesFichiers.Values) { if (Test-Path -LiteralPath "$f.ouverture") { if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f "$f.bak" -Force }; Copy-Item -LiteralPath "$f.ouverture" $f -Force; $n++ } }
  $n
}
