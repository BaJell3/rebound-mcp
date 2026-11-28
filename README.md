# Easy MCP — hardened fork

Let a web AI (Gemini Web, Claude Web, ChatGPT) work on a folder of your PC through the official custom MCP connector, with security fixes, an undo history, an isolated Docker sandbox and a live "watch the AI code" window.

Fork of [mrkaylabs/easy-mcp](https://github.com/mrkaylabs/easy-mcp) (MIT). Same idea, one local Node server with no dependencies, plus the changes below. The Windows window, tray icon, settings and installer are bilingual (French / English, auto-detected from Windows culture with a language selector in the window).

## What this fork adds

**Security fixes over upstream** (`node test-durci.js` checks them)
- The upstream OAuth flow gave full access to anyone holding the URL, without the token: it is off (`EASY_MCP_OAUTH=1` turns it back on).
- Read-only mode also blocks the shell.
- On Windows an AI could write `.GIT/CONFIG` or a new `.gitmodules` and run a program through a git filter even with the shell off: blocked (case-insensitive, any `.git` segment).
- The local dashboard exposed its admin secret without the token: it now needs the token.
- A malformed URL crashed the server remotely: handled.
- `fetch_url` SSRF protection completed.
- `cloudflared` is refused unless signed by Cloudflare, Inc.
- Secret files (`.env`, keys, tokens, passwords) are never lent nor listed.

**Safety net**
- Every write, edit, move and delete keeps the previous state; `undo_change` restores it (last change or by number), `list_changes` lists them, an undo can itself be undone. The window has an **Undo** button per change.

**Built for Gemini Web's limits**
- Gemini cuts a tool call at 20 s: every answer leaves before 15 s; longer commands go on as background jobs (`job_status`), `batch` stops and lists what was not run.
- `batch` (up to 50 calls in one) and `batch_read` (read-only, in parallel) cut the number of confirmation prompts.
- `find_files` (`**/*.md`), regex `search_files`, `read_file` by range, multi-edit `edit_file` (all or nothing), `move_path`, `delete_path` (recoverable), git tools that find the repo in a subfolder.
- On connect, the AI receives instructions (read `AGENTS.md`, optional tool registry).

**Sandbox mode** (Windows + Docker Desktop)
- The AI gets a free Linux shell inside an isolated container: no access to the PC, the local network or Tailscale. Tray icon, auto shutdown after 15 min idle, optional Drive sync with rclone. Design notes: `GUIDE-AGENT-bac-a-sable.md`.

**Easy MCP window** (Windows, `interface/serveur.ps1`)
- Top bar (sandbox state, folder, copy MCP link, stop) and tabs: **Studio**, **Session**, **Launch**, **Settings**. Several themes.
- **Studio**: live file tree (read in blue, written in green, created files slide in, deleted ones are struck out), the edited file with removed lines fading out in red and new lines typed in green with syntax colors, change markers in the scrollbar, a terminal that scrolls the AI's commands, and a gradient halo while the AI works.
- **Site preview**: the project's HTML page in a frame, reloaded on every write, outlined in blue when the AI touches it. Served by a separate local-only server (secret URL, never behind the tunnel, jailed to the folder, no `.git`, no secret files, Host header checked).
- **In-window fullscreen** (Esc to leave) and a **Record** button that saves a video of the window. With `ffmpeg` installed it is re-encoded with the best encoder your machine has (graphics card AV1 first, then HEVC, software AV1, H.264); without it the browser records in the most compact codec it offers.
- Several folders at once, each with its own port and tunnel.

## Native Rust binary (cross-platform)

`rust/` contains a single-binary Rust implementation (`easy-mcp`) covering the MCP server, Studio UI server (with embedded frontend assets), local preview server, idle supervisor, and Docker sandbox controller:

```
cd rust
cargo build --release
```

Run `easy-mcp ui` (or `easy-mcp` with no arguments) to launch the Studio UI, or `easy-mcp serve /path/to/project` for headless MCP.

## Quick start

Needs Node.js 18+.

Clone this repository (or download it as a ZIP), then:

```
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

Launched without a folder it refuses (upstream shared its own code). On Windows, `INSTALLER.cmd` sets up the window, shortcuts and the optional sandbox; `README-WINDOWS.txt` (English) and `LISEZ-MOI.txt` (French) are the step-by-step guides.

Then paste the MCP link into your client: Gemini Web -> `gemini.google.com/customize/connectors` -> add a custom connector. Upstream documents tunnel modes (Cloudflare quick tunnel, or Tailscale Funnel for a fixed address) and options; they still apply.

## Tests

```
node test-durci.js && node test-historique.js && node test-git-lecture.js && node test-multi.js && node test-batch.js && node test-correctifs.js && node test-scene.js && node test-langue.js && node test-compat-agents.js && node test-multisession.js
```

Rust end-to-end suite (requires compiled binary): `node test-rust.js`.

Windows only: `pwsh -File superviseur/test-logique.ps1`, `pwsh -File test-fermeture.ps1`, `pwsh -File reglages/test-donnees.ps1`. `test-bac-a-sable.js` needs Docker.

## Safety

- The MCP link is the key: anyone holding it has the same access as the AI. Never paste it anywhere but your connector.
- Keep the shell off unless you run tests; with the shell on, an AI can do anything the machine allows. Prefer the sandbox mode.
- Some users report account issues with heavy MCP use on web AI accounts: start on a non-essential account.

## License

MIT — see [LICENSE](LICENSE). Original work by mrkaylabs.
