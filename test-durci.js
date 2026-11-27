// Test of the hardened Easy MCP: local server, no tunnel, disposable project.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const SERVER = path.join(__dirname, 'server.js');
const PORT = 9497, TOKEN = 'a'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-test-'));
fs.mkdirSync(path.join(proj, '.git')); fs.writeFileSync(path.join(proj, 'hello.txt'), 'hello');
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
  const ok = (n, c) => { res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n); };
  // 1. OAuth bypass closed
  const reg = await fetch(`${B}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://x.example/cb'], token_endpoint_auth_method: 'none' }) });
  ok(`OAuth register refused without token (HTTP ${reg.status})`, reg.status === 401);
  // 2. bad token refused, good token works
  ok('bad token refused', (await rpc('initialize', {}, 'b'.repeat(48))).status === 401);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  ok(`valid token accepted (HTTP ${init.status})`, init.status === 200);
  const ins = init.body?.result?.instructions || '';
  ok('instructions: Drive folder IA-Projets/<project>', ins.includes('IA-Projets/' + path.basename(proj)));
  ok('instructions: AGENTS.md + public tools, not internal ones', ins.includes('AGENTS.md') && ins.includes('OutilCite') && ins.includes('CarnetCite') && !ins.includes('OutilInterne'));
  await rpc('notifications/initialized', {});
  ok('read file', (await call('read_file', { path: 'hello.txt' })).includes('hello'));
  { const a = JSON.parse(fs.readFileSync(path.join(proj, '.easy-mcp', `activite-${PORT}.json`), 'utf8'));
    ok('activity file: server PID + last call', a.pid === srv.pid && Date.now() - Date.parse(a.dernierAppel) < 10000 && a.tachesEnCours === 0); }
  // 3. jail + git internals
  ok('folder escape refused', /escapes/.test(await call('read_file', { path: '../x' })));
  ok('.GIT/CONFIG refused', /blocked/i.test(await call('write_file', { path: '.GIT/CONFIG', content: 'x' })));
  ok('.git/commondir refused', /blocked/i.test(await call('write_file', { path: '.git/commondir', content: 'x' })));
  { const g = await call('write_file', { path: '.gitattributes', content: 'x' }); console.log('GA', g); ok('.gitattributes refused', /blocked/i.test(g)); }
  ok('ADS stream refused', /not allowed/.test(await call('write_file', { path: 'hello.txt::$DATA', content: 'x' })));
  { const w = await call('write_file', { path: 'a.txt', content: 'x' }); console.log('W', w); ok('normal write (first project change, no error)', fs.existsSync(path.join(proj, 'a.txt')) && /#1/.test(w) && /"isError":false/.test(w)); }
  // 4. shell off by default
  ok('shell off by default', /Shell is off/.test(await call('execute_command', { command: 'echo hi' })));
  // 5. fetch_url private blocked
  ok('fetch_url ::ffff:7f00:1 refused', /Blocked|private/i.test(await call('fetch_url', { url: 'https://[::ffff:7f00:1]/' })));
  // 6. dashboard requires token, framing denied
  ok('dashboard refused without token', (await fetch(`${B}/`)).status === 401);
  const d = await fetch(`${B}/?token=${TOKEN}`);
  ok('dashboard with token + X-Frame-Options', d.status === 200 && d.headers.get('x-frame-options') === 'DENY');
  // 7. bad %-escape no longer crashes
  const bad = await fetch(`${B}/mcp/%ZZ`).catch(e => ({ status: 'err' }));
  await new Promise(r => setTimeout(r, 300));
  ok(`%ZZ -> HTTP ${bad.status}, server alive`, bad.status === 400 && srv.exitCode === null);
  // 8. persisted toggle: read-only saved in config -> relaunched in read-only mode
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
  ok(`read-only persisted on relaunch (${JSON.stringify(s2)})`, s2.readOnly === true);
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e, '\nLOG:', log); srv.kill(); process.exit(2); });
