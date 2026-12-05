# LLM Guide — Installing, Configuring, and Operating `rebound-mcp`

This guide is written for AI agents (Claude Code, Codex, Gemini CLI, Cursor, or any connected web AI) when a user—referred to below as **the owner**—delegates installing, configuring, troubleshooting, or working through **`rebound-mcp`** (v3.11.0, hardened MIT fork of `mrkaylabs/easy-mcp`). See [llms.txt](llms.txt) for a compact index.

Follow setup steps in order. Verify every **Done when** check by reading real command output, never by assumption.

---

## 1. Non-Negotiable Rules

- **Owner-only actions (ask the owner, never do them yourself):** accept OS/installer prompts, accept Docker Desktop terms, sign in to Tailscale, enable Tailscale Funnel on the tailnet, create/authorize Google OAuth credentials for `rclone`, paste the MCP URL into the web AI client, click "Always allow" in the client, and approve/deny inline access banners (`request_access`, `ext_tool`, `ext_server`) in the `rebound-mcp` window.
- **Never leak secrets:** never print, log, or commit the token in `~/.easy-mcp/token` (`%USERPROFILE%\.easy-mcp\token`), the full connector URL (`https://.../mcp/<token>`), server logs containing it, or any `rclone` client secret. Copy the MCP URL to the clipboard only.
- **Keep the host shell off by default:** never pass `--enable-shell` or `--dangerously-skip-jail` unless the owner explicitly asks. Prefer typed shell-free project tasks (`rules.tasks` + `run_task`) or the isolated **Docker sandbox**.
- **Sandbox isolation is mandatory:** if any sandbox network probe reports `OPEN` for an internal target (local gateway, DNS, host, or Tailscale peers), stop immediately and notify the owner.
- **Respect client terms:** do not install a VPN to bypass regional connector restrictions (e.g., Gemini Web) without the owner's explicit consent.

---

## 2. Choose the Right Setup Mode

| Owner's Goal | Recommended Mode | Requirements | Entry Point |
| :--- | :--- | :--- | :--- |
| Connect a web AI quickly with no tunnel account | **Rust binary + Cloudflare Quick Tunnel** | None (Windows/macOS/Linux) | `easy-mcp` (UI) or `easy-mcp serve <folder> --cloudflare` |
| Permanent URL + multiple concurrent project folders | **Rust binary + Tailscale Funnel** | Free Tailscale account (Funnel enabled) | `easy-mcp` (UI) or `easy-mcp serve <folder> --funnel --path-slug <slug>` |
| Let a web AI freely run Linux shell commands safely | **Native `bwrap` (Linux) / Docker Sandbox (Linux, macOS, Windows) / WSL2+bwrap (Windows)** | Linux: `bubblewrap` or Docker; macOS: Docker Desktop/OrbStack/Colima; Windows: Docker Desktop or WSL2+`bwrap` | `rebound-mcp serve <folder> --sandbox-bwrap` (Linux) or `rebound-mcp sandbox start` |
| Connect a local MCP client (Cursor, VS Code, tests) | **Local server without tunnel** | Rust binary or Node.js 18+ | `easy-mcp serve <folder> --no-tunnel` |
| No prebuilt binary or Rust toolchain | **Node.js launcher** | Node.js 18+ | `node easy-mcp.js <folder>` |

---

## 3. Part A — Installing & Configuring `rebound-mcp`

### Step 0 — Verify Web AI Client Eligibility (Before Installing)

- **Gemini Web (`gemini.google.com`):** custom connectors require a personal Google account (not school/work), 18+, language set to English (`myaccount.google.com/language`), Gemini activity enabled (`myactivity.google.com/product/gemini`), and may be limited to the United States. Ask the owner (preferably on a secondary/non-essential account) to open `https://gemini.google.com/customize/connectors` and confirm an "Add custom app" / "Add connector" button is visible. If missing, stop and inform the owner.
- **Other supported clients:** Claude.ai, ChatGPT, Mistral Le Chat, Perplexity, Cursor, VS Code. `rebound-mcp` supports Streamable HTTP (`2025-11-25` / `2025-06-18`), `HEAD` probes, `POST` SSE streaming, `x-api-key`, and legacy SSE (`/sse/<token>`).

