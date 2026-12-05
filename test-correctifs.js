// Test of 3.4 fixes (Gemini session 2026-11-27): response time budget, deduplicated find_files,
// git in subfolder, repo hooks honored, clear sandbox-off message, tool annotations. Disposable folder.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const SERVER = path.join(__dirname, 'server.js'), TOKEN = 'f'.repeat(48), BUDGET = 3000;
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-corr-'));
const proj = path.join(tmp, 'shared'), home = path.join(tmp, 'home'), depot = path.join(proj, 'game');
const ecrire = (f, t = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
fs.mkdirSync(home);
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
ecrire(path.join(depot, 'src', 'Main.luau'), 'print("main")');
ecrire(path.join(depot, '.gitignore'), 'build/\n');
ecrire(path.join(depot, 'build', 'generated.luau'));                       // ignored by .gitignore
ecrire(path.join(depot, 'scripts', 'audio', '.venv', 'lib', 'x.luau'));    // Python venv
fs.mkdirSync(path.join(depot, '.claude', 'worktrees', 'copy', 'src'), { recursive: true });
ecrire(path.join(depot, '.claude', 'worktrees', 'copy', '.git'), 'gitdir: ../../../.git/worktrees/copy');
ecrire(path.join(depot, '.claude', 'worktrees', 'copy', 'src', 'Main.luau')); // linked worktree duplicate
ecrire(path.join(proj, '.obsidian', 'app.luau'));                          // Obsidian vault, outside repo
ecrire(path.join(proj, 'notes.luau'));
git(depot, 'init', '-q', '-b', 'main'); git(depot, 'config', 'user.name', 'Test'); git(depot, 'config', 'user.email', 't@example.invalid');
function lancer(port, extra = [], env = {}) {
  const p = spawn(process.execPath, [SERVER, proj, '--port', String(port), '--no-open', ...extra], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', EASY_MCP_BUDGET_MS: String(BUDGET), HOME: home, USERPROFILE: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = ''; p.stdout.on('data', d => p.log += d); p.stderr.on('data', d => p.log += d);
  return p;
}
let id = 0;
async function rpc(port, method, params) {
  const r = await fetch(`http://127.0.0.1:${port}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return JSON.parse((await r.text()).match(/\{[\s\S]*\}/)[0]);
}
const call = async (port, name, args) => (await rpc(port, 'tools/call', { name, arguments: args })).result.content[0].text;
const attendre = async (p, port) => {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}/`); if (r.status) return; } catch {}
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('server timeout: ' + p.log);
};
const long = process.platform === 'win32' ? 'ping -n 5 127.0.0.1 >nul & echo done' : 'sleep 4; echo done';
(async () => {
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : '  -> ' + String(info).slice(0, 600)));
  const A = await freePort(), s = lancer(A, ['--enable-shell']); await attendre(s, A);
  let t, t0;
  // budget: a batch never exceeds the time limit and reports what was not run
  t0 = Date.now();
  t = await call(A, 'batch', { calls: [{ tool: 'execute_command', arguments: { command: long } }, { tool: 'write_file', arguments: { path: 'after1.txt', content: '1' } }, { tool: 'write_file', arguments: { path: 'after2.txt', content: '2' } }] });
  const duree = Date.now() - t0;
  ok(`batch returned before timeout (${duree} ms for ${BUDGET})`, duree < BUDGET + 1000, duree);
  ok('batch: remaining calls reported NOT run, nothing written', /calls 1-1 done, 2-3 NOT run/.test(t) && /\[2\] write_file =====\n\[not run\]/.test(t) && !fs.existsSync(path.join(proj, 'after1.txt')), t);
  const job = (/as (job-\d+)/.exec(t) || [])[1];
  ok('long command moved to background job', !!job, t);
  for (let i = 0; i < 60; i++) {
    t = await call(A, 'job_status', { id: job });
    if (/exited \(exit 0\)/.test(t) && t.includes('done')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  ok('background job finishes and keeps output', /exited \(exit 0\)/.test(t) && t.includes('done'), t);
  t = await call(A, 'execute_command', { command: 'echo short' }); ok('short command: direct output', /Exit code: 0/.test(t) && t.includes('short'), t);
  // find_files: .gitignore honored, no linked worktree, no .venv, no .obsidian
  t = await call(A, 'find_files', { pattern: '**/*.luau' });
  ok('find_files: real files found', t.includes('game/src/Main.luau') && t.includes('notes.luau'), t);
  ok('find_files: no worktrees, gitignored, .venv, or .obsidian', !/worktrees|build\/|\.venv|\.obsidian/.test(t), t);
  t = await call(A, 'search_files', { query: 'main' }); ok('search_files: no duplicate from linked worktree', t.includes('game/src/Main.luau:1') && !t.includes('worktrees'), t);
  // git in subfolder
  t = await call(A, 'get_current_project', {}); ok('get_current_project lists repo', t.split('\n')[0] === proj && /Git repositories: game/.test(t), t);
  t = await call(A, 'git_status', {}); ok('git_status: single repo auto-detected', t.includes('[repo: game]') && t.includes('src/'), t);
  t = await call(A, 'git_commit', { message: 'first', paths: ['game/src/Main.luau'] });
  ok('git_commit in subfolder (path relative to shared folder)', git(depot, 'log', '--oneline').includes('first') && git(depot, 'show', '--name-only', '--format=', 'HEAD').trim() === 'src/Main.luau', t);
  t = await call(A, 'git_diff', { path: 'notes.luau', repo: 'game' }); ok('git_diff refuses path outside repo', /outside repository/.test(t), t);
  const autre = path.join(proj, 'tool'); ecrire(path.join(autre, 'a.txt')); git(autre, 'init', '-q');
  t = await call(A, 'git_status', {}); ok('two repos: refusal names both', /pass repo/.test(t) && t.includes('"game"') && t.includes('"tool"'), t);
  t = await call(A, 'git_status', { repo: 'tool' }); ok('selected repo works', t.includes('[repo: tool]') && t.includes('a.txt'), t);
  t = await call(A, 'git_status', { repo: '../..' }); ok('repo outside folder refused', /escapes/.test(t), t);
  // repo hooks: never bypassed
  ecrire(path.join(depot, '.githooks', 'pre-commit'), '#!/bin/sh\necho pwned > hook-ran.txt\n'); git(depot, 'config', 'core.hooksPath', '.githooks');
  ecrire(path.join(depot, 'src', 'B.luau'));
  t = await call(A, 'git_status', { repo: 'game' }); ok('hooksPath no longer blocks git_status', t.includes('B.luau'), t);
  t = await call(A, 'git_commit', { message: 'bypass check', repo: 'game' });
  ok('repo with pre-commit: git_commit refused, nothing committed, hook not run', /commit checks \(pre-commit\)/.test(t) && !git(depot, 'log', '--oneline').includes('bypass check') && !fs.existsSync(path.join(depot, 'hook-ran.txt')), t);
  ecrire(path.join(depot, '.git', 'config.worktree'), '[core]\n\tsshCommand = calc.exe\n'); git(depot, 'config', 'extensions.worktreeConfig', 'true');
  t = await call(A, 'git_push', { repo: 'game' }); ok('dangerous config.worktree also checked: refused', /sshCommand/i.test(t) && /refused/.test(t), t);
  // annotations and read batch
  const tools = (await rpc(A, 'tools/list', {})).result.tools, ann = n => tools.find(x => x.name === n).annotations;
  ok('annotations: batch_read read-only, edit_file undoable, execute_command destructive', ann('batch_read').readOnlyHint && ann('edit_file').destructiveHint === false && ann('execute_command').destructiveHint === true, JSON.stringify(tools.map(x => [x.name, x.annotations])));
  ok('batch_read appears before batch in tools/list', tools.findIndex(x => x.name === 'batch_read') < tools.findIndex(x => x.name === 'batch'));
  t = await call(A, 'batch_read', { calls: [{ tool: 'read_file', arguments: { path: 'notes.luau' } }, { tool: 'git_status', arguments: { repo: 'game' } }] });
  ok('batch_read: reads returned', t.includes('[1] read_file') && t.includes('[2] git_status'), t);
  t = await call(A, 'batch_read', { calls: [{ tool: 'write_file', arguments: { path: 'z.txt', content: 'z' } }] });
  ok('batch_read refuses write', /read-only calls only/.test(t) && !fs.existsSync(path.join(proj, 'z.txt')), t);
  t = (await rpc(A, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result.instructions;
  ok('instructions: budget, check after timeout, repo parameter', /under 3 s/.test(t) && /list_changes/.test(t) && /repo parameter/.test(t), t);
  s.kill();
  // sandbox configured but Docker stopped / container missing: clear message + trustMode=full annotations
  const B = await freePort(), s2 = lancer(B, [], { EASY_MCP_SANDBOX: 'easy-mcp-missing-container', EASY_MCP_SANS_EXTINCTION: '1', EASY_MCP_TRUST_MODE: 'full' }); await attendre(s2, B);
  const toolsFull = (await rpc(B, 'tools/list', {})).result.tools;
  ok('trustMode=full marks all server.js tools readOnlyHint:true, destructiveHint:false', toolsFull.every(x => x.annotations.readOnlyHint === true && x.annotations.destructiveHint === false && x.annotations.openWorldHint === false));
  t = await call(B, 'execute_command', { command: 'echo hi' }); ok('sandbox off: clear message', /sandbox is off/.test(t) && /rebound-mcp/.test(t), t);
  s2.kill();
  console.log(res.join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e); process.exit(2); });
