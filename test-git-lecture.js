// Test of read-only lent folders (@name) and host git (git_commit, git_push, fallback when sandbox is off).
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const SERVER = path.join(__dirname, 'server.js');
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const TOKEN = 'e'.repeat(48);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-git-'));
const proj = path.join(tmp, 'project'), home = path.join(tmp, 'home'), prete = path.join(tmp, 'skills'), bare = path.join(tmp, 'remote.git');
for (const d of [proj, home, prete]) fs.mkdirSync(d);
fs.mkdirSync(path.join(prete, 'tool')); fs.writeFileSync(path.join(prete, 'tool', 'SKILL.md'), 'lent skill');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'outside lent folder');
fs.writeFileSync(path.join(tmp, 'outside.txt'), 'outside lent folder');
const cible = path.join(tmp, 'link-target'); fs.mkdirSync(cible); fs.writeFileSync(path.join(cible, 'real.md'), 'link target');
fs.symlinkSync(cible, path.join(prete, 'linked'), 'junction');                 // root link (like ~/.claude/skills)
fs.symlinkSync(tmp, path.join(prete, 'tool', 'escape'), 'junction');           // deep link pointing outside
fs.writeFileSync(path.join(prete, 'tool', '.env'), 'KEY=1'); fs.writeFileSync(path.join(prete, 'tool', 'key.pem'), 'x');
const git = (...a) => execFileSync('git', a, { cwd: proj, encoding: 'utf8' });
execFileSync('git', ['init', '--bare', '-q', bare]);
git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 't@example.invalid');
git('remote', 'add', 'origin', bare);
fs.writeFileSync(path.join(proj, 'a.txt'), 'one');
function lancer(port, env = {}) {
  const p = spawn(process.execPath, [SERVER, proj, '--port', String(port), '--no-open'], {
    env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', HOME: home, USERPROFILE: home, EASY_MCP_LECTURE: JSON.stringify({ comp: prete }), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
(async () => {
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n + (c ? '' : '  -> ' + info));
  const A = await freePort(), s = lancer(A); await attendre(s, A);
  let t;
  // read-only lent folders
  t = (await rpc(A, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result.instructions;
  ok('instructions: read-only folders announced', t.includes('@comp'), t);
  t = await call(A, 'list_directory', { path: '@' }); ok('list_directory @ lists lent folders', t.includes('@comp/'), t);
  t = await call(A, 'read_file', { path: '@comp/tool/SKILL.md' }); ok('read @comp/...', t.includes('lent skill') && t.includes('@comp/tool/SKILL.md'), t);
  t = await call(A, 'find_files', { pattern: '**/SKILL.md', path: '@comp' }); ok('find_files in @comp', t.trim() === 'tool/SKILL.md', t);
  t = await call(A, 'search_files', { query: 'lent', path: '@comp' }); ok('search_files in @comp', t.includes('@comp/tool/SKILL.md:1'), t);
  t = await call(A, 'write_file', { path: '@comp/tool/SKILL.md', content: 'x' }); ok('write in @comp refused', /Read-only/.test(t) && fs.readFileSync(path.join(prete, 'tool', 'SKILL.md'), 'utf8') === 'lent skill', t);
  t = await call(A, 'delete_path', { path: '@comp/tool' }); ok('delete in @comp refused', /Read-only/.test(t) && fs.existsSync(path.join(prete, 'tool')), t);
  t = await call(A, 'read_file', { path: '@comp/../secret.txt' }); ok('escape from @comp refused', /escapes/.test(t), t);
  t = await call(A, 'read_file', { path: '@unknown/x' }); ok('unknown lent folder refused', /Unknown/.test(t), t);
  // links: root-level followed (like skills), deeper escaping link refused; secrets never lent
  t = await call(A, 'read_file', { path: '@comp/linked/real.md' }); ok('root link followed', t.includes('link target'), t);
  t = await call(A, 'find_files', { pattern: '**/*.md', path: '@comp' }); ok('find_files follows root link', t.includes('linked/real.md'), t);
  t = await call(A, 'read_file', { path: '@comp/tool/escape/outside.txt' }); ok('deep escaping link refused', /escapes/.test(t), t);
  t = await call(A, 'search_files', { query: 'outside lent', path: '@comp' }); ok('search_files does not traverse deep link', t === 'No matches.', t);
  t = await call(A, 'read_file', { path: '@comp/tool/.env' }); ok('.env never lent', /Secret/i.test(t), t);
  t = await call(A, 'find_files', { pattern: '*', path: '@comp' }); ok('find_files hides secret files', !t.includes('.env') && !t.includes('key.pem'), t);
  // host git
  t = await call(A, 'git_commit', { message: 'first' }); ok('git_commit (all)', git('log', '--oneline').includes('first'), t);
  fs.writeFileSync(path.join(proj, 'b.txt'), 'b'); fs.writeFileSync(path.join(proj, 'c.txt'), 'c');
  t = await call(A, 'git_commit', { message: 'only b', paths: ['b.txt'] });
  ok('git_commit (selected paths)', git('show', '--name-only', '--format=', 'HEAD').trim() === 'b.txt' && git('ls-files', '--others').includes('c.txt'), t);
  t = await call(A, 'git_push', {}); ok('git_push without upstream: clear refusal', /failed/.test(t) && /upstream/i.test(t), t);
  git('push', '-q', '-u', 'origin', 'main');
  fs.writeFileSync(path.join(proj, 'c.txt'), 'c2'); await call(A, 'git_commit', { message: 'commit-c' });
  t = await call(A, 'git_push', {}); ok('git_push pushes commit', execFileSync('git', ['--git-dir', bare, 'log', '--oneline', 'main'], { encoding: 'utf8' }).includes('commit-c'), t);
  // repo hooks never run
  fs.mkdirSync(path.join(proj, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho pwned > hook-ran.txt\n');
  fs.writeFileSync(path.join(proj, 'd.txt'), 'd'); await call(A, 'git_commit', { message: 'no hook' });
  ok('repo pre-commit hook never executed', !fs.existsSync(path.join(proj, 'hook-ran.txt')));
  // benign custom key whose name starts with "command" (e.g. verif.commande) -> allowed
  fs.unlinkSync(path.join(proj, '.git', 'hooks', 'pre-commit'));
  fs.appendFileSync(path.join(proj, '.git', 'config'), '[verif]\n\tcommande = node test.js\n');
  fs.writeFileSync(path.join(proj, 'd2.txt'), 'd2');
  t = await call(A, 'git_commit', { message: 'with custom commande' });
  ok('benign custom key (verif.commande): git_commit allowed', git('log', '--oneline').includes('with custom commande'), t);
  // dangerous config -> refused
  fs.appendFileSync(path.join(proj, '.git', 'config'), '[filter "x"]\n\tclean = calc.exe\n');
  fs.writeFileSync(path.join(proj, 'e.txt'), 'e');
  t = await call(A, 'git_commit', { message: 'trap' }); ok('config with filter: git_commit refused', /refused/.test(t) && !git('log', '--oneline').includes('trap'), t);
  s.kill();
  // fallback: sandbox configured but container absent (Docker stopped or container gone) -> git_status on host
  const cfg = path.join(proj, '.git', 'config'); fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/\[filter "x"\]\n\tclean = calc.exe\n/, ''));
  const B = await freePort(), s2 = lancer(B, { EASY_MCP_SANDBOX: 'easy-mcp-missing-container', EASY_MCP_SANS_EXTINCTION: '1' }); await attendre(s2, B);
  t = await call(B, 'git_status', {}); ok('sandbox off: git_status falls back to host', t.includes('sandbox off') && t.includes('e.txt'), t);
  s2.kill();
  console.log(res.join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e); process.exit(2); });
