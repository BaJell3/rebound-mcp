// Test multi-session isolation (Mcp-Session-Id), scene filtering, dashboard filtering, changeId, and /api/shutdown.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');

const SERVER = path.join(__dirname, 'server.js');
const TOKEN = 'm'.repeat(48);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-ms-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-mshome-'));
const res = [];
const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : ' -> ' + String(info).slice(0, 300)));

let srv = null, log = '', PORT = 0;
let rpcId = 0;
async function rpc(method, params, sessionId = '') {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp/${TOKEN}`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
  });
  return { sessionId: r.headers.get('mcp-session-id'), body: await r.json() };
}

(async () => {
  PORT = await freePort();
  srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT), '--no-open'], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  srv.stdout.on('data', d => log += d);
  srv.stderr.on('data', d => log += d);
  const admPath = path.join(home, '.easy-mcp', `admin-${PORT}.json`);
  for (let i = 0; i < 100 && (!log.includes(String(PORT)) || !fs.existsSync(admPath)); i++) await new Promise(r => setTimeout(r, 40));
  const admInfo = JSON.parse(fs.readFileSync(admPath, 'utf8'));
  ok('admin file includes project & sandbox metadata', admInfo.project === proj && admInfo.sandbox === false, JSON.stringify(admInfo));

  const initA = await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'ClientA' } });
  const initB = await rpc('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'ClientB' } });
  const sA = initA.sessionId, sB = initB.sessionId;
  ok('two distinct session IDs issued', !!(sA && sB && sA !== sB), `${sA} / ${sB}`);

  const toolsResp = await rpc('tools/list', {}, sA);
  const readTool = toolsResp.body.result.tools.find(t => t.name === 'batch_read');
  ok('batch_read exposes idempotentHint: true', readTool && readTool.annotations && readTool.annotations.idempotentHint === true, JSON.stringify(readTool && readTool.annotations));

  await Promise.all([
    rpc('tools/call', { name: 'write_file', arguments: { path: 'fromA.txt', content: 'alpha' } }, sA),
    rpc('tools/call', { name: 'write_file', arguments: { path: 'fromB.txt', content: 'beta' } }, sB),
  ]);

  const hdr = { 'X-Easy-Mcp-Admin': admInfo.admin };
  const scA = await fetch(`http://127.0.0.1:${PORT}/api/scene?depuis=0&session=${sA}`, { headers: hdr }).then(r => r.json());
  const scB = await fetch(`http://127.0.0.1:${PORT}/api/scene?depuis=0&session=${sB}`, { headers: hdr }).then(r => r.json());
  const scAll = await fetch(`http://127.0.0.1:${PORT}/api/scene?depuis=0`, { headers: hdr }).then(r => r.json());

  ok('scene filtered to A only contains fromA.txt and changeId', scA.evenements.every(e => e.sessionId === sA) && scA.evenements.some(e => e.chemin === 'fromA.txt' && e.changeId > 0), JSON.stringify(scA.evenements));
  ok('scene filtered to B only contains fromB.txt', scB.evenements.every(e => e.sessionId === sB) && scB.evenements.some(e => e.chemin === 'fromB.txt'), JSON.stringify(scB.evenements));
  ok('unfiltered scene contains both sessions', scAll.evenements.some(e => e.chemin === 'fromA.txt') && scAll.evenements.some(e => e.chemin === 'fromB.txt'));

  const dashA = await fetch(`http://127.0.0.1:${PORT}/api/dashboard?session=${sA}`, { headers: hdr }).then(r => r.json());
  ok('dashboard lists both sessions with client names', dashA.sessions.length >= 2 && dashA.sessions.some(s => s.client === 'ClientA') && dashA.sessions.some(s => s.client === 'ClientB'), JSON.stringify(dashA.sessions));
  ok('dashboard recentCalls & changes filtered to session A', dashA.recentCalls.every(c => c.sessionId === sA) && dashA.changes.every(c => c.sessionId === sA), JSON.stringify({ calls: dashA.recentCalls, changes: dashA.changes }));

  const shut = await fetch(`http://127.0.0.1:${PORT}/api/shutdown`, { method: 'POST', headers: hdr }).then(r => r.json());
  ok('POST /api/shutdown returns success', shut.success === true, JSON.stringify(shut));

  await new Promise(r => setTimeout(r, 100));
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => {
  console.log(res.join('\n'));
  console.error('ERROR', e, '\nLOG:', log);
  if (srv) srv.kill();
  process.exit(2);
});
