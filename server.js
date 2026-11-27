#!/usr/bin/env node
/*
 * Easy MCP — server
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a plain web dashboard for the human running it.
 *
 * Routes (all token-gated except none):
 *   POST /mcp            JSON-RPC 2.0 (initialize, tools/list, tools/call, ping)
 *   GET  /sse            MCP SSE transport (endpoint event -> /messages)
 *   POST /messages       MCP SSE transport messages
 *   POST /call           { name, arguments } convenience tool call
 *   GET  /               dashboard page
 *   GET  /api/dashboard  dashboard JSON
 *   POST /api/set-project { path }
 *   POST /api/set-public-url { url }   (called by the launcher)
 *   POST /api/stop-job   { id }
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, or ?token=.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFile } = require('child_process');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}
const PORT = Number(process.env.EASY_MCP_PORT || argValue('--port', '9494'));
let TOKEN = process.env.EASY_MCP_TOKEN || argValue('--token', '');
// Fail closed: never run unauthenticated. If no token was passed in (direct
// `node server.js` run), load or create the persistent one the launcher uses.
if (!TOKEN) {
  const tokenFile = path.join(os.homedir(), '.easy-mcp', 'token');
  try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {}
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(24).toString('hex');
    try {
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
    } catch {}
  }
}
// Per-process secret for the local dashboard control plane (/api/*). Embedded
// in the dashboard HTML, which is only served to loopback requests.
const ADMIN_SECRET = crypto.randomBytes(32).toString('hex');
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}
// Shell is OFF by default. Modern web models reason and search on their own
// cloud VMs; Easy MCP only syncs files. Shell is an opt-in for local test
// runs: --enable-shell at startup, or the dashboard toggle at runtime.
// (--disable-shell is still accepted for compatibility; it is the default.)
let DISABLE_SHELL = !args.includes('--enable-shell') && process.env.EASY_MCP_ENABLE_SHELL !== '1';
let READ_ONLY = args.includes('--read-only') || process.env.EASY_MCP_READ_ONLY === '1';
let SKIP_JAIL = args.includes('--dangerously-skip-jail') || process.env.EASY_MCP_SKIP_JAIL === '1';
let projectRoot = path.resolve(process.env.EASY_MCP_PROJECT || args.find(a => !a.startsWith('--')) || process.cwd());
let publicUrl = (process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');
// durci: OAuth off by default — upstream /oauth/authorize hands a code to any
// registered client without checking TOKEN, so anyone with the URL got access.
// The token-in-path link (/mcp/<token>) needs no OAuth. EASY_MCP_OAUTH=1 restores it.
const OAUTH_ENABLED = args.includes('--allow-oauth') || process.env.EASY_MCP_OAUTH === '1';
// Sandbox mode (bac à sable): every command runs inside this Docker container
// (`docker exec`), never on the host. The project folder is mounted there at
// SANDBOX_DIR. Env only: a positional value would be taken for the project.
const SANDBOX = (process.env.EASY_MCP_SANDBOX || '').trim();
if (SANDBOX && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(SANDBOX)) { console.error('Invalid EASY_MCP_SANDBOX container name'); process.exit(1); }
const SANDBOX_DIR = process.env.EASY_MCP_SANDBOX_DIR || '/travail';
const DOCKER = process.env.EASY_MCP_DOCKER
  || (process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe')
    ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : 'docker');

// ---------------------------------------------------------------------------
// Tunnel manager — Cloudflare quick tunnel (default) or Tailscale Funnel
// (persistent link). Mode persists in ~/.easy-mcp/config.json.
// ---------------------------------------------------------------------------
const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
const configFile = path.join(easyMcpHome, 'config.json');
function loadConfig() { try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; } }
function saveConfig(patch) {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ ...loadConfig(), ...patch }, null, 2) + '\n');
  } catch (e) { console.error(`Réglage non enregistré (${configFile}) : ${e.message}`); }
}
// Interrupteurs du tableau de bord retenus d'un lancement à l'autre ; option ou variable de lancement passe devant.
{ const c = loadConfig();
  if (!args.includes('--enable-shell') && !process.env.EASY_MCP_ENABLE_SHELL && typeof c.disableShell === 'boolean') DISABLE_SHELL = c.disableShell;
  if (!args.includes('--read-only') && !process.env.EASY_MCP_READ_ONLY && typeof c.readOnly === 'boolean') READ_ONLY = c.readOnly; }
if (SANDBOX) DISABLE_SHELL = false; // commands are confined to the container
// Gemini web abandonne un appel resté sans réponse 20 s (DEADLINE_EXCEEDED, séance du 2026-11-27) : chaque réponse part avant ce délai
// (batch s'arrête et dit ce qui n'a pas été fait, execute_command passe en tâche de fond, les recherches s'arrêtent). Clé budgetAppelMs.
const BUDGET_MS = Number(process.env.EASY_MCP_BUDGET_MS || loadConfig().budgetAppelMs) || 15000;
// Consigne envoyée à la connexion (champ MCP « instructions ») : le client web n'a ni hook ni accès hors du dossier,
// il ne connaît donc les outils de l'auteur que par elle. Registre relu à chaque connexion.
const REGISTRE = process.env.EASY_MCP_REGISTRE || loadConfig().registre || '';
function serverInstructions() {
  const lines = ["Avant toute tâche, lis AGENTS.md à la racine du dossier partagé s'il existe, puis les fichiers qu'il indique.",
    "Ton nombre d'appels d'outils par réponse est limité : regroupe-les avec batch (jusqu'à 50 appels en un, lectures en parallèle), read_files pour plusieurs fichiers, et search_files / find_files plutôt que d'ouvrir les fichiers un par un.",
    "Lectures groupées : batch_read (lectures seules, en parallèle, sans demande de confirmation) ; écritures regroupées dans un seul batch (l'utilisateur confirme chaque écriture : une confirmation pour tout le lot).",
    `Chaque réponse part en moins de ${Math.round(BUDGET_MS / 1000)} s : un lot trop long s'arrête et liste les appels NON faits (renvoie-les) ; une commande plus longue continue en tâche de fond (job_status).`,
    "Si un appel a échoué par délai dépassé de ton côté, il a pu s'exécuter quand même : vérifie avec list_changes (fichiers), git_status ou list_jobs avant de le renvoyer.",
    "Dépôt git dans un sous-dossier : paramètre repo des outils git (get_current_project liste les dépôts du dossier).",
    "Chaque écriture, déplacement ou suppression est gardé : list_changes les liste, undo_change revient en arrière (dis-le à l'utilisateur après une erreur).",
    "Les chemins hors de ce dossier te sont inaccessibles, sauf les dossiers prêtés en lecture seule, lus par @nom/chemin (list_directory sur « @ » les liste) : pour un outil ci-dessous, propose-le à l'utilisateur, qui le lance."];
  if (Object.keys(LECTURE).length) lines.push('Dossiers en lecture seule : ' + Object.keys(LECTURE).map(n => '@' + n).join(', ') + '.');
  // Copie Drive tenue par Gemini lui-même (son accès Google Drive) : relue à chaque connexion, vide = pas de consigne.
  const drive = (process.env.EASY_MCP_DRIVE ?? loadConfig().driveGemini ?? 'IA-Projets').trim();
  if (drive) lines.push(`Google Drive : tiens à jour, avec ton accès Drive, le dossier « ${drive}/${path.basename(projectRoot)} » à la racine du Drive de ce compte (crée-le s'il manque). À la fin de chaque tâche, recopies-y les notes d'état du projet (NEXT_SESSION.md, DECISIONS.md, notes modifiées) pour les retrouver quand ce PC est éteint. Si tu ne peux pas écrire sur Drive, dis-le à l'utilisateur.`);
  if (!REGISTRE) return lines.join('\n');
  try {
    const outils = JSON.parse(fs.readFileSync(REGISTRE, 'utf8')).outils || [];
    lines.push('', "Outils et carnets de l'auteur (s'en servir au moment dit, sans attendre qu'il le demande) :");
    for (const o of outils.filter(o => o.type === 'carnet' || o.mots || (o.projets || []).length))
      lines.push(`- ${o.nom} : ${o.sert_a}. Quand : ${o.quand}. Appel : ${o.appel}.`);
  } catch (err) {
    console.error(`Registre des outils illisible (${REGISTRE}) : ${err.message}`);
    lines.push('', `Registre des outils illisible (${err.message}) : le dire à l'utilisateur.`);
  }
  return lines.join('\n');
}
let tunnelMode = process.env.EASY_MCP_TUNNEL || loadConfig().tunnel || 'cloudflare';
if (!['cloudflare', 'funnel', 'none'].includes(tunnelMode)) tunnelMode = 'cloudflare';
let tunnelProc = null;
let tunnelError = '';

function cloudflaredPath() {
  return path.join(easyMcpHome, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
}
// durci: Windows — le binaire doit porter une signature Authenticode valide de Cloudflare, Inc., qu'il soit
// déjà là ou fraîchement téléchargé ; sinon il est refusé (et un téléchargement refusé est effacé).
function verifyCloudflared(bin) {
  if (process.platform !== 'win32') return;  // shortcut: hors Windows pas de vérification, ajouter une empreinte SHA256 publiée si besoin
  const lit = bin.replace(/'/g, "''");
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$s = Get-AuthenticodeSignature -LiteralPath '${lit}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = (r.stdout || '').trim();
  if (!/^Valid\|.*O="?Cloudflare, Inc\./.test(out)) throw new Error(`cloudflared refusé : signature non valide ou pas de Cloudflare (${out || r.error?.message || 'vérification impossible'}) — ${bin}`);
}
function ensureCloudflared() {
  const bin = cloudflaredPath();
  if (fs.existsSync(bin)) { try { verifyCloudflared(bin); } catch (e) { return Promise.reject(e); } return Promise.resolve(bin); }
  const base = 'https://github.com/cloudflare/cloudflared/releases/latest/download/';
  const name = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe'
    : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz')
    : (process.arch === 'arm64' ? 'cloudflared-linux-arm64' : 'cloudflared-linux-amd64');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  const tmp = bin + '.tmp';
  return new Promise((resolve, reject) => {
    const get = (url) => https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return get(res.headers.location);
      if (res.statusCode !== 200) return reject(new Error('cloudflared download failed: HTTP ' + res.statusCode));
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => {
        try {
          if (name.endsWith('.tgz')) {
            // macOS builds ship as a tarball containing the cloudflared binary.
            const dir = path.dirname(bin);
            const r = spawnSync('tar', ['-xzf', tmp, '-C', dir], { stdio: 'ignore' });
            if (r.status !== 0) return reject(new Error('cloudflared extract failed'));
            const extracted = path.join(dir, 'cloudflared');
            if (extracted !== bin && fs.existsSync(extracted)) fs.renameSync(extracted, bin);
            try { fs.unlinkSync(tmp); } catch {}
          } else {
            fs.renameSync(tmp, bin);
          }
          try { verifyCloudflared(bin); } catch (e) { fs.rmSync(bin, { force: true }); return reject(e); }
          if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
          resolve(bin);
        } catch (e) { reject(e); }
      });
      out.on('error', reject);
    }).on('error', reject);
    get(base + name);
  });
}

function stopTunnel() {
  if (tunnelProc) { try { tunnelProc.kill(); } catch {} tunnelProc = null; }
  // Note: Funnel is left ON in tailscaled when switching away — turning it off
  // requires the Tailscale owner's session, and it proxies the same port anyway.
  publicUrl = '';
}

async function startTunnel(mode) {
  tunnelError = '';
  if (mode === 'none') { tunnelMode = 'none'; return; }
  if (mode === 'funnel') {
    // durci: sortie gardée — Funnel pas activé sur le tailnet ou tailscale absent du PATH se disent au lieu d'un échec muet.
    const fr = spawnSync('tailscale', ['funnel', '--bg', String(PORT)], { encoding: 'utf8', timeout: 20000, windowsHide: true });
    const fout = ((fr.stdout || '') + (fr.stderr || '')).trim();
    const funnelProblem = fr.error?.code === 'ENOENT' ? 'tailscale introuvable dans le PATH de ce processus (relancer après installation de Tailscale)'
      : fr.error?.code === 'ETIMEDOUT' ? `tailscale funnel attend une action : ${fout || 'activer Funnel sur le tailnet'}`
      : fr.status !== 0 ? `tailscale funnel a échoué (code ${fr.status}) : ${fout}` : '';
    let dns = '';
    try {
      const st = spawnSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 15000 });
      dns = JSON.parse(st.stdout || '{}').Self?.DNSName?.replace(/\.$/, '') || '';
    } catch {}
    dns = dns || process.env.EASY_MCP_FUNNEL_HOST || '';
    if (!dns) {
      tunnelError = 'Tailscale not found or not signed in. Install: https://tailscale.com/download';
      tunnelMode = 'funnel';
      return;
    }
    tunnelMode = 'funnel';
    if (funnelProblem) { tunnelError = funnelProblem; console.error(funnelProblem); return; }
    publicUrl = 'https://' + dns;
    console.log(`MCP link:  ${publicUrl}/mcp/${TOKEN}`);
    return;
  }
  // cloudflare
  tunnelMode = 'cloudflare';
  const bin = await ensureCloudflared();
  tunnelProc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const onData = (d) => {
    const m = String(d).match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !publicUrl) {
      publicUrl = m[0];
      console.log(`MCP link:  ${publicUrl}/mcp/${TOKEN}`);
    }
  };
  tunnelProc.stdout.on('data', onData);
  tunnelProc.stderr.on('data', onData);
  tunnelProc.on('exit', () => { tunnelProc = null; if (!publicUrl) tunnelError = 'Cloudflare tunnel failed to start (no internet route?)'; });
}

async function setTunnel(mode) {
  if (!['cloudflare', 'funnel', 'none'].includes(mode)) throw new Error('Unknown tunnel mode: ' + mode);
  stopTunnel();
  saveConfig({ tunnel: mode });
  await startTunnel(mode);
}
const startedAt = Date.now();
const recentFile = path.join(require('os').homedir(), '.easy-mcp', 'recent-projects.json');
function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}
function saveRecents() {
  try {
    fs.mkdirSync(path.dirname(recentFile), { recursive: true });
    fs.writeFileSync(recentFile, JSON.stringify(recentProjects.slice(0, 10), null, 2));
  } catch {}
}
const recentProjects = [...new Set([projectRoot, ...loadRecents()])].slice(0, 10);

// ---------------------------------------------------------------------------
// Stats / activity
// ---------------------------------------------------------------------------

let totalCalls = 0;
let totalErrors = 0;
const recentCalls = []; // { ts, tool, ok, ms, cible }
const activeCalls = new Map(); let activeSeq = 0; // appels en cours (vue en direct)
// Fichier d'activité lu par le superviseur du bac à sable (extinction après inactivité) : réécrit à chaque appel
// et toutes les 60 s tant qu'une tâche tourne ; écriture atomique (temporaire puis renommage).
const activityFile = path.join(os.homedir(), '.easy-mcp', `activite-${PORT}.json`);
let lastCallAt = null;
function writeActivity() {
  const running = [...jobs.values()].filter(j => j.status === 'running').length;
  const data = JSON.stringify({ pid: process.pid, dernierAppel: lastCallAt, tachesEnCours: running, ecritLe: new Date().toISOString() });
  try {
    fs.mkdirSync(path.dirname(activityFile), { recursive: true });
    fs.writeFileSync(activityFile + '.tmp', data);
    fs.renameSync(activityFile + '.tmp', activityFile);
  } catch (err) { console.error(`Fichier d'activité non écrit (${activityFile}) : ${err.message}`); }
}
setInterval(() => { if ([...jobs.values()].some(j => j.status === 'running')) writeActivity(); }, 60000).unref();
// durci: la fenêtre « Easy MCP » (interface/serveur.ps1) pilote ce serveur à la place du tableau de bord : elle lit ici
// le secret d'administration, rangé à côté du jeton (même protection : le profil de l'utilisateur). Effacé à l'arrêt.
const adminFile = path.join(os.homedir(), '.easy-mcp', `admin-${PORT}.json`);
function writeAdminFile() {
  try { fs.writeFileSync(adminFile, JSON.stringify({ pid: process.pid, port: PORT, admin: ADMIN_SECRET }), { mode: 0o600 }); }
  catch (err) { console.error(`Fichier d'administration non écrit (${adminFile}) : ${err.message}`); }
}
process.on('exit', () => { try { fs.unlinkSync(adminFile); } catch {} });   // déjà absent : rien à faire
// Easy MCP fermé = bac à sable éteint : à la sortie (fenêtre noire fermée = SIGHUP, Ctrl+C…), lance l'extinction complète
// détachée. Un arrêt forcé (taskkill /F, celui d'eteindre.ps1) ne passe pas ici : l'icône ou la fenêtre « Easy MCP » nettoient alors.
process.on('exit', () => {
  if (!SANDBOX || process.platform !== 'win32' || process.env.EASY_MCP_SANS_EXTINCTION) return;
  const script = process.env.EASY_MCP_SCRIPT_EXTINCTION || path.join(__dirname, 'bac-a-sable', 'eteindre.ps1'); // variable : tests seulement
  if (!fs.existsSync(script)) return;
  // Un enfant détaché meurt quand même avec la console fermée (mesuré 2026-11-27) : Windows le crée par WMI, hors de la console.
  // Synchrone, sous 4 s : la fermeture de la console laisse ~5 s.
  try {
    const cmd = `"pwsh.exe" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${script}" -SansPause`.replace(/'/g, "''");
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$r = Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmd}' }; exit $r.ReturnValue`], { windowsHide: true, timeout: 4000 });
    if (r.status !== 0) console.error(`Extinction du bac à sable non lancée (code ${r.status}${r.error ? ', ' + r.error.message : ''}) : l'icône ou la fenêtre Easy MCP nettoieront.`);
  }
  catch (err) { console.error(`Extinction du bac à sable non lancée : ${err.message}`); }
});
for (const s of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) process.on(s, () => process.exit(0));

function recordCall(tool, ok, ms, cible = '') {
  lastCallAt = new Date().toISOString();
  writeActivity();
  totalCalls++;
  if (!ok) totalErrors++;
  recentCalls.unshift({ ts: new Date().toISOString(), tool, ok, ms, cible });
  if (recentCalls.length > 100) recentCalls.length = 100;
}

// ---------------------------------------------------------------------------
// Path jail
// ---------------------------------------------------------------------------

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return fs.realpathSync(cur); } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}
// Dossiers prêtés en lecture seule (compétences, fiches communes…) : config « lecture » { nom: chemin } ou EASY_MCP_LECTURE (JSON).
// Gemini y accède par « @nom/chemin » ; aucun outil d'écriture ne les accepte (resolveInProject refuse « @ »).
const LECTURE = (() => {
  let l = {};
  try { l = process.env.EASY_MCP_LECTURE ? JSON.parse(process.env.EASY_MCP_LECTURE) : (loadConfig().lecture || {}); }
  catch (e) { console.error(`Dossiers en lecture illisibles : ${e.message}`); }
  return Object.fromEntries(Object.entries(l).filter(([n, d]) => /^[\w.-]+$/.test(n) && typeof d === 'string' && fs.existsSync(d)).map(([n, d]) => [n, path.resolve(d)]));
})();
const SECRET_NAME = /^\.env|^\.netrc$|^\.npmrc$|^\.pypirc$|^id_(rsa|ed25519|ecdsa)|\.(pem|key|p12|pfx|kdbx)$|secret|credential|(^|[._-])tokens?(\.(json|txt)|$)|password|cookie/i;
function resolveRead(p) {
  const m = /^@([^/\\]*)(?:[/\\](.*))?$/.exec(String(p || ''));
  if (!m) return resolveInProject(p);
  if (!m[1]) throw new Error(`Dossiers en lecture : ${Object.keys(LECTURE).map(n => '@' + n).join(', ') || 'aucun'}`);
  const root = LECTURE[m[1]];
  if (!root) throw new Error(`Dossier en lecture inconnu : @${m[1]} (connus : ${Object.keys(LECTURE).map(n => '@' + n).join(', ') || 'aucun'})`);
  return jailIn(root, m[2] || '.', p);
}
function resolveInProject(p) {
  if (/^@/.test(String(p || ''))) throw new Error(`Read-only folder: ${p} (the @ folders can be read, never written)`);
  const abs = path.resolve(projectRoot, String(p || '.'));
  if (SKIP_JAIL) return abs;
  return jailIn(projectRoot, p);
}
function jailIn(rootDir, p, shown = p) {
  const abs = path.resolve(rootDir, String(p || '.'));
  p = shown;
  // durci: Windows alternate data streams (file::$DATA) and 8.3 short names (DIR~1).
  if (process.platform === 'win32' && (abs.slice(2).includes(':') || /[\\/][^\\/]*~\d/.test(abs))) {
    throw new Error(`Path not allowed (stream or short name): ${p}`);
  } // --dangerously-skip-jail: any path on the machine
  const lecture = rootDir !== projectRoot;
  const root = lecture ? rootDir : realpathOrAncestor(projectRoot);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  // Symlink escape: the real location must also stay inside the project.
  if (lecture) {
    // Fichiers de secrets jamais prêtés, même dans un dossier prêté.
    if (rel.split(path.sep).some(seg => SECRET_NAME.test(seg))) throw new Error(`Fichier de secrets jamais prêté : ${p}`);
    // Liens : seuls ceux posés à la racine du dossier prêté sont suivis (les compétences sont des liens vers ~/.agents/skills),
    // et rien plus loin ne peut ressortir de leur cible.
    const real = realpathOrAncestor(abs);
    const first = rel ? path.join(rootDir, rel.split(path.sep)[0]) : rootDir;
    const inside = base => { const r = path.relative(base, real); return !r.startsWith('..') && !path.isAbsolute(r); };
    if (!inside(realpathOrAncestor(rootDir)) && !inside(realpathOrAncestor(first))) throw new Error(`Path escapes project folder (lien vers l'extérieur) : ${p}`);
    return abs;
  }
  const real = realpathOrAncestor(abs);
  const realRel = path.relative(root, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  return abs;
}
// When the shell is disabled, writes into .git internals could smuggle command
// execution back in through git itself (config keys, hooks). Block those.
function assertNotGitInternal(abs) {
  if (!DISABLE_SHELL) return;
  // durci: case-insensitive (NTFS) and any .git segment — upstream compared
  // exact strings, so .GIT/CONFIG or .git/commondir slipped through.
  // Also check the lexical path: realpathOrAncestor() of a not-yet-existing
  // file returns its parent, so upstream let a new .gitmodules through.
  const norm = r => r.split(path.sep).join('/').toLowerCase();
  const rels = [norm(path.relative(realpathOrAncestor(projectRoot), realpathOrAncestor(abs))), norm(path.relative(projectRoot, abs))];
  if (rels.some(rel => { const segs = rel.split('/');
    return rel === '.gitmodules' || rel === '.gitattributes' || segs.includes('.git') || segs.some(s => /^git~\d/.test(s)); })) {
    throw new Error('Writing git internals is blocked while the shell is disabled');
  }
}
function relOf(abs) {
  for (const [n, d] of Object.entries(LECTURE)) { const r = path.relative(d, abs); if (!r.startsWith('..') && !path.isAbsolute(r) && path.relative(projectRoot, abs).startsWith('..')) return '@' + n + (r ? '/' + r.split(path.sep).join('/') : ''); }
  const r = path.relative(projectRoot, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) return abs.split(path.sep).join('/');
  return r === '' ? '.' : r.split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Filet de sécurité : chaque écriture, déplacement ou suppression garde l'état d'avant dans
// ~/.easy-mcp/historique/<projet>/ ; undo_change le remet. Une annulation est elle-même annulable.
// ---------------------------------------------------------------------------
const HIST_MAX = 1000; // shortcut: les plus anciennes copies s'effacent au-delà, passer à une limite en Mo si le disque souffre
function histDir() { return path.join(easyMcpHome, 'historique', sha256hex(path.resolve(projectRoot).toLowerCase()).slice(0, 16)); }
function histJournal() { return path.join(histDir(), 'journal.jsonl'); }
function loadChanges() {
  try { return fs.readFileSync(histJournal(), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw new Error(`Historique illisible (${histJournal()}) : ${e.message}`); }
}
function saveChanges(list) {
  const dropped = list.length > HIST_MAX ? list.splice(0, list.length - HIST_MAX) : [];
  for (const c of dropped) for (const s of c.steps) if (s.copy) fs.rmSync(path.join(histDir(), s.copy), { recursive: true, force: true });
  fs.mkdirSync(histDir(), { recursive: true });
  fs.writeFileSync(histJournal() + '.tmp', list.map(c => JSON.stringify(c)).join('\n') + '\n');
  fs.renameSync(histJournal() + '.tmp', histJournal());
}
const HIST_DIR_MAX_FILES = 5000;
// Copie l'état actuel d'un chemin (fichier, dossier ou absent) ; renvoie l'étape à rejouer pour le remettre.
function snapshot(abs) {
  const step = { path: relOf(abs), existed: fs.existsSync(abs), copy: null, dir: false };
  if (!step.existed) return step;
  step.dir = fs.statSync(abs).isDirectory();
  if (step.dir && walkFiles(abs).length > HIST_DIR_MAX_FILES) throw new Error(`Dossier trop gros pour être gardé dans l'historique (plus de ${HIST_DIR_MAX_FILES} fichiers) : rien n'a été modifié`);
  fs.mkdirSync(histDir(), { recursive: true });
  step.copy = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.cpSync(abs, path.join(histDir(), step.copy), { recursive: true });
  return step;
}
// Garde l'état d'avant de chaque chemin, fait la modification, l'inscrit au journal. Renvoie le n° de changement.
function withHistory(tool, absList, summary, fn) {
  const uniques = [...new Set(absList)];
  const steps = uniques.map(snapshot);
  const avant = uniques.map(lireScene);
  fn();
  const list = loadChanges();
  const id = (list.length ? list[list.length - 1].id : 0) + 1;
  list.push({ id, ts: new Date().toISOString(), tool, summary, steps, undone: false });
  saveChanges(list);
  uniques.forEach((abs, i) => sceneEcrit(tool, abs, avant[i]));
  return id;
}

// Scène en direct de la fenêtre Easy MCP : fichiers lus, contenu avant/après de chaque écriture, sorties de commandes.
// Affichage local seulement (jamais renvoyé à Gemini) ; fichiers de secrets jamais montrés.
const SCENE_MAX = 40, SCENE_TEXTE_MAX = 200 * 1024, ARBRE_MAX = 3000;
const scene = []; let sceneSeq = 0;
function pushScene(ev) { scene.push({ seq: ++sceneSeq, ts: new Date().toISOString(), ...ev }); if (scene.length > SCENE_MAX) scene.shift(); }
const estSecret = rel => rel.split('/').some(s => SECRET_NAME.test(s));
// Texte d'un fichier pour la scène ; null si absent, dossier, binaire, trop gros ou fichier de secrets.
function texteScene(abs) {
  if (estSecret(relOf(abs))) return null;
  let st; try { st = fs.statSync(abs); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!st.isFile() || st.size > SCENE_TEXTE_MAX) return null;
  const buf = fs.readFileSync(abs); return buf.includes(0) ? null : buf.toString('utf8');
}
// Un échec de lecture pour l'affichage ne doit pas faire échouer l'écriture de Gemini : il s'affiche dans la scène.
function lireScene(abs) { try { return { texte: texteScene(abs) }; } catch (e) { return { texte: null, erreur: e.message }; } }
function sceneEcrit(outil, abs, av) {
  const ap = lireScene(abs);
  pushScene({ type: 'ecrit', outil, chemin: relOf(abs), avant: av.texte, apres: ap.texte, existe: fs.existsSync(abs), erreur: av.erreur || ap.erreur || '' });
}
const SCENE_LU = new Set(['read_file', 'read_files', 'list_directory', 'find_files', 'search_files', 'get_file_info']);
function sceneAppel(name, tool, a, texte, ok) {
  if (tool.shell) return pushScene({ type: 'cmd', commande: String(a.command || ''), sortie: texte.slice(-4000), ok });
  if (!SCENE_LU.has(name)) return;
  for (const p of (Array.isArray(a.paths) ? a.paths : [a.path || '.']).slice(0, 50)) {
    let chemin = String(p); try { chemin = relOf(resolveRead(chemin)); } catch {} // chemin refusé : affiché tel que Gemini l'a donné
    pushScene({ type: 'lu', outil: name, chemin, ok });
  }
}
function sceneData(depuis, arbre) {
  const out = { seq: sceneSeq, evenements: scene.filter(e => e.seq > depuis),
    apercu: apercuPort ? `http://127.0.0.1:${apercuPort}/${APERCU_SECRET}/` : '', apercuErreur };
  if (arbre) {
    const { files, cut } = listProjectFiles(projectRoot, Date.now() + 2000);
    out.arbre = files.map(relOf).filter(r => !estSecret(r)).slice(0, ARBRE_MAX);
    out.arbreCoupe = files.length > ARBRE_MAX || !!cut;
  }
  return out;
}
function restoreStep(s) {
  const abs = resolveInProject(s.path);
  assertNotGitInternal(abs);
  fs.rmSync(abs, { recursive: true, force: true });
  if (!s.existed) return;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.cpSync(path.join(histDir(), s.copy), abs, { recursive: true });
}
function undoChange(id) {
  const list = loadChanges();
  const c = id ? list.find(x => x.id === Number(id)) : [...list].reverse().find(x => !x.undone && x.tool !== 'undo_change');
  if (!c) throw new Error(id ? `Changement #${id} introuvable` : 'Rien à annuler');
  if (c.undone) throw new Error(`Changement #${c.id} déjà annulé`);
  const newId = withHistory('undo_change', c.steps.map(s => resolveInProject(s.path)), `annule #${c.id} (${c.summary})`,
    () => { for (const s of [...c.steps].reverse()) restoreStep(s); });
  const after = loadChanges();
  after.find(x => x.id === c.id).undone = true;
  saveChanges(after);
  return `Changement #${c.id} annulé (${c.summary}) ; cette annulation est le changement #${newId}, elle-même annulable.`;
}
const undoHint = id => ` [changement #${id} ; undo_change pour revenir en arrière]`;

// ---------------------------------------------------------------------------
// Background jobs
// ---------------------------------------------------------------------------

const jobs = new Map(); // id -> { id, command, pid, startedAt, status, exitCode, log }

// Kill the whole process tree: on Windows a job often runs through cmd.exe
// (npm run dev -> node), and killing only the parent leaves the dev server
// alive holding its port.
function killJob(job) {
  if (!job || !job.pid) return;
  // Sandbox: killing the local `docker exec` client leaves the command running
  // in the container (measured 2026-11-24) — kill its process group in there.
  if (job.tag) killInSandbox(job.tag);
  if (process.platform === 'win32') {
    try { execFile('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }, () => {}); return; } catch {}
  }
  try { process.kill(job.pid); } catch {}
}
let jobSeq = 0;

// durci: commands the AI runs must not inherit the access token.
function childEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^EASY_MCP_/i.test(k)) delete env[k];
  return env;
}
function shellCommand(command, tag) {
  // Sandbox: argv array, no host shell. `setsid` gives the command its own
  // process group, whose id is written to /tmp/easy-mcp/<tag> for killInSandbox.
  // -w: `docker exec` makes the command a group leader, so setsid forks and,
  // without -w, returns 0 at once (exit code and late output lost; measured).
  if (SANDBOX) return { file: DOCKER, args: ['exec', '-w', SANDBOX_DIR, SANDBOX, 'setsid', '-w', 'sh', '-c',
    `mkdir -p /tmp/easy-mcp && echo $$ > /tmp/easy-mcp/${tag} && exec sh -c "$1"`, 'sh', command] };
  return process.platform === 'win32'
    ? { file: 'cmd.exe', args: ['/d', '/s', '/c', command] }
    : { file: '/bin/sh', args: ['-c', command] };
}
function newTag() { return crypto.randomBytes(8).toString('hex'); }
function killInSandbox(tag) {
  if (!/^[0-9a-f]{16}$/.test(tag)) return;
  const f = `/tmp/easy-mcp/${tag}`;
  execFile(DOCKER, ['exec', SANDBOX, 'sh', '-c',
    // dash (Debian sh) rejects `kill -- -PGID`; `kill -SIG -PGID` works (measured).
    `[ -f ${f} ] || exit 0; g=$(cat ${f}); kill -TERM -$g 2>/dev/null; sleep 2; kill -KILL -$g 2>/dev/null; rm -f ${f}`],
    { windowsHide: true, timeout: 15000 }, () => {});
}

function startJob(command) {
  const id = `job-${++jobSeq}`;
  const tag = SANDBOX ? newTag() : null;
  const { file, args: sargs } = shellCommand(command, tag);
  const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, env: childEnv() });
  const job ={ id, command, pid: child.pid, tag, startedAt: new Date().toISOString(), status: 'running', exitCode: null, log: '' };
  const push = d => { job.log += d.toString(); if (job.log.length > 200000) job.log = job.log.slice(-200000); };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', code => { job.status = 'exited'; job.exitCode = code; });
  child.on('error', err => { job.status = 'error'; job.log += `\n${err.message}`; });
  jobs.set(id, job);
  return job;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__']);

// links : suit les liens posés à la racine (dossier prêté dont les entrées sont des liens, ex. compétences).
function walkFiles(dir, out = [], depth = 0, links = false) {
  if (depth > 12 || out.length > 5000) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    const lien = links && depth === 0 && e.isSymbolicLink();
    let dirLike = e.isDirectory(); if (lien) { try { dirLike = fs.statSync(full).isDirectory(); } catch { continue; } }
    if (dirLike) walkFiles(full, out, depth + 1, links);
    else if (e.isFile() || lien) out.push(full);
  }
  return out;
}

// Glob → expression régulière sur un chemin relatif à barres obliques : ** = n'importe quels dossiers, * = sans /, ? = un caractère.
function globToRegExp(glob) {
  let out = '';
  const g = String(glob).replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { out += g[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += g[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + out + '$', process.platform === 'win32' ? 'i' : '');
}

// Fichiers d'un dossier pour find_files / search_files : { files, cut } (cut = pourquoi la liste est incomplète, '' sinon).
// Dossier prêté (@nom) : parcours simple. Dossier partagé : un dépôt git est lu par `git ls-files` (son .gitignore est
// respecté), une copie de travail liée (.git fichier, ex. .claude/worktrees/*) est un doublon sautée, et ni
// environnement Python ni coffre Obsidian ni archive de sessions n'est parcouru.
const SKIP_WALK = /^(\.venv.*|venv|\.obsidian|\.claude-archives)$/i;
const LIST_MAX = 20000; // un dépôt lu par git ls-files coûte ~0,2 s à 5 000 fichiers (vrai dépôt de jeu, mesuré 2026-11-27)
function walkReadable(base, deadline = Date.now() + BUDGET_MS) {
  if (!relOf(base).startsWith('@')) return listProjectFiles(base, deadline);
  const files = walkFiles(base, [], 0, Object.values(LECTURE).includes(base)).filter(f => { try { resolveRead(relOf(f)); return true; } catch { return false; } });
  return { files, cut: files.length > LIST_MAX ? `listing stopped at ${LIST_MAX} files` : '' };
}
function gitFiles(dir) { // null : pas un dépôt lisible sans risque (config qui lance un programme, git absent ou en échec)
  try { if (GIT_CONFIG_DANGER.test(gitConfigText(dir))) return null; } catch { return null; }
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: dir, windowsHide: true, timeout: 10000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
  if (r.status !== 0) return null;
  // Entrées finies par « / » : dépôts imbriqués ; dossier qui porte un fichier .git listé (copie liée dont git ne reconnaît pas
  // le lien) : doublon ; fichiers suivis mais effacés : sautés.
  const all = [...new Set(r.stdout.split('\0'))].filter(f => f && !f.endsWith('/') && !f.split('/').some(s => SKIP_DIRS.has(s) || SKIP_WALK.test(s)));
  const dirs = new Set(); for (const f of all) { const s = f.split('/'); for (let k = 1; k < s.length; k++) dirs.add(s.slice(0, k).join('/')); }
  const nested = [...dirs].filter(d => fs.existsSync(path.join(dir, d, '.git'))).map(d => d + '/');
  return all.filter(f => !nested.some(n => f.startsWith(n))).map(f => path.join(dir, f))
    .filter(f => { try { return fs.lstatSync(f).isFile(); } catch { return false; } });
}
function listProjectFiles(base, deadline) {
  const out = []; let cut = '';
  const walk = (dir, depth) => {
    if (cut) return;
    if (out.length >= LIST_MAX) { cut = `listing stopped at ${LIST_MAX} files: narrow the path`; return; }
    if (Date.now() > deadline) { cut = 'listing stopped (time limit): narrow the path'; return; }
    let dotgit = null; try { dotgit = fs.lstatSync(path.join(dir, '.git')); } catch {}
    if (dotgit && dotgit.isFile() && dir !== base) return; // copie de travail liée : doublon du dépôt
    if (dotgit && dotgit.isDirectory()) {
      const g = gitFiles(dir);
      if (g) { const room = LIST_MAX - out.length; out.push(...g.slice(0, room)); if (g.length > room) cut = `listing stopped at ${LIST_MAX} files: narrow the path`; return; }
    }
    if (depth > 12) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !SKIP_WALK.test(e.name)) walk(path.join(dir, e.name), depth + 1); }
      else if (e.isFile()) { if (out.length >= LIST_MAX) { cut ||= `listing stopped at ${LIST_MAX} files: narrow the path`; return; } out.push(path.join(dir, e.name)); }
    }
  };
  walk(base, 0);
  return { files: out, cut };
}

const MAX_READ_BYTES = 10 * 1024 * 1024;
function readTextFile(abs) {
  const size = fs.statSync(abs).size;
  if (size > MAX_READ_BYTES) throw new Error(`File too large to read as text (${(size / 1048576).toFixed(1)} MB, limit 10 MB)`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}

// waitUntil : passé cet instant, la commande continue comme tâche de fond et la promesse rend { job } (réponse avant le délai de Gemini).
function runCommand(command, timeoutMs = 120000, waitUntil = Infinity) {
  return new Promise((resolve) => {
    const tag = SANDBOX ? newTag() : null;
    const { file, args: sargs } = shellCommand(command, tag);
    const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true, env: childEnv() });
    let out = '', job = null;
    const push = d => { out += d.toString(); if (out.length > 300000) out = out.slice(-300000); if (job) job.log = out; };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const timer = setTimeout(() => { killJob({ pid: child.pid, tag }); push('\n[timed out]'); }, timeoutMs);
    const detach = Number.isFinite(waitUntil) ? setTimeout(() => {
      job = { id: `job-${++jobSeq}`, command, pid: child.pid, tag, startedAt: new Date().toISOString(), status: 'running', exitCode: null, log: out };
      jobs.set(job.id, job); resolve({ job });
    }, Math.max(0, waitUntil - Date.now())) : null;
    child.on('close', code => { clearTimeout(timer); clearTimeout(detach); if (job) { job.status = 'exited'; job.exitCode = code; } else resolve({ exitCode: code, output: out.trim() }); });
    child.on('error', err => { clearTimeout(timer); clearTimeout(detach); if (job) { job.status = 'error'; job.log += `\n${err.message}`; } else resolve({ exitCode: -1, output: err.message }); });
  });
}
// Client docker qui n'atteint pas le bac à sable (Docker Desktop arrêté, conteneur absent ou arrêté) : relevé 2026-11-27.
const SANDBOX_OFF = /failed to connect to the docker API|error during connect|Cannot connect to the Docker daemon|Error response from daemon: (No such container|container [0-9a-f]+ is not running)/i;
const SANDBOX_OFF_TEXT = 'The Linux sandbox is off (Docker Desktop is not running, or the sandbox container is gone). Ask the user to click the desktop shortcut « Bac à sable - allumer », then retry. File tools and git_status / git_diff keep working meanwhile.';
const sandboxOff = (exitCode, output) => SANDBOX && exitCode !== 0 && SANDBOX_OFF.test(String(output).slice(0, 600));

// git runs WITHOUT a shell (argv array), so tool input can never become a
// command. Anti-execution flags stop git config/attributes from spawning
// external programs (pager, fsmonitor, external diff drivers).
// Clés de config du dépôt qui peuvent lancer un programme (ou en inclure d'autres) : git ne tourne pas sur la machine
// tant que .git/config en contient une (l'IA a pu l'écrire depuis le bac à sable). Config globale de l'utilisateur : de confiance.
// core.hooksPath et core.fsmonitor n'y sont pas : la ligne de commande les écrase toujours (runGitRaw, gitFiles).
// « worktree = » (core.worktree) déplacerait l'arbre de travail hors de la prison ; extensions.worktreeConfig fait lire config.worktree, lu aussi.
const GIT_CONFIG_DANGER = /^\s*\[\s*(filter|include|includeif)\b|sshcommand|program|command|askpass|editor|pager|textconv|helper|proxy|uploadpack|receivepack|^\s*worktree\s*=/im;
function gitConfigText(dir) {
  const d = path.join(dir, '.git');
  return fs.readFileSync(path.join(d, 'config'), 'utf8') + (fs.existsSync(path.join(d, 'config.worktree')) ? '\n' + fs.readFileSync(path.join(d, 'config.worktree'), 'utf8') : '');
}
function assertHostGitSafe(dir = projectRoot) {
  const dotgit = path.join(dir, '.git');
  if (!fs.existsSync(dotgit)) throw new Error(`Pas de dépôt git dans ${relOf(dir)}`);
  if (!fs.statSync(dotgit).isDirectory()) throw new Error('.git est un fichier (dépôt lié ailleurs) : git refusé sur la machine');
  const m = gitConfigText(dir).match(GIT_CONFIG_DANGER);
  if (m) throw new Error(`.git/config contient « ${m[0].trim()} », qui pourrait lancer un programme : git refusé sur la machine (à vérifier par l'utilisateur)`);
}
// Hooks du dépôt présents pour ces noms (core.hooksPath du dépôt, sinon .git/hooks) : git ne les lance jamais sur la machine,
// donc un commit ou un push qu'ils vérifient est refusé plutôt que fait sans leurs contrôles.
function repoHooks(dir, names) {
  const m = /^\s*hookspath\s*=\s*(.+?)\s*$/im.exec(gitConfigText(dir));
  const hooksDir = m ? path.resolve(dir, m[1].replace(/^"|"$/g, '')) : path.join(dir, '.git', 'hooks');
  return names.filter(n => fs.existsSync(path.join(hooksDir, n)));
}
// Dépôts git du dossier partagé (racine et 3 niveaux ; ni .claude, où vivent les copies de travail liées, ni dossiers sautés).
function gitRepos() {
  const out = [];
  const walk = (d, depth) => {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (es.some(e => e.name === '.git' && e.isDirectory())) out.push(d);
    if (depth < 3) for (const e of es) if (e.isDirectory() && e.name !== '.claude' && !SKIP_DIRS.has(e.name) && !SKIP_WALK.test(e.name)) walk(path.join(d, e.name), depth + 1);
  };
  walk(projectRoot, 0);
  return out;
}
// Dossier du dépôt visé : repo donné, sinon la racine, sinon le seul dépôt trouvé ; plusieurs = refus qui les nomme.
function repoDir(repo) {
  if (repo) {
    const abs = resolveInProject(repo);
    if (!fs.existsSync(path.join(abs, '.git'))) throw new Error(`No git repository in ${repo}` + (gitRepos().length ? ` (repositories: ${gitRepos().map(relOf).join(', ')})` : ''));
    return abs;
  }
  if (fs.existsSync(path.join(projectRoot, '.git'))) return projectRoot;
  const found = gitRepos();
  if (found.length === 1) return found[0];
  throw new Error(found.length ? `No git repository at the project root: pass repo, one of ${found.map(f => `"${relOf(f)}"`).join(', ')}` : 'No git repository in the shared folder');
}
const untilDeadline = ctx => Math.max(1000, ctx.deadline - Date.now()); // lecture git arrêtée avant le délai de Gemini
const repoNote = dir => dir === projectRoot ? '' : `[dépôt : ${relOf(dir)}]\n`;
// Chemin donné relatif au dossier partagé (comme les autres outils) → relatif au dépôt ; hors du dépôt = refus.
function repoRel(dir, p, allowRoot = false) {
  if (String(p).includes('\0')) throw new Error('Invalid path');
  const rel = path.relative(dir, resolveInProject(p)).split(path.sep).join('/');
  if (rel === '' && allowRoot) return '.';
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith(':')) throw new Error(`Path is outside repository ${relOf(dir)}: ${p}`);
  return rel;
}
const NO_HOOKS = path.join(easyMcpHome, 'sans-hooks'); // dossier vide : aucun hook du dépôt ne tourne
async function runGit(gitArgs, timeoutMs = 30000, { host = false, dir = projectRoot } = {}) {
  if (SANDBOX && !host) {
    const r = await runGitRaw(gitArgs, timeoutMs, false, dir);
    if (r.exitCode === 0 || !SANDBOX_OFF.test(r.output)) return r;
    try { assertHostGitSafe(dir); } catch (e) { return { exitCode: -1, output: `Bac à sable éteint (Docker arrêté) et repli impossible : ${e.message}` }; }
    const h = await runGitRaw(gitArgs, timeoutMs, true, dir);
    return { ...h, output: '[bac à sable éteint : git lancé sur la machine, config du dépôt vérifiée]\n' + h.output };
  }
  if (host) assertHostGitSafe(dir);
  return runGitRaw(gitArgs, timeoutMs, host || !SANDBOX, dir);
}
function runGitRaw(gitArgs, timeoutMs, onHost, dir = projectRoot) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'commit.gpgsign=false', ...gitArgs];
  const env = { ...process.env };
  if (!SKIP_JAIL) env.GIT_CEILING_DIRECTORIES = path.dirname(realpathOrAncestor(projectRoot));
  // Sandbox: the AI can write .git/config and .gitattributes from its shell, so
  // git must never run on the host (filters, hooks) — run it in the container.
  const sub = path.relative(projectRoot, dir).split(path.sep).join('/');
  const [gitFile, gitArgv] = !onHost
    ? [DOCKER, ['exec', '-w', sub ? `${SANDBOX_DIR}/${sub}` : SANDBOX_DIR, SANDBOX, 'git', '-c', 'safe.directory=*', ...safeArgs]]
    : ['git', safeArgs];
  return new Promise((resolve) => {
    execFile(gitFile, gitArgv, { cwd: dir, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine' });
      const stopped = err && err.killed ? `\n[git stopped after ${Math.round(timeoutMs / 1000)} s (time limit): result incomplete, try again or narrow it]` : '';
      resolve({ exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0, output: (((stdout || '') + (stderr || '')).trim() + stopped).trim() });
    });
  });
}

// fetch_url runs on this machine, so it must never reach private addresses
// (loopback, LAN, link-local) — the model only ever needs public docs.
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (h.includes(':')) {
    if (h.startsWith('::ffff:')) {
      const v4 = h.slice(7);
      const hx = v4.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/); // durci: hex form ::ffff:7f00:1
      if (hx) { const a = parseInt(hx[1], 16), b = parseInt(hx[2], 16); return isPrivateHost(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`); }
      return isPrivateHost(v4);
    }
    return h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb') || h.startsWith('fc') || h.startsWith('fd');
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224; // durci: CGNAT/Tailscale, benchmark, multicast
}

function fetchUrl(url, hops = 0) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('Only https:// URLs are allowed'));
    let host;
    try { host = new URL(url).hostname; } catch { return reject(new Error('Invalid URL')); }
    if (isPrivateHost(host)) return reject(new Error('Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(new Error('Too many redirects (limit 5)'));
    // A public name can still resolve to a private address — check DNS too.
    dns.promises.lookup(host, { all: true }).then(addrs => {
      if (addrs.some(a => isPrivateHost(a.address))) return reject(new Error('Blocked: host resolves to a private/loopback address'));
      doFetch();
    }).catch(() => reject(new Error('DNS lookup failed'))); // durci: was fetching anyway
    function doFetch() {
    // durci: re-check the address actually connected to (DNS rebinding).
    const lookup = (h, o, cb) => dns.lookup(h, { ...o, all: true }, (err, list) => {
      if (err) return cb(err);
      if (!list.length || list.some(a => isPrivateHost(a.address))) return cb(new Error('Blocked: private address'));
      return o && o.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
    https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 20000, lookup }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        return resolve(fetchUrl(new URL(res.headers.location, url).toString(), hops + 1));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; if (body.length > 300000) res.destroy(); });
      res.on('end', () => resolve(body.slice(0, 300000)));
    }).on('error', reject);
    }
  });
}

const BATCH_SCHEMA = { type: 'object', properties: { calls: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, arguments: { type: 'object' } }, required: ['tool'] } }, stop_on_error: { type: 'boolean' } }, required: ['calls'] };
// Lot d'appels : lectures consécutives en parallèle, le reste dans l'ordre. Chaque appel repasse par callTool (gardes).
// Plus de nouveau groupe quand il reste moins d'un cinquième du délai : les appels restants sont dits NON faits, jamais à moitié.
async function runBatch({ calls, stop_on_error }, ctx) {
  if (!Array.isArray(calls) || !calls.length) throw new Error('calls must be a non-empty list');
  if (calls.length > 50) throw new Error(`Too many calls (${calls.length}, limit 50)`);
  const deadline = ctx.deadline, out = new Array(calls.length); let stopped = '', i = 0;
  const one = async (c, k) => {
    const label = `===== [${k + 1}] ${c && c.tool} =====\n`;
    if (!c || /^batch/.test(c.tool)) { out[k] = label + '[error] nested batch is not allowed'; return false; }
    try { out[k] = label + await callTool(c.tool, c.arguments, { deadline }); return true; }
    catch (e) { out[k] = label + `[error] ${e.message}`; return false; }
  };
  while (i < calls.length && !stopped) {
    if (i > 0 && deadline - Date.now() < BUDGET_MS / 5) { stopped = 'time'; break; }
    let j = i; // groupe de lectures consécutives, lancées ensemble
    while (j < calls.length && calls[j] && READ_ONLY_TOOLS.has(calls[j].tool)) j++;
    if (j === i) j = i + 1;
    const oks = await Promise.all(calls.slice(i, j).map((c, k) => one(c, i + k)));
    if (stop_on_error && oks.includes(false)) stopped = 'error';
    i = j;
  }
  const notRun = calls.length - i;
  const why = stopped === 'time' ? '[not run] time limit reached: nothing was done for this call, send it again' : '[skipped] an earlier call failed';
  const head = notRun ? `Batch: calls 1-${i} done, ${i + 1}-${calls.length} NOT run (${stopped === 'time' ? 'time limit: send them again in a new batch' : 'stop_on_error'}).\n\n` : '';
  return head + Array.from(out, (r, k) => r ?? `===== [${k + 1}] ${calls[k] && calls[k].tool} =====\n${why}`).join('\n\n');
}

const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file from the project folder. Returns line-numbered content. For big files, pass offset (first line, 1-based) and limit (number of lines).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['path'] },
    run: ({ path: p, offset, limit }) => {
      const abs = resolveRead(p);
      const lines = readTextFile(abs).split('\n');
      const start = Math.max(1, Number(offset) || 1), end = limit ? Math.min(lines.length, start + Number(limit) - 1) : lines.length;
      const range = start > 1 || end < lines.length ? `, lines ${start}-${end}` : '';
      return `File: ${relOf(abs)} (${lines.length} lines${range})\n\n` + lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(4)} | ${l}`).join('\n');
    }
  },
  {
    name: 'read_files',
    description: 'Read several text files at once.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
    run: ({ paths }) => paths.map(p => {
      try { return `===== ${p} =====\n${readTextFile(resolveRead(p))}`; }
      catch (e) { return `===== ${p} =====\n[error] ${e.message}`; }
    }).join('\n\n')
  },
  {
    name: 'batch',
    description: 'Run several tool calls in ONE request (much faster than one call each). calls = [{tool, arguments}], up to 50, run in order; consecutive read-only calls (read_file, search_files, git_status, fetch_url…) run in parallel. One failing call does not stop the others unless stop_on_error is true. Returns each result under its number.',
    inputSchema: BATCH_SCHEMA,
    run: (a, ctx) => runBatch(a, ctx)
  },
  {
    name: 'batch_read',
    description: 'Same as batch, for read-only calls only (read_file, read_files, find_files, search_files, list_directory, get_file_info, git_status, git_diff, list_changes, job_status…): all run in parallel. Use it for every group of reads.',
    inputSchema: BATCH_SCHEMA,
    run: (a, ctx) => {
      const bad = (Array.isArray(a.calls) ? a.calls : []).find(c => !c || !READ_ONLY_TOOLS.has(c.tool) || /^batch/.test(c.tool));
      if (bad) throw new Error(`batch_read takes read-only calls only (${bad && bad.tool} is not): use batch for writes`);
      return runBatch(a, ctx);
    }
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in the project folder. Every change is kept in history and can be reverted with undo_change.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    write: true,
    run: ({ path: p, content }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      const id = withHistory('write_file', [abs], `écrit ${relOf(abs)}`, () => {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
      });
      return `Wrote ${relOf(abs)} (${Buffer.byteLength(content)} bytes)` + undoHint(id);
    }
  },
  {
    name: 'write_files',
    description: 'Create or overwrite several text files at once (one history entry: undo_change reverts them all).',
    inputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }, required: ['files'] },
    write: true,
    run: ({ files }) => {
      const abs = files.map(f => { const a = resolveInProject(f.path); assertNotGitInternal(a); return a; });
      const id = withHistory('write_files', abs, `écrit ${files.length} fichier(s)`, () => files.forEach((f, i) => {
        fs.mkdirSync(path.dirname(abs[i]), { recursive: true });
        fs.writeFileSync(abs[i], f.content, 'utf8');
      }));
      return abs.map(a => `Wrote ${relOf(a)}`).join('\n') + undoHint(id);
    }
  },
  {
    name: 'edit_file',
    description: 'Replace exact text snippets in a file. Either old_text/new_text, or edits: [{old_text, new_text}] applied in order, all-or-nothing. Each old_text must be found exactly once unless replace_all is true.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' },
      edits: { type: 'array', items: { type: 'object', properties: { old_text: { type: 'string' }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['old_text', 'new_text'] } } }, required: ['path'] },
    write: true,
    run: ({ path: p, old_text, new_text, replace_all, edits }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      const list = Array.isArray(edits) && edits.length ? edits : [{ old_text, new_text, replace_all }];
      let text = readTextFile(abs);
      list.forEach((e, n) => {
        const where = list.length > 1 ? ` (edit ${n + 1})` : '';
        if (typeof e.old_text !== 'string' || e.old_text === '' || typeof e.new_text !== 'string') throw new Error(`old_text and new_text are required${where}`);
        const first = text.indexOf(e.old_text);
        if (first < 0) throw new Error(`old_text not found${where}; nothing was changed`);
        if (e.replace_all) { text = text.split(e.old_text).join(e.new_text); return; }
        if (text.indexOf(e.old_text, first + 1) >= 0) throw new Error(`old_text is not unique${where}; add context or set replace_all; nothing was changed`);
        text = text.slice(0, first) + e.new_text + text.slice(first + e.old_text.length);
      });
      const id = withHistory('edit_file', [abs], `modifie ${relOf(abs)}`, () => fs.writeFileSync(abs, text, 'utf8'));
      return `Edited ${relOf(abs)} (${list.length} edit(s))` + undoHint(id);
    }
  },
  {
    name: 'move_path',
    description: 'Move or rename a file or folder inside the project. Refuses to overwrite an existing destination. Revertible with undo_change.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    write: true,
    run: ({ from, to }) => {
      const src = resolveInProject(from), dst = resolveInProject(to);
      assertNotGitInternal(src); assertNotGitInternal(dst);
      if (relOf(src) === '.') throw new Error('Cannot move the project folder itself');
      if (!fs.existsSync(src)) throw new Error(`Not found: ${from}`);
      if (fs.existsSync(dst)) throw new Error(`Destination already exists: ${to}`);
      const id = withHistory('move_path', [src, dst], `déplace ${relOf(src)} → ${relOf(dst)}`, () => {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.renameSync(src, dst);
      });
      return `Moved ${relOf(src)} → ${relOf(dst)}` + undoHint(id);
    }
  },
  {
    name: 'delete_path',
    description: 'Delete a file or folder in the project. A copy is kept in history: undo_change brings it back.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    write: true,
    run: ({ path: p }) => {
      const abs = resolveInProject(p);
      assertNotGitInternal(abs);
      if (relOf(abs) === '.') throw new Error('Cannot delete the project folder itself');
      if (!fs.existsSync(abs)) throw new Error(`Not found: ${p}`);
      const id = withHistory('delete_path', [abs], `supprime ${relOf(abs)}`, () => fs.rmSync(abs, { recursive: true }));
      return `Deleted ${relOf(abs)}` + undoHint(id);
    }
  },
  {
    name: 'list_changes',
    description: 'List the latest file changes made through this server (writes, edits, moves, deletions, undos), newest first, with their numbers for undo_change.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
    run: ({ limit }) => {
      const list = loadChanges().reverse().slice(0, Math.min(Number(limit) || 30, 200));
      return list.length ? list.map(c => `#${c.id} ${c.ts} ${c.summary}${c.undone ? ' (annulé)' : ''}`).join('\n') : 'Aucun changement enregistré.';
    }
  },
  {
    name: 'undo_change',
    description: 'Revert a change made through this server: the latest one by default, or the one numbered id (see list_changes). Restores files exactly as they were before.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
    write: true,
    run: ({ id }) => undoChange(id)
  },
  {
    name: 'find_files',
    description: 'Find files by name across the project (glob: * any chars except /, ** any folders, ? one char; e.g. "**/*.md", "src/**/test*"). A pattern without / also matches bare file names. Paths are relative to path. Honors each git repository\'s .gitignore; skips node_modules, .git, Python environments, linked git worktrees (.claude/worktrees).',
    inputSchema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
    run: ({ pattern, path: p }, ctx) => {
      const base = resolveRead(p || '.');
      const re = globToRegExp(pattern);
      const { files, cut } = walkReadable(base, ctx.deadline);
      const hits = files.map(f => path.relative(base, f).split(path.sep).join('/')).filter(r => re.test(r) || (!pattern.includes('/') && re.test(r.split('/').pop())));
      const note = cut ? `\n[${cut}]` : '';
      return (hits.length ? hits.slice(0, 500).join('\n') + (hits.length > 500 ? `\n… ${hits.length - 500} more` : '') : 'No files.') + note;
    }
  },
  {
    name: 'list_directory',
    description: 'List files and folders in a project directory.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    run: ({ path: p }) => {
      if (p === '@') return 'Dossiers en lecture seule :\n' + (Object.entries(LECTURE).map(([n, d]) => `[DIR]  @${n}/  (${d})`).join('\n') || '(aucun)');
      const abs = resolveRead(p || '.');
      const entries = fs.readdirSync(abs, { withFileTypes: true });
      const lines = entries.map(e => {
        const full = path.join(abs, e.name);
        if (e.isDirectory()) return `[DIR]  ${e.name}/`;
        let size = 0; try { size = fs.statSync(full).size; } catch {}
        return `[FILE] ${e.name} (${size} bytes)`;
      });
      return `Directory: ${relOf(abs)}\n\n${lines.join('\n') || '(empty)'}`;
    }
  },
  {
    name: 'search_files',
    description: 'Search file contents for a text query across the project (skips node_modules/.git and binary files). regex: true treats query as a JavaScript regular expression; ignore_case: true; glob limits files (e.g. "**/*.js").',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' }, regex: { type: 'boolean' }, ignore_case: { type: 'boolean' }, glob: { type: 'string' } }, required: ['query'] },
    run: ({ query, path: p, regex, ignore_case, glob }, ctx) => {
      const base = resolveRead(p || '.');
      const esc = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      let re; try { re = new RegExp(regex ? query : esc, ignore_case ? 'i' : ''); } catch (e) { throw new Error(`Invalid regex: ${e.message}`); }
      const g = glob ? globToRegExp(glob) : null;
      let { files, cut } = fs.statSync(base).isDirectory() ? walkReadable(base, ctx.deadline) : { files: [base], cut: '' };
      files = files.filter(f => { if (!g) return true; const r = path.relative(base, f).split(path.sep).join('/'); return g.test(r) || (!glob.includes('/') && g.test(r.split('/').pop())); });
      const hits = [];
      for (const [n, f] of files.entries()) {
        if (hits.length >= 200) break; // plein : inutile de lire les fichiers restants
        if (Date.now() > ctx.deadline) { cut = `search stopped (time limit) after ${n} of ${files.length} files: narrow the path or glob`; break; }
        try { if (fs.statSync(f).size > 2 * 1024 * 1024) continue; } catch { continue; }
        let text; try { text = readTextFile(f); } catch { continue; }
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < 200; i++) if (re.test(lines[i])) hits.push(`${relOf(f)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
      return (hits.length ? hits.join('\n') + (hits.length >= 200 ? '\n… stopped at 200 matches: narrow the query, path or glob' : '') : 'No matches.') + (cut ? `\n[${cut}]` : '');
    }
  },
  {
    name: 'get_file_info',
    description: 'Get size, type and timestamps for a file or folder.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => {
      const abs = resolveRead(p);
      const st = fs.statSync(abs);
      return JSON.stringify({ path: relOf(abs), type: st.isDirectory() ? 'directory' : 'file', size: st.size, modified: st.mtime.toISOString(), created: st.birthtime.toISOString() }, null, 2);
    }
  },
  {
    name: 'execute_command',
    description: `Run a shell command inside the project folder (cmd on Windows, sh elsewhere). Returns exit code and output; a command still running after about ${Math.round(BUDGET_MS / 1000)} s goes on as a background job (job_status). Shell is OFF by default — if this errors, ask the user to enable Shell in the Easy MCP dashboard.`,
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
    shell: true,
    run: async ({ command, timeout_ms }, ctx) => {
      const r = await runCommand(command, Math.min(Number(timeout_ms) || 120000, 600000), ctx.deadline);
      if (r.job) return `Still running after ${Math.round((Date.now() - Date.parse(r.job.startedAt)) / 1000)} s: it goes on in the background as ${r.job.id} (stopped after timeout_ms). Check it with job_status ${r.job.id}.\n\nOutput so far:\n${r.job.log.trim().slice(-3000) || '(none yet)'}`;
      if (sandboxOff(r.exitCode, r.output)) throw new Error(SANDBOX_OFF_TEXT);
      return `Exit code: ${r.exitCode}\n\n${r.output || '(no output)'}`;
    }
  },
  {
    name: 'start_job',
    description: 'Start a long-running background command (dev server, watcher). Returns a job id.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    shell: true,
    run: ({ command }) => {
      const job = startJob(command);
      return `Started ${job.id} (pid ${job.pid}): ${command}`;
    }
  },
  {
    name: 'job_status',
    description: 'Check a background job status and recent output.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      const off = job.status !== 'running' && sandboxOff(job.exitCode ?? -1, job.log) ? `\n\n${SANDBOX_OFF_TEXT}` : '';
      return `${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${job.log.slice(-4000) || '(no output yet)'}${off}`;
    }
  },
  {
    name: 'stop_job',
    description: 'Stop a background job.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: ({ id }) => {
      const job = jobs.get(id);
      if (!job) throw new Error(`Unknown job: ${id}`);
      killJob(job);
      job.status = 'stopped';
      return `Stopped ${id}`;
    }
  },
  {
    name: 'list_jobs',
    description: 'List background jobs.',
    inputSchema: { type: 'object', properties: {} },
    run: () => jobs.size
      ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${j.command}`).join('\n')
      : 'No jobs.'
  },
  {
    name: 'git_status',
    description: 'Run git status. repo: subfolder holding the repository when it is not the project root (get_current_project lists them; a single one is found by itself).',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
    run: async ({ repo }, ctx) => { const dir = repoDir(repo); return repoNote(dir) + ((await runGit(['status', '--short', '--branch'], untilDeadline(ctx), { dir })).output || '(clean)'); }
  },
  {
    name: 'git_diff',
    description: 'Run git diff (optionally for one path, relative to the project folder like the other tools). repo: as in git_status.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, repo: { type: 'string' } } },
    run: async ({ path: p, repo }, ctx) => {
      const dir = repoDir(repo);
      const args = ['diff', '--no-ext-diff', '--no-textconv'];
      if (p) args.push('--', repoRel(dir, p));
      return repoNote(dir) + ((await runGit(args, untilDeadline(ctx), { dir })).output || '(no diff)');
    }
  },
  {
    name: 'git_commit',
    description: 'Commit changes in a git repository of the project, on this computer (works even when the Linux sandbox is off). paths: files to commit, relative to the project folder (default: every change of the repo). repo: as in git_status. Repository hooks never run here: if the repo has commit checks (pre-commit, commit-msg), this is refused, commit with execute_command instead so they run. Refused if the repo config could launch a program.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }, repo: { type: 'string' } }, required: ['message'] },
    write: true,
    run: async ({ message, paths, repo }) => {
      if (!String(message || '').trim()) throw new Error('message is required');
      const dir = repoDir(repo);
      assertHostGitSafe(dir);
      const hooks = repoHooks(dir, ['pre-commit', 'prepare-commit-msg', 'commit-msg']);
      if (hooks.length) throw new Error(`${relOf(dir)} has its own commit checks (${hooks.join(', ')}), which never run here: commit with execute_command (git commit …) so they run, or ask the user. Nothing was committed.`);
      const rels = Array.isArray(paths) && paths.length ? paths.map(p => repoRel(dir, p, true)) : ['.'];
      const add = await runGit(['add', '--', ...rels], 60000, { host: true, dir });
      if (add.exitCode !== 0) throw new Error('git add a échoué : ' + add.output);
      const c = await runGit(['commit', '-m', String(message)], 60000, { host: true, dir });
      if (c.exitCode !== 0) throw new Error('git commit a échoué : ' + (c.output || '(sans message)'));
      return repoNote(dir) + c.output;
    }
  },
  {
    name: 'git_push',
    description: 'Push the current branch to its configured remote (git push, no options), on this computer with the user\'s saved credentials. Never forces. repo: as in git_status. Refused if the repo has a pre-push check (it never runs here).',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
    write: true,
    run: async ({ repo }) => {
      const dir = repoDir(repo);
      assertHostGitSafe(dir);
      if (repoHooks(dir, ['pre-push']).length) throw new Error(`${relOf(dir)} has a pre-push check, which never runs here: push with execute_command (git push) so it runs, or ask the user. Nothing was pushed.`);
      const r = await runGit(['push'], 120000, { host: true, dir });
      if (r.exitCode !== 0) throw new Error('git push a échoué : ' + r.output);
      return repoNote(dir) + (r.output || 'Poussé.');
    }
  },
  {
    name: 'fetch_url',
    description: 'Fetch an https URL (documentation, API reference) and return its text.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    run: ({ url }) => fetchUrl(url)
  },
  {
    name: 'get_current_project',
    description: 'Return the current project folder (first line) and the git repositories inside it (repo values for the git tools).',
    inputSchema: { type: 'object', properties: {} },
    run: () => { const r = gitRepos().map(relOf); return projectRoot + (r.length ? `\nGit repositories: ${r.join(', ')}` : '\nNo git repository.'); }
  },
  {
    name: 'set_project',
    description: 'Switch the project folder all tools operate on.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    run: ({ path: p }) => { setProject(p); return `Project folder: ${projectRoot}`; }
  }
];

function setProject(p) {
  const abs = path.resolve(String(p));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${p}`);
  projectRoot = abs;
  const i = recentProjects.indexOf(abs);
  if (i >= 0) recentProjects.splice(i, 1);
  recentProjects.unshift(abs);
  if (recentProjects.length > 10) recentProjects.length = 10;
  saveRecents();
}

// What the AI is told in sandbox mode: a Linux box it may use freely.
const SANDBOX_TOOL_TEXT = {
  execute_command: `Run a shell command (sh) in your own Linux sandbox (Debian, you are root; apt-get, npm, pip, git and the Internet work; the user's computer and home network are unreachable). Working directory ${SANDBOX_DIR} = the shared project folder (also mirrored to Google Drive). Keep big caches and node_modules out of it when possible (the folder is slow for thousands of small files; /caches is a fast persistent volume). Project tools prepared by the user (rokit.toml tools, pwsh…) are in /outils/bin, already on PATH. Returns exit code and output; a command still running after about ${Math.round(BUDGET_MS / 1000)} s goes on as a background job (job_status).`,
  start_job: 'Start a long-running background command in your Linux sandbox (server, build, watcher). Returns a job id; poll with job_status, stop with stop_job.',
};
const READ_ONLY_TOOLS = new Set(['read_file', 'read_files', 'list_directory', 'search_files', 'get_file_info', 'job_status', 'list_jobs', 'git_status', 'git_diff', 'fetch_url', 'get_current_project', 'find_files', 'list_changes', 'batch_read']);
// Écritures gardées dans l'historique (undo_change les défait) : annoncées non destructrices au client.
const UNDOABLE_TOOLS = new Set(['write_file', 'write_files', 'edit_file', 'move_path', 'delete_path', 'undo_change']);
function toolList() {
  // The AI must not move its own jail: set_project is hidden while the folder
  // jail is on (the human switches projects in the dashboard instead).
  return TOOLS.filter(t => (SKIP_JAIL || t.name !== 'set_project') && !(SANDBOX && t.name === 'fetch_url')).map(t => ({
    name: t.name,
    description: SANDBOX && SANDBOX_TOOL_TEXT[t.name] ? SANDBOX_TOOL_TEXT[t.name] : t.description,
    inputSchema: t.inputSchema,
    annotations: READ_ONLY_TOOLS.has(t.name)
      ? { readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === 'fetch_url' }
      : { readOnlyHint: false, destructiveHint: !UNDOABLE_TOOLS.has(t.name), openWorldHint: false }
  }));
}

// ctx.deadline : instant où la réponse doit être partie (délai de Gemini) ; un lot transmet le sien à ses appels.
async function callTool(name, toolArgs, ctx = { deadline: Date.now() + BUDGET_MS }) {
  const tool = TOOLS.find(t => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (name === 'set_project' && !SKIP_JAIL) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
  if (SANDBOX && name === 'fetch_url') throw new Error('fetch_url is off in sandbox mode: download from inside the sandbox with execute_command (curl, wget)');
  if (READ_ONLY && (tool.write || tool.shell)) throw new Error('Server is read-only');
  if (DISABLE_SHELL && tool.shell) throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
  const t0 = Date.now(), a = toolArgs || {};
  // Cible lisible pour la vue en direct de la fenêtre (jamais le contenu écrit).
  const cible = String(a.path || (Array.isArray(a.paths) && a.paths.join(', ')) || a.command || a.query || a.pattern || a.url || a.from || a.message || (Array.isArray(a.calls) && `${a.calls.length} appels`) || '').slice(0, 120);
  const cle = ++activeSeq; activeCalls.set(cle, { id: cle, tool: name, cible, debut: new Date(t0).toISOString() });
  try {
    const result = await tool.run(a, ctx);
    recordCall(name, true, Date.now() - t0, cible);
    sceneAppel(name, tool, a, String(result), true);
    return String(result);
  } catch (err) {
    recordCall(name, false, Date.now() - t0, cible);
    sceneAppel(name, tool, a, String(err && err.message || err), false);
    throw err;
  } finally { activeCalls.delete(cle); }
}

// ---------------------------------------------------------------------------
// MCP JSON-RPC
// ---------------------------------------------------------------------------

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'Easy MCP', version: '3.4.0' },
        instructions: serverInstructions()
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList() });
    case 'tools/call': {
      try {
        const text = await callTool(params?.name, params?.arguments);
        return reply({ content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// SSE sessions
// ---------------------------------------------------------------------------

const sseSessions = new Map(); // sessionId -> res (legacy SSE transport)
const sseSessionTokens = new Map(); // sessionId -> per-session token sent in SSE endpoint URLs (never the master TOKEN)
const mcpSessions = new Map(); // sessionId -> { createdAt } (Streamable HTTP)

// ---------------------------------------------------------------------------
// Native folder picker (server runs on the user's own machine)
// ---------------------------------------------------------------------------

let activePicker = null;

function pickFolderNative({ signal, timeoutMs = 90000 } = {}) {
  if (activePicker) return Promise.resolve({ status: 'busy', path: null });
  return new Promise((resolve) => {
    let file, sargs;
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      file = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // The dialog needs a shown TopMost owner form: without an owner, Windows
      // foreground-lock rules open it BEHIND the browser with no taskbar entry,
      // so the user never sees it. The 1x1 transparent owner forces it on top.
      sargs = ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-STA', '-Command',
        "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [System.Windows.Forms.Application]::EnableVisualStyles(); $f = New-Object System.Windows.Forms.Form; $f.TopMost = $true; $f.StartPosition = 'CenterScreen'; $f.FormBorderStyle = 'None'; $f.Width = 1; $f.Height = 1; $f.Opacity = 0; $f.ShowInTaskbar = $true; $f.Text = 'Select project folder'; $f.Show(); $f.Activate(); $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'Select project folder'; $d.ShowNewFolderButton = $true; try { if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } else { exit 2 } } finally { $d.Dispose(); $f.Close(); $f.Dispose() }"];
    } else if (process.platform === 'darwin') {
      file = 'osascript';
      sargs = ['-e', 'POSIX path of (choose folder with prompt "Select project folder")'];
    } else {
      file = 'zenity';
      sargs = ['--file-selection', '--directory', '--title=Select project folder'];
    }
    const child = spawn(file, sargs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activePicker = child;
    let settled = false, timedOut = false, aborted = false, out = '', err = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activePicker === child) activePicker = null;
      resolve(result);
    };
    const killChild = () => { try { child.kill(); } catch {} };
    const onAbort = () => { aborted = true; killChild(); finish({ status: 'cancelled', path: null }); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { if (err.length < 8192) err += d.toString('utf8'); });
    const timer = setTimeout(() => { timedOut = true; killChild(); finish({ status: 'timeout', path: null }); }, timeoutMs);
    child.on('error', e => finish({ status: 'error', path: null, error: e.message }));
    child.on('close', (code) => {
      if (timedOut || aborted) return;
      const picked = out.trim();
      if (code === 0 && picked) return finish({ status: 'ok', path: picked });
      const isCancel =
        (process.platform === 'win32' && (code === 2 || (code === 0 && !picked && !err.trim()))) ||
        (process.platform === 'darwin' && code === 1 && err.includes('-128')) ||
        (process.platform !== 'win32' && process.platform !== 'darwin' && code === 1);
      if (isCancel) return finish({ status: 'cancelled', path: null });
      const detail = err.trim() || `Picker exited with code ${code}`;
      console.error('[pick-folder] failed:', detail);
      finish({ status: 'error', path: null, error: detail });
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req, maxBytes = 10_000_000) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', d => { body += d; if (body.length > maxBytes) req.destroy(); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}
const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token'
]);
function isPublicPath(p) {
  if (!OAUTH_ENABLED) return false;
  return PUBLIC_PATHS.has(p) || p.startsWith('/.well-known/oauth-protected-resource/');
}
function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}
function authorized(req, url) {
  if (!TOKEN) return false; // fail closed
  const given = bearerOf(req, url);
  if (!given) return false;
  if (safeEqual(given, TOKEN)) return true;
  const sid = url.searchParams.get('sessionId');
  if (sid && sseSessionTokens.has(sid) && safeEqual(given, sseSessionTokens.get(sid))) return true;
  if (!OAUTH_ENABLED) return false;
  const rec = oauthTokens.get(sha256hex(given));
  return !!(rec && rec.type === 'access' && (!rec.exp || rec.exp > Date.now()));
}
// Dashboard control plane: loopback Host + no tunnel/proxy headers. (Both
// cloudflared and Tailscale Funnel proxy from 127.0.0.1, so the socket IP
// alone cannot tell local from remote — Host + proxy headers can.)
function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === `127.0.0.1:${PORT}` || h === `localhost:${PORT}` || h === `[::1]:${PORT}` || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}
function hasTunnelHeaders(req) {
  const h = req.headers;
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}
function isLocalAdminRequest(req) {
  return isLoopbackHost(req.headers.host) && !hasTunnelHeaders(req);
}
function hostAllowed(req) {
  if (isLoopbackHost(req.headers.host)) return true;
  if (publicUrl) {
    try { return String(req.headers.host || '').toLowerCase() === new URL(publicUrl).host.toLowerCase(); } catch {}
  }
  return false;
}

function dashboardData() {
  const q = TOKEN ? `?token=${TOKEN}` : '';
  return {
    status: 'online',
    version: '3.2.0',
    project: projectRoot,
    recentProjects,
    readOnly: READ_ONLY,
    disableShell: DISABLE_SHELL,
    skipJail: SKIP_JAIL,
    toolsCount: TOOLS.length,
    toolNames: TOOLS.map(t => t.name),
    sseSessions: sseSessions.size,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    startedAt: new Date(startedAt).toISOString(),
    totalCalls,
    totalErrors,
    jobs: [...jobs.values()].map(j => ({ id: j.id, command: j.command, status: j.status, startedAt: j.startedAt })),
    publicUrl: publicUrl || null,
    tunnelMode,
    tunnelError: tunnelError || null,
    mcpUrl: publicUrl ? `${publicUrl}/mcp${TOKEN ? '/' + TOKEN : ''}` : null,
    dashboardUrl: `http://127.0.0.1:${PORT}/`,
    recentCalls,
    activeCalls: [...activeCalls.values()],
    // Filet de sécurité : derniers changements, pour le bouton « Annuler » de la fenêtre Easy MCP.
    changes: (() => { try { return loadChanges().reverse().slice(0, 8).map(c => ({ id: c.id, ts: c.ts, summary: c.summary, undone: c.undone })); } catch (e) { return [{ id: 0, ts: new Date().toISOString(), summary: e.message, undone: true }]; } })()
  };
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Easy MCP</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cinzel+Decorative:wght@700;900&family=Cinzel:wght@600;700;900&family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    color-scheme: dark light;
    --bg: #0d0c0a;
    --card: #151311;
    --card-elevated: #1a1715;
    --border: #29241f;
    --border-hover: #423930;
    --text: #f5f0eb;
    --muted: #96897b;
    --gold: #f59e0b;
    --flame: #ea580c;
    --flame-dark: #9a2c04;
    --ok: #22c55e;
    --err: #ef4444;
    --accent-glow: rgba(234, 88, 12, 0.18);
    --gold-glow: rgba(245, 158, 11, 0.15);
    --input-bg: #100f0d;
    --radius: 14px;
    --radius-sm: 8px;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #faf7f2;
      --card: #ffffff;
      --card-elevated: #fcfbfa;
      --border: #e8e0d5;
      --border-hover: #cbbfb0;
      --text: #1d1916;
      --muted: #847566;
      --input-bg: #f5f0e8;
      --accent-glow: rgba(234, 88, 12, 0.08);
      --gold-glow: rgba(245, 158, 11, 0.08);
    }
  }

  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
    min-height: 100vh;
    padding: 36px 20px 60px;
    background-image: 
      radial-gradient(ellipse 60% 40% at 50% -10%, rgba(234, 88, 12, 0.12), transparent 70%),
      radial-gradient(circle at 10% 20%, rgba(245, 158, 11, 0.04), transparent 40%);
  }

  .container {
    max-width: 960px;
    margin: 0 auto;
  }

  /* Hero Section */
  .hero {
    text-align: center;
    padding: 10px 0 32px;
    position: relative;
  }
  .hero-badge {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 5px 14px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--gold);
    box-shadow: 0 2px 10px var(--gold-glow);
    margin-bottom: 14px;
  }
  .hero-badge .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 8px var(--ok);
    animation: pulse 2.2s infinite ease-in-out;
  }
  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.85); }
  }

  /* Mortal Kombat Inspired Title */
  .logo-mk {
    font-family: 'Cinzel Decorative', 'Cinzel', serif;
    font-size: 42px;
    font-weight: 900;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    background: linear-gradient(180deg, #FFF7ED 0%, #FDE68A 25%, #F59E0B 55%, #D9480F 82%, #7C1D05 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    filter: drop-shadow(0 4px 18px rgba(217, 72, 15, 0.35));
    line-height: 1.1;
    margin-bottom: 10px;
    position: relative;
    display: inline-block;
  }
  .logo-mk::after {
    content: '';
    position: absolute;
    bottom: -6px;
    left: 20%;
    right: 20%;
    height: 1.5px;
    background: linear-gradient(90deg, transparent, var(--flame), var(--gold), transparent);
  }

  .hero-subtitle {
    font-size: 14.5px;
    font-weight: 500;
    color: var(--muted);
    letter-spacing: 0.02em;
    margin-top: 14px;
  }
  .hero-subtitle strong {
    color: var(--text);
    font-weight: 600;
  }
  .hero-subtitle .glow-text {
    background: linear-gradient(135deg, #F59E0B, #EA580C);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    font-weight: 700;
  }

  /* Grid Layout (Desktop 2-column) */
  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 16px;
  }
  .span-full {
    grid-column: 1 / -1;
  }
  @media (max-width: 720px) {
    .grid { grid-template-columns: 1fr; }
    .span-full { grid-column: auto; }
    .logo-mk { font-size: 32px; letter-spacing: 0.12em; }
  }

  /* Cards */
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 22px;
    transition: all 0.2s ease;
    position: relative;
    box-shadow: 0 4px 20px rgba(0,0,0,0.15);
  }
  .card:hover {
    border-color: var(--border-hover);
    box-shadow: 0 6px 24px var(--accent-glow);
  }
  .card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 16px;
  }
  .card-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .card-title svg {
    color: var(--gold);
    width: 14px;
    height: 14px;
  }

  /* Input & Button Groups */
  .input-row {
    display: flex;
    gap: 8px;
  }
  .input-text {
    flex: 1;
    min-width: 0;
    padding: 11px 14px;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px;
    outline: none;
    transition: border-color 0.15s, box-shadow 0.15s;
  }
  .input-text:focus {
    border-color: var(--gold);
    box-shadow: 0 0 0 2px var(--gold-glow);
  }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    padding: 10px 18px;
    font-family: 'Plus Jakarta Sans', sans-serif;
    font-size: 12.5px;
    font-weight: 600;
    border-radius: var(--radius-sm);
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--card-elevated);
    color: var(--text);
    transition: all 0.15s ease;
    white-space: nowrap;
    text-decoration: none;
  }
  .btn:hover {
    background: var(--border-hover);
    transform: translateY(-1px);
  }
  .btn-primary {
    background: linear-gradient(135deg, #f59e0b, #d9480f);
    border-color: #d9480f;
    color: #fff;
    box-shadow: 0 2px 10px rgba(217, 72, 15, 0.3);
  }
  .btn-primary:hover {
    background: linear-gradient(135deg, #fbbf24, #ea580c);
    box-shadow: 0 4px 14px rgba(217, 72, 15, 0.45);
  }

  /* Quick Connect Connectors Strip */
  .connectors-strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px;
    margin-top: 14px;
  }
  .connector-card {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 11px 15px;
    border-radius: var(--radius-sm);
    background: var(--card-elevated);
    border: 1px solid var(--border);
    color: var(--text);
    text-decoration: none;
    transition: all 0.15s ease;
  }
  .connector-card:hover {
    transform: translateY(-2px);
    border-color: var(--gold);
    box-shadow: 0 4px 14px rgba(0,0,0,0.25);
  }
  .connector-card svg {
    width: 22px;
    height: 22px;
    flex-shrink: 0;
  }
  .connector-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .connector-info .c-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--text);
    line-height: 1.2;
  }
  .connector-info .c-step {
    font-size: 10px;
    color: var(--muted);
    margin-top: 3px;
    letter-spacing: 0.02em;
    font-family: 'JetBrains Mono', monospace;
  }

  /* Recent Projects */
  .recents-label {
    font-size: 10.5px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--muted);
    margin: 16px 0 8px;
  }
  .recent-item {
    display: flex;
    align-items: center;
    width: 100%;
    text-align: left;
    padding: 9px 12px;
    margin-bottom: 5px;
    background: var(--input-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    color: var(--text);
    font-family: 'JetBrains Mono', monospace;
    font-size: 11.5px;
    cursor: pointer;
    transition: all 0.15s;
  }
  .recent-item:hover {
    background: var(--card-elevated);
    border-color: var(--muted);
  }
  .recent-item.active {
    border-color: var(--gold);
    background: rgba(245, 158, 11, 0.08);
  }
  .recent-item .tag {
    margin-left: auto;
    font-family: 'Plus Jakarta Sans', sans-serif;
    font-size: 9px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #fff;
    padding: 2px 7px;
    background: linear-gradient(135deg, #f59e0b, #ea580c);
    border-radius: 4px;
  }

  /* Toggle Settings */
  .toggle-group {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .toggle-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .toggle-item:last-child {
    border-bottom: none;
    padding-bottom: 0;
  }
  .toggle-item:first-child {
    padding-top: 0;
  }
  .toggle-meta .t-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
  }
  .toggle-meta .t-desc {
    font-size: 11.5px;
    color: var(--muted);
    margin-top: 2px;
  }

  /* Hover tooltip on toggle rows */
  .toggle-item { position: relative; }
  .toggle-item[data-tip]:hover::after {
    content: attr(data-tip);
    position: absolute;
    left: 0;
    bottom: calc(100% + 6px);
    max-width: 320px;
    background: var(--card, #171512);
    color: var(--text);
    border: 1px solid rgba(245,158,11,.45);
    border-radius: 10px;
    padding: 8px 10px;
    font-size: 11.5px;
    line-height: 1.45;
    box-shadow: 0 10px 30px rgba(0,0,0,.45);
    z-index: 50;
    pointer-events: none;
  }

  /* First-visit intro */
  #introOverlay {
    position: fixed; inset: 0; z-index: 1000;
    background: rgba(0,0,0,.55);
    display: none; align-items: center; justify-content: center;
    padding: 16px;
  }
  #introCard {
    max-width: 560px; width: 100%;
    background: var(--card, #171512);
    border: 1px solid rgba(245,158,11,.45);
    border-radius: 16px;
    padding: 22px 24px;
    box-shadow: 0 16px 48px rgba(0,0,0,.5);
  }
  #introCard h2 { font-size: 18px; margin: 0 0 12px; color: var(--text); }
  #introCard p { font-size: 13px; line-height: 1.55; color: var(--muted); margin: 0 0 10px; }
  #introCard strong { color: var(--text); }

  /* Switch */
  .switch {
    position: relative;
    width: 44px;
    height: 24px;
    flex-shrink: 0;
    margin-left: 14px;
  }
  .switch input {
    opacity: 0;
    width: 0;
    height: 0;
  }
  .slider {
    position: absolute;
    cursor: pointer;
    inset: 0;
    background: var(--border);
    border-radius: 24px;
    transition: background 0.2s ease;
  }
  .slider::before {
    content: '';
    position: absolute;
    width: 18px;
    height: 18px;
    left: 3px;
    bottom: 3px;
    background: #fff;
    border-radius: 50%;
    transition: transform 0.2s ease;
    box-shadow: 0 1px 3px rgba(0,0,0,0.3);
  }
  .switch input:checked + .slider {
    background: linear-gradient(135deg, var(--gold), var(--flame));
  }
  .switch input:checked + .slider::before {
    transform: translateX(20px);
  }
  .switch.danger input:checked + .slider {
    background: var(--err);
  }

  /* Warning Bar */
  .danger-alert {
    display: none;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid var(--err);
    border-radius: var(--radius);
    padding: 13px 18px;
    font-size: 12.5px;
    color: #fca5a5;
    margin-bottom: 16px;
    line-height: 1.5;
  }

  /* Telemetry Grid */
  .telemetry-row {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    text-align: center;
  }
  .telemetry-col {
    padding: 6px 12px;
  }
  .telemetry-col:not(:last-child) {
    border-right: 1px solid var(--border);
  }
  .telemetry-val {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--text);
  }
  .telemetry-lbl {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--muted);
    margin-top: 3px;
  }

  /* Background jobs */
  .jobs-panel {
    display: none;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }
  th, td {
    padding: 9px 12px;
    text-align: left;
    border-bottom: 1px solid var(--border);
  }
  th {
    color: var(--muted);
    font-weight: 700;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }

  #msg {
    color: var(--err);
    font-size: 12px;
    margin-top: 6px;
    min-height: 16px;
  }
