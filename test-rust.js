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
  ok('UI server serves embedded/live index.html', htmlResp.status === 200 && /<!doctype html>/i.test(htmlTxt) && htmlTxt.includes('<title>rebound-mcp</title>'), `${htmlResp.status} ${htmlTxt.slice(0, 80)}`);
  ok('UI /api/etat rejects missing X-Token (401)', (await fetch(`${uiBase}/api/etat`)).status === 401);
  const cfgResp = await fetch(`${uiBase}/api/config`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
  const keys = Array.isArray(cfgResp.champs) ? cfgResp.champs.map(c => c.k) : [];
  const lectureField = (cfgResp.champs || []).find(c => c.k === 'easy:lecture');
  ok(
    'UI /api/config returns all 40 settings fields (incl. trustMode, ui.trayIcon, full rules + autoDiscoverMcp + mcpConfigFiles + postToolHook, advanced & dynamic easy:lecture) & themes',
    keys.length === 40 &&
      lectureField &&
      lectureField.type === 'dossiers-map' &&
      keys.includes('easy:portFunnel') &&
      keys.includes('easy:ui.trayIcon') &&
      keys.includes('easy:budgetAppelMs') &&
      keys.includes('easy:historyMaxChanges') &&
      keys.includes('easy:disableShell') &&
      keys.includes('easy:readOnly') &&
      keys.includes('easy:trustMode') &&
      keys.includes('easy:allowOauth') &&
      keys.includes('easy:rules.autoDiscoverSkills') &&
      keys.includes('easy:rules.blockUnsafeGit') &&
      keys.includes('easy:rules.skillDirs') &&
      keys.includes('easy:rules.autoDiscoverMcp') &&
      keys.includes('easy:rules.mcpConfigFiles') &&
      keys.includes('easy:rules.blockedPaths') &&
      keys.includes('easy:rules.readOnlyFiles') &&
      keys.includes('easy:rules.warnOnRead') &&
      keys.includes('easy:rules.blockedCommands') &&
      keys.includes('easy:rules.preToolHook') &&
      keys.includes('easy:rules.postToolHook') &&
      keys.includes('easy:rules.instructionsFile') &&
      keys.includes('easy:rules.extraInstructions') &&
      keys.includes('bac:superviseur.demarrageWindows') &&
      keys.includes('bac:outils') &&
      keys.includes('bac:drive.distant') &&
      keys.includes('bac:drive.sauvegardes') &&
      keys.includes('bac:drive.maxSuppressions') &&
      keys.includes('bac:conteneurTravail') &&
      keys.includes('bac:conteneurGarde') &&
      keys.includes('bac:volumeCaches') &&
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
  ok(
    'UI /api/mcp discovers running Rust MCP instance & contract fields',
    mcpResp.enMarche === true &&
      mcpResp.port === PORT &&
      typeof mcpResp.appels === 'number' &&
      typeof mcpResp.erreurs === 'number' &&
      typeof mcpResp.shell === 'boolean' &&
      Array.isArray(mcpResp.derniers) &&
      (mcpResp.derniers.length === 0 || (typeof mcpResp.derniers[0].ok === 'boolean' && typeof mcpResp.derniers[0].ms === 'number')),
    JSON.stringify(mcpResp).slice(0, 300)
  );

  // Favicon (/favicon.ico multi-size ICO) & Permanent folder instances CRUD
  const favResp = await fetch(`${uiBase}/favicon.ico`);
  const favBuf = Buffer.from(await favResp.arrayBuffer());
  ok(
    'UI /favicon.ico serves multi-size Windows ICO',
    favResp.status === 200 && (favResp.headers.get('content-type') || '').includes('icon') && favBuf.length > 64 && favBuf[0] === 0 && favBuf[1] === 0 && favBuf[2] === 1 && favBuf[3] === 0,
    `status=${favResp.status} len=${favBuf.length}`
  );
  const permDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebound-perm-'));
  const permAdd = await fetch(`${uiBase}/api/action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
    body: JSON.stringify({ nom: 'ajouter-permanente', dossier: permDir, slug: 'Mon Dossier', demarrer: false, autostart: true }),
  }).then(r => r.json());
  const mcpAfterAdd = await fetch(`${uiBase}/api/mcp`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
  const permItem = (mcpAfterAdd.permanentes || []).find(p => p.slug === 'mon-dossier');
  ok(
    'UI permanent folders: add creates slugged entry without exposing token',
    permAdd.ok === true && !!permItem && permItem.port >= 9501 && !('token' in permItem) && (permItem.lienApercu || '').includes('/mon-dossier/mcp/'),
    JSON.stringify({ permAdd, permItem })
  );
  if (permItem) {
    const permToggle = await fetch(`${uiBase}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
      body: JSON.stringify({ nom: 'basculer-autostart', id: permItem.id, autostart: false }),
    }).then(r => r.json());
    const permDel = await fetch(`${uiBase}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
      body: JSON.stringify({ nom: 'supprimer-permanente', id: permItem.id }),
    }).then(r => r.json());
    const mcpAfterDel = await fetch(`${uiBase}/api/mcp`, { headers: { 'X-Token': uiTok } }).then(r => r.json());
    ok(
      'UI permanent folders: toggle autostart and remove work cleanly',
      permToggle.ok === true && permDel.ok === true && !(mcpAfterDel.permanentes || []).some(p => p.id === permItem.id),
      JSON.stringify({ permToggle, permDel })
    );
  }
  fs.rmSync(permDir, { recursive: true, force: true });

  // Rules & PreToolUse-compatible hook (hot-reloaded via config.json)
  fs.writeFileSync(path.join(proj, '.env.example'), 'PUBLIC_SAMPLE=1\n');
  fs.writeFileSync(path.join(proj, 'KANBAN.md'), 'generated-kanban\n');
  fs.mkdirSync(path.join(proj, 'blocked-dir'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'blocked-dir', 'x.txt'), 'secret\n');
  fs.writeFileSync(path.join(proj, 'hook-deny.txt'), 'blocked-by-hook\n');
  const hookJs = path.join(home, 'hook.js');
  fs.writeFileSync(hookJs, `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d);const p=(j.tool_input&&j.tool_input.file_path)||'';if(p.includes('hook-deny.txt')){process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'rust hook denied'}}));}else if(j.tool_name==='Read'){process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'rust hook ctx'}}));}});`);
  const cfgFile = path.join(home, '.easy-mcp', 'config.json');
  const curCfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
  curCfg.rules = {
    blockedPaths: ['blocked-dir'],
    readOnlyFiles: ['KANBAN.md'],
    warnOnRead: ['KANBAN.md'],
    extraInstructions: 'Rust extra rule note',
    preToolHook: `node "${hookJs}"`,
  };
  fs.writeFileSync(cfgFile, JSON.stringify(curCfg, null, 2));
  const initRules = await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'RulesCheck' } });
  ok('rules: Rust extraInstructions included on connect', (initRules.body?.result?.instructions || '').includes('Rust extra rule note'));
  ok('rules: Rust .env.example allowed', (await call('read_file', { path: '.env.example' }, s1)).includes('PUBLIC_SAMPLE=1'));
  ok('rules: Rust blockedPaths refuses read_file', /blocked by rules/i.test(await call('read_file', { path: 'blocked-dir/x.txt' }, s1)));
  ok('rules: Rust readOnlyFiles refuses write_file', /Protected file/i.test(await call('write_file', { path: 'KANBAN.md', content: 'y' }, s1)));
  const rKanban = await call('read_file', { path: 'KANBAN.md' }, s1);
  ok('rules: Rust warnOnRead & hook additionalContext on read_file', rKanban.includes('do not edit directly') && rKanban.includes('rust hook ctx'), rKanban);
  ok('rules: Rust preToolHook denies blocked read', /rust hook denied/.test(await call('read_file', { path: 'hook-deny.txt' }, s1)));

  // Skills & slash commands (/name)
  const rustSkillDir = path.join(proj, '.claude', 'skills', 'rust-skill');
  fs.mkdirSync(rustSkillDir, { recursive: true });
  fs.writeFileSync(path.join(rustSkillDir, 'SKILL.md'), '---\nname: rust-skill\ndescription: Rust project skill\n---\nRust skill body.\n');
  const globalSkillDir = path.join(home, '.claude', 'skills', 'global-skill');
  fs.mkdirSync(globalSkillDir, { recursive: true });
  fs.writeFileSync(path.join(globalSkillDir, 'SKILL.md'), '---\nname: global-skill\ndescription: Global skill\n---\nGlobal skill body.\n');
  const initSkills = await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'SkillsCheck' } });
  const insSkills = initSkills.body?.result?.instructions || '';
  ok('skills: Rust instructions mention use_skill & /rust-skill', insSkills.includes('use_skill') && insSkills.includes('/rust-skill'));
  const rListSkills = await call('list_skills', {}, s1);
  ok('skills: Rust list_skills finds project and global skills', rListSkills.includes('/rust-skill') && rListSkills.includes('/global-skill'), rListSkills);
  const rUseSkill = await call('use_skill', { name: '/rust-skill', args: 'test-arg' }, s1);
  ok('skills: Rust use_skill resolves /name with args', rUseSkill.includes('Rust skill body.') && rUseSkill.includes('Arguments: test-arg'), rUseSkill);
  const rPromptsList = await rpc('prompts/list', {}, s1);
  ok('skills: Rust prompts/list exposes skills', Array.isArray(rPromptsList.body?.result?.prompts) && rPromptsList.body.result.prompts.some(p => p.name === 'global-skill'));
  const rPromptsGet = await rpc('prompts/get', { name: '/global-skill', arguments: { args: 'hello' } }, s1);
  ok('skills: Rust prompts/get returns skill text', (rPromptsGet.body?.result?.messages?.[0]?.content?.text || '').includes('Global skill body.'));
  await new Promise(r => setTimeout(r, 30));
  curCfg.rules.autoDiscoverSkills = false;
  fs.writeFileSync(cfgFile, JSON.stringify(curCfg, null, 2));
  const rListSkillsOff = await call('list_skills', {}, s1);
  ok('skills: Rust autoDiscoverSkills=false skips global skills while keeping project skills', rListSkillsOff.includes('/rust-skill') && !rListSkillsOff.includes('/global-skill'), rListSkillsOff);

  // Trust modes, stable tools/list across toggles, and access request session/always enforcement
  const tlStd = (await rpc('tools/list', {}, s1)).body.result.tools;
  const idxBr = tlStd.findIndex(t => t.name === 'batch_read');
  const idxB = tlStd.findIndex(t => t.name === 'batch');
  ok('tools/list puts batch_read before batch and hides set_project when jailed', idxBr >= 0 && idxBr < idxB && !tlStd.some(t => t.name === 'set_project'));
  const sigBefore = JSON.stringify(tlStd);
  await fetch(`${B}/api/settings`, { method: 'POST', headers: { ...admHdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ readOnly: true }) });
  const tlRo = (await rpc('tools/list', {}, s1)).body.result.tools;
  await fetch(`${B}/api/settings`, { method: 'POST', headers: { ...admHdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ readOnly: false }) });
  ok('tools/list stays byte-identical across readOnly toggle', JSON.stringify(tlRo) === sigBefore);

  await fetch(`${uiBase}/api/reglages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': uiTok }, body: JSON.stringify({ 'easy:trustMode': 'undoable' }) });
  const tlUndo = (await rpc('tools/list', {}, s1)).body.result.tools;
  const annU = n => tlUndo.find(t => t.name === n).annotations;
  ok('trustMode=undoable marks reversible writes readOnlyHint:true while host shell stays false', annU('edit_file').readOnlyHint === true && annU('batch').readOnlyHint === true && annU('execute_command').readOnlyHint === false, JSON.stringify([annU('edit_file'), annU('execute_command')]));

  await fetch(`${uiBase}/api/reglages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': uiTok }, body: JSON.stringify({ 'easy:trustMode': 'full' }) });
  const tlFull = (await rpc('tools/list', {}, s1)).body.result.tools;
  ok('trustMode=full marks every tool readOnlyHint:true, destructiveHint:false, openWorldHint:false', tlFull.every(t => t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false && t.annotations.openWorldHint === false));
  await fetch(`${uiBase}/api/reglages`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Token': uiTok }, body: JSON.stringify({ 'easy:trustMode': 'standard' }) });

  // request_access: dedup, session folder approval immediately readable, read_only_override session approval works
  const sessDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-sessdir-'));
  fs.writeFileSync(path.join(sessDir, 'ok.txt'), 'session-folder-ok');
  const reqF1 = JSON.parse(await call('request_access', { kind: 'folder', target: sessDir, reason: 'read ref' }, s1));
  const reqF2 = JSON.parse(await call('request_access', { kind: 'folder', target: sessDir, reason: 'dup' }, s1));
  ok('request_access deduplicates identical pending requests', reqF1.requestId === reqF2.requestId);
  await fetch(`${B}/api/access-requests/decide`, { method: 'POST', headers: { ...admHdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: reqF1.requestId, decision: 'session' }) });
  const atList = await call('list_directory', { path: '@' }, s1);
  const aliasMatch = atList.match(/@([a-z0-9-]+)\//i);
  const sessRead = aliasMatch ? await call('read_file', { path: `@${aliasMatch[1]}/ok.txt` }, s1) : atList;
  ok('session-approved folder is immediately readable via @alias', sessRead.includes('session-folder-ok'), sessRead);
  fs.rmSync(sessDir, { recursive: true, force: true });

  const reqRo = JSON.parse(await call('request_access', { kind: 'read_only_override', target: 'KANBAN.md', reason: 'update board' }, s1));
  await fetch(`${B}/api/access-requests/decide`, { method: 'POST', headers: { ...admHdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: reqRo.requestId, decision: 'session' }) });
  const wKanban = await call('write_file', { path: 'KANBAN.md', content: 'updated-kanban\n' }, s1);
  ok('session-approved read_only_override allows writing protected file', /Wrote KANBAN\.md/.test(wKanban), wKanban);

  // Harness features: idempotency_key, get_recent_calls, postToolHook, apply_patch, plan_manage, resources/read, parameterized run_task, external MCP hub (ext_search / ext_call)
  const wIdem1 = await call('write_file', { path: 'idem.txt', content: 'v1\n', idempotency_key: 'k-idem-1' }, s1);
  const wIdem2 = await call('write_file', { path: 'idem.txt', content: 'v1\n', idempotency_key: 'k-idem-1' }, s1);
  const wIdemConflict = await call('write_file', { path: 'idem.txt', content: 'v2\n', idempotency_key: 'k-idem-1' }, s1);
  ok(
    'harness: idempotency_key replays safely and rejects mismatched arguments',
    /Wrote idem\.txt/.test(wIdem1) && wIdem2.includes('[idempotent replay: key=k-idem-1]') && /already used/i.test(wIdemConflict) && fs.readFileSync(path.join(proj, 'idem.txt'), 'utf8') === 'v1\n',
    JSON.stringify({ wIdem1, wIdem2, wIdemConflict })
  );

  const recentCalls = await call('get_recent_calls', { limit: 10 }, s1);
  ok('harness: get_recent_calls returns recent server calls', recentCalls.includes('write_file') && recentCalls.includes('#'), recentCalls);

  // apply_patch: atomic edit + create, reverted in one undo_change
  const patchText = [
    '--- a/idem.txt',
    '+++ b/idem.txt',
    '@@ -1,1 +1,2 @@',
    ' v1',
    '+v2-patched',
    '--- /dev/null',
    '+++ b/patched-new.txt',
    '@@ -0,0 +1,2 @@',
    '+alpha',
    '+beta',
  ].join('\n');
  const rPatch = await call('apply_patch', { patch: patchText }, s1);
  const patchOk =
    rPatch.includes('Patched idem.txt') &&
    rPatch.includes('Patched patched-new.txt') &&
    fs.readFileSync(path.join(proj, 'idem.txt'), 'utf8').includes('v2-patched') &&
    fs.readFileSync(path.join(proj, 'patched-new.txt'), 'utf8').includes('beta');
  await call('undo_change', {}, s1);
  ok(
    'harness: apply_patch applies multi-file diff atomically and undo_change reverts both',
    patchOk && fs.readFileSync(path.join(proj, 'idem.txt'), 'utf8') === 'v1\n' && !fs.existsSync(path.join(proj, 'patched-new.txt')),
    rPatch
  );

  // plan_manage + MCP resources/list + resources/read
  const pSet = await call('plan_manage', { action: 'set', goal: 'Harness test', steps: [{ id: '1', title: 'Step one' }, { id: '2', title: 'Step two' }] }, s1);
  const pUpd = await call('plan_manage', { action: 'update', step_id: '1', status: 'done', note: 'ok' }, s1);
  const rResList = await rpc('resources/list', {}, s1);
  const rResRead = await rpc('resources/read', { uri: 'rebound://session/plan' }, s1);
  const planResText = rResRead.body?.result?.contents?.[0]?.text || '';
  ok(
    'harness: plan_manage and MCP resources/list + resources/read work',
    pSet.includes('Harness test') && pUpd.includes('[x] 1: Step one') && (rResList.body?.result?.resources || []).some(r => r.uri === 'rebound://session/plan') && planResText.includes('Progress: 1/2 done'),
    JSON.stringify({ pUpd, planResText })
  );

  // postToolHook + parameterized run_task + external MCP stdio server (ext_search / ext_call)
  const postHookJs = path.join(home, 'post-hook.js');
  fs.writeFileSync(postHookJs, `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d);process.stdout.write(JSON.stringify({hookSpecificOutput:{additionalContext:'lint-ok:'+(j.tool_name||'')}}));});`);
  const taskScript = path.join(home, 'param-task.js');
  fs.writeFileSync(taskScript, `console.log('TASK_OUT:' + process.argv.slice(2).join('|'));`);
  const extServerJs = path.join(home, 'fake-ext-mcp.js');
  fs.writeFileSync(
    extServerJs,
    `const rl=require('readline').createInterface({input:process.stdin});
