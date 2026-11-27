# Guide pour agent IA — installer le « bac à sable Gemini » sur un PC Windows

Tu es un agent IA (Claude Code, Codex, Gemini CLI…) qui installe ce montage sur le PC de ton utilisateur, appelé ici **le propriétaire**. Suis les étapes dans l'ordre ; chacune finit sur un **Terminé quand** à prouver par une sortie de commande lue en entier, jamais par supposition.

**Chemin le plus court** : `INSTALLER.cmd` (à la racine du paquet) fait les étapes 0 à 9 (la 8 facultative), avec vérifications et reprise ; lance-le dans une console visible du propriétaire (il lui demande ses gestes). `INSTALLER.cmd -Verifier` contrôle tout sans rien modifier. Les étapes ci-dessous servent quand l'installateur s'arrête sur un problème, ou pour comprendre ce qu'il fait.

## Ce que fait le montage

Gemini web (gemini.google.com, connecteurs personnalisés) reçoit un **bac à sable** : une boîte Linux (conteneur Docker) où il lance librement des commandes, installe des paquets et écrit des fichiers, pendant une conversation. La boîte joint Internet, mais **ni le PC, ni le réseau local, ni le réseau Tailscale** : un conteneur « garde réseau » pose les règles, et la boîte ne peut pas les effacer. Le serveur MCP (Easy MCP, version durcie) reste sur Windows, avec sa clé ; il relaie les commandes dans la boîte. Le dossier de travail peut être recopié dans un dossier Google Drive (rclone), au démarrage et à l'arrêt. Une fenêtre unique : allumer, éteindre, changer la clé.

## Règles pour toi

- **Gestes du propriétaire** (tu les lui demandes, tu ne les fais pas) : accepter chaque installation, se connecter à Tailscale, activer Funnel, se connecter à Google pour rclone, coller le lien dans Gemini, cliquer « Toujours autoriser » dans Gemini.
- La clé du lien MCP (fichier `%USERPROFILE%\.easy-mcp\token`) reste sur la machine : copie-la dans le presse-papiers, jamais dans une conversation, un journal ou un fichier partagé.
- L'isolement est la raison d'être du montage : si une sonde réseau dit `OUVERT` pour une cible interne, arrête-toi et signale-le au propriétaire ; les scripts refusent déjà de démarrer dans ce cas.
- Lis un script avant de le lancer ; lance les commandes PowerShell dans PowerShell 7 (`pwsh`).

## Étape 0 — Gemini accepte-t-il un connecteur ? (avant toute installation)

D'après l'aide Gemini de Google (relue par le Mode IA de Google, 2026-11-24), « ajouter une application personnalisée » n'existe que pour un compte personnel, 18 ans ou plus, langue anglaise, activité Gemini activée, et aux États-Unis ; un compte d'école ou de travail ne l'a pas. Fais vérifier par le propriétaire, sur gemini.google.com → Settings → Connected apps (ou `gemini.google.com/customize/connectors`), qu'un bouton « Add custom app » existe. Absent après langue (`myaccount.google.com/language`) et activité (`myactivity.google.com/product/gemini`) réglées = arrête-toi et dis-le-lui : le montage ne servirait à rien. N'installe pas de VPN pour contourner sans son accord explicite (conditions de Google).

**Terminé quand** : le propriétaire a vu le bouton sur le compte qu'il utilisera.

## Étape 1 — Prérequis

Vérifie : Windows 10 22H2 ou Windows 11, 64 bits ; virtualisation active (`systeminfo` ou Gestionnaire des tâches > Performances > Processeur) ; au moins 16 Go de mémoire ; `pwsh`, `node` (version 18 ou plus), Docker Desktop, Tailscale, et `winget`. Le Docker Sandboxes intégré à Docker Desktop **ne marche pas sous Windows 10** : ce montage n'en a pas besoin.
Installe ce qui manque, avec l'accord du propriétaire pour chaque outil : `winget install -e --id Docker.DockerDesktop`, `OpenJS.NodeJS.LTS`, `Tailscale.Tailscale`, `Microsoft.PowerShell` ; `Rclone.Rclone` seulement si le propriétaire veut la copie vers Drive. `winget` peut manquer au PATH : il est dans `%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe`. Après une installation, recharge le PATH (`$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')`).

**Terminé quand** : `node --version`, `pwsh --version`, `& 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' --version` et `& 'C:\Program Files\Tailscale\tailscale.exe' version` répondent tous.