**Done when:** the owner confirms their target AI client allows adding a custom MCP connector.

---

### Step 1 — Install the Binary (or Node.js Fallback)

Pick one:

1. **Prebuilt binary (recommended on Linux, macOS, and Windows):**
   - **Linux / macOS:** run `curl -fsSL https://raw.githubusercontent.com/aznan-triks/rebound-mcp/main/install.sh | sh` (downloads the matching archive for `linux-x64`, `linux-arm64`, `macos-arm64`, or `macos-x64` and verifies `SHA256SUMS.txt`).
   - **Windows:** download `rebound-mcp-windows-x64.exe` and `SHA256SUMS.txt` from the GitHub Releases of `aznan-triks/rebound-mcp` and verify the SHA-256 hash before running.
2. **Build native Rust binary from source (Linux / macOS / Windows):**
   - On Debian/Ubuntu Linux, first install GUI/tray headers: `sudo apt-get install -y pkg-config libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev libxdo-dev bubblewrap`.
   ```bash
   cd rust
   cargo build --release
   ```
   The single binary bundles the MCP server, native Studio UI (WebKitGTK on Linux Wayland/X11 with headless fallback when no display is set, WKWebView on macOS, WebView2 on Windows), local HTML preview server, idle supervisor, and Docker / bubblewrap sandbox controller.
3. **Node.js fallback:** requires Node.js 18+ (`node --version`).

**Done when:** `easy-mcp --version` (or `node --version`) responds cleanly.

---

### Step 2 — Set Up the Tunnel (Web AI Clients)

- **Cloudflare Quick Tunnel (`--cloudflare`):** zero account setup; URL changes on each start. On Windows, `rebound-mcp` verifies the Authenticode signature of `%USERPROFILE%\.easy-mcp\bin\cloudflared.exe` (`Cloudflare, Inc.`) and refuses unsigned binaries.
- **Tailscale Funnel (`--funnel`):**
  1. Have the owner sign in to Tailscale (`tailscale up` or tray icon).
  2. Run `tailscale funnel --bg 9494`. If Tailscale prints a URL saying Funnel is not enabled on the tailnet, have the owner open it and enable Funnel (+ HTTPS certificates), then re-run.
  3. Clean up the test route with `tailscale funnel reset`.
  4. **Multiple permanent folders:** pass `--path-slug <slug>` (or add permanent folders in the Studio **Launch** tab) so each folder gets its own path route (`https://<machine>.<tailnet>.ts.net/<slug>/mcp/<token>`) without disrupting other active sessions.

**Network gotchas:**
- DNS filters (Pi-hole, AdGuard, parental controls) returning `0.0.0.0` for `pkgs.tailscale.com` or `derp*.tailscale.com` will break Tailscale; ask the owner to allow `tailscale.com`.
- On a brand-new tailnet, the first `.ts.net` Funnel hostname can take up to **10 minutes** to propagate.

**Done when:** the chosen tunnel returns a reachable HTTPS endpoint (skip if using `--no-tunnel`).

---

### Step 3 — Configure `~/.easy-mcp/config.json`

`~/.easy-mcp/config.json` (`%USERPROFILE%\.easy-mcp\config.json` on Windows) hot-reloads automatically—no server restart required. Any top-level setting, `rules` field, `rules.tasks` entry, or `mcpServers` entry can also be overridden per folder under `"projects"`.

Reference schema (verified against `rust/src/config.rs`):

