GEMINI SANDBOX -- rebound-mcp
==============================

What it is
----------
rebound-mcp (hardened fork of Easy MCP by Anh Phong, MIT License) gives Gemini (gemini.google.com)
a Linux "box" on your PC where it works on its own: it runs commands, installs tools,
writes and tests code while you chat with it.
The box can reach the Internet, but NOT your PC, your local network, or your other devices
(this is verified on every startup; otherwise it refuses to start).

What you need
-------------
- Windows 10 (version 22H2) or Windows 11, 64-bit, 12 GB RAM or more, 15 GB free on C:
- Virtualization enabled (the case on almost all recent PCs)
- A personal Google account for Gemini (preferably a secondary account) that is allowed
  to add a custom connector: see "First" below
- A free Tailscale account (created during setup, with Google or Microsoft)
No paid subscription is required (free Gemini, free Tailscale, free Docker for personal use).

First: verify that Gemini supports custom connectors (5 minutes)
----------------------------------------------------------------
Google only offers "Add custom app" (the connector) to an account that is:
personal (not a school or work account), 18+, set to English, with
Gemini activity enabled. Per Google's help (November 2026), it is also limited to the
United States: in Europe the option may not appear. Check BEFORE installing:
1. Account language set to English: https://myaccount.google.com/language -> "English".
2. Gemini activity enabled: https://myactivity.google.com/product/gemini -> "Turn on" if off.
3. Open https://gemini.google.com, signed in with THAT account -> gear "Settings" (bottom left)
   -> "Connected apps" (or "Apps"). You should see a button like "Add custom app" /
   "Add connector". Possible direct link: https://gemini.google.com/customize/connectors
If this button does not exist on your account, stop here: the rest would not work.
The installer asks this question at the start.

Install
-------
1. Extract this folder anywhere you like (right-click the .zip -> Extract All).
2. Double-click INSTALLER.cmd.
   If Windows shows "Windows protected your PC": "More info" -> "Run anyway".
3. Follow the on-screen instructions. Steps where you must act are in magenta: ">>> YOUR TURN".
   You can stop at any time: re-run INSTALLER.cmd and it resumes where it left off.

Accounts and external sites, step by step
-----------------------------------------
The installer opens each page at the right moment; here is what to do on each.

A. Docker Desktop (step 5)
   - "Docker Subscription Service Agreement" window: click "Accept".
   - Sign-in prompt: click "Skip" (or "Continue without signing in"). No Docker account is needed.
   - "role / usage" survey: click "Skip".
   - If it asks to reboot or sign out of Windows: do so, then re-run INSTALLER.cmd.

B. Tailscale (step 7) -- the secure Internet URL that Gemini calls
   1. A "Log in to Tailscale" page opens: choose "Sign in with Google" (or Microsoft, GitHub, Apple).
      This creates your free account ("Personal" plan). A short survey may follow: answer
      whatever you like or skip it.
   2. "Connect device" / "Authorize" page: click "Connect" to authorize this PC.
   3. Next, the installer enables "Funnel" (making the link reachable from the Internet). The first
      time, a second Tailscale page opens: click the button that enables Funnel (it also enables
      "HTTPS certificates" if needed), then return to the installer and press Enter.
   ! The very first time, the ".ts.net" URL can take up to 10 minutes to respond
     (while its DNS name propagates): if Gemini says it cannot reach the server, wait and retry.
   ! The link contains a secret key: share it with nobody, paste it only in Gemini.

C. Gemini (step 10) -- attach the connector
   1. The connectors page opens (check top right that you are on the right Google account).
      Otherwise: gemini.google.com -> "Settings" -> "Connected apps".
   2. "Add custom app" (or "Add connector"):
      - Name: rebound-mcp
      - URL (or "Server URL"): Ctrl+V (the link is already copied; it ends with /mcp/ followed by a long key)
      - Authentication / OAuth: leave empty ("None"); the key is already in the link.
      Then "Save" / "Add".
   3. In a chat, type the sentence shown by the installer. Gemini asks permission
      to use the tools: choose "Always allow".

