# rebound-mcp

Let a web AI (Gemini Web, Claude.ai, ChatGPT, Mistral Le Chat, Perplexity, Cursor, VS Code) work on a folder of your PC through the official custom MCP connector, with security hardening, an undo safety net, an isolated Linux Docker sandbox, a live multi-agent Studio, and a native cross-platform Rust binary.

Hardened fork of [mrkaylabs/easy-mcp](https://github.com/mrkaylabs/easy-mcp) (MIT), originally created by **Anh Phong**. The window, tray icon, settings, and installer are bilingual (French / English, auto-detected from system locale with a language selector in the top bar).

## Credits & Origin

- **Upstream origin**: **rebound-mcp** comes directly from **Easy MCP** (`mrkaylabs/easy-mcp`), created and open-sourced under the MIT License by **Anh Phong**. The core concept — connecting a local folder directly to web AI clients via standard MCP connectors and a secure tunnel without wrappers or browser automation — is built on that foundation.
- **Acknowledgments**: Warm thanks to **Anh Phong (`mrkaylabs`)** for creating Easy MCP, as well as to the open-source communities behind Rust (Tokio, Axum, Serde, ignore, sysinfo), Node.js, Docker, Tailscale Funnel, Cloudflare Tunnel, rclone, and Python.
- **License**: MIT — see [LICENSE](LICENSE).

## What rebound-mcp adds

**Security hardening** (`node test-durci.js` checks them)
- The upstream OAuth flow gave full access to anyone holding the URL without the token: it is off by default (`EASY_MCP_OAUTH=1` turns it back on).
- Read-only mode also blocks the shell.
- On Windows an AI could write `.GIT/CONFIG` or a new `.gitmodules` and run a program through a git filter even with the shell off: blocked (case-insensitive, any `.git` segment).
- The local dashboard exposed its admin secret without the token: it now requires the token.
- A malformed URL crashed the server remotely: handled cleanly.
- `fetch_url` SSRF protection completed (blocks private, loopback, link-local, CGNAT, and DNS-rebinding targets).
- `cloudflared` is refused unless signed by Cloudflare, Inc.
- Secret files (`.env`, keys, tokens, passwords) are never lent nor listed.

**Safety net**
- Every write, edit, move, and delete keeps its previous state; `undo_change` restores it (latest change or by number), `list_changes` lists them, and an undo can itself be undone. Both the **Studio** and **Session** tabs have **Undo** buttons per change.

**Built for Web AI limits & comfort**
- Gemini cuts a tool call at 20 s: every answer leaves before 15 s; longer commands continue as background jobs (`job_status`), and `batch` stops cleanly and lists what was not run.
- `batch` (up to 50 calls in one) and `batch_read` (read-only, in parallel) minimize confirmation prompts.
- `find_files` (`**/*.md`), regex `search_files`, `read_file` by range, multi-edit `edit_file` (all or nothing), `move_path`, `delete_path` (recoverable), and git tools that locate repositories in subfolders.
- External read-only folders (`@name/path`) configurable dynamically in Settings without restarting.
- On connect, the AI receives instructions (read `AGENTS.md`, optional tool registry).

**Sandbox mode** (Linux, macOS, Windows)
- The AI gets a free Linux shell inside an isolated environment: no access to the PC, the local network, or Tailscale.
- **Linux**: native lightweight `bubblewrap` (`--sandbox-bwrap` / `moteur: "bwrap"`, zero Docker needed) or Docker + `bas-garde` firewall container.
- **macOS**: Docker (Docker Desktop / OrbStack / Colima) + `bas-garde` firewall container.
- **Windows**: Docker Desktop + `bas-garde` firewall container, or lightweight WSL2 + `bubblewrap` (`--sandbox-wsl`, no Docker Desktop).
- Tray icon, auto-shutdown after 15 min idle, optional Drive sync with `rclone`. Design notes: `GUIDE-AGENT-bac-a-sable.md`.

**rebound-mcp Studio & Dashboard** (`rust/src/ui.rs` / `interface/serveur.ps1`)
- Top bar (sandbox state, active folder instances, copy MCP link, stop, theme & language selectors) and tabs: **Launch**, **Studio**, **Session**, **Settings**, and **Credits**.
- **Studio**: live file tree (read in blue, written in green, created files slide in, deleted ones are struck out), multi-file editor with diff/code views, change markers in the scrollbar, a live terminal for commands, contextual multi-agent cursor presence, timeline replay, and a **Multi-Project Studio** (`Solo` / `Multi`, `Ctrl+M`) with adaptive grid layouts (`Auto`, `Columns`, `Rows`) to monitor multiple active folders simultaneously.
- **Site preview**: the project's HTML page in an isolated frame, reloaded on every write. Served by a separate local-only server (secret URL, never behind the tunnel, jailed to the folder, no `.git`, no secret files, Host header checked).
- **In-window fullscreen** (`Esc` to leave) and a **Record** button that captures and compresses a video of the Studio.
- Multiple project folders and multiple concurrent AI sessions (`S1`, `S2`, ...) isolated in parallel.

## Native Rust binary (cross-platform: Linux, macOS, Windows)

`rust/` contains a standalone Rust implementation covering the MCP server, native Studio desktop window (WebKitGTK on Linux Wayland/X11, WKWebView on macOS, WebView2 on Windows, with automatic headless fallback on Linux servers without a display), embedded frontend assets, local preview server, idle supervisor, and Docker / bubblewrap sandbox controller.

**Linux build dependencies (Debian/Ubuntu):**
```bash
sudo apt-get install -y pkg-config libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev libxdo-dev bubblewrap
```

**Build from source (Linux / macOS / Windows):**
```bash
cd rust
cargo build --release
```

Run `rebound-mcp` (or `easy-mcp ui`) to open the **rebound-mcp** Studio UI, or `rebound-mcp serve /path/to/project` for headless MCP (`--sandbox-bwrap` on Linux for native bubblewrap isolation).

## Quick start

### Option 1 — Prebuilt native app (recommended: Linux, macOS, Windows)

- **Linux (x64 / arm64) & macOS (Apple Silicon / Intel):**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/aznan-triks/rebound-mcp/main/install.sh | sh
  ```
  Downloads the matching release archive (`rebound-mcp-linux-x64.tar.gz`, `rebound-mcp-linux-arm64.tar.gz`, `rebound-mcp-macos-arm64.tar.gz`, or `rebound-mcp-macos-x64.tar.gz`), verifies `SHA256SUMS.txt`, installs `~/.local/bin/rebound-mcp`, and creates a Linux `.desktop` launcher.
- **Windows (x64):**
  Download **`rebound-mcp-windows-x64.exe`** (and `SHA256SUMS.txt`) from the [latest GitHub Release](https://github.com/aznan-triks/rebound-mcp/releases/latest) and run it directly.

No Node.js or Rust install required: the binary bundles the full **rebound-mcp** Studio UI (Projects, Studio, Session, Settings, per-project overrides, LSP & external MCP hub, sandbox controller). On headless Linux (SSH / no `DISPLAY` or `WAYLAND_DISPLAY`), it automatically falls back to serving the Studio dashboard over localhost HTTP.

> Note: do **not** run `npx easy-mcp` — that npm package belongs to the upstream `mrkaylabs/easy-mcp` project (older UI and without rebound-mcp hardening).

### Option 2 — Build from source or use the Node.js fallback

Needs Node.js 18+ (or Rust to build the native Studio binary via `cd rust && cargo build --release`).

Clone this repository (or download it as a ZIP), then run the Node.js headless/fallback server:

```
node easy-mcp.js /path/to/your/project
```

Launched without a folder it refuses (upstream shared its own code). On Windows, `INSTALLER.cmd` sets up the **rebound-mcp** window, desktop shortcut, and optional sandbox; `README-WINDOWS.txt` (English) and `LISEZ-MOI.txt` (French) are the step-by-step guides.

Paste the MCP link into your client: Gemini Web -> `gemini.google.com/customize/connectors` -> add a custom connector. Both Cloudflare quick tunnels and Tailscale Funnel (fixed URL) are supported.

### Delegating to an AI agent

Point any coding agent (Claude Code, Codex, Gemini CLI, Cursor) or connected web AI to **[LLM-GUIDE.md](LLM-GUIDE.md)** (and **[llms.txt](llms.txt)** for a compact index, or **[GUIDE-AGENT-bac-a-sable.md](GUIDE-AGENT-bac-a-sable.md)** for the Windows Docker sandbox):

- **Install & configure on your machine:**
  > Read `LLM-GUIDE.md` in this repo and set up `rebound-mcp` for my project folder `<path>` using `<Tailscale Funnel / Cloudflare / Docker sandbox>`. Verify every "Done when" check and ask me before any owner-only step.
- **Work inside a connected project:**
  > Follow the connected-LLM rules in `LLM-GUIDE.md`: read `AGENTS.md` first, use `batch_read` for reads, bundle writes with `apply_patch` / `write_files` + `idempotency_key`, and never print tokens.

## Rules & Hooks (Claude Code / Antigravity compatible)

Add a `"rules"` object to `~/.easy-mcp/config.json` (hot-reloaded without restarting; core options are also exposed in **Settings -> Rules & Skills**) so web AIs obey the same project rules and guards as local agents:

```json
{
  "rules": {
    "blockedPaths": [".obsidian", "node_modules", "__pycache__", "private-folder"],
    "readOnlyFiles": ["GENERATED.md", "LOCKFILE.md"],
    "warnOnRead": ["GENERATED.md"],
    "blockedCommands": ["\\brm\\s+-rf\\s+/"],
    "blockUnsafeGit": true,
    "autoDiscoverSkills": true,
    "extraInstructions": "Read PROJECT_NOTES.md before acting.",
    "instructionsFile": "~/my-agent-rules.md",
    "preToolHook": "python /path/to/pre-tool-guard.py"
  }
}
```

- `blockedPaths`: case-insensitive names, relative paths, or regexes refused across all file tools and commands, and hidden from directory/search listings.
- `readOnlyFiles` / `warnOnRead`: block writes/edits/moves/deletes (and `undo_change`) on generated/protected files, or append a warning note when read.
- `blockedCommands` & `blockUnsafeGit`: block matching shell commands; `blockUnsafeGit` (on by default) blocks `git push -f/--force`, `--no-verify`, and `git add -A/--all`.
- `extraInstructions` / `instructionsFile`: appended to MCP `instructions` on every connection (`instructionsFile` is also configurable in **Settings -> Rules & Skills**).
- `autoDiscoverSkills` / `skillDirs`: `autoDiscoverSkills` (`true` by default, toggleable in **Settings -> Rules & Skills**) discovers user global skills on demand without preloading them into context; `skillDirs` adds extra directories (`<dir>/<name>/SKILL.md`).
- `preToolHook` / `postToolHook`: runs external `PreToolUse` / `PostToolUse` scripts (both configurable in **Settings -> Rules & Skills**), receiving JSON on stdin and returning `permissionDecision` / `additionalContext` on stdout (`postToolHook` appends lint/typecheck feedback directly to write/patch/command outputs within the call budget).
- `tasks`: declared host project tasks (`run_task` / `list_tasks`, zero arbitrary shell) with typed parameter validation (`string`, `enum`, `path`, `bool`, `number`) and automatic background detachment if longer than the call budget.

## Agent Harness & External MCP Gateway

- **Idempotent retries & crash recovery**: pass optional `idempotency_key` on `write_file`, `write_files`, `edit_file`, `apply_patch`, `move_path`, `delete_path`, `git_commit`, `run_task`, and `ext_call`; inspect server-side history with `get_recent_calls`.
- **Atomic multi-file patching & session planning**: `apply_patch` applies unified diffs across multiple files in a single undoable entry; `plan_manage` keeps a structured plan across reconnects; `interact_job` sends stdin/EOF to running background jobs.
- **MCP Resources**: `resources/list` and `resources/read` expose `rebound://project/overview`, `rebound://session/plan`, `rebound://session/recent-calls`, `rebound://session/changes`, and `rebound://jobs/list`.
- **External MCP servers (`mcpServers`)**: add an `"mcpServers"` map in `~/.easy-mcp/config.json` (stdio or Streamable HTTP, with `policy: "auto" | "ask" | "deny"`, `allowTools`, `denyTools`, `autoTools`, `timeoutMs`), or import existing servers auto-discovered across Claude Code, Cursor, VS Code, Windsurf, Gemini, Antigravity, Codex, OpenCode, Zed, Cline, Roo Code, and Hermes. Agents discover and call them progressively through just two tools — `ext_search` and `ext_call` — without bloating `tools/list`.
- **Universal Computer Use & Browser automation (1-click presets + local OCR bridge)**: in **Settings -> External MCP servers**, add cross-platform presets (`cua-driver` for background native desktop apps, `playwright` / `playwright-chrome` for browser & logged-in Chrome via extension, `chrome-devtools` for Chrome 144+ `--autoConnect`, and `windows-mcp` on Windows) in `ask` mode by default. Screenshots returned by external tools are automatically saved to `~/.easy-mcp/captures/` (bounded to the 40 newest) and annotated with clickable `[x,y]` pixel coordinates via local OS OCR (`rules.ocrExternalImages`, Windows WinRT OCR or `tesseract`) so web AIs without native MCP image support can still read and click canvas/GUI surfaces (`rules.passExternalImages` optionally forwards raw base64 image blocks for vision-capable MCP clients).

## Skills & Slash Commands (`/name`)

When a user types `/skill-name`, `rebound-mcp` resolves it automatically on demand without manual paths or preloading:
- Discovery order (project wins on name conflicts): `.claude/skills` and `.agents/skills` in the project folder, `rules.skillDirs`, and (when `autoDiscoverSkills` is enabled, the default) configured read-only folders (`lecture`) plus standard global folders (`~/.claude/skills`, `~/.agents/skills`, `~/.gemini/config/skills`, `~/.gemini/config/plugins/*/skills`, `~/.codex/skills`).
- Read-only MCP tools `list_skills` and `use_skill` (zero confirmation prompts) load `SKILL.md` by slash name (including `plugin:skill`), plus MCP Prompts (`prompts/list`, `prompts/get`) for native slash-command clients.

## Tests

```
node test-couches.js && node test-langue.js && node test-durci.js && node test-historique.js && node test-git-lecture.js && node test-multi.js && node test-batch.js && node test-correctifs.js && node test-scene.js && node test-compat-agents.js && node test-multisession.js
```

Rust end-to-end suite (requires compiled binary): `node test-rust.js`.

Windows only: `pwsh -File superviseur/test-logique.ps1`, `pwsh -File test-fermeture.ps1`, `pwsh -File reglages/test-donnees.ps1`. `test-bac-a-sable.js` needs Docker.

## Safety

- The MCP link is the key: anyone holding it has the same access as the AI. Never paste it anywhere except your connector.
- Keep the shell off unless you run tests; with the shell on, an AI can do anything the machine allows. Prefer sandbox mode.
- Some users report account issues with heavy MCP use on web AI accounts: start on a non-essential account.

## License

MIT — see [LICENSE](LICENSE). Original work Copyright (c) 2026 Anh Phong (`mrkaylabs/easy-mcp`).