</style>
</head>
<body>
<div class="container">
  
  <!-- Hero Section -->
  <header class="hero">
    <div class="hero-badge">
      <span class="status-dot"></span>
      <span id="statusLine">INITIALIZING...</span>
    </div>
    <br>
    <div class="logo-mk">EASY MCP</div>
    <p class="hero-subtitle">
      Double your quota with <span class="glow-text">Antigravity</span>, <span class="glow-text">Claude Code</span>, <span class="glow-text">Codex</span> and more
    </p>
  </header>

  <!-- Danger banner if jail disabled -->
  <div class="danger-alert" id="jailWarn">
    <strong>⚠ CRITICAL SECURITY ALERT:</strong> Folder jail is completely disabled (<kbd>--dangerously-skip-jail</kbd>). Connected AI clients have unrestrained read, write, and command execution access to the entire file system.
  </div>

  <div class="grid">

    <!-- Card 1: MCP Tunnel Endpoint & Integrations (Full Width) -->
    <div class="card span-full">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
          Direct MCP Tunnel Endpoint
        </div>
        <span style="font-size: 11px; color: var(--muted);" id="stUptime">⏱ Uptime: --</span>
      </div>

      <div class="input-row">
        <input type="text" class="input-text" id="mcpUrl" readonly value="(establishing tunnel...)">
        <button class="btn btn-primary" onclick="copyEl('mcpUrl', this)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
          Copy Link
        </button>
      </div>

      <div style="display:flex; align-items:center; gap:10px; margin-top:12px; flex-wrap:wrap;">
        <span style="font-size:12px; color:var(--muted);">Tunnel:</span>
        <div style="display:inline-flex; border:1px solid var(--border); border-radius:10px; overflow:hidden;">
          <button id="tunCloudflare" onclick="setTunnel('cloudflare')" style="padding:7px 14px; font-size:12.5px; border:none; cursor:pointer; background:transparent; color:inherit;">Cloudflare</button>
          <button id="tunFunnel" onclick="setTunnel('funnel')" style="padding:7px 14px; font-size:12.5px; border:none; cursor:pointer; background:transparent; color:inherit;">Tailscale · persistent link</button>
        </div>
        <span id="tunError" style="font-size:12px; color:#e5484d;"></span>
      </div>

      <div class="connectors-strip">
        <!-- Claude Web / Plugins -->
        <a class="connector-card" href="https://claude.ai/plugins" target="_blank" title="Add custom MCP connector to Claude">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#D97757"/><path d="M12 4.5l1.8 5.4h5.7l-4.6 3.4 1.8 5.5-4.7-3.4-4.7 3.4 1.8-5.5-4.6-3.4h5.7z" fill="#FFF"/></svg>
          <div class="connector-info">
            <span class="c-name">Claude Plugins</span>
            <span class="c-step">Add › Add custom connector</span>
          </div>
        </a>

        <!-- ChatGPT Plugins -->
        <a class="connector-card" href="https://chatgpt.com/plugins" target="_blank" title="Add custom MCP server to ChatGPT">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#10A37F"/><path d="M12 4a8 8 0 0 0-8 8c0 4.42 3.58 8 8 8s8-3.58 8-8a8 8 0 0 0-8-8zm0 2.5a5.5 5.5 0 0 1 5.5 5.5c0 1.25-.42 2.4-1.12 3.33l1.82 1.05a7.5 7.5 0 0 0-6.2-9.88V6.5zm-5.5 5.5a5.5 5.5 0 0 1 3.33-5.06V4.84a7.5 7.5 0 0 0-5.33 7.16h2zm3.33 5.06a5.5 5.5 0 0 1-3.33-5.06H4.5a7.5 7.5 0 0 0 9.77 7.02l-1.05-1.82a5.47 5.47 0 0 1-3.39-.14z" fill="#FFF"/></svg>
          <div class="connector-info">
            <span class="c-name">ChatGPT Plugins</span>
            <span class="c-step">Add › Add custom MCP server</span>
          </div>
        </a>

        <!-- Gemini Connectors -->
        <a class="connector-card" href="https://gemini.google.com/customize/connectors" target="_blank" title="Add connector to Gemini">
          <svg viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="5" fill="#1E293B"/><path d="M12 3C12 7.97 7.97 12 3 12C7.97 12 12 16.03 12 21C12 16.03 16.03 12 21 12C16.03 12 12 7.97 12 3Z" fill="url(#geminiGrad)"/><defs><linearGradient id="geminiGrad" x1="3" y1="3" x2="21" y2="21"><stop stop-color="#4285F4"/><stop offset="0.5" stop-color="#9B72CB"/><stop offset="1" stop-color="#D96570"/></linearGradient></defs></svg>
          <div class="connector-info">
            <span class="c-name">Gemini Connectors</span>
            <span class="c-step">Add connector</span>
          </div>
        </a>
      </div>
    </div>

    <!-- Card 2: Active Workspace (Left Column) -->
    <div class="card">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
          Active Project Workspace
        </div>
      </div>

      <div class="input-row">
        <input type="text" class="input-text" id="projectPath" placeholder="C:\\path\\to\\project" onkeydown="if(event.key==='Enter') setProject()">
        <button class="btn" id="pickBtn" onclick="pickFolder(this)">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-6l-2-2H5a2 2 0 0 0-2 2z"/></svg>
          Browse
        </button>
      </div>

      <div class="recents-label">Recent Workspaces</div>
      <div id="recent"></div>
      <div id="msg"></div>
    </div>

    <!-- Card 3: Security & Policies (Right Column) -->
    <div class="card">
      <div class="card-header">
        <div class="card-title">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          Security & Access Policies
        </div>
      </div>

      <div class="toggle-group">
        <div class="toggle-item" data-tip="The AI can read and search files but cannot write, edit or delete anything. Good for code review and Q&A sessions.">
          <div class="toggle-meta">
            <div class="t-title">Read-Only Mode</div>
            <div class="t-desc">Prohibits all file writes and deletions</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="togReadOnly" onchange="saveSetting('readOnly', this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="Shell is off by default. The model reasons and searches on its own cloud VM; Easy MCP only syncs files. Turn shell on only for local test runs or builds — the model will ask when it needs it.">
          <div class="toggle-meta">
            <div class="t-title">Disable Shell Execution</div>
            <div class="t-desc">Shell is OFF by default. Models reason and search on their own cloud VMs — Easy MCP only syncs files. Turn shell on only when the model needs to run tests or a build on this machine.</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="togDisableShell" onchange="saveSetting('disableShell', this.checked)">
            <span class="slider"></span>
          </label>
        </div>

        <div class="toggle-item" data-tip="Removes the folder jail: the AI can reach the whole filesystem instead of just the project folder. Only for isolated VMs or a VPS. Dangerous on your main machine.">
          <div class="toggle-meta">
            <div class="t-title" style="color: var(--err);">⚠ Disable Folder Jail</div>
            <div class="t-desc">Allows AI to access the entire filesystem instead of just the project folder. <strong>Dangerous.</strong></div>
          </div>
          <label class="switch danger">
            <input type="checkbox" id="togSkipJail" onchange="toggleJail(this.checked)">
            <span class="slider"></span>
          </label>
        </div>
      </div>

      <div class="telemetry-row">
        <div class="telemetry-col">
          <div class="telemetry-val" id="stCalls">0</div>
          <div class="telemetry-lbl">Total Calls</div>
        </div>
        <div class="telemetry-col">
          <div class="telemetry-val" id="stErrors">0</div>
          <div class="telemetry-lbl">Errors Encountered</div>
        </div>
        <div class="telemetry-col">
          <div class="telemetry-val" id="stSessions">0</div>
          <div class="telemetry-lbl">Active Sessions</div>
        </div>
        <div class="telemetry-col">
          <div class="telemetry-val" id="stTools">18</div>
          <div class="telemetry-lbl">Registered Tools</div>
        </div>
      </div>
    </div>

    <!-- Card 5: Background Jobs (Conditionally shown) -->
    <div class="card span-full jobs-panel" id="jobsCard">
      <div class="card-header">
        <div class="card-title">Active Background Jobs</div>
      </div>
      <table><tbody id="jobsBody"></tbody></table>
    </div>

    <!-- Share AI Slot promo (dismissible banner, bottom-right) -->
    <div id="slotPromo" style="position:fixed;right:16px;bottom:16px;width:300px;max-width:calc(100vw - 32px);z-index:999;background:var(--card,#171512);border:1px solid rgba(245,158,11,.45);border-radius:14px;padding:14px 16px;box-shadow:0 10px 30px rgba(0,0,0,.45);">
      <button onclick="closeSlotPromo()" title="Close" style="position:absolute;top:6px;right:10px;background:none;border:none;color:inherit;font-size:16px;cursor:pointer;opacity:.7;">×</button>
      <div style="font-size:14px;font-weight:700;padding-right:18px;">Need a Google family slot or an AI subscription? Got a spare one to sell?</div>
      <div style="margin-top:6px;font-size:12.5px;opacity:.85;">From $1/month, varies by country — every family member gets their own Gemini quota.</div>
      <a href="https://mrkaylabs.github.io/share-ai-slot/" target="_blank" rel="noopener" style="display:inline-block;margin-top:10px;padding:8px 18px;border-radius:999px;background:linear-gradient(90deg,#f59e0b,#ea580c);color:#fff;font-weight:700;text-decoration:none;font-size:13px;">Share AI Slot →</a>
    </div>

  </div>
