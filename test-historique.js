// Test of the safety net (history + undo_change) and file tools added in 3.0: local server, disposable folder.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const SERVER = path.join(__dirname, 'server.js');
const TOKEN = 'c'.repeat(48);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-hist-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
fs.writeFileSync(path.join(proj, 'a.txt'), 'one\ntwo\nfour\n');
fs.mkdirSync(path.join(proj, 'src')); fs.writeFileSync(path.join(proj, 'src', 'x.js'), 'const A = 1;\nconst B = 2;\n');
let srv = null, log = '', PORT = 0;
let id = 0;
async function call(name, args) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  const m = (await r.text()).match(/\{[\s\S]*\}/); const b = JSON.parse(m[0]);
  return b.result.content[0].text;
}
const read = p => fs.readFileSync(path.join(proj, p), 'utf8');
const has = p => fs.existsSync(path.join(proj, p));
(async () => {
  PORT = await freePort();
  srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT), '--no-open'], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 40));
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : '  -> ' + info));
  let t;
  t = await call('read_file', { path: 'a.txt', offset: 2, limit: 1 }); ok('read_file offset/limit', t.includes('2 | two') && !t.includes('four'), t);
  t = await call('write_file', { path: 'a.txt', content: 'replaced' }); ok('write_file returns change number', /#1/.test(t), t);
  t = await call('undo_change', {}); ok('undo_change restores content', read('a.txt') === 'one\ntwo\nfour\n', t);
  t = await call('undo_change', { id: 2 }); ok('undoing the undo reapplies write', read('a.txt') === 'replaced', t);
  await call('undo_change', { id: 1 }).then(x => ok('already undone change refused', /already undone/.test(x), x));
  t = await call('write_file', { path: 'new/b.txt', content: 'b' });
  await call('undo_change', {}); ok('undo of creation removes file', !has('new/b.txt'), t);
  t = await call('edit_file', { path: 'src/x.js', edits: [{ old_text: 'A = 1', new_text: 'A = 10' }, { old_text: 'B = 2', new_text: 'B = 20' }] });
  ok('edit_file multiple edits', read('src/x.js') === 'const A = 10;\nconst B = 20;\n', t);
  t = await call('edit_file', { path: 'src/x.js', edits: [{ old_text: 'A = 10', new_text: 'A = 0' }, { old_text: 'missing', new_text: 'z' }] });
  ok('edit_file all-or-nothing', /not found \(edit 2\)/.test(t) && read('src/x.js').includes('A = 10'), t);
  t = await call('edit_file', { path: 'src/x.js', old_text: 'const', new_text: 'let', replace_all: true }); ok('edit_file replace_all', read('src/x.js') === 'let A = 10;\nlet B = 20;\n', t);
  fs.writeFileSync(path.join(proj, 'win.txt'), 'alpha\r\n  beta\r\ngamma\r\n');
  t = await call('edit_file', { path: 'win.txt', old_text: 'alpha\n  beta', new_text: 'ALPHA\n  BETA' }); ok('edit_file matches an LF snippet in a CRLF file', read('win.txt') === 'ALPHA\r\n  BETA\r\ngamma\r\n', t);
  t = await call('edit_file', { path: 'win.txt', old_text: 'BETA\nwrong', new_text: 'x' }); ok('edit_file not found names the closest line', /matches line 2/.test(t) && read('win.txt').startsWith('ALPHA'), t);
  t = await call('move_path', { from: 'src', to: 'lib/src' }); ok('move_path folder', has('lib/src/x.js') && !has('src'), t);
  t = await call('move_path', { from: 'a.txt', to: 'lib/src/x.js' }); ok('move_path refuses overwrite', /already exists/.test(t), t);
  await call('undo_change', {}); ok('undo of move', has('src/x.js') && !has('lib/src'), log);
  t = await call('delete_path', { path: 'src' }); ok('delete_path folder', !has('src'), t);
  await call('undo_change', {}); ok('undo of delete restores folder and contents', read('src/x.js') === 'let A = 10;\nlet B = 20;\n');
  ok('delete_path refuses root', /itself/.test(await call('delete_path', { path: '.' })));
  ok('delete_path refuses outside project', /escapes/.test(await call('delete_path', { path: '../x' })));
  ok('move_path refuses .git', /blocked/i.test(await call('move_path', { from: 'a.txt', to: '.git/config' })));
  t = await call('list_changes', {}); ok('list_changes lists and marks undone', /undone/.test(t) && /#\d+ .*delete src/.test(t), t);
  t = await call('find_files', { pattern: '**/*.js' }); ok('find_files **/*.js', t.trim() === 'src/x.js', t);
  t = await call('find_files', { pattern: 'x.*' }); ok('find_files filename only', t.trim() === 'src/x.js', t);
  t = await call('search_files', { query: 'a\\s*=\\s*\\d+', regex: true, ignore_case: true, glob: '*.js' }); ok('search_files regex + glob', /src\/x\.js:1:/.test(t) && !/a\.txt/.test(t), t);
  t = await call('search_files', { query: '(' }); ok('search_files literal text with special char', t === 'No matches.', t);
  ok('history stored outside shared folder', !fs.readdirSync(proj).some(n => /historique|easy-mcp/.test(n)) && fs.existsSync(path.join(home, '.easy-mcp', 'historique')));
  { // Easy MCP window: changes visible and Undo button via admin secret
    const adm = JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', `admin-${PORT}.json`), 'utf8')).admin;
    const H = { 'X-Easy-Mcp-Admin': adm, 'Content-Type': 'application/json' };
    await call('write_file', { path: 'a.txt', content: 'from window' });
    const d = await fetch(`http://127.0.0.1:${PORT}/api/dashboard`, { headers: H }).then(r => r.json());
    const last = d.changes[0];
    ok('dashboard: recent changes listed', /write a\.txt/.test(last.summary) && last.undone === false, JSON.stringify(d.changes));
    const u = await fetch(`http://127.0.0.1:${PORT}/api/undo`, { method: 'POST', headers: H, body: JSON.stringify({ id: last.id }) }).then(r => r.json());
    ok('Undo button (api/undo)', u.success && read('a.txt') !== 'from window', JSON.stringify(u));
    const refus = await fetch(`http://127.0.0.1:${PORT}/api/undo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    ok(`api/undo refused without secret (HTTP ${refus.status})`, refus.status === 401 || refus.status === 403 || refus.status === 404);
  }
  srv.kill();
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e, '\nLOG:', log); if (srv) srv.kill(); process.exit(2); });
