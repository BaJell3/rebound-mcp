// Test universal compatibility with current web MCP agents:
// Gemini, Claude.ai, ChatGPT/OpenAI, Mistral Le Chat, Perplexity, Cursor/VS Code.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');

const SERVER = path.join(__dirname, 'server.js');
const TOKEN = 'c'.repeat(48);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-compat-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-compat-home-'));
const res = [];
const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : ' -> ' + String(info).slice(0, 300)));

let srv = null, log = '';
let rpcId = 0;

(async () => {
  const PORT = await freePort();
  const B = `http://127.0.0.1:${PORT}`;
  srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT), '--no-open'], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  srv.stdout.on('data', d => log += d);
  srv.stderr.on('data', d => log += d);
  for (let i = 0; i < 100 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 40));

  // 1. HEAD probe (ChatGPT / OpenAI connector validator)
  const head = await fetch(`${B}/mcp/${TOKEN}`, { method: 'HEAD' });
  ok('HEAD /mcp/<token> returns 200 + MCP-Protocol-Version', head.status === 200 && !!head.headers.get('mcp-protocol-version'), head.status);

  // 2. CORS preflight exposes MCP-Protocol-Version and allows x-api-key
  const opt = await fetch(`${B}/mcp`, { method: 'OPTIONS' });
  ok('OPTIONS /mcp allows x-api-key and exposes MCP-Protocol-Version',
    opt.status === 204 &&
    (opt.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-api-key') &&
    (opt.headers.get('access-control-expose-headers') || '').toLowerCase().includes('mcp-protocol-version'));

  // 3. Trailing slash /mcp/<token>/ + protocol version negotiation (2025-11-25)
  const initResp = await fetch(`${B}/mcp/${TOKEN}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'ChatGPT' } } })
  });
  const initJson = await initResp.json();
  const sid = initResp.headers.get('mcp-session-id');
  ok('trailing slash /mcp/<token>/ negotiates 2025-11-25 + returns MCP-Protocol-Version header',
    initResp.status === 200 && initJson.result.protocolVersion === '2025-11-25' && initResp.headers.get('mcp-protocol-version') === '2025-11-25' && !!sid,
    JSON.stringify(initJson));

  // 4. Case-insensitive Authorization: bearer <token> and x-api-key: <token>
  const bearerLower = await fetch(`${B}/mcp/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `bearer ${TOKEN}`, 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'ping', params: {} })
  });
  ok('lowercase "Authorization: bearer <token>" accepted on /mcp/', bearerLower.status === 200, bearerLower.status);

  const apiKeyResp = await fetch(`${B}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': TOKEN, 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} })
  });
  const toolsJson = await apiKeyResp.json();
  const firstTool = toolsJson.result && toolsJson.result.tools && toolsJson.result.tools[0];
  ok('x-api-key accepted & tools expose annotations.title', apiKeyResp.status === 200 && firstTool && firstTool.annotations && typeof firstTool.annotations.title === 'string', JSON.stringify(firstTool && firstTool.annotations));

  // 5. resources/list, resources/templates/list, prompts/list, logging/setLevel, notifications/cancelled
  for (const [m, key] of [['resources/list', 'resources'], ['resources/templates/list', 'resourceTemplates'], ['prompts/list', 'prompts']]) {
    const r = await fetch(`${B}/mcp/${TOKEN}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: m, params: {} })
    }).then(x => x.json());
    ok(`${m} returns empty array`, Array.isArray(r.result && r.result[key]), JSON.stringify(r));
  }
  const logLvl = await fetch(`${B}/mcp/${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'logging/setLevel', params: { level: 'info' } })
  }).then(x => x.json());
  ok('logging/setLevel returns {}', logLvl.result && typeof logLvl.result === 'object' && !logLvl.error, JSON.stringify(logLvl));

  const notif = await fetch(`${B}/mcp/${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
  });
  ok('notifications/cancelled returns 202', notif.status === 202, notif.status);

  // 6. POST /mcp with Accept: text/event-stream only (strict Streamable HTTP SSE clients)
  const ssePost = await fetch(`${B}/mcp/${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'ping', params: {} })
  });
  const sseText = await ssePost.text();
  ok('POST /mcp with Accept: text/event-stream returns SSE event: message',
    (ssePost.headers.get('content-type') || '').includes('text/event-stream') && sseText.includes('event: message\ndata: '),
    sseText);

  // 7. GET /mcp with Accept: text/event-stream + Mcp-Session-Id (Streamable HTTP notification stream, no legacy endpoint event)
  const ac = new AbortController();
  const streamResp = await fetch(`${B}/mcp/${TOKEN}`, {
    headers: { Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
    signal: ac.signal
  });
  const reader = streamResp.body.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  ok('GET /mcp with Mcp-Session-Id opens Streamable HTTP stream without legacy endpoint event',
    streamResp.status === 200 && chunk.includes(': connected') && !chunk.includes('event: endpoint'),
    chunk);

  // 8. DELETE /mcp cleans up session
  const del = await fetch(`${B}/mcp/${TOKEN}`, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
  ok('DELETE /mcp returns 200', del.status === 200, del.status);

  const exited = new Promise(r => srv.once('exit', r));
  srv.kill();
  await Promise.race([exited, new Promise(r => setTimeout(r, 500))]);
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
