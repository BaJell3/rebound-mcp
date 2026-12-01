// Test of "Gemini Live" Studio: logic (diff, highlighting, windowing) and server scene feed (read, write, cmd, tree, secrets).
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { diffLignes, fenetre, surligner, choisirEntree, reperes, choisirFilm } = require('./interface/scene-logique.js');
const http = require('http');
const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : '  -> ' + String(info).slice(0, 400)));

// ---- logic ----
const refait = (ops, sauf) => ops.filter(o => o.type !== sauf).map(o => o.t).join('\n');
const cas = [['', 'a\nb'], ['a\nb', ''], ['a\nb\nc', 'a\nX\nc'], ['a\nb\nc', 'a\nb\nc'], ['a\nc', 'a\nb\nc'], ['a\nb\nc', 'a\nc'], ['x', 'y']];
let bons = 0;
for (let k = 0; k < 300; k++) { // random: 300 pairs of small files
  const g = () => Array.from({ length: Math.floor(Math.random() * 12) }, () => 'abcd'[Math.floor(Math.random() * 4)]).join('\n');
  cas.push([g(), g()]);
}
for (const [a, b] of cas) { const ops = diffLignes(a, b); if (refait(ops, '-') === b && refait(ops, '+') === a) bons++; }
ok(`diff: before and after reconstruct (${bons}/${cas.length})`, bons === cas.length);
{ const ops = diffLignes('a\nb\nc', 'a\nX\nc'); ok('diff: removal before addition, line numbers', ops.map(o => o.type + o.n).join(',') === ' 1,-0,+2, 3', JSON.stringify(ops)); }
{ const avant = Array.from({ length: 1000 }, (_, i) => 'l' + i).join('\n'), apres = avant.replace('l500', 'CHANGE');
  const f = fenetre(diffLignes(avant, apres), 3);
  ok('window: only lines around change', f.length === 10 && f[0].type === '\u2026' && f[0].saute === 497 && f.at(-1).saute === 496, JSON.stringify(f.map(o => o.type + (o.saute || ''))));
  const gros = Array.from({ length: 1000 }, (_, i) => 'z' + i).join('\n');
  ok('diff: large file completely changed (fallback without LCS)', refait(diffLignes(avant, gros), '-') === gros); }
ok('highlighting: HTML escaped', !surligner('<img src=x onerror=alert(1)>', 'js').includes('<img'), surligner('<img src=x>', 'js'));
ok('highlighting: keyword, string, number, comment', /class="k">const<.*class="s">&quot;a&quot;<.*class="n">42<.*class="c">\/\/ end</.test(surligner('const x = "a" + 42 // end', 'js')), surligner('const x = "a" + 42 // end', 'js'));
ok('highlighting: Lua -- comment', /class="c">-- note</.test(surligner('local v = 1 -- note', 'lua')));
ok('preview: shallowest index.html chosen', choisirEntree(['docs/a.html', 'web/index.html', 'b.html', 'node_modules/x/index.html']) === 'b.html' && choisirEntree(['a/z.html', 'a/index.html']) === 'a/index.html' && choisirEntree(['x.js']) === '');
{ const r = reperes([' ', '-', '+', ' ']); ok('markers: one mark per changed line, at its position', r.length === 2 && r[0].t === '-' && r[0].pos === 0.25 && r[1].pos === 0.5, JSON.stringify(r)); }

{ const tout = () => true, sansFfmpeg = choisirFilm(tout, false, 1920, 1080), avecFfmpeg = choisirFilm(tout, true, 1920, 1080);
  ok('recording: without ffmpeg prefers hardware H.264 at a compact bitrate', sansFfmpeg.type.includes('avc3') && sansFfmpeg.ext === 'mp4' && sansFfmpeg.debit <= 3.5e6, JSON.stringify(sansFfmpeg));
  ok('recording: with ffmpeg uses resizable H.264 capped at 6 Mbps', avecFfmpeg.type.includes('avc3') && avecFfmpeg.debit <= 6e6 && avecFfmpeg.debit >= 2.5e6, JSON.stringify(avecFfmpeg));
  const fallback = choisirFilm(m => !m.includes('mp4') && !m.includes('h264'), false, 1280, 720);
  ok('recording: no MP4/H264 falls back to VP8 in webm', fallback.ext === 'webm' && fallback.type.includes('vp8'), JSON.stringify(fallback)); }

