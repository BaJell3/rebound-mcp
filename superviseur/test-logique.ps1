# Test des décisions du superviseur (sans Docker ni fenêtre). Lancer avec pwsh ET powershell.exe (5.1). Code 1 si un échec.
$ErrorActionPreference = 'Stop'   # une erreur dans un contrôle = échec du test (avant : avalée, code 0)
. (Join-Path $PSScriptRoot 'logique.ps1')
$res = [Collections.Generic.List[string]]::new()
function Ok($n, $c) { $res.Add($(if ($c) { 'OK    ' } else { 'ECHEC ' }) + $n) }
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

$d = D $null $null;                                     Ok 'rien d''allumé → éteint' ($d.Etat -eq 'eteint' -and $d.Action -eq 'rien')
$d = D (Etat 60) (Act 5) -op 'allumage';                Ok 'opération en cours → rien' ($d.Etat -eq 'allumage' -and $d.Action -eq 'rien')
$d = D (Etat 1) $null $false;                           Ok 'serveur pas encore prêt (1 min) → attendre' ($d.Action -eq 'rien')
$d = D (Etat 10) $null $false;                          Ok 'serveur mort après 10 min → nettoyer' ($d.Etat -eq 'abandonne' -and $d.Action -eq 'nettoyer')
$d = D (Etat 10) (Act $null 0 30) $true;                Ok 'fichier d''un allumage précédent (PID réutilisé) → nettoyer' ($d.Action -eq 'nettoyer')
$d = D (Etat 60) (Act 5);                               Ok 'dernier appel il y a 5 min → reste ~10 min' ($d.Action -eq 'rien' -and [math]::Round($d.ResteMinutes) -eq 10)
$d = D (Etat 60) (Act 14.5);                            Ok '14,5 min sans appel → avertir' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 16) -averti $T.AddMinutes(-1);    Ok 'délai passé et averti il y a 1 min → éteindre' ($d.Action -eq 'eteindre')
$d = D (Etat 60) (Act 16) -averti $T.AddSeconds(-20);   Ok 'averti il y a 20 s → encore attendre' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 16) -averti $T.AddMinutes(-30);   Ok 'avertissement plus ancien que la dernière activité → réavertir' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 40 1 1);                          Ok 'tâche en cours (fichier frais) → rien' ($d.Action -eq 'rien' -and $d.ResteMinutes -ge 14.9)
$d = D (Etat 60) (Act 40 1 10);                         Ok 'tâche en cours mais fichier muet 10 min → avertir' ($d.Action -eq 'avertir')
$d = D (Etat 60) (Act 40) -reg @{ extinctionAuto = $false; delaiMinutes = 15 }; Ok 'extinction auto coupée → rien' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 40) -garder $T.AddMinutes(30);    Ok '« garder allumé » en cours → rien' ($d.Action -eq 'rien')
$d = D (Etat 60) (Act 40) -garder $T.AddMinutes(-1);    Ok '« garder allumé » expiré → avertir' ($d.Action -eq 'avertir')
$d = D (Etat 3) (Act $null 0 2);                        Ok 'aucun appel : compte depuis l''allumage' ($d.Action -eq 'rien' -and [math]::Round($d.ResteMinutes) -eq 12)
$u = ConvertTo-Date '2026-11-24T19:00:00.000Z';         Ok 'date UTC (Node) → heure locale' ($u -eq ([DateTime]::SpecifyKind((Get-Date '2026-11-24T19:00:00'), 'Utc')).ToLocalTime())
$l = ConvertTo-Date '2026-11-24T19:00:00';              Ok 'date sans fuseau (allumer.ps1) → gardée locale' ($l -eq (Get-Date '2026-11-24T19:00:00'))

# Régression 2026-11-27 : bac à sable mort (Easy MCP fermé, Docker arrêté) sans icône → la fenêtre restait sur « Nettoyage… », Allumer grisé.
$mort = D (Etat 600) (Act $null 0 620) $false
Ok 'restes sans icône → la fenêtre nettoie elle-même' (Test-NettoyageParFenetre $mort $false $false)
Ok 'restes avec icône active → l''icône s''en charge' (-not (Test-NettoyageParFenetre $mort $true $false))
Ok 'opération déjà en cours → ne rien relancer' (-not (Test-NettoyageParFenetre $mort $false $true))
Ok 'bac à sable vivant → rien' (-not (Test-NettoyageParFenetre (D (Etat 60) (Act 5)) $false $false))

$res
if ($res -match '^ECHEC') { exit 1 }
