// Test du studio « Gemini en direct » : logique (diff, coloration, fenêtre) et scène du serveur (lu, ecrit, cmd, arbre, secrets).
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { diffLignes, fenetre, surligner, choisirEntree, reperes } = require('./interface/scene-logique.js');
const http = require('http');
const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n + (c ? '' : '  → ' + String(info).slice(0, 400)));

// ---- logique ----
const refait = (ops, sauf) => ops.filter(o => o.type !== sauf).map(o => o.t).join('\n');
const cas = [['', 'a\nb'], ['a\nb', ''], ['a\nb\nc', 'a\nX\nc'], ['a\nb\nc', 'a\nb\nc'], ['a\nc', 'a\nb\nc'], ['a\nb\nc', 'a\nc'], ['x', 'y']];
let bons = 0;
for (let k = 0; k < 300; k++) { // aléatoire : 300 paires de petits fichiers
  const g = () => Array.from({ length: Math.floor(Math.random() * 12) }, () => 'abcd'[Math.floor(Math.random() * 4)]).join('\n');
  cas.push([g(), g()]);
}
for (const [a, b] of cas) { const ops = diffLignes(a, b); if (refait(ops, '-') === b && refait(ops, '+') === a) bons++; }
ok(`diff : avant et après se reconstruisent (${bons}/${cas.length})`, bons === cas.length);
{ const ops = diffLignes('a\nb\nc', 'a\nX\nc'); ok('diff : retrait avant ajout, numéros de ligne', ops.map(o => o.type + o.n).join(',') === ' 1,-0,+2, 3', JSON.stringify(ops)); }
{ const avant = Array.from({ length: 1000 }, (_, i) => 'l' + i).join('\n'), apres = avant.replace('l500', 'CHANGE');
  const f = fenetre(diffLignes(avant, apres), 3);
  ok('fenêtre : seules les lignes autour du changement', f.length === 10 && f[0].type === '…' && f[0].saute === 497 && f.at(-1).saute === 496, JSON.stringify(f.map(o => o.type + (o.saute || ''))));
  const gros = Array.from({ length: 1000 }, (_, i) => 'z' + i).join('\n');
  ok('diff : gros fichier entièrement changé (repli sans LCS)', refait(diffLignes(avant, gros), '-') === gros); }
ok('coloration : HTML échappé', !surligner('<img src=x onerror=alert(1)>', 'js').includes('<img'), surligner('<img src=x>', 'js'));
ok('coloration : mot-clé, texte, nombre, commentaire', /class="k">const<.*class="s">&quot;a&quot;<.*class="n">42<.*class="c">\/\/ fin</.test(surligner('const x = "a" + 42 // fin', 'js')), surligner('const x = "a" + 42 // fin', 'js'));
ok('coloration : commentaire Lua en --', /class="c">-- note</.test(surligner('local v = 1 -- note', 'lua')));
ok('aperçu : index.html le moins profond choisi', choisirEntree(['docs/a.html', 'web/index.html', 'b.html', 'node_modules/x/index.html']) === 'b.html' && choisirEntree(['a/z.html', 'a/index.html']) === 'a/index.html' && choisirEntree(['x.js']) === '');
{ const r = reperes([' ', '-', '+', ' ']); ok('repères : une marque par ligne changée, à sa place', r.length === 2 && r[0].t === '-' && r[0].pos === 0.25 && r[1].pos === 0.5, JSON.stringify(r)); }

