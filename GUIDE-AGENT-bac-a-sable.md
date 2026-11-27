# AI Agent Guide — installing the "Gemini Sandbox" on a Windows PC

You are an AI agent (Claude Code, Codex, Gemini CLI...) installing this setup on your user's PC, referred to here as **the owner**. Follow the steps in order; each ends with a **Done when** verified by reading the full output of a command, never by assumption.

**Shortest path**: `INSTALLER.cmd` (at the package root) runs steps 0 through 9 (step 8 is optional), with checks and resume support; run it in a console visible to the owner (it asks for manual actions). `INSTALLER.cmd -Verifier` checks everything without modifying anything. The steps below are for troubleshooting when the installer stops on an issue, or for understanding how it works.

## What this setup does

Gemini web (`gemini.google.com`, custom connectors) gets a **sandbox**: a Linux box (Docker container) where it can freely run commands, install packages, and write files during a conversation. The box can reach the Internet, but **not the PC, the local network, or the Tailscale network**: a "network guard" container sets the firewall rules, and the box cannot clear them. The MCP server (Easy MCP, hardened fork) stays on Windows with its token; it relays commands into the box. The working folder can be mirrored to a Google Drive folder (`rclone`) on startup and shutdown. One window: start, stop, rotate key.

## Rules for you

- **Owner actions** (ask the owner to do them, do not do them yourself): accept each installer, sign in to Tailscale, enable Funnel, sign in to Google for rclone, paste the link into Gemini, click "Always allow" in Gemini.
- The MCP link key (file `%USERPROFILE%\.easy-mcp\token`) stays on the machine: copy it to the clipboard, never into a chat, log, or shared folder.
- Isolation is the entire point of this setup: if a network probe reports `OPEN` for an internal target, stop and notify the owner; the scripts already refuse to start in that case.
- Read a script before running it; run PowerShell commands in PowerShell 7 (`pwsh`).

## Step 0 — Does Gemini allow a custom connector? (before any install)

Per Google's Gemini help (reviewed 2026-11-24), "Add custom app" only exists for a personal account, 18+, English language, Gemini activity enabled, and in the United States; school or work accounts do not have it. Have the owner check on `gemini.google.com` -> Settings -> Connected apps (or `gemini.google.com/customize/connectors`) that an "Add custom app" button exists. Missing after setting language (`myaccount.google.com/language`) and activity (`myactivity.google.com/product/gemini`) = stop and tell the owner: the setup would not work. Do not install a VPN to bypass without explicit consent (Google terms).

**Done when**: the owner has seen the button on the account they will use.

## Step 1 — Prerequisites

Check: Windows 10 22H2 or Windows 11, 64-bit; virtualization enabled (`systeminfo` or Task Manager > Performance > CPU); at least 16 GB RAM; `pwsh`, `node` (version 18+), Docker Desktop, Tailscale, and `winget`. Docker Desktop's built-in Docker Sandboxes **do not work on Windows 10**: this setup does not need them.
Install what is missing, with the owner's approval for each tool: `winget install -e --id Docker.DockerDesktop`, `OpenJS.NodeJS.LTS`, `Tailscale.Tailscale`, `Microsoft.PowerShell`; `Rclone.Rclone` only if the owner wants Drive sync. `winget` may be missing from PATH: it lives in `%LOCALAPPDATA%\Microsoft\WindowsApps\winget.exe`. After an install, refresh PATH (`$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')`).

**Done when**: `node --version`, `pwsh --version`, `& 'C:\Program Files\Docker\Docker\resources\bin\docker.exe' --version`, and `& 'C:\Program Files\Tailscale\tailscale.exe' version` all respond.

## Step 2 — Package and configuration

Extract the package to a stable folder (for instance `%USERPROFILE%\outils\easy-mcp`). Copy `bac-a-sable\config.exemple.json` to `bac-a-sable\config.json`. Keep defaults unless requested by the owner: `cpus` and `memoire` cap the box (4 threads and 6 GB leave the machine playable); `dossierTravail` is the folder shared with Gemini.

**Done when**: `bac-a-sable\config.json` exists and parses (`Get-Content ... | ConvertFrom-Json`).

## Step 3 — Tailscale and Funnel

The owner signs in to Tailscale (tray icon near the clock, or `tailscale up`, opening the URL). Then run `tailscale funnel --bg 9494`: if it replies "Funnel is not enabled on your tailnet" with a URL, the owner opens that URL and enables Funnel; re-run the command, then `tailscale funnel reset`.
Warning: a network DNS filter (Pi-hole, AdGuard...) may block `pkgs.tailscale.com` or `derp*.tailscale.com` relays: `Resolve-DnsName pkgs.tailscale.com` returning `0.0.0.0` = ask the owner to allow `tailscale.com` in their filter.

Warning: first Funnel on a fresh tailnet: the `.ts.net` address can take up to 10 minutes to respond (DNS propagation, reported on r/Tailscale); wait before concluding it is broken.

**Done when**: `tailscale funnel --bg 9494` prints a `https://<machine>.<tailnet>.ts.net/` URL, and `tailscale funnel reset` turns it off again (`tailscale funnel status` = "No serve config").

## Step 4 — Server security checks

