# Changelog

All notable changes to this project are documented in this file.

## [3.12.1] - 2026-12-05

### Changed

**Plain words**:
- Updates and installs now come from this fork, `BaJell3/rebound-mcp`, so new versions keep its changes (the original project stays credited).
- A release is published even if some platforms fail to build, so the Windows and Linux files are still available.

**Technical**:
- `GITHUB_REPO` in `rust/src/updater.rs`, the update check in `easy-mcp.js`, `REPO` in `install.sh`, the install links in `README.md` / `LLM-GUIDE.md` and the `nat.s110` text now point to `BaJell3/rebound-mcp`.
- `.github/workflows/release.yml`: the publish job runs with `if: always() && needs.build.result != 'skipped'`.

## [3.12.0] - 2026-12-05

### Added

**Plain words**:
- New **MODULAR Neon** theme (7th theme, pick it in the top bar): dark cyan / magenta HUD look with a discreet grid, two soft glows, spaced small-caps headings, a cyan-to-magenta rule on cards, and server states (on / starting / stopping / cleaning / error / off) told apart by color at a glance.

**Technical**:
- Added the `[data-theme="modular-neon"]` block (variables, `.deco` glows, `.barre`/`.carte` `::before` rule, per-`data-etat` colors, tabs, primary button, Studio and terminal overrides) to `interface/themes.css` and its entry to `reglages/themes.json`; both are embedded in the Rust binary through `include_bytes!` in `rust/src/ui.rs`.
- Updated the theme count in `interface/textes.json` (FR/EN) and bumped the version to 3.12.0 in `package.json`, `rust/Cargo.toml`, `rust/Cargo.lock`, `llms.txt` and `LLM-GUIDE.md`.

## [3.11.0] - 2026-12-05

### Added

**Plain words**:
- Added universal 1-click **Computer Use & Browser** presets (`cua-driver`, `playwright`, `playwright-chrome`, `chrome-devtools`, and `windows-mcp` on Windows) in **Settings -> External MCP servers**, always added in `ask` mode with automatic binary readiness checks and an interactive desktop / OCR status badge.
- Added automatic screenshot capture saving (`~/.easy-mcp/captures/`, capped at the 40 newest) and local OS OCR (`rules.ocrExternalImages`, Windows WinRT OCR or `tesseract`) that extracts readable text with clickable `[x,y]` coordinates for web AIs that strip raw MCP `image` blocks, plus an optional `rules.passExternalImages` toggle for vision-capable MCP clients.
- Expanded external MCP discovery to scan Gemini config files (`~/.gemini/config/mcp_config.json`, `~/.config/gemini/mcp_config.json`) and Hermes YAML configs (`$HERMES_HOME` / `~/.hermes` and profiles), and added non-interactive desktop session warnings (Windows Session 0 / headless Linux).
- Streamlined the test suite (faster active polling, dynamic test ports, isolated test homes, removal of brittle internal-name checks, and fault-injection verification) while adding end-to-end Rust coverage for `batch`/`batch_read`, `ext_call` + `preToolHook`, capture rotation, and OCR TSV parsing.

**Technical**:
- Extended `rust/src/mcp_hub.rs` with `computer_use_presets`, `computer_use_preset_config`, `computer_use_presets_ui`, `parse_yaml_mcp_servers`, Gemini/Hermes config scanning, pure-Rust base64/image dimension parsing, bounded `~/.easy-mcp/captures/` persistence, and local OS OCR (`run_local_ocr` / `local_ocr_engine_name` / `call_tool_with_options`).
- Wired `execute_tool_rich` and optional image forwarding in `rust/src/tools.rs` and `rust/src/mcp.rs`, added `has_interactive_desktop` / `windows_session_id` in `rust/src/platform.rs`, and resolved relative `rules.instructionsFile` paths against the active `project_root` in `rust/src/mcp.rs`.
- Added the `installer-preset-mcp` action, `computerUsePresets`/`computerUseEnv` payloads, and `ocrExternalImages`/`passExternalImages` settings across `rust/src/ui.rs`, `reglages/donnees.ps1`, `interface/index.html`, `interface/app.js`, and `interface/textes.json` (1,128 balanced FR/EN keys).

### Fixed

**Plain words**:
- Relative `rules.instructionsFile` paths now resolve from the opened project folder instead of the server's working directory.

**Technical**:
- Updated `server_instructions` in `rust/src/mcp.rs` to check `project_root.join(p)` for relative `rules.instructionsFile` paths before falling back to the process working directory.

## [3.10.0] - 2026-12-04

### Added

