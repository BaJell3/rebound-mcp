// Test of the hardened Easy MCP: local server, no tunnel, disposable project.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const SERVER = path.join(__dirname, 'server.js');
const TOKEN = 'a'.repeat(48);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function waitReady(port, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.status) return; } catch {}
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`server on port ${port} did not become ready`);
}
const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-test-'));
fs.mkdirSync(path.join(proj, '.git')); fs.writeFileSync(path.join(proj, 'hello.txt'), 'hello');
const registre = path.join(proj, 'registre.json');
fs.writeFileSync(registre, JSON.stringify({ outils: [
  { nom: 'OutilCite', type: 'script', sert_a: 'x', quand: 'y', mots: 'z', appel: 'a' },
  { nom: 'CarnetCite', type: 'carnet', sert_a: 'x', quand: 'y', appel: 'a' },
  { nom: 'OutilInterne', type: 'script', sert_a: 'x', quand: 'y', appel: 'a' }] }));
let srv = null, log = '';
(async () => {
  const PORT = await freePort();
  srv = spawn(process.execPath, [SERVER, proj, '--port', String(PORT)], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', EASY_MCP_REGISTRE: registre, HOME: proj, USERPROFILE: proj }, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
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
  await waitReady(PORT);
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
  { const g = await call('write_file', { path: '.gitattributes', content: 'x' }); ok('.gitattributes refused', /blocked/i.test(g)); }
  ok('ADS stream refused', /not allowed/.test(await call('write_file', { path: 'hello.txt::$DATA', content: 'x' })));
  { const w = await call('write_file', { path: 'a.txt', content: 'x' }); ok('normal write (first project change, no error)', fs.existsSync(path.join(proj, 'a.txt')) && /#1/.test(w) && /"isError":false/.test(w)); }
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
  ok(`%ZZ -> HTTP ${bad.status}, server alive`, bad.status === 400 && srv.exitCode === null && (await fetch(`${B}/`)).status === 401);
  // 8. persisted toggle: read-only saved in config -> relaunched in read-only mode
  srv.kill();
  const cfg = path.join(proj, '.easy-mcp', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ ...(fs.existsSync(cfg) ? JSON.parse(fs.readFileSync(cfg, 'utf8')) : {}), readOnly: true }));
  const PORT2 = await freePort();
  const srv2 = spawn(process.execPath, [SERVER, proj, '--port', String(PORT2)], { env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: proj, USERPROFILE: proj }, stdio: 'ignore' });
  await waitReady(PORT2);
  const B2 = `http://127.0.0.1:${PORT2}`;
  const html = await (await fetch(`${B2}/?token=${TOKEN}`)).text();
  const admin = (html.match(/'X-Easy-Mcp-Admin': '([0-9a-f]{64})'/) || html.match(/([0-9a-f]{64})/) || [])[1];
  const s2 = await fetch(`${B2}/api/settings`, { headers: { 'X-Easy-Mcp-Admin': admin, Authorization: `Bearer ${TOKEN}` } }).then(r => r.json()).catch(e => ({ erreur: e.message }));
  srv2.kill();
  ok(`read-only persisted on relaunch (${JSON.stringify(s2)})`, s2.readOnly === true);
  // 9. rules, secrets parity & PreToolUse-compatible hook
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(proj, '.env.example'), 'EXAMPLE=1\n');
  fs.writeFileSync(path.join(proj, 'KANBAN.md'), 'generated\n');
  fs.mkdirSync(path.join(proj, 'private-vault'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'private-vault', 'note.txt'), 'hidden\n');
  const hookJs = path.join(proj, 'hook.js');
  fs.writeFileSync(hookJs, `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d);const p=(j.tool_input&&j.tool_input.file_path)||'';const c=(j.tool_input&&j.tool_input.command)||'';if(p.includes('hook-deny.txt')||c.includes('hook-denied-cmd')){process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'hook denied'}}));}else if(j.tool_name==='Read'){process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',additionalContext:'hook ctx'}}));}});`);
  fs.writeFileSync(path.join(proj, 'hook-deny.txt'), 'nope');
  const PORT3 = await freePort();
  const srv3 = spawn(process.execPath, [SERVER, proj, '--port', String(PORT3), '--enable-shell'], {
    env: {
      ...process.env,
      EASY_MCP_TOKEN: TOKEN,
      EASY_MCP_TUNNEL: 'none',
      HOME: proj,
      USERPROFILE: proj,
      EASY_MCP_READ_ONLY: '0',
      EASY_MCP_RULES: JSON.stringify({
        blockedPaths: ['private-vault'],
        readOnlyFiles: ['KANBAN.md'],
        warnOnRead: ['KANBAN.md'],
        blockedCommands: ['bad-cmd'],
        extraInstructions: 'Always check NEXT_SESSION.md',
        preToolHook: `"${process.execPath}" "${hookJs}"`
      })
    },
    stdio: 'ignore'
  });
  await waitReady(PORT3);
  const B3 = `http://127.0.0.1:${PORT3}`;
  const rpc3 = async (method, params) => {
    const r = await fetch(`${B3}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const t = await r.text(); const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : t;
  };
  const call3 = async (name, args) => JSON.stringify(await rpc3('tools/call', { name, arguments: args }));
  const init3 = await rpc3('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  ok('rules: extraInstructions included in initialize', (init3?.result?.instructions || '').includes('Always check NEXT_SESSION.md'));
  ok('secrets: .env refused in project read_file', /Secret file/i.test(await call3('read_file', { path: '.env' })));
  ok('secrets: .env.example allowed in project read_file', /EXAMPLE=1/.test(await call3('read_file', { path: '.env.example' })));
  ok('rules: blockedPaths refuses read_file', /blocked by rules/i.test(await call3('read_file', { path: 'private-vault/note.txt' })));
  ok('rules: readOnlyFiles refuses write_file', /Protected file/i.test(await call3('write_file', { path: 'KANBAN.md', content: 'x' })));
  const kanbanRead = await call3('read_file', { path: 'KANBAN.md' });
  ok('rules: warnOnRead & hook additionalContext on read_file', kanbanRead.includes('do not edit directly') && kanbanRead.includes('hook ctx'));
  ok('rules: blockUnsafeGit refuses git push --force', /Unsafe git command/i.test(await call3('execute_command', { command: 'git push --force' })));
  ok('rules: blockUnsafeGit refuses git add -A', /Unsafe git command/i.test(await call3('execute_command', { command: 'git add -A' })));
  ok('rules: blockedCommands refuses command', /Command blocked by rules/i.test(await call3('execute_command', { command: 'echo bad-cmd' })));
  ok('rules: preToolHook denies blocked read', /hook denied/.test(await call3('read_file', { path: 'hook-deny.txt' })));
  ok('rules: preToolHook denies blocked command', /hook denied/.test(await call3('execute_command', { command: 'echo hook-denied-cmd' })));
  // 10. skills & slash commands (/name)
  const projSkillDir = path.join(proj, '.claude', 'skills', 'my-skill');
  fs.mkdirSync(projSkillDir, { recursive: true });
  fs.writeFileSync(path.join(projSkillDir, 'SKILL.md'), '---\nname: my-skill\ndescription: Project test skill\n---\nProject skill body.\n');
  const extSkills = path.join(proj, 'extra-skills', 'global-only');
  fs.mkdirSync(extSkills, { recursive: true });
  fs.writeFileSync(path.join(extSkills, 'SKILL.md'), '---\nname: global-only\ndescription: Extra skill\n---\nExtra skill body.\n');
  const gemSkillDir = path.join(proj, '.gemini', 'config', 'skills', 'user-global-skill');
  fs.mkdirSync(gemSkillDir, { recursive: true });
  fs.writeFileSync(path.join(gemSkillDir, 'SKILL.md'), '---\nname: user-global-skill\ndescription: User global\n---\nUser global body.\n');
  fs.writeFileSync(path.join(proj, '.easy-mcp', 'config.json'), JSON.stringify({
    rules: {
      skillDirs: [path.join(proj, 'extra-skills')]
    }
  }));
  const PORT4 = await freePort();
  const srv4 = spawn(process.execPath, [SERVER, proj, '--port', String(PORT4)], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: proj, USERPROFILE: proj, EASY_MCP_READ_ONLY: '1' },
    stdio: 'ignore'
  });
  await waitReady(PORT4);
  const B4 = `http://127.0.0.1:${PORT4}`;
  const rpc4 = async (method, params) => {
    const r = await fetch(`${B4}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const t = await r.text(); const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : t;
  };
  const call4 = async (name, args) => JSON.stringify(await rpc4('tools/call', { name, arguments: args }));
  const init4 = await rpc4('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const ins4 = init4?.result?.instructions || '';
  ok('skills: instructions mention use_skill & project /my-skill', ins4.includes('use_skill') && ins4.includes('/my-skill'));
  const skList = await call4('list_skills', {});
  ok('skills: list_skills finds project, skillDirs and auto-discovered global skills', skList.includes('/my-skill') && skList.includes('/global-only') && skList.includes('/user-global-skill'));
  await new Promise(r => setTimeout(r, 30));
  fs.writeFileSync(path.join(proj, '.easy-mcp', 'config.json'), JSON.stringify({
    rules: { autoDiscoverSkills: false, skillDirs: [path.join(proj, 'extra-skills')] }
  }));
  const skListOff = await call4('list_skills', {});
  ok('skills: autoDiscoverSkills=false skips global skills while keeping project & skillDirs', skListOff.includes('/my-skill') && skListOff.includes('/global-only') && !skListOff.includes('/user-global-skill'));
  const skUse = await call4('use_skill', { name: '/my-skill', args: 'arg1' });
  ok('skills: use_skill resolves /name in read-only mode with args', skUse.includes('Project skill body.') && skUse.includes('Arguments: arg1'));
  const prList = await rpc4('prompts/list', {});
  ok('skills: prompts/list exposes skills', Array.isArray(prList?.result?.prompts) && prList.result.prompts.some(p => p.name === 'my-skill'));
  const prGet = await rpc4('prompts/get', { name: '/global-only', arguments: { args: 'p1' } });
  ok('skills: prompts/get returns skill text', (prGet?.result?.messages?.[0]?.content?.text || '').includes('Extra skill body.'));
  // 11. per-project config parity in server.js (inheritance, overrides, /api/settings per-project, /api/set-project reload)
  const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-durci-b-'));
  fs.writeFileSync(path.join(projB, 'private-b.txt'), 'proj-b-private\n');
  fs.writeFileSync(path.join(proj, '.easy-mcp', 'config.json'), JSON.stringify({
    readOnly: false,
    budgetAppelMs: 15000,
    rules: { extraInstructions: 'Global instruction' },
    projects: {
      [projB]: {
        readOnly: true,
        budgetAppelMs: 21000,
        rules: { blockedPaths: ['private-b.txt'], extraInstructions: 'Project B instruction' }
      }
    }
  }));
  const PORT5 = await freePort();
  const srv5 = spawn(process.execPath, [SERVER, proj, '--port', String(PORT5)], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: proj, USERPROFILE: proj },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log5 = '';
  srv5.stdout.on('data', d => (log5 += d));
  srv5.stderr.on('data', d => (log5 += d));
  const adm5Path = path.join(proj, '.easy-mcp', `admin-${PORT5}.json`);
  await waitReady(PORT5);
  for (let i = 0; i < 40 && !fs.existsSync(adm5Path); i++) await new Promise(r => setTimeout(r, 40));
  const B5 = `http://127.0.0.1:${PORT5}`;
  const adm5 = JSON.parse(fs.readFileSync(adm5Path, 'utf8'));
  const admHdr5 = { 'X-Easy-Mcp-Admin': adm5.admin, 'Content-Type': 'application/json' };
  const rpc5 = async (method, params) => {
    const r = await fetch(`${B5}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const t = await r.text(); const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : t;
  };
  await fetch(`${B5}/api/settings`, { method: 'POST', headers: admHdr5, body: JSON.stringify({ allowPrivateNetwork: true }) });
  const cfg5After = JSON.parse(fs.readFileSync(path.join(proj, '.easy-mcp', 'config.json'), 'utf8'));
  await fetch(`${B5}/api/set-project`, { method: 'POST', headers: admHdr5, body: JSON.stringify({ path: projB }) });
  const set5B = await fetch(`${B5}/api/settings`, { headers: admHdr5 }).then(r => r.json());
  const init5B = await rpc5('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const call5B = JSON.stringify(await rpc5('tools/call', { name: 'read_file', arguments: { path: 'private-b.txt' } }));
  const cond5 = cfg5After.allowPrivateNetwork !== true &&
      set5B.readOnly === true &&
      set5B.allowPrivateNetwork === false &&
      set5B.budgetAppelMs === 21000 &&
      (init5B?.result?.instructions || '').includes('Project B instruction') &&
      /blocked by rules/i.test(call5B);
  ok(
    'project-config (Node): /api/settings persists per-project and /api/set-project reloads project overrides' + (cond5 ? '' : ' -> ' + JSON.stringify({ globalApn: cfg5After.allowPrivateNetwork, set5B, hasInstr: (init5B?.result?.instructions || '').includes('Project B instruction'), call5B })),
    cond5
  );
  srv5.kill();
  fs.rmSync(projB, { recursive: true, force: true });
  srv4.kill();
  srv3.kill();
  console.log(res.join('\n'));
  fs.rmSync(proj, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e, '\nLOG:', log); if (srv) srv.kill(); process.exit(2); });
