#!/usr/bin/env sh
# Cross-platform installer for rebound-mcp on Linux (x64/arm64) and macOS (arm64/x64).
# Downloads the matching prebuilt binary from GitHub Releases, verifies SHA-256,
# installs to ~/.local/bin/rebound-mcp (override with INSTALL_DIR), and creates
# a Linux desktop launcher when a GUI session is present.
set -eu

REPO="${REBOUND_MCP_REPO:-aznan-triks/rebound-mcp}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${VERSION:-latest}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' is not installed." >&2
    exit 1
  fi
}

need_cmd curl
need_cmd tar

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "$OS_RAW" in
  Linux)  OS="linux" ;;
  Darwin) OS="macos" ;;
  *)
    echo "Error: unsupported OS '$OS_RAW'. On Windows, download rebound-mcp-windows-x64.exe or run INSTALLER.cmd." >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64)  ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "Error: unsupported architecture '$ARCH_RAW'." >&2
    exit 1
    ;;
esac

ASSET="rebound-mcp-${OS}-${ARCH}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t rebound-mcp)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

echo "Downloading ${ASSET} from ${REPO} (${VERSION})..."
if ! curl -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"; then
  echo "Error: failed to download ${BASE_URL}/${ASSET}." >&2
  echo "You can also build from source: cd rust && cargo build --release" >&2
  exit 1
fi

echo "Verifying SHA-256 checksum..."
if curl -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"; then
  EXPECTED="$(awk -v f="$ASSET" '$2 == f || $2 == "*" f { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")"
  if [ -z "$EXPECTED" ]; then
    echo "Error: checksum entry for ${ASSET} not found in SHA256SUMS.txt." >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')"
  else
    echo "Error: neither sha256sum nor shasum found to verify download integrity." >&2
    exit 1
  fi
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "Error: SHA-256 mismatch for ${ASSET}!" >&2
    echo "  expected: ${EXPECTED}" >&2
    echo "  actual:   ${ACTUAL}" >&2
    exit 1
  fi
  echo "SHA-256 verified (${ACTUAL})."
else
  echo "Warning: SHA256SUMS.txt unavailable; skipping checksum verification." >&2
fi

mkdir -p "$INSTALL_DIR"
tar -xzf "${TMP_DIR}/${ASSET}" -C "$TMP_DIR"
BIN_SRC=""
for cand in "${TMP_DIR}/rebound-mcp" "${TMP_DIR}/easy-mcp"; do
  if [ -f "$cand" ]; then
    BIN_SRC="$cand"
    break
  fi
done
if [ -z "$BIN_SRC" ]; then
  echo "Error: executable not found inside ${ASSET}." >&2
  exit 1
fi

install -m 755 "$BIN_SRC" "${INSTALL_DIR}/rebound-mcp"

if [ "$OS" = "macos" ] && command -v xattr >/dev/null 2>&1; then
  xattr -d com.apple.quarantine "${INSTALL_DIR}/rebound-mcp" 2>/dev/null || true
fi

if [ "$OS" = "linux" ]; then
  APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$APP_DIR"
  cat > "${APP_DIR}/rebound-mcp.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=rebound-mcp
Comment=Connect local project folders to web AI clients via MCP
Exec="${INSTALL_DIR}/rebound-mcp"
Terminal=false
Categories=Development;Utility;
EOF
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "Tip (Linux lightweight sandbox): install bubblewrap for zero-Docker isolation (e.g. sudo apt install bubblewrap)."
  fi
fi

echo ""
echo "Installed rebound-mcp to ${INSTALL_DIR}/rebound-mcp"
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    ;;
esac
echo "Run 'rebound-mcp' to launch the Studio UI, or 'rebound-mcp serve /path/to/project' for headless MCP."