```json
{
  "trustMode": "standard",
  "lecture": {
    "docs": "/path/to/shared-notes"
  },
  "rules": {
    "blockedPaths": [".obsidian", "node_modules", "__pycache__", "private"],
    "readOnlyFiles": ["GENERATED.md", "LOCKFILE.md"],
    "warnOnRead": ["GENERATED.md"],
    "blockedCommands": ["\\brm\\s+-rf\\s+/"],
    "blockUnsafeGit": true,
    "autoDiscoverSkills": true,
    "skillDirs": [],
    "autoDiscoverMcp": true,
    "mcpConfigFiles": [],
    "extraInstructions": "Read PROJECT_NOTES.md before acting.",
    "instructionsFile": "~/my-agent-rules.md",
    "preToolHook": "",
    "postToolHook": "",
    "tasks": [
      {
        "name": "test",
        "description": "Run project unit tests",
        "program": "cargo",
        "args": ["test", "{{filter}}"],
        "cwd": "",
        "policy": "auto",
        "timeoutSecs": 60,
        "params": {
          "filter": { "type": "string", "required": false, "default": "" }
        }
      }
    ]
  },
  "mcpServers": {
    "example-server": {
      "enabled": true,
      "command": "npx",
      "args": ["-y", "some-mcp-server"],
      "cwd": "",
      "env": {},
      "policy": "ask",
      "allowTools": [],
      "denyTools": [],
      "autoTools": [],
      "timeoutMs": 10000
    }
  },
  "projects": {
    "/path/to/project": {
      "readOnly": false,
      "disableShell": true,
      "trustMode": "undoable"
    }
  }
}
```

Key options to clarify with the owner before changing:
- **`trustMode`:** `standard` (default tool annotations), `undoable` (reduces client confirmation prompts on undoable jailed writes and sandbox shell), `full` (minimal prompts; trusted folders only).
- **`lecture`:** read-only lent folders accessed via `@alias/path`. Secret files (`.env`, keys, tokens, passwords) are never exposed.
- **`rules.tasks`:** executed directly via `Command::new(program).args(...)` (zero shell interpretation). Supported parameter types: `string` (optional `pattern` regex; NUL/`\r`/`\n` rejected), `enum` (`values`), `path` (jailed to project and rule-filtered), `bool`, `number`.
- **`rules.postToolHook`:** Claude Code `PostToolUse`-compatible script (JSON on stdin, capped at 4 s) that appends lint/typecheck diagnostics directly to write, patch, and task outputs.
- **`mcpServers`:** `stdio` (`command`/`args`) or Streamable HTTP (`url`/`headers`) external MCP servers, lazily connected and proxied behind only `ext_search` and `ext_call` so `tools/list` never bloats. Approving "Always" on an `ask` tool adds only that exact tool name to `autoTools`.

**Done when:** `config.json` parses cleanly (`python -m json.tool` or `ConvertFrom-Json`) and contains no secrets committed to any repo.

---

### Step 4 — Docker Sandbox Setup (Windows Only, Optional)

- **Shortest path:** run `INSTALLER.cmd` in a console visible to the owner (guided, resumable; `INSTALLER.cmd -Verifier` checks everything read-only). For detailed troubleshooting and Google Drive (`rclone`) setup, see `GUIDE-AGENT-bac-a-sable.md`.
- **Manual config:** copy `bac-a-sable/config.exemple.json` to `bac-a-sable/config.json` (`dossierTravail`, `image`: `node:22-bookworm`, `cpus`: 4, `memoire`: `"6g"`, `port`: 9494, `outils`, `drive`).
- **Mandatory isolation check:**
  ```powershell
  pwsh -NoProfile -File bac-a-sable\tester.ps1
  ```
- **Project tools:** if `rokit.toml` exists in the shared folder (or a direct subfolder), Linux binaries + `pwsh` are downloaded on the host and mounted read-only at `/outils/bin` inside the container.

**Done when:** `tester.ps1` prints `OPEN google.com:443`, `closed` for every internal target (gateway, DNS, host, Tailscale peers), and 13 `OK` lines with zero `FAIL`.

---

### Step 5 — Start `rebound-mcp` and Attach the Client

- **Native Studio desktop window (recommended):** run `easy-mcp` (or `easy-mcp ui`). Use the **Launch** tab to start folders, copy the MCP URL, monitor agents in **Studio** (`Solo` / `Multi`, `Ctrl+M`), or undo changes in **Session**.
- **Headless CLI:**
  ```bash
  easy-mcp serve /path/to/project --funnel
  # or
  easy-mcp serve /path/to/project --cloudflare
  # or (Node.js)
  node easy-mcp.js /path/to/project
  ```
  *Note: launching without a folder path is rejected by design so the current directory is never exposed accidentally.*