// ---- serveur ----
const SERVER = path.join(__dirname, 'server.js');
const PORT = 9497, TOKEN = 'e'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-scene-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
fs.writeFileSync(path.join(proj, 'a.lua'), 'local vie = 100\nlocal vitesse = 16\nreturn vie\n');
fs.writeFileSync(path.join(proj, '.env'), 'CLE=ne-doit-pas-sortir\n');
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
  ok('arbre du projet, sans fichier de secrets', s.arbre.includes('a.lua') && !s.arbre.some(f => f.includes('.env')), JSON.stringify(s.arbre));
  const depart = s.seq;
  await call('read_file', { path: './a.lua' });
  await call('edit_file', { path: 'a.lua', old_text: 'vitesse = 16', new_text: 'vitesse = 24' });
  await call('write_file', { path: 'src/neuf.lua', content: 'print("salut")\n' });
  await call('write_file', { path: '.env', content: 'CLE=autre\n' }).catch(() => {});
  await call('delete_path', { path: 'src/neuf.lua' });
  s = await scene('depuis=' + depart);
  const ev = s.evenements;
  ok('lecture : chemin normalisé', ev.some(e => e.type === 'lu' && e.chemin === 'a.lua'), JSON.stringify(ev));
  const ed = ev.find(e => e.type === 'ecrit' && e.outil === 'edit_file');
  ok('modification : avant et après complets', ed && ed.avant.includes('vitesse = 16') && ed.apres.includes('vitesse = 24') && ed.existe, JSON.stringify(ed));
  const cree = ev.find(e => e.type === 'ecrit' && e.chemin === 'src/neuf.lua' && e.existe);
  ok('création : avant vide, après présent', cree && cree.avant === null && cree.apres === 'print("salut")\n', JSON.stringify(cree));
  ok('suppression : existe faux, avant gardé', ev.some(e => e.type === 'ecrit' && e.chemin === 'src/neuf.lua' && !e.existe && e.avant), JSON.stringify(ev));
  ok('fichier de secrets : contenu jamais dans la scène', !JSON.stringify(ev).includes('CLE='), JSON.stringify(ev));
  ok('depuis : rien de neuf après le dernier n°', (await scene('depuis=' + s.seq)).evenements.length === 0);
  await call('execute_command', { command: 'echo ligne1&& echo ligne2' });
  const cmd = (await scene('depuis=' + s.seq)).evenements.find(e => e.type === 'cmd');
  ok('commande : texte et sortie', cmd && cmd.commande.startsWith('echo') && /ligne1[\s\S]*ligne2/.test(cmd.sortie) && cmd.ok, JSON.stringify(cmd));
  { // aperçu du site : serveur local à part
    fs.writeFileSync(path.join(proj, 'index.html'), '<h1>Salut</h1>');
    const base = (await scene('depuis=0')).apercu;
    ok('aperçu : adresse locale secrète, autre port', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/.test(base) && !base.includes(`:${PORT}/`), base);
    const get = (u, host) => new Promise(r => { const x = new URL(u); http.get({ host: '127.0.0.1', port: x.port, path: x.pathname, headers: host ? { Host: host } : {} }, s => { let b = ''; s.on('data', d => b += d); s.on('end', () => r({ code: s.statusCode, b, type: s.headers['content-type'] })); }); });
    let r = await get(base + 'index.html'); ok('aperçu : page servie', r.code === 200 && r.b === '<h1>Salut</h1>' && /text\/html/.test(r.type), JSON.stringify(r));
    r = await get(base); ok('aperçu : dossier → index.html', r.code === 200 && r.b.includes('Salut'));
    ok('aperçu : fichier de secrets refusé', (await get(base + '.env')).code === 404);
    ok('aperçu : sortie du dossier refusée', (await get(base + '..%2F..%2Fwindows%2Fwin.ini')).code === 404);
    ok('aperçu : mauvais secret refusé', (await get(base.replace(/[0-9a-f]{32}/, '0'.repeat(32)) + 'index.html')).code === 404);
    ok('aperçu : autre nom d\'hôte refusé (rebinding)', (await get(base + 'index.html', 'evil.example:80')).code === 404);
  }
  const refus = await fetch(`http://127.0.0.1:${PORT}/api/scene?depuis=0`);
  ok(`api/scene refusé sans secret (HTTP ${refus.status})`, refus.status === 401 || refus.status === 403);
  srv.kill();
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log(res.join('\n')); console.log('ERREUR', e, '\nLOG:', log); srv.kill(); process.exit(2); });