**Plain words**:
- Full end-to-end per-project settings: every project can override security toggles, rules, external MCP servers, LSP servers, host tasks, tunnel mode, call budget, worktree isolation, and Linux sandbox parameters while inheriting global defaults for everything else.
- Added a dedicated **LSP servers (`code_intel`)** section in Settings (global & per-project) with PATH auto-detection, one-click customization, live test, and toggle/revert controls.
- Added persistent semantic code intelligence (`code_intel` LSP tool: diagnostics, definitions, references, hover, symbols) with automatic `didChange` updates and `PATH` auto-detection.
- Added per-session Git worktree isolation (`--worktree-isolation` / `worktreeParSeance` / `/api/worktrees`) so parallel AI sessions edit the same repo without stepping on each other.
- Added a lightweight **WSL2 + bubblewrap (`wsl-bwrap`)** Linux sandbox engine that runs without Docker Desktop (`sandbox check-wsl` / `setup-wsl`, `--sandbox-wsl`).
- Added optional local network (`allowPrivateNetwork`), secret file (`allowSecretFiles`), host Git (`allowUnsafeHostGit`), persistent `skipJail` unlocks, and an **Unrestricted** preset.

**Technical**:
- Extended `rust/src/config.rs`, `rust/src/server.rs`, `rust/src/tunnel.rs`, `rust/src/sandbox.rs`, `rust/src/tools.rs`, `rust/src/mcp.rs`, `rust/src/ui.rs`, `interface/`, and `server.js` so `POST /api/settings`, `POST /api/set-tunnel`, `POST /api/access-requests/decide` (`approved_always`), `POST /api/set-project`, Funnel `portFunnel`, sandbox overrides (`projects.<path>.sandbox`), live `budgetAppelMs`/`worktreeIsolation` sync, non-permanent `/api/mcp` override badges, and Node `server.js` parity all resolve and persist per-project cleanly.
- Added `rust/src/lsp.rs` (`LspHub`, `code_intel`, UI CRUD/test actions `importer-lsp`/`enregistrer-lsp`/`basculer-lsp`/`supprimer-lsp`/`tester-lsp`), `rust/src/worktree.rs` (`WorktreeManager`), and `wsl-bwrap` execution/probes across `rust/src/jobs.rs`, `rust/src/sandbox.rs`, and `bac-a-sable/` (`installer-wsl.ps1`, `boite.ps1`, `allumer.ps1`, `eteindre.ps1`).
- Added version-parity verification across `package.json`, `rust/Cargo.toml`, and `publish.json` in `test-couches.js`, plus expanded unit and E2E coverage in `rust/src/`, `test-rust.js`, and `test-durci.js`.

## [3.9.1] - 2026-12-03

### Added

**Plain words**:
- Added a complete English AI agent delegation guide (`LLM-GUIDE.md`), a compact `llms.txt` index, and ready-to-paste delegation prompts in `README.md`.

**Technical**:
- Added `LLM-GUIDE.md` and `llms.txt` covering installation modes, `~/.easy-mcp/config.json` schema (`rules`, `tasks`, `postToolHook`, `mcpServers`, `projects`), connected-LLM operating rules (`batch_read`, `apply_patch`, `idempotency_key`, `plan_manage`, `ext_search`/`ext_call`), and troubleshooting; registered both in `publish.json` and linked from `README.md`.

### Fixed

**Plain words**:
- Permanent folders no longer flash a false "tunnel down" badge right after starting, and slow/offline networks no longer delay Funnel startup.
- Checking Tailscale Funnel status on Windows no longer flashes a hidden console window.

**Technical**:
- Decoupled the 24h update check into its own Tokio task in `rust/src/ui.rs`, added a 10 s startup tunnel grace window (`perm_started_at`, `is_in_tunnel_grace`, `schedule_funnel_refresh`) with unit test coverage, and added `CREATE_NO_WINDOW` (`0x0800_0000`) + error logging to `refresh_funnel_routes`.

## [3.9.0] - 2026-12-02

### Added

**Plain words**:
- Multi-Project Studio grid (`Solo` / `Multi`, `Ctrl+M`) with adaptive layouts (`Auto`, `Columns`, `Rows`), live per-project tiles, contextual tool cursor shapes, global/zone progress indicators, and server-persisted Studio/tab/filter preferences.
- Agent Harness v1: idempotent write/execution retries (`idempotency_key`), server-side call recovery (`get_recent_calls`), `postToolHook` feedback in Settings, atomic multi-file `apply_patch`, persistent session planning (`plan_manage`), interactive job stdin (`interact_job`), typed shell-free project tasks (`run_task` v2), live MCP Resources, and progressive external MCP server proxying (`ext_search`, `ext_call`).