</div>

<!-- First-visit intro -->
<div id="introOverlay">
  <div id="introCard">
    <h2>Welcome to Easy MCP</h2>
    <p>Easy MCP connects this folder to your web AI through the <strong>built-in MCP connector</strong> of Gemini, Claude or ChatGPT — the standard, official way those clients talk to tools. <strong>No wrapper, no proxy, no browser automation, no cookies, no login scraping.</strong> You chat in the web AI yourself; the model calls these tools through its own connector.</p>
    <p>What the tools do is replace manual hand operations: reading a file, editing code, listing a folder — the same things you would copy-paste by hand, automated.</p>
    <p>All reasoning and web search happen on the model's cloud infrastructure. <strong>Nothing runs on this machine unless you grant it:</strong> file access is jailed to your project folder, and shell is off by default — it is almost only needed to run tests, and the model will ask when it does.</p>
    <p>Keep your MCP link private — it is the key to this folder.</p>
    <button class="btn" onclick="closeIntro()" style="margin-top:6px;padding:9px 22px;">Got it</button>
  </div>
</div>

<script>
const ADMIN = '__EASY_MCP_ADMIN__';
const q = '';

function esc(s){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function copyEl(id, btn){
  const el = document.getElementById(id);
  el.select();
  navigator.clipboard.writeText(el.value).then(() => {
    const orig = btn.innerHTML;
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"/></svg> Copied!';
    setTimeout(() => { btn.innerHTML = orig; }, 1400);
  });
}

async function setTunnel(mode){
  document.getElementById('mcpUrl').value = '(switching tunnel...)';
  await fetch('/api/set-tunnel' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ mode })
  });
  tick();
}

