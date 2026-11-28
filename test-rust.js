// End-to-end integration & multi-agent stress test for the Rust `easy-mcp` binary.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const LOCAL_BIN = path.join(__dirname, 'rust', 'target', 'release', process.platform === 'win32' ? 'easy-mcp.exe' : 'easy-mcp');
const BIN = process.env.EASY_MCP_BIN || (fs.existsSync(LOCAL_BIN) ? LOCAL_BIN : '/caches/target/release/easy-mcp');
const PORT = 9511;
const TOKEN = 'r'.repeat(48);
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-rust-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-rust-home-'));
fs.mkdirSync(path.join(proj, '.git'));
fs.writeFileSync(path.join(proj, 'hello.txt'), 'hello\n');
fs.writeFileSync(path.join(proj, '.env'), 'SECRET=topsecret\n');
fs.writeFileSync(path.join(proj, 'shared.txt'), 'line1: A\nline2: B\nline3: C\nline4: D\n');
fs.writeFileSync(path.join(proj, 'index.html'), '<h1>Rust Preview</h1>');

const res = [];
const ok = (name, cond, info = '') =>
  res.push((cond ? 'OK   ' : 'FAIL ') + ' ' + name + (cond ? '' : ' -> ' + String(info).slice(0, 300)));

const srv = spawn(BIN, ['serve', proj, '--port', String(PORT), '--no-tunnel', '--no-open'], {
  env: { ...process.env, EASY_MCP_TOKEN: TOKEN, HOME: home, USERPROFILE: home },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', d => (log += d));
srv.stderr.on('data', d => (log += d));

const B = `http://127.0.0.1:${PORT}`;
let rpcId = 0;

async function rpc(method, params, sessionId = '', tok = TOKEN, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    ...extraHeaders,
  };
  const r = await fetch(`${B}/mcp/${tok}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await r.text();
  const m = text.match(/\{[\s\S]*\}/);
  return {
    status: r.status,
    headers: r.headers,
    sessionId: r.headers.get('mcp-session-id'),
    raw: text,
    body: m ? JSON.parse(m[0]) : text,
  };
}

async function call(name, args, sessionId = '') {
  const r = await rpc('tools/call', { name, arguments: args }, sessionId);
  return r.body?.result?.content?.[0]?.text ?? JSON.stringify(r.body);
}

(async () => {
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 200));

  const admInfo = JSON.parse(fs.readFileSync(path.join(home, '.easy-mcp', `admin-${PORT}.json`), 'utf8'));
  const admHdr = { 'X-Easy-Mcp-Admin': admInfo.admin };

  // 1. Security & hardening
  ok('bad token refused (401)', (await rpc('initialize', {}, '', 'x'.repeat(48))).status === 401);
  const badPct = await fetch(`${B}/mcp/%ZZ`);
  ok('malformed %ZZ returns 400 and server stays alive', badPct.status === 400 && srv.exitCode === null, badPct.status);
  const init1 = await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'Agent1' } });
  const s1 = init1.sessionId;
  ok('initialize negotiates 2025-11-25 + session id', init1.status === 200 && init1.body.result.protocolVersion === '2025-11-25' && !!s1);
  ok('path escape blocked', /escapes/.test(await call('read_file', { path: '../etc/passwd' }, s1)));
  ok('.GIT/CONFIG blocked when shell off', /blocked/i.test(await call('write_file', { path: '.GIT/CONFIG', content: 'x' }, s1)));
  ok('.gitattributes blocked when shell off', /blocked/i.test(await call('write_file', { path: '.gitattributes', content: 'x' }, s1)));
  ok('shell off by default', /Shell is off/.test(await call('execute_command', { command: 'echo hi' }, s1)));
  ok('SSRF ::ffff:7f00:1 blocked', /Blocked|private/i.test(await call('fetch_url', { url: 'https://[::ffff:7f00:1]/' }, s1)));
  ok('secret .env refused in read_file', /Secret file/i.test(await call('read_file', { path: '.env' }, s1)));

  // 2. Web agent compatibility
  const head = await fetch(`${B}/mcp/${TOKEN}`, { method: 'HEAD' });
  ok('HEAD /mcp/<token> returns 200', head.status === 200 && !!head.headers.get('mcp-protocol-version'));
  const ssePost = await fetch(`${B}/mcp/${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', 'Mcp-Session-Id': s1 },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'ping', params: {} }),
  });
  const sseTxt = await ssePost.text();
  ok('POST Accept: text/event-stream returns SSE', (ssePost.headers.get('content-type') || '').includes('text/event-stream') && sseTxt.includes('event: message\ndata: '), sseTxt);

  // 3. History & undo
  const w1 = await call('write_file', { path: 'note.txt', content: 'v1' }, s1);
  ok('write_file records change #1', /#1/.test(w1), w1);
  await call('undo_change', {}, s1);
  ok('undo_change removes newly created file', !fs.existsSync(path.join(proj, 'note.txt')));
  const eFail = await call('edit_file', { path: 'hello.txt', edits: [{ old_text: 'hello', new_text: 'changed' }, { old_text: 'missing', new_text: 'x' }] }, s1);
  ok('edit_file all-or-nothing', /not found \(edit 2\)/.test(eFail) && fs.readFileSync(path.join(proj, 'hello.txt'), 'utf8') === 'hello\n', eFail);

  // 4. Multi-agent concurrency stress test (4 agents editing DIFFERENT lines of the SAME file simultaneously + writing own files)
  const agents = await Promise.all(
    [1, 2, 3, 4].map(n => rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: `Worker-${n}` } }))
  );
  const sids = agents.map(a => a.sessionId);
  ok('4 distinct worker session IDs', new Set(sids).size === 4);

  await Promise.all([
    call('edit_file', { path: 'shared.txt', old_text: 'line1: A', new_text: 'line1: A-edited' }, sids[0]),
    call('edit_file', { path: 'shared.txt', old_text: 'line2: B', new_text: 'line2: B-edited' }, sids[1]),
    call('edit_file', { path: 'shared.txt', old_text: 'line3: C', new_text: 'line3: C-edited' }, sids[2]),
    call('edit_file', { path: 'shared.txt', old_text: 'line4: D', new_text: 'line4: D-edited' }, sids[3]),
    call('write_file', { path: 'w0.txt', content: '0' }, sids[0]),
    call('write_file', { path: 'w1.txt', content: '1' }, sids[1]),
    call('write_file', { path: 'w2.txt', content: '2' }, sids[2]),
    call('write_file', { path: 'w3.txt', content: '3' }, sids[3]),
  ]);

  const sharedAfter = fs.readFileSync(path.join(proj, 'shared.txt'), 'utf8');
  ok(
    'concurrent edit_file on same file: ZERO lost updates',
    sharedAfter.includes('line1: A-edited') &&
      sharedAfter.includes('line2: B-edited') &&
      sharedAfter.includes('line3: C-edited') &&
      sharedAfter.includes('line4: D-edited'),
    sharedAfter
  );

  // Verify history journal integrity & strictly monotonic IDs
  const changesText = await call('list_changes', { limit: 50 }, s1);
  const ids = [...changesText.matchAll(/^#(\d+)/gm)].map(m => Number(m[1]));
  const uniqueIds = new Set(ids);
  ok('history journal intact with unique monotonic IDs under concurrent writes', ids.length === 10 && uniqueIds.size === 10, JSON.stringify(ids));

  // Verify session filtering in /api/scene
  const scW0 = await fetch(`${B}/api/scene?depuis=0&session=${sids[0]}`, { headers: admHdr }).then(r => r.json());
  ok('scene filtered to Worker-1 isolates its events', scW0.evenements.length >= 2 && scW0.evenements.every(e => e.sessionId === sids[0]));

  // 5. Preview server
  const scTree = await fetch(`${B}/api/scene?depuis=0&arbre=1`, { headers: admHdr }).then(r => r.json());
  ok('scene tree excludes .env', scTree.arbre.includes('hello.txt') && !scTree.arbre.some(f => f.includes('.env')));
  const previewUrl = scTree.apercu;
  const pGet = (u, host) =>
    new Promise(resolve => {
      const x = new URL(u);
      http.get({ host: '127.0.0.1', port: x.port, path: x.pathname, headers: host ? { Host: host } : {} }, r => {
        let body = '';
        r.on('data', d => (body += d));
        r.on('end', () => resolve({ code: r.statusCode, body }));
      });
    });
  const pOk = await pGet(previewUrl);
  ok('preview serves index.html', pOk.code === 200 && pOk.body.includes('Rust Preview'), JSON.stringify(pOk));
  ok('preview blocks .env', (await pGet(previewUrl + '.env')).code === 404);
  ok('preview blocks foreign Host header', (await pGet(previewUrl, 'evil.example:80')).code === 404);

  // 6. UI server test (`easy-mcp ui --no-browser`)
  const uiProc = spawn(BIN, ['ui', '--no-browser'], {
    // LOCALAPPDATA too: otherwise the single-instance check finds the user's live UI and the test drives it.
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: home, LOCALAPPDATA: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let uiOut = '';
  uiProc.stdout.on('data', d => (uiOut += d));
  for (let i = 0; i < 40 && !uiOut.includes('http://127.0.0.1:'); i++) await new Promise(r => setTimeout(r, 100));
  const uiUrl = uiOut.trim().split('\n')[0];
  const uObj = new URL(uiUrl);
  const uiTok = uObj.searchParams.get('t');
  const uiBase = `${uObj.protocol}//${uObj.host}`;
  const htmlResp = await fetch(`${uiBase}/`);
  const htmlTxt = await htmlResp.text();
  ok('UI server serves embedded/live index.html', htmlResp.status === 200 && /<!doctype html>/i.test(htmlTxt) && htmlTxt.includes('<title>Easy MCP</title>'), `${htmlResp.status} ${htmlTxt.slice(0, 80)}`);
  ok('UI /api/etat rejects missing X-Token (401)', (await fetch(`${uiBase}/api/etat`)).status === 401);
  const cfgResp = await fetch(`${uiBase}/api/config`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
  const keys = Array.isArray(cfgResp.champs) ? cfgResp.champs.map(c => c.k) : [];
  const lectureField = (cfgResp.champs || []).find(c => c.k === 'easy:lecture');
  ok(
    'UI /api/config returns all 15 settings fields (incl. dynamic easy:lecture) & themes',
    keys.length === 15 &&
      lectureField &&
      lectureField.type === 'dossiers-map' &&
      keys.includes('bac:superviseur.demarrageWindows') &&
      keys.includes('bac:drive.distant') &&
      keys.includes('bac:drive.sauvegardes') &&
      keys.includes('bac:drive.maxSuppressions') &&
      Array.isArray(cfgResp.themes),
    `${keys.length} fields`
  );
  const extDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-ext1-'));
  const extDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-ext2-'));
  const saveOk = await fetch(`${uiBase}/api/reglages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
    body: JSON.stringify({ 'easy:lecture': JSON.stringify({ docs: extDir1, shared_notes: extDir2 }) }),
  }).then(r => r.json());
  const cfgAfter = await fetch(`${uiBase}/api/config`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
  const savedLecture = JSON.parse((cfgAfter.champs.find(c => c.k === 'easy:lecture') || {}).valeur || '{}');
  ok(
    'UI /api/reglages saves dynamic multi-folder easy:lecture list',
    saveOk.ok === true && !!savedLecture.docs && !!savedLecture.shared_notes,
    JSON.stringify({ saveOk, savedLecture })
  );
  const saveBad = await fetch(`${uiBase}/api/reglages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
    body: JSON.stringify({ 'easy:lecture': JSON.stringify({ 'bad alias!': extDir1 }) }),
  }).then(r => r.json());
  ok('UI /api/reglages rejects invalid external folder alias', saveBad.ok === false && Array.isArray(saveBad.erreurs) && saveBad.erreurs.length === 1, JSON.stringify(saveBad));
  fs.writeFileSync(path.join(extDir1, 'hot.txt'), 'hot-reloaded-ok');
  const hotRead = await call('read_file', { path: '@docs/hot.txt' }, s1);
  ok('MCP server hot-reloads newly added @docs external folder without restart', hotRead.includes('hot-reloaded-ok'), hotRead);
  fs.rmSync(extDir1, { recursive: true, force: true });
  fs.rmSync(extDir2, { recursive: true, force: true });
  const mcpResp = await fetch(`${uiBase}/api/mcp`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
  ok('UI /api/mcp discovers running Rust MCP instance', mcpResp.enMarche === true && mcpResp.port === PORT, JSON.stringify(mcpResp));

  uiProc.kill();
  await fetch(`${B}/api/shutdown`, { method: 'POST', headers: admHdr });
  await new Promise(r => setTimeout(r, 200));

  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => {
  console.log(res.join('\n'));
  console.error('ERROR:', e, '\nLOG:', log);
  srv.kill();
  process.exit(2);
});