**Technical**:
- Added `rust/src/harness.rs` (idempotency cache, `get_recent_calls`, `postToolHook`, unified multi-file `apply_patch` with single undo entry, `plan_manage`, and MCP Resources `resources/list` + `resources/read`) and `rust/src/mcp_hub.rs` (stdio/HTTP external `mcpServers` gateway behind `ext_search` and `ext_call` with `auto`/`ask`/`deny` policy enforcement).
- Extended `rust/src/jobs.rs`, `rust/src/tools.rs`, `rust/src/config.rs`, and `rust/src/mcp.rs` with `interact_job` stdin/EOF streaming, typed parameter validation (`string`, `enum`, `path`, `bool`, `number`) on `run_task`, and `rules.postToolHook` configuration (`interface/textes.json`).
- Added multi-project Studio grid (`basculerVueMulti`, `appliquerGeometrieMulti`, `sonderMultiMaintenant`), contextual cursor shapes (`modeCurseurPourOutil`), frame-rate independent typing speed, progress indicators, and server-side `/api/prefs` batch persistence (`sauverPrefs`, `ALLOWED_UI_PREFS`) in `interface/` and `rust/src/ui.rs`, plus Rust-side `/api/scene-file` line windowing in `rust/src/scene.rs` (verified by `test-rust.js` 59/59, `cargo test` 29/29, and `test-scene.js`).

### Removed

**Plain words**:
- Removed legacy Slint UI templates after standardizing on the native WebView2 desktop window.

**Technical**:
- Deleted unused `rust/ui/*.slint` files following decision D-0003 (`rust/src/native_ui.rs`).

## [3.8.0] - 2026-12-01

### Added

**Plain words**:
- Native Windows desktop window (`rebound-mcp`) with system tray support that unloads the browser view to 0 MB RAM while minimized, plus one-click GitHub Releases auto-updates.
- Rules & Skills engine (`blockedPaths`, `readOnlyFiles`, `warnOnRead`, `blockedCommands`, `blockUnsafeGit`, `preToolHook`, and auto-discovered `/skill` commands) configurable directly in Settings.
- Host project tasks (`list_tasks`, `run_task`) and interactive access requests (`request_access`, `check_access_request`) with an inline Approve/Deny banner in the window.
- Unlimited permanent project folders with automatic path-based Tailscale Funnel routing and background route repair.
- Overhauled live Studio animations: color-coded multi-agent cursors with kinetic tilt, comet trails, Bezier jump arcs, double click ripples, active typing spotlight, and GPU-composited halo.

**Technical**:
- Added `rust/src/native_ui.rs` (`tao` + `wry` WebView2 with persistent geometry and tray unload), `rust/src/updater.rs` (SHA-256 verified release self-updater), `rust/src/skills.rs` (skill discovery and MCP prompts), and `AccessStore` / host tasks in `rust/src/tools.rs`, `rust/src/server.rs`, and `server.js`.
- Ported Studio line diffing, windowing, syntax highlighting (with a 2000-char guard for minified lines), and preview entry detection to Rust (`rust/src/scene.rs`, `/api/scene?pre=1`, `/api/scene-file`) with bounded text memory budgets and debounced async `scene.json` saves.
- Replaced Windows PowerShell/CLI subprocesses in `rust/src/platform.rs` with native Win32/COM APIs (`IFileOpenDialog`, Unicode `SetClipboardData`, `GetExtendedTcpTable`, and pure-Rust `PATH` lookup).
- Added 900 ms instance caching in `rust/src/ui.rs`, `trustMode` tool annotation support, and `batch_read` priority to eliminate repeated client confirmation prompts.

### Fixed

**Plain words**:
- Fixed WebView2 "Out of Memory" crashes and UI freezes during long sessions or large file diffs.
- Fixed Studio animations stalling or lagging when editing files, switching tabs, or receiving bursts of tool calls.
- Fixed sandbox shutdown accidentally cutting unrelated Tailscale Funnel routes on the same machine.

**Technical**:
- Raised WebView2 V8 `--max-old-space-size` from 32 MB to 256 MB, removed `--enable-low-end-device-mode` / `--num-raster-threads=1` / `--disable-accelerated-2d-canvas`, and switched active window memory target to `NORMAL` (`rust/src/native_ui.rs`).
- Replaced per-frame `@property --angle` / `filter: blur(14px)` CPU repaints with GPU-composited `.studio-halo` rotation and radial ambient glow, removed `content-visibility: auto` layout-measurement breaks on editor lines, eliminated synchronous `offsetWidth` reflows, delegated `#arbre` and `#reperes` click handlers, and bounded JS caches (`fichiersTouches`, `historiqueScene`, `vus`, `appelsOuverts`) with single-pass `hydraterScene()`.
- Scoped `stop_sandbox` Funnel teardown via `stop_funnel_for_local_port` (`rust/src/tunnel.rs`, `rust/src/sandbox.rs`).

## [3.7.1] - 2026-11-28

### Fixed