async function setProject(pathOverride){
  const p = pathOverride || document.getElementById('projectPath').value.trim();
  if (!p) return;
  const res = await fetch('/api/set-project' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ path: p })
  });
  const d = await res.json();
  document.getElementById('msg').textContent = d.success ? '' : (d.error || 'Failed to update folder');
  tick();
}

async function pickFolder(btn){
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = 'Browsing...';
  document.getElementById('msg').textContent = '';
  const hintTimer = setTimeout(() => {
    document.getElementById('msg').textContent = 'Dialog open — check your taskbar if you don\\'t see it, or paste a path directly.';
  }, 5000);
  try {
    const res = await fetch('/api/pick-folder' + q, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: '{}'
    });
    const d = await res.json();
    if (d.success) {
      document.getElementById('msg').textContent = '';
    } else if (d.status === 'cancelled') {
      document.getElementById('msg').textContent = '';
    } else if (d.status === 'busy') {
      document.getElementById('msg').textContent = 'Folder picker is already open — check your taskbar.';
    } else {
      document.getElementById('msg').textContent = 'Couldn\\'t open folder picker. Please paste the folder path directly.';
    }
  } catch (e) {
    document.getElementById('msg').textContent = 'Folder picker failed';
  }
  clearTimeout(hintTimer);
  btn.disabled = false;
  btn.innerHTML = orig;
  tick();
}

