# Supervisor decision tests (no Docker or window). Run under pwsh AND powershell.exe (5.1). Exit code 1 on failure.
$ErrorActionPreference = 'Stop'   # an error in any check must fail the test (previously swallowed, exit 0)
. (Join-Path $PSScriptRoot 'logique.ps1')
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add($(if ($c) { 'OK    ' } else { 'FAIL  ' }) + $n) }
$T = Get-Date '2026-11-24T20:00:00'
$R = @{ extinctionAuto = $true; delaiMinutes = 15 }
function Etat($minAvant) { [pscustomobject]@{ allumeLe = $T.AddMinutes(-$minAvant).ToString('s') } }
function Act($appelMinAvant, $taches = 0, $ecritMinAvant = $null) {
  if ($null -eq $ecritMinAvant) { $ecritMinAvant = if ($null -ne $appelMinAvant) { $appelMinAvant } else { 59 } }
  [pscustomobject]@{ pid = 1; dernierAppel = $(if ($null -ne $appelMinAvant) { $T.AddMinutes(-$appelMinAvant).ToUniversalTime().ToString('o') }); tachesEnCours = $taches; ecritLe = $T.AddMinutes(-$ecritMinAvant).ToUniversalTime().ToString('o') }
}
function D($etat, $act, $vivant = $true, $reg = $R, $garder = $null, $averti = $null, $op = '') {
  Get-DecisionSuperviseur -Maintenant $T -Operation $op -EtatBoite $etat -Activite $act -ServeurVivant $vivant -Reglages $reg -GarderJusqua $garder -AvertiLe $averti
}

$d = D $null $null;                                     Ok 'nothing started -> off' ($d.Etat -eq 'eteint' -and $d.Action -eq 'rien')
$d = D (Etat 60) (Act 5) -op 'allumage';                Ok 'operation running -> idle' ($d.Etat -eq 'allumage' -and $d.Action -eq 'rien')
$d = D (Etat 1) $null $false;                           Ok 'server not ready yet (1 min) -> wait' ($d.Action -eq 'rien')
$d = D (Etat 10) $null $false;                          Ok 'server dead after 10 min -> clean up' ($d.Etat -eq 'abandonne' -and $d.Action -eq 'nettoyer')
$d = D (Etat 10) (Act $null 0 30) $true;                Ok 'file from previous run (reused PID) -> clean up' ($d.Action -eq 'nettoyer')
$d = D (Etat 60) (Act 5);                               Ok 'last call 5 min ago -> ~10 min left' ($d.Action -eq 'rien' -and [math]::Round($d.ResteMinutes) -eq 10)
$d = D (Etat 60) (Act 14.5);                            Ok '14.5 min idle -> warn' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 16) -averti $T.AddMinutes(-1);    Ok 'timeout passed and warned 1 min ago -> stop' ($d.Action -eq 'eteindre')
$d = D (Etat 60) (Act 16) -averti $T.AddSeconds(-20);   Ok 'warned 20 s ago -> keep waiting' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 16) -averti $T.AddMinutes(-30);   Ok 'warning older than last activity -> warn again' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 40 1 1);                          Ok 'running job (fresh activity file) -> nothing' ($d.Action -eq 'rien' -and $d.ResteMinutes -ge 14.9)
$d = D (Etat 60) (Act 40 1 10);                         Ok 'running job but stale activity file (10 min) -> warn' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 40) -reg @{ extinctionAuto = $false; delaiMinutes = 15 }; Ok 'auto-shutdown disabled -> nothing' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 40) -garder $T.AddMinutes(30);    Ok 'keep running active -> nothing' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 40) -garder $T.AddMinutes(-1);    Ok 'keep running expired -> warn' ($d.Action -eq 'avertir')
$d = D (Etat 3) (Act $null 0 2);                        Ok 'no calls yet: counts from startup time' ($d.Action -eq 'rien' -and [math]::Round($d.ResteMinutes) -eq 12)
$u = ConvertTo-Date '2026-11-24T19:00:00.000Z';         Ok 'UTC date (Node) -> local time' ($u -eq ([DateTime]::SpecifyKind((Get-Date '2026-11-24T19:00:00'), 'Utc')).ToLocalTime())
$l = ConvertTo-Date '2026-11-24T19:00:00';              Ok 'naive date (allumer.ps1) -> kept local' ($l -eq (Get-Date '2026-11-24T19:00:00'))

# Regression 2026-11-27: dead sandbox (Easy MCP closed, Docker stopped) without tray icon -> window stayed stuck on "Cleaning up..." with Start disabled.
$mort = D (Etat 600) (Act $null 0 620) $false
Ok 'leftover without tray icon -> window cleans up' (Test-NettoyageParFenetre $mort $false $false)
Ok 'leftover with active tray icon -> tray icon handles it' (-not (Test-NettoyageParFenetre $mort $true $false))
Ok 'operation already running -> do not relaunch' (-not (Test-NettoyageParFenetre $mort $false $true))
Ok 'live sandbox -> nothing' (-not (Test-NettoyageParFenetre (D (Etat 60) (Act 5)) $false $false))

$res
if ($res -match '^FAIL') { exit 1 }