## Étape 2 — Paquet et configuration

Décompresse le paquet dans un dossier stable (par exemple `%USERPROFILE%\outils\easy-mcp`). Copie `bac-a-sable\config.exemple.json` en `bac-a-sable\config.json`. Garde les valeurs par défaut sauf demande du propriétaire : `cpus` et `memoire` plafonnent la boîte (4 fils et 6 Go laissent la machine jouable) ; `dossierTravail` est le dossier partagé avec Gemini.

**Terminé quand** : `bac-a-sable\config.json` existe et se lit (`Get-Content … | ConvertFrom-Json`).

## Étape 3 — Tailscale et Funnel

Le propriétaire se connecte à Tailscale (icône près de l'horloge, ou `tailscale up`, lien à ouvrir). Lance ensuite `tailscale funnel --bg 9494` : s'il répond « Funnel is not enabled on your tailnet » avec un lien, le propriétaire ouvre ce lien et active Funnel ; relance la commande, puis `tailscale funnel reset`.
⚠️ Un filtre DNS du réseau (Pi-hole, AdGuard…) peut bloquer `pkgs.tailscale.com` ou les relais `derp*.tailscale.com` : `Resolve-DnsName pkgs.tailscale.com` qui renvoie `0.0.0.0` = le propriétaire autorise `tailscale.com` dans son filtre.

⚠️ Premier Funnel d'un tailnet neuf : l'adresse `.ts.net` peut mettre jusqu'à 10 minutes à répondre (propagation DNS, rapporté sur r/Tailscale) ; attendre avant de conclure à une panne.

**Terminé quand** : `tailscale funnel --bg 9494` affiche une adresse `https://<machine>.<tailnet>.ts.net/`, puis `tailscale funnel reset` a tout recoupé (`tailscale funnel status` = « No serve config »).

## Étape 4 — Contrôles de sécurité du serveur

Dans le dossier du paquet : `node test-durci.js`, `node test-historique.js`, `node test-git-lecture.js`, `node test-multi.js`, `node test-batch.js`, `node test-correctifs.js` (délai de 20 s de Gemini, git en sous-dossier, listes de fichiers sans doublons), `pwsh -File superviseur/test-logique.ps1`, `pwsh -File test-fermeture.ps1`.

**Terminé quand** : chacun finit sans aucune ligne `ECHEC` (code de sortie 0).

## Étape 5 — Test réel du bac à sable

`pwsh -NoProfile -File bac-a-sable\tester.ps1` démarre Docker Desktop (jusqu'à 2 minutes, plus le premier téléchargement de l'image `node:22-bookworm`), crée la garde et la boîte, sonde l'isolement (passerelle et DNS du PC, pairs Tailscale, l'hôte), lance `test-bac-a-sable.js`, puis supprime les conteneurs.

**Terminé quand** : la sonde affiche `OUVERT google.com:443` et `ferme` pour toutes les autres cibles, puis 13 lignes `OK` et aucune `ECHEC`.

## Étape 6 — Raccourcis du bureau

Crée un seul raccourci, « Easy MCP », vers `pwsh.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "<paquet>\interface\serveur.ps1"` (objet `WScript.Shell`, méthode `CreateShortcut`) : page web locale (127.0.0.1, jeton, ouverte en mode appli ; thèmes à choisir en haut) avec l'état du bac à sable, Allumer / Éteindre / Garder allumé 1 h / Copier le lien / Changer la clé / Journal, le dossier partagé et les réglages (`bac-a-sable\config.json` et `~\.easy-mcp\config.json`, saisies contrôlées). L'icône de la zone de notification (`superviseur\superviseur.ps1`, lancée par la fenêtre ou avec Windows) allume sur le dossier choisi et éteint seule après inactivité de Gemini ; pas de raccourci à part. Tests : `pwsh -NoProfile -File superviseur\test-logique.ps1` (décisions) et `pwsh -NoProfile -File reglages\test-donnees.ps1` (réglages, sur des copies).

**Terminé quand** : le raccourci « Easy MCP » est sur le bureau et ouvre la fenêtre.

## Étape 7 — Premier allumage et branchement de Gemini

