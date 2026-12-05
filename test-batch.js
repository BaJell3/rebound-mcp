// Test of batch tool (3.2) and early stop in search_files: local server, disposable folder.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const TOKEN = 'd'.repeat(48);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-batch-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
fs.writeFileSync(path.join(proj, 'a.txt'), 'alpha\n');
for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(proj, `m${i}.txt`), 'key\n'.repeat(10));
let srv = null, log = '', PORT = 0;
let id = 0;
async function call(name, args) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) });
  return JSON.parse((await r.text()).match(/\{[\s\S]*\}/)[0]).result.content[0].text;
}
(async () => {
  PORT = await freePort();
  srv = spawn(process.execPath, [path.join(__dirname, 'server.js'), proj, '--port', String(PORT), '--no-open'], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 40));
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : '  -> ' + info));
  let t = await call('batch', { calls: [
    { tool: 'read_file', arguments: { path: 'a.txt' } },
    { tool: 'write_file', arguments: { path: 'b.txt', content: 'beta' } },
    { tool: 'read_file', arguments: { path: 'b.txt' } },
    { tool: 'read_file', arguments: { path: 'missing.txt' } },
    { tool: 'list_directory', arguments: {} },
  ] });
  ok('5 numbered results', [1, 2, 3, 4, 5].every(n => t.includes(`[${n}]`)), t);
  ok('order preserved: read after write sees beta', /\[3\] read_file =====\n[\s\S]*beta/.test(t), t);
  ok('one error does not abort remaining calls', t.includes('[4] read_file =====\n[error]') && t.includes('[5] list_directory'), t);
  t = await call('batch', { stop_on_error: true, calls: [{ tool: 'nope' }, { tool: 'write_file', arguments: { path: 'c.txt', content: 'x' } }] });
  ok('stop_on_error skips remaining calls', t.includes('[skipped]') && !fs.existsSync(path.join(proj, 'c.txt')), t);
  t = await call('batch', { calls: [{ tool: 'batch', arguments: { calls: [] } }] });
  ok('nested batch refused', t.includes('nested batch'), t);
  t = await call('batch', { calls: [{ tool: 'write_file', arguments: { path: '.git/config', content: 'x' } }] });
  ok('guards also apply inside batch (.git refused)', t.includes('[error]') && !fs.existsSync(path.join(proj, '.git', 'config')), t);
  t = await call('batch', { calls: [{ tool: 'write_file', arguments: { path: '../outside.txt', content: 'x' } }] });
  ok('folder jail enforced inside batch', t.includes('[error]') && !fs.existsSync(path.join(proj, '..', 'outside.txt')), t);
  t = await call('batch', { calls: Array.from({ length: 51 }, () => ({ tool: 'list_changes' })) });
  ok('more than 50 calls refused', /Too many calls/.test(t), t);
  t = await call('search_files', { query: 'key' });
  ok('search_files stops at 200 and reports it', t.split('\n').length === 201 && t.includes('stopped at 200'), t.slice(-200));
  t = await call('list_changes', {});
  ok('batch write recorded in history', t.includes('b.txt'), t);
  console.log(res.join('\n'));
  srv.kill();
  fs.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e.message, log); if (srv) srv.kill(); process.exit(2); });