D. Google Drive sync (step 11, optional) -- your own Google key for rclone (about 15 minutes)
   rclone is the tool that mirrors the folder to your Drive. It needs a "key" (Client ID +
   Client secret) that you create for free on Google Cloud:
   1. https://console.cloud.google.com -- sign in with the Google account whose Drive you want to use,
      accept the terms if it is your first visit.
   2. At the top, project dropdown -> "New project" -> name: rclone -> "Create". Make sure it is
      selected at the top.
   3. Menu = -> "APIs & Services" -> "Library" -> search "Google Drive API" -> "Enable".
   4. Menu = -> "Google Auth Platform" (or "APIs & Services" -> "OAuth consent screen") -> "Get started":
      - App name: rclone; User support email: your address;
      - Audience: "External";
      - Contact information: your address; check agreement; "Create".
   5. "Audience" -> "Test users" -> "Add users" -> your Gmail address -> "Save".
      Then, on the same page, "Publish app" -> "Confirm" (otherwise Google forces re-login
      every 7 days). You do NOT need to submit for "verification".
   6. "Clients" (or "APIs & Services" -> "Credentials" -> "Create credentials" -> "OAuth client ID"):
      "Create client" -> Application type: "Desktop app" -> name: rclone -> "Create".
      A popup shows "Client ID" and "Client secret": copy both right away (the secret is not
      shown again; click "Download JSON" to keep a copy).
   7. Paste them into the installer when asked. A Google page opens: pick the account,
      then "Google hasn't verified this app" -> "Continue" (it is your own app),
      check Drive access -> "Continue". The page shows "Success": return to the installer.
   The "bac-a-sable" folder appears in your Drive. Never give your Client secret to anyone.

Using it
--------
- The "Sandbox" tray icon near the clock (grey dot = off, orange = busy, green = running,
  red = error): right-click -> "Start on..." and pick the folder to share with Gemini.
  It starts with Windows. If you don't see it, click the small ^ arrow near the clock and
  drag it onto the taskbar.
- In Gemini: "@rebound-mcp" followed by your request.
- You don't have to stop it manually: after 15 minutes with no request from Gemini, the icon warns
  and shuts everything down (RAM returns to your games). Use "Keep running 1 h" in the menu to prevent this.
- The "rebound-mcp" desktop shortcut opens a local web window (theme & language selectable at the top): status,
  Start / Stop, copy link, rotate key, log, and settings to change locations (shared folder, Drive sync, backups),
  memory or CPUs lent to the box. Applied on next startup.
  Each setting saves as soon as you change it (invalid input = red error under the field);
  "Restore initial settings" reverts the session. The window also remembers the last selected folder,
  theme, language, window size and position.
- The rebound-mcp session panel (shown when the server is running) remembers "read-only" and "shell"
  across launches; "leave folder" applies to the current session only.
- Safety net: every file written, edited, moved or deleted by Gemini keeps its previous state.
  The "rebound-mcp" window lists recent changes with an "Undo" button; Gemini can also undo
  itself ("undo your last change").
- Read-only folders: in settings, "Read-only folder" (@competences, @partage, @autre)
  lets Gemini read an extra folder without ever writing to it (e.g. your notes or AI skills).
  Secret files (.env, keys, passwords) are never read there. Empty = nothing shared.
- Git: Gemini can commit and push the shared folder, even when the sandbox is off (using your saved
  git credentials; repository hooks never run on your PC, so a repo with its own commit checks
  is committed from inside the sandbox, where they do run). A repo in a subfolder of the shared
  folder is found automatically.
- Project tools: on every startup, the PC downloads the tools listed in the folder's rokit.toml
  (for example rojo, selene, stylua, lune) and PowerShell, and lends them to the box (automatic).
- Gemini waits at most 20 seconds for a response: a longer command continues in the background and
  Gemini polls its completion; an oversized batch stops and returns what remains.
- Gemini always asks your approval before writing a file (Google policy for connectors),
  even with "Always allow"; reads pass without asking.

Troubleshooting
---------------
- Re-run INSTALLER.cmd: it re-checks everything and reports what is missing.
- "Sites blocked by your network": your filter (Pi-hole, AdGuard, parental controls) blocks required
  sites; allow the listed domains.
- "Virtualization is disabled": enable SVM (AMD) or VT-x (Intel) in BIOS.
- Docker won't start: open Docker Desktop and read its message (often: reboot your PC).
- Gemini cannot reach rebound-mcp: restart the sandbox, then re-paste the link (Ctrl+V) in
  gemini.google.com/customize/connectors.
- Detailed log: %LOCALAPPDATA%\BacASable\installation.log

For an AI agent (Claude Code, Codex...): GUIDE-AGENT-bac-a-sable.md describes the entire setup step by step.

Credits & Origin
----------------
- rebound-mcp is a hardened fork of Easy MCP (https://github.com/mrkaylabs/easy-mcp), created by Anh Phong (MIT License).
- Thanks to Anh Phong (mrkaylabs) and the open-source projects Rust, Node.js, Docker, Tailscale, Cloudflare, and rclone.

Limitations
-----------
- Gemini only acts during a conversation.
- Google Drive sync (optional) is a mirror, not a backup: what Gemini deletes is deleted
  from Drive on shutdown (a dated copy is kept in "bac-a-sable-sauvegardes").
- Gemini custom connectors are a grey area in Google's terms: use a secondary account.
