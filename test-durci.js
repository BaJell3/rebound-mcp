// Test of the hardened Easy MCP (durci branch): local server, no tunnel, dummy project.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const SERVER = path.join(__dirname, 'server.js');
const PORT = 9497, TOKEN = 'a'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-test-'));
fs.mkdirSync(path.join(proj, '.git')); fs.writeFileSync(path.join(proj, 'hello.txt'), 'bonjour');
const registre = path.join(proj, 'registre.json');
fs.writeFileSync(registre, JSON.stringify({ outils: [
  { nom: 'OutilCite', type: 'script', sert_a: 'x', quand: 'y', mots: 'z', appel: 'a' },
  { nom: 'CarnetCite', type: 'carnet', sert_a: 'x', quand: 'y', appel: 'a' },
  { nom: 'OutilInterne', type: 'script', sert_a: 'x', quand: 'y', appel: 'a' }] }));
const srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT)], {
  env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', EASY_MCP_REGISTRE: registre, HOME: proj, USERPROFILE: proj }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
const B = `http://127.0.0.1:${PORT}`;
let sid = '', id = 0;
async function rpc(method, params, tok = TOKEN, extra = {}) {
  const r = await fetch(`${B}/mcp/${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}), ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  if (r.headers.get('mcp-session-id')) sid = r.headers.get('mcp-session-id');
  const t = await r.text(); const m = t.match(/\{[\s\S]*\}/);
  return { status: r.status, body: m ? JSON.parse(m[0]) : t };
}
const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); return JSON.stringify(r.body); };
(async () => {
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 300));
  const res = [];
  const ok = (n, c) => { res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n); };
  // 1. OAuth bypass closed
  const reg = await fetch(`${B}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://x.example/cb'], token_endpoint_auth_method: 'none' }) });
  ok(`OAuth register refusé sans jeton (HTTP ${reg.status})`, reg.status === 401);
  // 2. bad token refused, good token works
  ok('mauvais jeton refusé', (await rpc('initialize', {}, 'b'.repeat(48))).status === 401);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  ok(`bon jeton accepté (HTTP ${init.status})`, init.status === 200);
  const ins = init.body?.result?.instructions || '';
  ok('consigne : dossier Drive IA-Projets/<projet>', ins.includes('IA-Projets/' + path.basename(proj)));
  ok('consigne : AGENTS.md + outils citables, pas les internes', ins.includes('AGENTS.md') && ins.includes('OutilCite') && ins.includes('CarnetCite') && !ins.includes('OutilInterne'));
  await rpc('notifications/initialized', {});
  ok('lecture fichier', (await call('read_file', { path: 'hello.txt' })).includes('bonjour'));
  { const a = JSON.parse(fs.readFileSync(path.join(proj, '.easy-mcp', `activite-${PORT}.json`), 'utf8'));
    ok('fichier d\'activité : PID du serveur + dernier appel', a.pid === srv.pid && Date.now() - Date.parse(a.dernierAppel) < 10000 && a.tachesEnCours === 0); }
  // 3. jail + git internals
  ok('sortie du dossier refusée', /escapes/.test(await call('read_file', { path: '../x' })));
  ok('.GIT/CONFIG refusé', /blocked/i.test(await call('write_file', { path: '.GIT/CONFIG', content: 'x' })));
  ok('.git/commondir refusé', /blocked/i.test(await call('write_file', { path: '.git/commondir', content: 'x' })));
  { const g = await call('write_file', { path: '.gitattributes', content: 'x' }); console.log('GA', g); ok('.gitattributes refusé', /blocked/i.test(g)); }
  ok('flux ADS refusé', /not allowed/.test(await call('write_file', { path: 'hello.txt::$DATA', content: 'x' })));
  { const w = await call('write_file', { path: 'a.txt', content: 'x' }); console.log('W', w); ok('écriture normale (premier changement du projet, sans erreur)', fs.existsSync(path.join(proj, 'a.txt')) && /#1/.test(w) && /"isError":false/.test(w)); }
  // 4. shell off by default
  ok('shell coupé par défaut', /Shell is off/.test(await call('execute_command', { command: 'echo hi' })));
  // 5. fetch_url private blocked
  ok('fetch_url ::ffff:7f00:1 refusé', /Blocked|private/i.test(await call('fetch_url', { url: 'https://[::ffff:7f00:1]/' })));
  // 6. dashboard requires token, framing denied
  ok('tableau de bord sans jeton refusé', (await fetch(`${B}/`)).status === 401);
  const d = await fetch(`${B}/?token=${TOKEN}`);
  ok('tableau de bord avec jeton + X-Frame-Options', d.status === 200 && d.headers.get('x-frame-options') === 'DENY');
  // 7. bad %-escape no longer crashes
  const bad = await fetch(`${B}/mcp/%ZZ`).catch(e => ({ status: 'err' }));
  await new Promise(r => setTimeout(r, 300));
  ok(`%ZZ -> HTTP ${bad.status}, serveur vivant`, bad.status === 400 && srv.exitCode === null);
  // 8. interrupteur retenu : « lecture seule » enregistré dans la config → relancé en lecture seule
  srv.kill();
  const cfg = path.join(proj, '.easy-mcp', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ ...(fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, 'utf8')) : {}), readOnly: true }));
  const srv2 = spawn(process.execPath, [SERVER, proj, '--port', String(PORT + 1)], { env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: proj, USERPROFILE: proj }, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 1500));
  const B2 = `http://127.0.0.1:${PORT + 1}`;
  const html = await (await fetch(`${B2}/?token=${TOKEN}`)).text();
  const admin = (html.match(/'X-Easy-Mcp-Admin': '([0-9a-f]{64})'/) || html.match(/([0-9a-f]{64})/) || [])[1];
  const s2 = await fetch(`${B2}/api/settings`, { headers: { 'X-Easy-Mcp-Admin': admin, Authorization: `Bearer ${TOKEN}` } }).then(r => r.json()).catch(e => ({ erreur: e.message }));
  srv2.kill();
  ok(`lecture seule retenue au relancement (${JSON.stringify(s2)})`, s2.readOnly === true);
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e, '\nLOG:', log); srv.kill(); process.exit(2); });