Have the owner paste the copied URL into their AI client with **Authentication = None** (the token is in the URL; OAuth is disabled by default). Run a smoke test in chat: list the folder, create `test-mcp.txt`, then revert it with `undo_change`.

**Done when:** `test-mcp.txt` is created and cleanly reverted, and both actions appear in the **Session** tab (`list_changes`).

---

### Step 6 — Verification Suite (When Editing or Auditing `rebound-mcp`)

> **Warning:** tests bind fixed ports (`9494`, `9511`) and start/stop local servers. Confirm no live user session is running on this copy first.

```bash
# Node.js suite (layers, security hardening, history, git, batch, multi-session, agent compat)
node test-couches.js && node test-langue.js && node test-durci.js && node test-historique.js && node test-git-lecture.js && node test-multi.js && node test-batch.js && node test-correctifs.js && node test-scene.js && node test-compat-agents.js && node test-multisession.js

# Rust suite (requires release build in rust/)
cd rust && cargo test && cd ..
node test-rust.js
```

Windows PowerShell tests:
```powershell
pwsh -File superviseur/test-logique.ps1
pwsh -File test-fermeture.ps1
pwsh -File reglages/test-donnees.ps1
```

**Done when:** all commands exit `0` with zero `FAIL` lines.

---

## 4. Part B — Operating as an LLM Connected via `rebound-mcp`

When a user delegates work inside a project exposed through `rebound-mcp`, follow these operating rules:

### 1. Session Start
- **Read `AGENTS.md` first** at the project root if present, then read the files it points to.
- Call `get_current_project` to discover nested Git repositories (pass `repo` to `git_*` tools when a repo lives in a subfolder).
- Discover read-only lent folders with `list_directory({ "path": "@" })` and read them via `@alias/path`.
- **Slash commands (`/skill-name`):** whenever the user invokes `/name`, call `use_skill({ "name": "name" })` (without leading `/`) before acting. Discover available skills with `list_skills` (priority: project `.claude/skills` and `.agents/skills`, `rules.skillDirs`, `lecture` folders, then global skill folders).

### 2. Minimize Tool Turns and Confirmation Prompts
- **Multiple reads → always `batch_read`:** bundle up to 50 read-only calls in parallel in a single `batch_read` (zero confirmation prompts). Prefer `read_files`, `find_files` (glob), and `search_files` (text/regex) over opening files one by one.
- **Never use `batch` for pure reads** (it triggers write confirmation prompts in web clients).
- **Multiple writes → bundle into one call:**
  - Creating/overwriting several files → `write_files` (single undo entry).
  - Multiple edits in one file → `edit_file` with `edits: [{ old_text, new_text }]` (all-or-nothing).
  - Multi-file edits/creations/deletions → `apply_patch` (atomic unified diff, single undo entry).
  - Mixed write sequences → a single `batch`.