In the package folder: `node test-durci.js`, `node test-historique.js`, `node test-git-lecture.js`, `node test-multi.js`, `node test-batch.js`, `node test-correctifs.js` (Gemini 20 s timeout, git in subfolder, deduplicated file lists), `node test-langue.js`, `pwsh -File superviseur/test-logique.ps1`, `pwsh -File test-fermeture.ps1`.

**Done when**: every test completes with no `FAIL` lines (exit code 0).

## Step 5 — Live sandbox test

`pwsh -NoProfile -File bac-a-sable\tester.ps1` starts Docker Desktop (up to 2 minutes, plus first pull of `node:22-bookworm`), creates the guard and work container, probes isolation (PC gateway and DNS, Tailscale peers, host), runs `test-bac-a-sable.js`, then removes the containers.

**Done when**: the probe prints `OPEN google.com:443` and `closed` for all other targets, followed by 13 `OK` lines and no `FAIL`.

## Step 6 — Desktop shortcuts

Create a single shortcut, "Easy MCP", pointing to `pwsh.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "<package>\interface\serveur.ps1"` (`WScript.Shell` `CreateShortcut`): local web UI (`127.0.0.1`, token, app mode; selectable themes and language at the top) with sandbox status, Start / Stop / Keep running 1 h / Copy link / Rotate key / Log, shared folder, and settings (`bac-a-sable\config.json` and `~\.easy-mcp\config.json`, validated inputs). The tray icon (`superviseur\superviseur.ps1`, launched by the window or at Windows startup) starts on the chosen folder and shuts down automatically after Gemini inactivity; no separate shortcut. Tests: `pwsh -NoProfile -File superviseur\test-logique.ps1` (decisions) and `pwsh -NoProfile -File reglages\test-donnees.ps1` (settings, on copies).

**Done when**: the "Easy MCP" shortcut is on the desktop and opens the window.

## Step 7 — First startup and connecting Gemini

Run `allumer.ps1 -SansPause`. At the end, the MCP link (`https://...ts.net/mcp/<key>`) is in the clipboard. In the browser signed in to the Google account they want to use (preferably a non-essential account: custom connectors are a grey area in Google's terms, with reports of account locks), the owner opens `gemini.google.com/customize/connectors`, adds a custom connector, and pastes the link. Then in a chat: "@Easy MCP write a Python script that counts to 10, run it and write the output to resultat.txt". Gemini asks approval for each tool the first time ("Always allow") and, per Google policy, on every write: `batch_read` (read-only) and a single `batch` for writes reduce prompts. On startup, `bac-a-sable\outils-projet.ps1` downloads Linux tools from the shared folder's `rokit.toml` (or a direct subfolder) plus `pwsh` into `outils` from `config.json` (default: next to `dossierTravail`), mounted read-only at `/outils/bin` (container PATH); failures show in red without blocking startup.

**Done when**: `resultat.txt` (or the requested file) exists in `dossierTravail` with the expected content.

## Step 8 — Google Drive sync (optional)

If the owner wants it: `rclone config create <name> drive scope=drive config_is_local=true` opens a Google login page (`http://127.0.0.1:53682/auth?...`, open in the browser of the target account); the owner authorizes. Set `"distant": "<name>:bac-a-sable"` in `config.json` (`rclone mkdir <name>:bac-a-sable` first). The first sync runs `--resync` once; afterwards sync runs on startup and shutdown, keeping dated backups of overwritten or deleted files (local: `drive.sauvegardes`; Drive: `<name>:bac-a-sable-sauvegardes`). Mirroring is not a backup: a file deleted by Gemini is deleted from Drive on shutdown (retained in dated backups).
rclone warns that its shared Google client ID is being retired: have the owner create their own, following `README-WINDOWS.txt` part D (Google Cloud project, Drive API enabled, "External" consent screen published, "Desktop app" client); they paste the ID and secret themselves, never in a chat; then `rclone config update <name> client_id=... client_secret=...`.

**Done when**: a file added on Drive and a file written in the box both appear on both sides after a start/stop cycle, and a file deleted in the box appears in `<name>:bac-a-sable-sauvegardes/<date>/`.

## Step 9 — Shutdown and verification

Run `eteindre.ps1 -SansPause`.

**Done when**: it prints "port 9494 closed", "Funnel stopped", "Docker and WSL stopped", "Everything is stopped.".

## Step 10 — Load test (optional)

`pwsh -NoProfile -File bac-a-sable\mesurer-charge.ps1`, then `eteindre.ps1`.

**Done when**: CPU stays around 400% (4 threads) and, near 6 GB, the memory hog is killed (`oom_kill 1`) without stopping the container.

## Daily use (tell the owner)

"Easy MCP" window (desktop shortcut): "Start sandbox" before asking Gemini to work, "Stop" afterwards (Docker and WSL then release all RAM). If you ever doubt the key's security: stop, "Rotate key..." (same window), start, then replace the link in Gemini connectors.

## Known limits

- The container shares the WSL2 Linux kernel: a zero-day kernel exploit could escape to Docker's VM. Container capabilities are stripped to the minimum to reduce risk without eliminating it.
- A Windows folder bind-mounted into the box is slow for thousands of small files (~8 s for 3,000): npm and pip caches go into `/caches`, and Gemini is told via tool descriptions.
- Gemini only acts during a conversation: it does not resume on its own between messages; a job started with `start_job` keeps running while the sandbox is on.
