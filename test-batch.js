// Test de l'outil batch (3.2) et de l'arrêt anticipé de search_files : serveur local, dossier jetable.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const PORT = 9498, TOKEN = 'd'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-batch-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
fs.writeFileSync(path.join(proj, 'a.txt'), 'alpha\n');
for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(proj, `m${i}.txt`), 'cle\n'.repeat(10));
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js'), proj, '--port', String(PORT), '--no-open'], {
  env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n + (c ? '' : '  → ' + info));
  let t = await call('batch', { calls: [
    { tool: 'read_file', arguments: { path: 'a.txt' } },
    { tool: 'write_file', arguments: { path: 'b.txt', content: 'beta' } },
    { tool: 'read_file', arguments: { path: 'b.txt' } },
    { tool: 'read_file', arguments: { path: 'absent.txt' } },
    { tool: 'list_directory', arguments: {} },
  ] });
  ok('5 résultats numérotés', [1, 2, 3, 4, 5].every(n => t.includes(`[${n}]`)), t);
  ok("l'ordre est tenu : lecture après écriture voit beta", /\[3\] read_file =====\n[\s\S]*beta/.test(t), t);
  ok('une erreur ne coupe pas la suite', t.includes('[4] read_file =====\n[error]') && t.includes('[5] list_directory'), t);
  t = await call('batch', { stop_on_error: true, calls: [{ tool: 'nope' }, { tool: 'write_file', arguments: { path: 'c.txt', content: 'x' } }] });
  ok('stop_on_error saute la suite', t.includes('[skipped]') && !fs.existsSync(path.join(proj, 'c.txt')), t);
  t = await call('batch', { calls: [{ tool: 'batch', arguments: { calls: [] } }] });
  ok('batch imbriqué refusé', t.includes('nested batch'), t);
  t = await call('batch', { calls: [{ tool: 'write_file', arguments: { path: '.git/config', content: 'x' } }] });
  ok('les gardes valent aussi dans batch (.git refusé)', t.includes('[error]') && !fs.existsSync(path.join(proj, '.git', 'config')), t);
  t = await call('batch', { calls: [{ tool: 'write_file', arguments: { path: '../dehors.txt', content: 'x' } }] });
  ok('prison de dossier tenue dans batch', t.includes('[error]') && !fs.existsSync(path.join(proj, '..', 'dehors.txt')), t);
  t = await call('batch', { calls: Array.from({ length: 51 }, () => ({ tool: 'list_changes' })) });
  ok('plus de 50 appels refusé', /Too many calls/.test(t), t);
  t = await call('search_files', { query: 'cle' });
  ok('search_files s\'arrête à 200 et le dit', t.split('\n').length === 201 && t.includes('stopped at 200'), t.slice(-200));
  t = await call('list_changes', {});
  ok('écriture du lot gardée dans l\'historique', t.includes('b.txt'), t);
  console.log(res.join('\n'));
  srv.kill(); await new Promise(r => setTimeout(r, 300));
  fs.rmSync(proj, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e.message, log); srv.kill(); process.exit(2); });