### 3. Handle the 20 s Web Client Timeout Safely
- `rebound-mcp` returns before its call budget (~15 s) so web clients (e.g., Gemini Web's 20 s cutoff) do not drop replies:
  - An oversized `batch` stops cleanly and lists the calls **not** executed so you can resend only the remainder.
  - Long `execute_command` or `run_task` calls detach into background jobs; poll them with `job_status` / `list_jobs`.
- **Always pass `idempotency_key`** (unique per logical operation, e.g., `"refactor-auth-1"`) on `write_file`, `write_files`, `edit_file`, `apply_patch`, `move_path`, `delete_path`, `git_commit`, `run_task`, and `ext_call`. Replaying with the same key and arguments returns the cached result without duplicating side effects.
- **After a client-side timeout:** inspect actual server state with `get_recent_calls`, `list_changes`, `git_status`, or `list_jobs` before retrying.

### 4. Agent Harness Tools (v3.11.0)
- **Persistent plans:** track multi-step work across reconnects with `plan_manage` (`get`, `set`, `update`, `clear`).
- **Shell-free host tasks:** call `list_tasks` and `run_task` with typed `params` instead of asking to enable the host shell.
- **Interactive background jobs (shell/sandbox active):** use `start_job`, `interact_job` (`input` / `close_stdin: true`), and `stop_job`.
- **External MCP gateway:** discover external tools progressively with `ext_search` (compact summary by default; pass `include_schema: true` only for the tool you plan to call), then invoke via `ext_call`.
- **On-demand access requests:** if a folder, host task, protected file, or external MCP server/tool is blocked, call `request_access` (`kind`: `folder` | `task` | `read_only_override` | `ext_tool` | `ext_server`), tell the owner to approve/deny the banner in the `rebound-mcp` window, and poll `check_access_request`.
- **MCP Resources:** when supported by your client, read `rebound://project/overview`, `rebound://session/plan`, `rebound://session/recent-calls`, `rebound://session/changes`, and `rebound://jobs/list`.
- **Undo safety net:** every file write, patch, move, or deletion is recorded; use `undo_change` to revert mistakes and inform the owner immediately.

### 5. Built-In Security Boundaries (Do Not Try to Bypass)
- Writes outside the jailed folder, any `.git` internal path (case-insensitive), `.gitmodules`, sensitive `.gitattributes`, and secret files (`.env`, keys, tokens) are blocked.
- `blockUnsafeGit` (enabled by default) blocks `git push -f`/`--force`, `--no-verify`, and `git add -A`/`--all`.
- Host `git_commit` never runs local repository hooks (use the sandbox when repo commit hooks must run).
- `fetch_url` blocks private, loopback, link-local, CGNAT, and DNS-rebinding targets (and is hidden in sandbox mode).

---

## 5. Quick Troubleshooting

| Symptom | Likely Cause | Fix |
| :--- | :--- | :--- |
| Web AI cannot reach `.ts.net` URL | Initial Funnel DNS propagation or server stopped | Wait up to 10 min on a brand-new tailnet; otherwise verify the server/sandbox is running and re-paste the URL in the connector. |
| Starting a 2nd folder disconnects an active Gemini session | Tailscale Funnel collision on default port 443 | Use `--path-slug <slug>` (or permanent folders in the UI) or a separate Funnel port (e.g., `8443`). |
| `cloudflared rejected: invalid signature` (Windows) | Corrupted or unsigned `cloudflared.exe` | Delete `%USERPROFILE%\.easy-mcp\bin\cloudflared.exe` and restart to re-download a signed binary. |
| `Resolve-DnsName pkgs.tailscale.com` returns `0.0.0.0` | Network DNS filter (Pi-hole, AdGuard, parental control) | Ask the owner to allow `tailscale.com` in their DNS filter. |
| `edit_file` fails (`old_text not found`) | Line drift or whitespace mismatch | Read the numbered snippet returned by `closest_line_hint` or switch to `apply_patch`. |
| Tool denied (`readOnlyFiles`, `blockedPaths`, shell off) | Active security rule | Respect the guard, or use `run_task` / `request_access` if the action is legitimately needed. |
| Computer Use / Browser MCP screenshots not visible to web AI | Web AI strips MCP `image` content blocks | Keep `rules.ocrExternalImages: true` (default) to get saved capture paths + clickable `[x,y]` local OCR lines in the text block; prefer accessibility-tree / DOM snapshots (`cua-driver`, `playwright`, `chrome-devtools`). |
| GUI/browser window opens invisibly | Server running in Windows Session 0 or headless Linux | Check the interactive desktop badge in **Settings -> External MCP servers** and launch `rebound-mcp` inside the active desktop user session. |
| Suspected MCP token leak | Link pasted outside connector or exposed in logs | Stop server, rotate key (`easy-mcp sandbox rotate-key`, `--rotate-token`, or **Rotate key** in UI), restart, and replace the URL in the connector. |
| Windows sandbox installer failure | Missing prerequisite or Docker Desktop not running | Run `INSTALLER.cmd -Verifier` and inspect `%LOCALAPPDATA%\BacASable\installation.log`. |