// ---- server ----
const SERVER = path.join(__dirname, 'server.js');
const PORT = 9497, TOKEN = 'e'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-scene-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
fs.writeFileSync(path.join(proj, 'a.lua'), 'local life = 100\nlocal speed = 16\nreturn life\n');
fs.writeFileSync(path.join(proj, '.env'), 'KEY=must-not-leak\n');
const srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT), '--no-open'], {
  env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', EASY_MCP_ENABLE_SHELL: '1', HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
let id = 0;
async function call(name, args) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  return JSON.parse((await r.text()).match(/\{[\s\S]*\}/)[0]).result.content[0].text;
}
(async () => {
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 300));
  const adm = JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', `admin-${PORT}.json`), 'utf8')).admin;
  const scene = q => fetch(`http://127.0.0.1:${PORT}/api/scene?${q}`, { headers: { 'X-Easy-Mcp-Admin': adm } }).then(r => r.json());
  let s = await scene('depuis=0&arbre=1');
  ok('project tree, excluding secret files', s.arbre.includes('a.lua') && !s.arbre.some(f => f.includes('.env')), JSON.stringify(s.arbre));
  const depart = s.seq;
  await call('read_file', { path: './a.lua' });
  await call('edit_file', { path: 'a.lua', old_text: 'speed = 16', new_text: 'speed = 24' });
  await call('write_file', { path: 'src/new.lua', content: 'print("hi")\n' });
  await call('write_file', { path: '.env', content: 'KEY=other\n' }).catch(() => {});
  await call('delete_path', { path: 'src/new.lua' });
  s = await scene('depuis=' + depart);
  const ev = s.evenements;
  ok('read: normalized path', ev.some(e => e.type === 'lu' && e.chemin === 'a.lua'), JSON.stringify(ev));
  const ed = ev.find(e => e.type === 'ecrit' && e.outil === 'edit_file');
  ok('edit: full before and after', ed && ed.avant.includes('speed = 16') && ed.apres.includes('speed = 24') && ed.existe, JSON.stringify(ed));
  const cree = ev.find(e => e.type === 'ecrit' && e.chemin === 'src/new.lua' && e.existe);
  ok('create: before null, after present', cree && cree.avant === null && cree.apres === 'print("hi")\n', JSON.stringify(cree));
  ok('delete: existe false, before kept', ev.some(e => e.type === 'ecrit' && e.chemin === 'src/new.lua' && !e.existe && e.avant), JSON.stringify(ev));
  ok('secret file: content never in scene', !JSON.stringify(ev).includes('KEY='), JSON.stringify(ev));
  ok('depuis: nothing new after latest seq', (await scene('depuis=' + s.seq)).evenements.length === 0);
  await call('execute_command', { command: 'echo line1&& echo line2' });
  const cmd = (await scene('depuis=' + s.seq)).evenements.find(e => e.type === 'cmd');
  ok('command: text and output', cmd && cmd.commande.startsWith('echo') && /line1[\s\S]*line2/.test(cmd.sortie) && cmd.ok, JSON.stringify(cmd));
  { // site preview: separate local server
    fs.writeFileSync(path.join(proj, 'index.html'), '<h1>Hi</h1>');
    const base = (await scene('depuis=0')).apercu;
    ok('preview: secret local URL on another port', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/.test(base) && !base.includes(`:${PORT}/`), base);
    const get = (u, host) => new Promise(r => { const x = new URL(u); http.get({ host: '127.0.0.1', port: x.port, path: x.pathname, headers: host ? { Host: host } : {} }, s => { let b = ''; s.on('data', d => b += d); s.on('end', () => r({ code: s.statusCode, b, type: s.headers['content-type'] })); }); });
    let r = await get(base + 'index.html'); ok('preview: page served', r.code === 200 && r.b === '<h1>Hi</h1>' && /text\/html/.test(r.type), JSON.stringify(r));
    r = await get(base); ok('preview: folder -> index.html', r.code === 200 && r.b.includes('Hi'));
    ok('preview: secret file refused', (await get(base + '.env')).code === 404);
    ok('preview: folder escape refused', (await get(base + '..%2F..%2Fwindows%2Fwin.ini')).code === 404);
    ok('preview: wrong secret refused', (await get(base.replace(/[0-9a-f]{32}/, '0'.repeat(32)) + 'index.html')).code === 404);
    ok('preview: foreign Host header refused (rebinding)', (await get(base + 'index.html', 'evil.example:80')).code === 404);
  }
  const refus = await fetch(`http://127.0.0.1:${PORT}/api/scene?depuis=0`);
  ok(`api/scene refused without secret (HTTP ${refus.status})`, refus.status === 401 || refus.status === 403);
  { // frontend syntax & multi-project Studio / status UI hooks
    const { spawnSync } = require('child_process');
    const chk = spawnSync(process.execPath, ['--check', path.join(__dirname, 'interface', 'app.js')], { encoding: 'utf8' });
    ok('interface/app.js valid JS syntax', chk.status === 0, chk.stderr);
    const html = fs.readFileSync(path.join(__dirname, 'interface', 'index.html'), 'utf8');
    const js = fs.readFileSync(path.join(__dirname, 'interface', 'app.js'), 'utf8');
    ok('multi-project Studio markup present in index.html', ['studio-vue-switch', 'studio-vue-solo', 'studio-vue-multi', 'studio-multi-grid', 'studio-multi-controls'].every(id => html.includes(`id="${id}"`)));
    ok('global/sandbox/session/update progress markup present', ['global-progress', 'sandbox-stepper', 'seance-health-pill', 'upd-progress'].every(id => html.includes(`id="${id}"`)));
    ok('multi-project Studio & contextual cursor helpers present in app.js', ['basculerVueMulti', 'appliquerGeometrieMulti', 'sonderMultiMaintenant', 'modeCurseurPourOutil', 'majSandboxStepper'].every(fn => js.includes(`function ${fn}`)));
  }
  srv.kill();
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log(res.join('\n')); console.log('ERROR', e, '\nLOG:', log); srv.kill(); process.exit(2); });
