# Changelog

All notable changes to this project are documented in this file.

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