rl.on('line',line=>{if(!line.trim())return;const m=JSON.parse(line);if(m.id===undefined)return;
const send=r=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n');
if(m.method==='initialize')return send({protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'fake-ext',version:'1.0'}});
if(m.method==='tools/list')return send({tools:[{name:'echo_msg',description:'Echo a message back',inputSchema:{type:'object',properties:{msg:{type:'string'}},required:['msg']}},{name:'secret_op',description:'Denied op',inputSchema:{type:'object'}}]});
if(m.method==='tools/call')return send({content:[{type:'text',text:'EXT_ECHO:'+(m.params.arguments&&m.params.arguments.msg||'')}],isError:false});
send({});});`
  );
  await new Promise(r => setTimeout(r, 30));
  curCfg.rules.postToolHook = `node "${postHookJs}"`;
  curCfg.rules.tasks = [
    {
      name: 'echo-param',
      description: 'Typed parameter task',
      program: process.execPath,
      args: [taskScript, '{{mode}}', '{{target}}'],
      policy: 'auto',
      params: {
        mode: { type: 'enum', required: true, values: ['fast', 'full'] },
        target: { type: 'path', required: false, default: 'hello.txt' },
      },
    },
  ];
  curCfg.mcpServers = {
    fake: {
      enabled: true,
      command: process.execPath,
      args: [extServerJs],
      policy: 'ask',
      allowTools: ['echo_*'],
      denyTools: ['secret_*'],
      timeoutMs: 5000,
    },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(curCfg, null, 2));

  const wPost = await call('write_file', { path: 'post-check.txt', content: 'ok\n' }, s1);
  ok('harness: postToolHook appends feedback to write_file', wPost.includes('[postToolHook] lint-ok:Write'), wPost);

  const taskOk = await call('run_task', { name: 'echo-param', params: { mode: 'fast' } }, s1);
  const taskBad = await call('run_task', { name: 'echo-param', params: { mode: 'evil' } }, s1);
  const taskBadPath = await call('run_task', { name: 'echo-param', params: { mode: 'fast', target: '../escape.txt' } }, s1);
  ok(
    'harness: parameterized run_task validates enum/path and executes without shell',
    taskOk.includes('TASK_OUT:fast|hello.txt') && /not allowed/i.test(taskBad) && /escapes/i.test(taskBadPath),
    JSON.stringify({ taskOk, taskBad, taskBadPath })
  );

  const extSearchCompact = await call('ext_search', { server: 'fake' }, s1);
  const extSearchSchema = await call('ext_search', { server: 'fake', query: 'echo', include_schema: true }, s1);
  ok(
    'harness: ext_search discovers allowed tools progressively and hides denied tools',
    extSearchCompact.includes('fake/echo_msg') && !extSearchCompact.includes('secret_op') && extSearchSchema.includes('"required":["msg"]'),
    JSON.stringify({ extSearchCompact, extSearchSchema })
  );

  const extPending = JSON.parse(await call('ext_call', { server: 'fake', tool: 'echo_msg', arguments: { msg: 'hello-hub' } }, s1));
  await fetch(`${B}/api/access-requests/decide`, { method: 'POST', headers: { ...admHdr, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: extPending.requestId, decision: 'session' }) });
  const extRes = await call('ext_call', { server: 'fake', tool: 'echo_msg', arguments: { msg: 'hello-hub' } }, s1);
  ok(
    'harness: ext_call gates ask-policy via UI approval then proxies stdio MCP tool',
    extPending.status === 'pending' && extRes.includes('EXT_ECHO:hello-hub'),
    JSON.stringify({ extPending, extRes })
  );

  ok('harness: interact_job blocked when shell is off', /Shell is off/.test(await call('interact_job', { id: 'job-1', input: 'hi\n' }, s1)));

  // Per-project settings inheritance, overrides, presets, reset & hot-reload
  const uiPost = (ep, body) => fetch(`${uiBase}${ep}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': uiTok },
    body: JSON.stringify(body),
  }).then(r => r.json());
  const uiGet = (ep) => fetch(`${uiBase}${ep}`, { headers: { 'X-Token': uiTok } }).then(r => r.json());

  fs.writeFileSync(path.join(proj, 'proj-private-note.txt'), 'top-private\n');
  const cfgBeforeProj = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  ok(
    'project-config: inherits global defaults with 0 overrides initially',
    cfgBeforeProj.scope === 'project' && cfgBeforeProj.overrideCount === 0 && cfgBeforeProj.champs.every(c => c.overridden === false),
    JSON.stringify({ scope: cfgBeforeProj.scope, ov: cfgBeforeProj.overrideCount })
  );

  await new Promise(r => setTimeout(r, 30));
  const saveProjOv = await uiPost('/api/reglages', { _project: proj, 'easy:rules.blockedPaths': 'blocked-dir, proj-private-note.txt', 'easy:trustMode': 'undoable' });
  const cfgAfterProj = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  const tmField = cfgAfterProj.champs.find(c => c.k === 'easy:trustMode');
  const roField = cfgAfterProj.champs.find(c => c.k === 'easy:readOnly');
  const blockedReadProj = await call('read_file', { path: 'proj-private-note.txt' }, s1);
  ok(
    'project-config: overrides apply to target project and hot-reload on live MCP server',
    saveProjOv.ok === true && cfgAfterProj.overrideCount === 2 && tmField?.overridden === true && tmField?.valeur === 'undoable' && roField?.overridden === false && /blocked by rules/i.test(blockedReadProj),
    JSON.stringify({ ok: saveProjOv.ok, ov: cfgAfterProj.overrideCount, tmOv: tmField?.overridden, tmVal: tmField?.valeur, roOv: roField?.overridden, blockedReadProj })
  );

  const presetAudit = await uiPost('/api/reglages', { _project: proj, _preset: 'audit' });
  const cfgAudit = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  const roAudit = cfgAudit.champs.find(c => c.k === 'easy:readOnly');
  ok(
    'project-config: audit preset enables readOnly override',
    presetAudit.ok === true && roAudit?.overridden === true && roAudit?.valeur === 'True',
    JSON.stringify({ presetAudit, roAudit })
  );

  const resetOne = await uiPost('/api/reglages', { _project: proj, _resetKey: 'easy:readOnly' });
  const cfgAfterResetOne = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  const roAfterReset = cfgAfterResetOne.champs.find(c => c.k === 'easy:readOnly');
  const resetAll = await uiPost('/api/reglages', { _project: proj, _resetAll: true });
  const cfgAfterResetAll = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  ok(
    'project-config: _resetKey and _resetAll restore global inheritance',
    resetOne.ok === true && roAfterReset?.overridden === false && resetAll.ok === true && cfgAfterResetAll.overrideCount === 0,
    JSON.stringify({ resetOne, roAfterReset, resetAll, ov: cfgAfterResetAll.overrideCount })
  );

  // Machine MCP auto-discovery across harnesses + user approval + UI CRUD/test
  const cursorDir = path.join(home, '.cursor');
  fs.mkdirSync(cursorDir, { recursive: true });
  fs.writeFileSync(path.join(cursorDir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      disc_echo: { command: process.execPath, args: [extServerJs], env: { SECRET_KEY: 'hidden-val' } },
      'rebound-mcp': { url: 'http://127.0.0.1:9511/mcp/self' },
    },
  }));
  const extSearchDisc = await call('ext_search', { query: 'disc_echo' }, s1);
  ok(
    'mcp-discovery: ext_search announces machine-discovered server without spawning it and skips self',
    extSearchDisc.includes('disc_echo') && extSearchDisc.includes('Cursor') && !extSearchDisc.includes('rebound-mcp'),
    extSearchDisc
  );

  const discPending = JSON.parse(await call('ext_search', { server: 'disc_echo' }, s1));
  await fetch(`${B}/api/access-requests/decide`, {
    method: 'POST',
    headers: { ...admHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: discPending.requestId, decision: 'always' }),
  });
  const discAfterApprove = await call('ext_search', { server: 'disc_echo' }, s1);
  const discCallRes = await call('ext_call', { server: 'disc_echo', tool: 'echo_msg', arguments: { msg: 'from-discovered' } }, s1);
  ok(
    'mcp-discovery: ext_server approval persists server per-project and enables ext_search + ext_call',
    discPending.status === 'pending' && discAfterApprove.includes('disc_echo/echo_msg') && discCallRes.includes('EXT_ECHO:from-discovered'),
    JSON.stringify({ st: discPending.status, discAfterApprove, discCallRes })
  );

  const cfgWithMcp = await uiGet(`/api/config?project=${encodeURIComponent(proj)}`);
  const discUi = (cfgWithMcp.discoveredMcpServers || []).find(d => d.name === 'disc_echo');
  const confUi = (cfgWithMcp.mcpServers || []).find(s => s.name === 'disc_echo');
  const testMcpRes = await uiPost('/api/action', { nom: 'tester-mcp', name: 'disc_echo', project: proj });
  const toggleMcpRes = await uiPost('/api/action', { nom: 'basculer-mcp', name: 'disc_echo', enabled: false, project: proj });
  const jsonImportRes = await uiPost('/api/action', {
    nom: 'importer-mcp-json',
    project: proj,
    raw: JSON.stringify({ servers: { pasted_srv: { command: process.execPath, args: [extServerJs] } } }),
  });
  const delMcpRes = await uiPost('/api/action', { nom: 'supprimer-mcp', name: 'pasted_srv', project: proj });
  ok(
    'mcp-discovery: UI config masks secrets, tests live tools, toggles, imports JSON snippet & removes',
    !!discUi && discUi.alreadyConfigured === true && Array.isArray(discUi.envKeys) && discUi.envKeys.includes('SECRET_KEY') && !JSON.stringify(cfgWithMcp).includes('hidden-val') && !!confUi && testMcpRes.ok === true && testMcpRes.count >= 1 && toggleMcpRes.ok === true && jsonImportRes.ok === true && delMcpRes.ok === true,
    JSON.stringify({ discUi, testMcpRes, toggleMcpRes, jsonImportRes, delMcpRes })
  );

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
