#!/usr/bin/env node
/*
 * rebound-mcp — launcher (hardened fork of mrkaylabs/easy-mcp)
 *
 * Starts the MCP server, opens a Cloudflare quick tunnel, and opens the
 * web dashboard in your browser. No terminal UI — everything happens on
 * the web page.
 *
 * Usage:
 *   node easy-mcp.js [project-folder] [--port 9494] [--funnel] [--no-tunnel] [--no-open]
 *                    [--read-only] [--enable-shell] [--token <token>]
 *                    [--dangerously-skip-jail]  (no folder jail: whole machine)
 */
'use strict';

const { spawn, spawnSync, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

let VERSION = '0.0.0';
try { VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION; } catch {}

// npx caches the downloaded tarball, so an installed copy never updates
// itself. Check GitHub for a newer release (or a newer build of the same
// version) and tell the user how to refresh. Silent on any failure.
function checkForUpdate() {
  const configFile = path.join(os.homedir(), '.easy-mcp', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const req = https.get('https://api.github.com/repos/aznan-triks/rebound-mcp/releases/latest', { headers: { 'User-Agent': 'rebound-mcp' }, timeout: 4000 }, (res) => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        const latest = String(rel.tag_name || '').replace(/^v/, '');
        const relId = rel.id;
        const seenId = cfg.lastSeenReleaseId;
        if (latest && (latest !== VERSION || (seenId && relId && relId !== seenId))) {
          console.log(`\nUpdate available: v${latest} (you have v${VERSION}).`);
          console.log('To update, delete the npx cache folder, then run the same command again:');
          console.log(process.platform === 'win32' ? '  %LocalAppData%\\npm-cache\\_npx' : '  ~/.npm/_npx');
        }
        if (relId && relId !== seenId) {
          cfg.lastSeenReleaseId = relId;
          try { fs.mkdirSync(path.dirname(configFile), { recursive: true }); fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2)); } catch {}
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
let PORT = Number(argValue('--port', '9494'));
function loadToken() {
  const fromArg = argValue('--token', process.env.EASY_MCP_TOKEN || '');
  if (fromArg) return fromArg;
  const tokenFile = path.join(os.homedir(), '.easy-mcp', 'token');
  if (!args.includes('--rotate-token')) {
    try {
      const saved = fs.readFileSync(tokenFile, 'utf8').trim();
      if (/^[0-9a-f]{32,}$/.test(saved)) return saved;
    } catch {}
  }
  const fresh = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, fresh + '\n', { mode: 0o600 });
  } catch {}
  return fresh;
}
const TOKEN = loadToken();
const NO_TUNNEL = args.includes('--no-tunnel');
const TUNNEL_MODE = NO_TUNNEL ? 'none' : args.includes('--funnel') ? 'funnel' : args.includes('--cloudflare') ? 'cloudflare' : '';
const NO_OPEN = args.includes('--no-open');
const projectArg = args.find(a => !a.startsWith('--') && a !== argValue('--port', '') && a !== argValue('--token', ''));
const SKIP_JAIL = args.includes('--dangerously-skip-jail');
// Refuse empty or missing folder: defaulting to cwd previously exposed an entire vault (2026-11-27).
if (!SKIP_JAIL && !(projectArg && projectArg.trim())) { console.error('rebound-mcp: specify the folder to share (drop it onto the shortcut or choose it in the window).'); process.exit(2); }
const projectDir = path.resolve(projectArg || path.parse(process.cwd()).root);

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, cmdArgs, () => {});
}

function findFreePort(start) {
  return new Promise((resolve) => {
    const tryPort = (port, left) => {
      const srv = require('net').createServer();
      srv.once('error', () => { if (left > 0) tryPort(port + 1, left - 1); else resolve(start); });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(start, 20);
  });
}

function killOldInstances() {
  // durci (win32): one instance PER PROJECT, not one in total. Relaunching a
  // folder replaces its own old server; other folders keep running and
  // findFreePort() gives the new one the next port. Orphan tunnels (parent
  // server gone) are cleaned up. shortcut: non-Windows keeps upstream's kill-all.
  try {
    if (process.platform === 'win32') {
      // Node quotes an argument only when it has spaces: match both forms.
      const proj = projectDir.toLowerCase().replace(/'/g, "''");
      // Match this install's own server.js path, not the folder name "easy-mcp"
      // (a copy unpacked elsewhere never replaced its old instances; seen 2026-11-24).
      const srvPath = path.join(__dirname, 'server.js').toLowerCase().replace(/'/g, "''");
      const ps = [
        `$p = '${proj}'`,
        `$s = '${srvPath}'`,
        `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($s) -and ($c = $_.CommandLine.ToLower() + ' ') -and ($c.Contains('"' + $p + '"') -or $c.Contains(' ' + $p + ' ')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        `Start-Sleep -Milliseconds 300; $alive = (Get-Process).Id`,
        `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'cloudflared.exe' -and $_.CommandLine -like '*.easy-mcp*' -and ($alive -notcontains $_.ParentProcessId) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ].join('; ');
      spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
    } else {
      // durci (POSIX): one instance PER PROJECT, matching Windows behavior.
      const srvPath = path.join(__dirname, 'server.js');
      const psOut = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout || '';
      for (const line of psOut.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+([\s\S]+)$/);
        if (!m) continue;
        const pid = Number(m[1]), cmd = m[2];
        if (pid === process.pid) continue;
        if (cmd.includes(srvPath) && (cmd.endsWith(' ' + projectDir) || cmd.includes(' ' + projectDir + ' '))) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
      const ppOut = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).stdout || '';
      for (const line of ppOut.split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]+)$/);
        if (!m) continue;
        const pid = Number(m[1]), ppid = Number(m[2]), cmd = m[3];
        if (ppid === 1 && /cloudflared.*\.easy-mcp/.test(cmd)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
    }
  } catch {}
}

async function main() {
  killOldInstances();
  await new Promise(r => setTimeout(r, 400));
  PORT = await findFreePort(PORT);
  if (!fs.existsSync(projectDir)) {
    console.error(`Project folder does not exist: ${projectDir}`);
    process.exit(1);
  }

  // durci: project path on the command line so killOldInstances() can find it.
  const serverArgs = [path.join(__dirname, 'server.js'), projectDir];
  if (args.includes('--read-only')) serverArgs.push('--read-only');
  if (args.includes('--enable-shell')) serverArgs.push('--enable-shell');
  if (args.includes('--disable-shell')) serverArgs.push('--disable-shell');
  if (SKIP_JAIL) serverArgs.push('--dangerously-skip-jail');
  const server = spawn(process.execPath, serverArgs, {
    env: { ...process.env, EASY_MCP_PORT: String(PORT), EASY_MCP_TOKEN: TOKEN, EASY_MCP_PROJECT: projectDir, ...(TUNNEL_MODE ? { EASY_MCP_TUNNEL: TUNNEL_MODE } : {}) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.on('data', d => process.stdout.write(d));
  server.stderr.on('data', d => process.stderr.write(d));

  const localDashboard = `http://127.0.0.1:${PORT}/?token=${TOKEN}`;
  console.log(`rebound-mcp v${VERSION}`);
  console.log(`Project:   ${projectDir}`);
  checkForUpdate();
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can read, write and run commands anywhere on this machine.');
  console.log(`Dashboard: ${localDashboard}`);

  if (!NO_OPEN) setTimeout(() => openBrowser(localDashboard), 800);
  console.log('Press Ctrl+C to stop.');

  const stop = () => {
    try { server.kill(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('exit', (code) => process.exit(code ?? 0));
}

main().catch(err => { console.error(err.message); process.exit(1); });