async function saveSetting(key, value){
  try {
    const body = {};
    body[key] = value;
    await fetch('/api/settings' + q, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
      body: JSON.stringify(body)
    });
    tick();
  } catch (e) {
    console.error('Settings update failed', e);
  }
}

async function toggleJail(checked){
  if (checked) {
    const yes = confirm(
      '⚠ DANGEROUS: This will disable the folder jail.\\n\\n' +
      'Connected AI clients will be able to read, write, and execute commands ANYWHERE on this machine — not just inside the project folder.\\n\\n' +
      'Are you absolutely sure?'
    );
    if (!yes) {
      document.getElementById('togSkipJail').checked = false;
      return;
    }
  }
  await saveSetting('skipJail', checked);
}

async function stopJob(id){
  await fetch('/api/stop-job' + q, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': ADMIN },
    body: JSON.stringify({ id })
  });
  tick();
}

function fmtUptime(s){
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s/60) + 'm ' + (s%60) + 's';
  return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
}

async function tick(){
  try {
    const res = await fetch('/api/dashboard' + q, { headers: { 'X-Easy-Mcp-Admin': ADMIN } });
    const d = await res.json();
    
    // Status line in badge
    const badgeParts = ['ONLINE', 'v' + (d.version || '?'), d.project];
    if (d.readOnly) badgeParts.push('READ-ONLY');
    if (d.disableShell) badgeParts.push('SHELL OFF');
    if (d.skipJail) badgeParts.push('JAIL BYPASSED');
    document.getElementById('statusLine').textContent = badgeParts.join(' · ');

    document.getElementById('jailWarn').style.display = d.skipJail ? 'block' : 'none';
    document.getElementById('togReadOnly').checked = d.readOnly;
    document.getElementById('togDisableShell').checked = d.disableShell;
    document.getElementById('togSkipJail').checked = d.skipJail;

    document.getElementById('mcpUrl').value = d.mcpUrl || '(tunnel starting...)';
    const tc = document.getElementById('tunCloudflare'), tf = document.getElementById('tunFunnel');
    if (tc && tf) {
      const on = 'background:var(--accent, #6c5ce7); color:#fff; font-weight:600;';
      const off = 'background:transparent; color:inherit; font-weight:400;';
      tc.style.cssText += (d.tunnelMode === 'cloudflare' ? on : off);
      tf.style.cssText += (d.tunnelMode === 'funnel' ? on : off);
    }
    const te = document.getElementById('tunError');
    if (te) te.textContent = d.tunnelError || '';
    
    const pp = document.getElementById('projectPath');
    if (document.activeElement !== pp) pp.value = d.project;

    // Recents
    document.getElementById('recent').innerHTML = d.recentProjects.slice(0, 5).map(p =>
      '<button class="recent-item' + (p === d.project ? ' active' : '') + '" onclick="setProject(' + JSON.stringify(p).replace(/"/g, '&quot;') + ')">' +
      esc(p) + (p === d.project ? '<span class="tag">CURRENT</span>' : '') +
      '</button>'
    ).join('');

    // Telemetry
    document.getElementById('stUptime').textContent = '⏱ Uptime: ' + fmtUptime(d.uptimeSec);
    const elCalls = document.getElementById('stCalls'); if (elCalls) elCalls.textContent = d.totalCalls;
    document.getElementById('stErrors').textContent = d.totalErrors;
    document.getElementById('stSessions').textContent = d.sseSessions;
    document.getElementById('stTools').textContent = d.toolsCount;

    // Background jobs
    const jobsCard = document.getElementById('jobsCard');
    jobsCard.style.display = d.jobs.length ? 'block' : 'none';
    document.getElementById('jobsBody').innerHTML = d.jobs.map(j =>
      '<tr><td>' + esc(j.id) + '</td><td><code>' + esc(j.command) + '</code></td><td>' + esc(j.status) + '</td><td>' +
      (j.status === 'running' ? '<button class="btn" style="padding:4px 10px;font-size:11px;" onclick="stopJob(\\'' + j.id + '\\')">Stop</button>' : '') +
      '</td></tr>'
    ).join('');

  } catch (e) {
    document.getElementById('statusLine').textContent = 'SERVER DISCONNECTED';
  }
}

function closeSlotPromo(){
  document.getElementById('slotPromo').style.display = 'none';
}

function closeIntro(){
  try { localStorage.setItem('emcp-intro-seen', '1'); } catch (e) {}
  document.getElementById('introOverlay').style.display = 'none';
}
try {
  if (!localStorage.getItem('emcp-intro-seen')) document.getElementById('introOverlay').style.display = 'flex';
} catch (e) {}

tick();
setInterval(tick, 2000);
</script>
</body>
</html>`;

// OAuth client/token stores (persisted with hashed secrets — the master
// TOKEN is never handed out by /oauth/register or /oauth/token anymore).
const oauthClientsFile = path.join(easyMcpHome, 'oauth-clients.json');
const oauthTokensFile = path.join(easyMcpHome, 'oauth-tokens.json');
function loadOAuthStore(file) { try { return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))); } catch { return new Map(); } }
const oauthClients = loadOAuthStore(oauthClientsFile); // client_id -> { secretHash, redirect_uris, authMethod, createdAt }
const oauthTokens = loadOAuthStore(oauthTokensFile);   // sha256(token) -> { type, clientId, exp, createdAt }
function saveOAuth() {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    for (const [file, map] of [[oauthClientsFile, oauthClients], [oauthTokensFile, oauthTokens]]) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
  } catch {}
}
function pruneOAuthClients() {
  if (oauthClients.size <= 100) return;
  const sorted = [...oauthClients.entries()].sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  for (const [id] of sorted.slice(0, oauthClients.size - 100)) oauthClients.delete(id);
}
const registerHits = [];
function registerRateOk() {
  const now = Date.now();
  while (registerHits.length && registerHits[0] < now - 60000) registerHits.shift();
  if (registerHits.length >= 20) return false;
  registerHits.push(now);
  return true;
}
function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname);
  } catch { return false; }
}
const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  // Token-in-path form: /mcp/<token> (one-paste link, no '?' for strict URL fields)
  const pathTokenMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
  if (pathTokenMatch) {
    try { req._pathToken = decodeURIComponent(pathTokenMatch[1]); } // durci: bad %-escape crashed Node
    catch { res.writeHead(400); return res.end(); }
    url.pathname = '/mcp';
  }

  // Browser-to-localhost hardening: block Private Network Access preflights,
  // DNS-rebinding Host headers, and cross-site form/fetch posts to loopback.
  if (req.headers['access-control-request-private-network'] === 'true') { res.writeHead(403); return res.end(); }
  if (!hostAllowed(req)) { res.writeHead(403); return res.end(); }
  if (isLoopbackHost(req.headers.host) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); return res.end(); }

  // CORS only where web MCP clients need it — never on /oauth/* or /api/*,
  // and never a reflected origin (that let any website read responses).
  const corsPath = url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname.startsWith('/.well-known/');
  if (corsPath) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-easy-mcp-token, mcp-protocol-version, mcp-method, mcp-name, *');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, *');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    const isAdminRoute = url.pathname === '/' || url.pathname === '/dashboard' || url.pathname.startsWith('/api/');
    if (isAdminRoute) {
      // Dashboard control plane: local browser only — never through the
      // tunnel, never with an MCP/OAuth token.
      if (!isLocalAdminRequest(req)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname) && !authorized(req, url)) {
      if (url.pathname === '/mcp' && OAUTH_ENABLED) {
        const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      }
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        scopes_supported: ['mcp', 'mcp:read', 'mcp:write'],
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none']
      });
    }

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        bearer_methods_supported: ['header']
      });
    }

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      const base = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      return sendJson(res, 200, {
        resource: `${base}${suffix}`,
        authorization_servers: [base],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp']
      });
    }

    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      if (!registerRateOk()) return sendJson(res, 429, { error: 'rate_limited', error_description: 'Too many registrations, try again in a minute' });
      let meta = {};
      try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
      const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
      const redirectUris = rawUris.filter(u => validRedirectUri(u));
      if (rawUris.length && !redirectUris.length) {
        return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http loopback)' });
      }
      const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method) ? meta.token_endpoint_auth_method : 'client_secret_post';
      const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
      const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
      oauthClients.set(clientId, { secretHash: clientSecret ? sha256hex(clientSecret) : '', redirect_uris: redirectUris, authMethod, createdAt: Date.now() });
      pruneOAuthClients();
      saveOAuth();
      const out = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: authMethod,
        scope: 'mcp'
      };
      if (clientSecret) out.client_secret = clientSecret;
      return sendJson(res, 201, out);
    }

    if (url.pathname === '/oauth/authorize') {
      const redirectUri = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state') || '';
      const clientId = url.searchParams.get('client_id') || '';
      const client = oauthClients.get(clientId);
      if (redirectUri) {
        if (!client) return sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' });
        if (url.searchParams.get('response_type') !== 'code') return sendJson(res, 400, { error: 'unsupported_response_type' });
        const challenge = url.searchParams.get('code_challenge') || '';
        if (!challenge && client.authMethod === 'none') return sendJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge (PKCE) is required for public clients' });
        const uriOk = client.redirect_uris.length ? client.redirect_uris.includes(redirectUri) : validRedirectUri(redirectUri);
        if (!uriOk) return sendJson(res, 400, { error: 'invalid_redirect_uri' });
        const code = crypto.randomBytes(32).toString('hex');
        oauthCodes.set(code, {
          exp: Date.now() + 600000,
          challenge,
          method: url.searchParams.get('code_challenge_method') || 'S256',
          clientId,
          redirectUri
        });
        if (oauthCodes.size > 100) { for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); } }
        const target = new URL(redirectUri);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        const issBase = publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        target.searchParams.set('iss', issBase);
        res.writeHead(302, { Location: target.toString() });
        return res.end();
      }
      return sendJson(res, 200, { status: 'authorized' });
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const raw = await readBody(req, 65536);
      const form = new URLSearchParams(raw);
      let secret = form.get('client_secret') || '';
      let clientId = form.get('client_id') || '';
      const basic = req.headers.authorization || '';
      if (basic.startsWith('Basic ')) {
        try {
          const [id, ...rest] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
          if (!clientId) clientId = id;
          if (!secret) secret = rest.join(':');
        } catch {}
      }
      const grantType = form.get('grant_type') || 'authorization_code';
      const mintTokens = (cid, keepRefresh) => {
        const access = 'emcp_at_' + crypto.randomBytes(32).toString('hex');
        oauthTokens.set(sha256hex(access), { type: 'access', clientId: cid, exp: Date.now() + 86400000, createdAt: Date.now() });
        let refresh = keepRefresh;
        if (!refresh) {
          refresh = 'emcp_rt_' + crypto.randomBytes(32).toString('hex');
          oauthTokens.set(sha256hex(refresh), { type: 'refresh', clientId: cid, exp: 0, createdAt: Date.now() });
        }
        saveOAuth();
        return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: 'mcp' };
      };
      if (grantType === 'refresh_token') {
        const rt = form.get('refresh_token') || '';
        // Legacy: connections made before this patch hold the master token as
        // their refresh token. Accept it (it already grants /mcp access) and
        // hand back an opaque access token, keeping the same refresh token.
        if (rt && safeEqual(rt, TOKEN)) return sendJson(res, 200, mintTokens(clientId || 'legacy', TOKEN));
        const rec = oauthTokens.get(sha256hex(rt));
        if (!rec || rec.type !== 'refresh') {
          return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
        }
        const client = oauthClients.get(rec.clientId);
        if (client && client.authMethod !== 'none' && !safeEqual(sha256hex(secret), client.secretHash)) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Client secret mismatch' });
        }
        return sendJson(res, 200, mintTokens(rec.clientId, rt)); // non-rotating refresh token
      }
      const code = form.get('code') || '';
      const rec = oauthCodes.get(code);
      if (code) oauthCodes.delete(code); // single-use
      if (!rec || rec.exp < Date.now()) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown or expired code' });
      }
      if (clientId && rec.clientId !== clientId) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Code was issued to another client' });
      }
      const redirectUri = form.get('redirect_uri') || '';
      if (redirectUri && rec.redirectUri && redirectUri !== rec.redirectUri) {
        return sendJson(res, 401, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }
      let pkceOk = !rec.challenge;
      if (rec.challenge) {
        const verifier = form.get('code_verifier') || '';
        pkceOk = !!verifier && safeEqual(rec.method === 'plain' ? verifier : crypto.createHash('sha256').update(verifier).digest('base64url'), rec.challenge);
      }
      const client = oauthClients.get(rec.clientId);
      let secretOk = !client || client.authMethod === 'none';
      if (client && client.authMethod !== 'none') secretOk = safeEqual(sha256hex(secret), client.secretHash);
      if (!pkceOk || !secretOk) {
        return sendJson(res, 401, { error: 'invalid_client', error_description: 'PKCE verifier or client secret mismatch' });
      }
      return sendJson(res, 200, mintTokens(rec.clientId, ''));
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      // no-store: the page embeds a per-process admin secret; a cached copy
      // from a previous run would silently break every dashboard action.
      // durci: the page embeds ADMIN_SECRET — require TOKEN (the launcher opens
      // /?token=…) so another local process can't read it, and forbid framing.
      if (!safeEqual(url.searchParams.get('token') || '', TOKEN)) return sendJson(res, 401, { error: 'Open the dashboard link printed by easy-mcp' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
      return res.end(DASHBOARD_HTML.replace('__EASY_MCP_ADMIN__', ADMIN_SECRET));
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      return sendJson(res, 200, dashboardData());
    }
    if (req.method === 'GET' && url.pathname === '/api/scene') {
      return sendJson(res, 200, sceneData(Number(url.searchParams.get('depuis')) || 0, url.searchParams.get('arbre') === '1'));
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const d = dashboardData();
      return sendJson(res, 200, { status: d.status, project: d.project, toolsCount: d.toolsCount, sseSessions: d.sseSessions, uptimeSec: d.uptimeSec });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const { path: p } = JSON.parse(await readBody(req) || '{}');
      // The container only has the original folder mounted at SANDBOX_DIR.
      if (SANDBOX) return sendJson(res, 400, { success: false, error: 'Sandbox mode: the project folder is fixed by the start shortcut' });
      try { setProject(p); return sendJson(res, 200, { success: true, project: projectRoot }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative({ signal: ac.signal });
      if (result.status === 'ok') {
        if (SANDBOX) return sendJson(res, 400, { success: false, error: 'Sandbox mode: the project folder is fixed by the start shortcut' });
        try { setProject(result.path); return sendJson(res, 200, { success: true, status: 'ok', project: projectRoot }); }
        catch (err) { return sendJson(res, 400, { success: false, status: 'error', error: err.message }); }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
    }
    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const { mode } = JSON.parse(await readBody(req) || '{}');
      try {
        await setTunnel(mode);
        return sendJson(res, 200, { success: !tunnelError, tunnelMode, publicUrl: publicUrl || null, error: tunnelError || null });
      } catch (err) {
        return sendJson(res, 200, { success: false, tunnelMode, error: err.message });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/set-public-url') {
      const { url: u } = JSON.parse(await readBody(req) || '{}');
      const clean = String(u || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\//.test(clean)) return sendJson(res, 400, { success: false, error: 'url must be https://...' });
      publicUrl = clean;
      return sendJson(res, 200, { success: true, publicUrl });
    }
    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return sendJson(res, 200, { readOnly: READ_ONLY, disableShell: DISABLE_SHELL, skipJail: SKIP_JAIL });
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = JSON.parse(await readBody(req) || '{}');
      if (typeof body.readOnly === 'boolean') READ_ONLY = body.readOnly;
      if (typeof body.disableShell === 'boolean') DISABLE_SHELL = body.disableShell;
      if (typeof body.skipJail === 'boolean') SKIP_JAIL = body.skipJail;   // jamais retenu : sortir du dossier reste un choix de la séance
      saveConfig({ readOnly: READ_ONLY, ...(SANDBOX ? {} : { disableShell: DISABLE_SHELL }) });
      return sendJson(res, 200, { success: true, readOnly: READ_ONLY, disableShell: DISABLE_SHELL, skipJail: SKIP_JAIL });
    }
    if (req.method === 'POST' && url.pathname === '/api/undo') {
      const { id } = JSON.parse(await readBody(req) || '{}');
      try { return sendJson(res, 200, { success: true, message: undoChange(id) }); }
      catch (err) { return sendJson(res, 200, { success: false, error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      const { id } = JSON.parse(await readBody(req) || '{}');
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      killJob(job);
      job.status = 'stopped';
      return sendJson(res, 200, { success: true });
    }
    if (req.method === 'POST' && url.pathname === '/call') {
      const { name, arguments: toolArgs } = JSON.parse(await readBody(req) || '{}');
      try { return sendJson(res, 200, { success: true, result: await callTool(name, toolArgs) }); }
      catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const raw = await readBody(req);
      let parsed;
      try { parsed = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const isInit = messages.some(m => m && m.method === 'initialize');
      let sessionId = req.headers['mcp-session-id'];
      if (isInit) {
        sessionId = crypto.randomBytes(16).toString('hex');
        mcpSessions.set(sessionId, { createdAt: Date.now() });
      }
      const outs = [];
      for (const m of messages) {
        const out = await handleRpc(m);
        if (out) outs.push(out);
      }
      if (!outs.length) { res.writeHead(202); return res.end(); }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseId = url.searchParams.get('sessionId') || sessionId;
      const sseRes = sseId && sseSessions.get(sseId);
      if (sseRes) { try { sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`); } catch {} }
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      return res.end(body);
    }
    if (url.pathname === '/mcp' && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        // Plain GET (e.g. URL validators): answer with a JSON status so connectors can probe the endpoint.
        return sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          protocolVersion: '2025-03-26',
          toolsCount: TOOLS.length,
          tools: TOOLS.map(t => t.name)
        });
      }
      // Legacy SSE transport: pad to flush proxy buffers, then send the endpoint event.
      if (req.socket) { req.socket.setKeepAlive(true, 10000); req.socket.setNoDelay(true); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const sseId = crypto.randomBytes(16).toString('hex');
      const sseToken = crypto.randomBytes(16).toString('hex');
      sseSessionTokens.set(sseId, sseToken);
      const endpointUri = `${proto}://${host}/mcp?sessionId=${sseId}&token=${sseToken}`;
      res.write(`: ${' '.repeat(4096)}\n\n`);
      res.write(`event: endpoint\ndata: ${endpointUri}\n\n`);
      sseSessions.set(sseId, res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); res.write('event: ping\ndata: {}\n\n'); } catch {} }, 20000);
      const cleanup = () => { clearInterval(ping); sseSessions.delete(sseId); sseSessionTokens.delete(sseId); };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) mcpSessions.delete(sessionId);
      res.writeHead(200);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/sse') {
      const sessionId = crypto.randomBytes(8).toString('hex');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      sseSessions.set(sessionId, res);
      const sseToken = crypto.randomBytes(16).toString('hex');
      sseSessionTokens.set(sessionId, sseToken);
      const q = TOKEN ? `?token=${sseToken}&sessionId=${sessionId}` : `?sessionId=${sessionId}`;
      res.write(`event: endpoint\ndata: /messages${q}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); sseSessions.delete(sessionId); sseSessionTokens.delete(sessionId); });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sseSessions.get(sessionId);
      const msg = JSON.parse(await readBody(req) || '{}');
      const out = await handleRpc(msg);
      if (out && sse) sse.write(`event: message\ndata: ${JSON.stringify(out)}\n\n`);
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.`);
    process.exit(1);
  }
  throw err;
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Easy MCP server on http://127.0.0.1:${PORT} — project: ${projectRoot}`);
  writeActivity();
  writeAdminFile();
  startTunnel(tunnelMode).catch(err => { tunnelError = err.message; });
  if (SKIP_JAIL) console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
  apercuServer.listen(0, '127.0.0.1', () => { apercuPort = apercuServer.address().port; });
});