**Plain words**:
- The desktop shortcut no longer leaves a black console window open: the window is the only thing you see, and closing it stops everything within a minute.
- `easy-mcp sandbox start` returns as soon as the sandbox is up, even when its output is piped or captured.
- The isolation proof now checks the IPv4 address of every Tailscale device, even when Tailscale lists its IPv6 address first.
- Running the test suite no longer closes or drives the window you have open.

**Technical**:
- `platform.rs`: `hide_own_console()` (hides the console only when this process owns it alone; children share the hidden console), `stop_std_handle_inheritance()` for `sandbox start`, `visible_window_starts_with()`; `ui.rs` stops 45 s after no visible window titled like the page's `<title>` (port of `interface/serveur.ps1`); supervisor hides its startup console.
- `sandbox.rs` and `bac-a-sable/boite.ps1` probe all IPv4 `TailscaleIPs`; `interface/test-serveur.ps1` and `test-rust.js` run the UI with an isolated `LOCALAPPDATA`.

## [3.7.0] - 2026-11-28

### Added

**Plain words**:
- Added a standalone cross-platform Rust binary (`easy-mcp`) that bundles the MCP server, Studio web UI, local preview server, idle supervisor, and Docker sandbox controller into a single executable.
- Added full parallel multi-session and multi-folder support so multiple AI agents can edit files concurrently without losing updates or mixing live Studio feeds.
- Added broad web-agent compatibility (Streamable HTTP `2025-11-25`, `HEAD` probe, `POST` SSE streaming, `x-api-key`, and legacy SSE) with one-click copy buttons in the Session tab.
- Replaced the 3 fixed external read-only folder slots with an unlimited dynamic list (`@alias` + folder picker + add/remove) in Settings, with automatic hot-reload (no server restart required).

**Technical**:
- Implemented `rust/src/` (`main.rs`, `server.rs`, `mcp.rs`, `tools.rs`, `security.rs`, `history.rs`, `jobs.rs`, `preview.rs`, `scene.rs`, `tunnel.rs`, `sandbox.rs`, `supervisor.rs`, `ui.rs`, `config.rs`, `platform.rs`) with embedded frontend assets and cross-platform startup entries (Windows/macOS/Linux).
- Added dynamic `dossiers-map` field (`easy:lecture`) across `reglages/donnees.ps1`, `rust/src/ui.rs`, `interface/app.js`, `interface/app.css`, and `interface/textes.json`, mtime-cached hot-reload in both `server.js` (`getLecture()`) and `rust/src/config.rs` (`current_read_only_folders()`), plus `.bak` backup writes in `rust/src/ui.rs`.
- Added `test-rust.js` (29 end-to-end assertions including 4-agent parallel edit stress test, dynamic external folder validation, and live hot-reload), `test-compat-agents.js` (13 assertions), and `test-multisession.js` (9 assertions).

### Fixed

**Plain words**:
- Fixed IPv6 loopback host checks, nested `.gitattributes`/`.gitmodules` write blocking, symlinked `index.html` checks in preview, and Windows verbatim path prefixes (`\\?\`) when mounting folders into Docker.
- Fixed environment variable expansion when an unknown `%VAR%` precedes a valid one.
- Fixed the Rust sandbox start on Windows: the network guard no longer dies at launch (CRLF line endings in its script), and the native binary now runs every step the PowerShell scripts ran (Drive sync, project tools, Docker start, restricted container rights, isolation proof, full stop with verification).
- Fixed every file read and write being refused on Windows in the Rust server, leftover `admin-*.json` files never being cleaned up, and folders shown with a `\\?\` prefix.

**Technical**:
- `.gitattributes` forces LF on `*.sh`; the guard `Dockerfile` strips CR as a second barrier; `sandbox.rs` rebuilds the guard image on every start, waits for `/tmp/pret` and reports the guard logs on failure.
- New `rust/src/project_tools.rs` (port of `outils-projet.ps1`); `sandbox.rs` ports `boite.ps1`/`allumer.ps1`/`eteindre.ps1` (capabilities, `--init`, `no-new-privileges`, limits, env, isolation probes, rclone bisync, Docker Desktop/WSL shutdown, verification); `tailscale_bin()` and `listening_pid()` helpers.
- `security.rs` runs the stream/short-name check on the path without the verbatim prefix (as `server.js` does); `AdminRecord` fields written by `server.js` now default; `easy_mcp_home()` honors `USERPROFILE` on Windows like Node (isolated test homes); `test-rust.js` defaults to the repo-local binary and passes on Windows.
- Hardened `rust/src/security.rs`, `rust/src/preview.rs`, `rust/src/sandbox.rs`, and `rust/src/config.rs`.
- Eliminated Windows cross-compilation warnings in `rust/src/supervisor.rs` (`x86_64-pc-windows-gnu` release build verified cleanly).