Lance `allumer.ps1 -SansPause`. À la fin, le lien MCP (`https://….ts.net/mcp/<clé>`) est dans le presse-papiers. Le propriétaire, dans le navigateur du compte Google qu'il veut utiliser (de préférence un compte non essentiel : l'usage des connecteurs est une zone grise des conditions de Google, des cas de comptes bloqués sont rapportés), ouvre `gemini.google.com/customize/connectors`, ajoute un connecteur personnalisé et colle le lien. Puis, dans une conversation : « @Easy MCP écris un script Python qui compte jusqu'à 10, lance-le et écris le résultat dans resultat.txt ». Gemini demande l'accord pour chaque outil la première fois (« Toujours autoriser ») et, par règle de Google, à chaque écriture : `batch_read` (lecture seule) et un seul `batch` pour les écritures limitent ces demandes. À l'allumage, `bac-a-sable\outils-projet.ps1` télécharge sur le PC les outils Linux du `rokit.toml` du dossier partagé (ou d'un sous-dossier direct) et pwsh, dans `outils` de `config.json` (défaut : à côté de `dossierTravail`), monté en lecture seule sur `/outils/bin` (PATH de la boîte) ; un échec s'affiche en rouge sans bloquer l'allumage.

**Terminé quand** : `resultat.txt` (ou le fichier demandé) existe dans `dossierTravail` avec le bon contenu.

## Étape 8 — Copie vers Google Drive (facultative)

Si le propriétaire la veut : `rclone config create <nom> drive scope=drive config_is_local=true` ouvre une page de connexion Google (adresse `http://127.0.0.1:53682/auth?...`, à ouvrir dans le navigateur du bon compte) ; le propriétaire autorise. Mets `"distant": "<nom>:bac-a-sable"` dans `config.json` (`rclone mkdir <nom>:bac-a-sable` d'abord). La première synchro fait un `--resync` une seule fois ; ensuite la copie se fait à l'allumage et à l'arrêt, avec des sauvegardes datées de tout fichier écrasé ou effacé (local : `drive.sauvegardes` ; Drive : `<nom>:bac-a-sable-sauvegardes`). Le miroir n'est pas une sauvegarde : un fichier effacé par Gemini est effacé du Drive à l'arrêt (il reste dans les sauvegardes datées).
rclone avertit que son identifiant Google partagé va être retiré : fais créer au propriétaire le sien, pas à pas dans `LISEZ-MOI.txt` partie D (projet Google Cloud, API Drive activée, écran de consentement « External » publié, client « Desktop app ») ; il colle lui-même l'ID et le secret, jamais dans une conversation ; puis `rclone config update <nom> client_id=… client_secret=…`.

**Terminé quand** : un fichier ajouté côté Drive et un fichier écrit dans la boîte se retrouvent des deux côtés après un cycle allumer/éteindre, et un fichier effacé dans la boîte apparaît dans `<nom>:bac-a-sable-sauvegardes/<date>/`.

## Étape 9 — Arrêt et preuve

Lance `eteindre.ps1 -SansPause`.

**Terminé quand** : il affiche « port 9494 fermé », « Funnel coupé », « Docker et WSL arrêtés », « Tout est éteint ».

## Étape 10 — Charge (facultative)

`pwsh -NoProfile -File bac-a-sable\mesurer-charge.ps1`, puis `eteindre.ps1`.

**Terminé quand** : le processeur reste vers 400 % (4 fils) et, vers 6 Go, le programme gourmand est tué (`oom_kill 1`) sans que la boîte s'arrête.

## Usage au quotidien (à dire au propriétaire)

Fenêtre « Easy MCP » (raccourci du bureau) : « Allumer le bac à sable » avant de demander du travail à Gemini, « Éteindre » après (Docker et WSL libèrent alors toute leur mémoire). En cas de doute sur la clé : éteindre, « Changer la clé… » (même fenêtre), allumer, puis remplacer le lien dans les connecteurs Gemini.

## Limites connues

- La boîte partage le noyau Linux de WSL2 : une faille de ce noyau (zéro-jour) permettrait d'en sortir vers la machine virtuelle de Docker. Les droits de la boîte sont réduits au minimum pour limiter ce risque, sans pouvoir l'exclure.
- Un dossier Windows partagé avec la boîte est lent pour des milliers de petits fichiers (environ 8 s pour 3 000) : les caches npm et pip vont dans le volume `/caches`, et Gemini en est prévenu par la description de l'outil.
- Gemini n'agit que pendant la conversation : il ne reprend pas seul entre deux messages ; une tâche lancée par `start_job` continue tant que la boîte est allumée.