// Aperçu du site pour la fenêtre Easy MCP : serveur à part, local seulement, jamais derrière le tunnel ; autre origine
// que la fenêtre (le code du projet n'y touche pas), adresse secrète, toujours enfermé dans le dossier, jamais .git ni secrets.
const APERCU_SECRET = crypto.randomBytes(16).toString('hex');
let apercuPort = 0, apercuErreur = '';
const MIME_APERCU = { '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' };
function cheminApercu(rel) {
  let abs = jailIn(projectRoot, rel || '.');
  if (estSecret(relOf(abs)) || relOf(abs).split('/').some(s => s.toLowerCase() === '.git')) throw new Error('refusé');
  if (fs.statSync(abs).isDirectory()) abs = path.join(abs, 'index.html');
  return abs;
}
const apercuServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1'), pre = `/${APERCU_SECRET}/`, refus = () => { res.writeHead(404); res.end(); };
  if (req.method !== 'GET' || req.headers.host !== `127.0.0.1:${apercuPort}` || !u.pathname.startsWith(pre)) return refus(); // Host : contre le rebinding DNS
  let abs; try { abs = cheminApercu(decodeURIComponent(u.pathname.slice(pre.length))); } catch { return refus(); }
  fs.readFile(abs, (err, buf) => {
    if (err) return refus();
    res.writeHead(200, { 'Content-Type': MIME_APERCU[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
});
apercuServer.on('error', e => { apercuErreur = `Aperçu indisponible : ${e.message}`; });
