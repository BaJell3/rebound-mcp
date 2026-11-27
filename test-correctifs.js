// Test des correctifs 3.4 (séance Gemini du 2026-11-27) : délai de réponse, find_files sans doublons,
// git dans un sous-dossier, contrôles du dépôt respectés, bac à sable éteint dit clairement, annotations. Dossier jetable.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const SERVER = path.join(__dirname, 'server.js'), TOKEN = 'f'.repeat(48), BUDGET = 3000;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-corr-'));
const proj = path.join(tmp, 'partage'), home = path.join(tmp, 'home'), depot = path.join(proj, 'jeu');
const ecrire = (f, t = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
fs.mkdirSync(home);
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
ecrire(path.join(depot, 'src', 'Main.luau'), 'print("main")');
ecrire(path.join(depot, '.gitignore'), 'build/\n');
ecrire(path.join(depot, 'build', 'genere.luau'));                       // ignoré par .gitignore
ecrire(path.join(depot, 'scripts', 'audio', '.venv', 'lib', 'x.luau')); // environnement Python
fs.mkdirSync(path.join(depot, '.claude', 'worktrees', 'copie', 'src'), { recursive: true });
ecrire(path.join(depot, '.claude', 'worktrees', 'copie', '.git'), 'gitdir: ../../../.git/worktrees/copie');
ecrire(path.join(depot, '.claude', 'worktrees', 'copie', 'src', 'Main.luau')); // doublon d'une copie liée
ecrire(path.join(proj, '.obsidian', 'app.luau'));                        // coffre Obsidian, hors dépôt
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
const attendre = async p => { for (let i = 0; i < 50 && !p.log.includes('127.0.0.1'); i++) await new Promise(r => setTimeout(r, 100)); await new Promise(r => setTimeout(r, 300)); };
const pause = ms => new Promise(r => setTimeout(r, ms));
const long = process.platform === 'win32' ? 'ping -n 6 127.0.0.1 >nul & echo fini' : 'sleep 5; echo fini';
(async () => {
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n + (c ? '' : '  → ' + String(info).slice(0, 600)));
  const A = 9530, s = lancer(A, ['--enable-shell']); await attendre(s);
  let t, t0;
  // délai : un lot ne dépasse jamais le budget et dit ce qui n'a pas été fait
  t0 = Date.now();
  t = await call(A, 'batch', { calls: [{ tool: 'execute_command', arguments: { command: long } }, { tool: 'write_file', arguments: { path: 'apres1.txt', content: '1' } }, { tool: 'write_file', arguments: { path: 'apres2.txt', content: '2' } }] });
  const duree = Date.now() - t0;
  ok(`lot rendu avant le délai (${duree} ms pour ${BUDGET})`, duree < BUDGET + 1000, duree);
  ok('lot : appels restants dits NON faits, rien écrit', /calls 1-1 done, 2-3 NOT run/.test(t) && /\[2\] write_file =====\n\[not run\]/.test(t) && !fs.existsSync(path.join(proj, 'apres1.txt')), t);
  const job = (/as (job-\d+)/.exec(t) || [])[1];
  ok('commande longue passée en tâche de fond', !!job, t);
  await pause(4000);
  t = await call(A, 'job_status', { id: job }); ok('la tâche de fond finit et garde sa sortie', /exited \(exit 0\)/.test(t) && t.includes('fini'), t);
  t = await call(A, 'execute_command', { command: 'echo court' }); ok('commande courte : sortie directe', /Exit code: 0/.test(t) && t.includes('court'), t);
  // find_files : .gitignore respecté, ni copie liée, ni .venv, ni .obsidian
  t = await call(A, 'find_files', { pattern: '**/*.luau' });
  ok('find_files : vrais fichiers trouvés', t.includes('jeu/src/Main.luau') && t.includes('notes.luau'), t);
  ok('find_files : ni worktree, ni ignoré, ni .venv, ni .obsidian', !/worktrees|build\/|\.venv|\.obsidian/.test(t), t);
  t = await call(A, 'search_files', { query: 'main' }); ok('search_files : pas de doublon de copie liée', t.includes('jeu/src/Main.luau:1') && !t.includes('worktrees'), t);
  // git dans un sous-dossier
  t = await call(A, 'get_current_project', {}); ok('get_current_project liste le dépôt', t.split('\n')[0] === proj && /Git repositories: jeu/.test(t), t);
  t = await call(A, 'git_status', {}); ok('git_status : seul dépôt trouvé seul', t.includes('[dépôt : jeu]') && t.includes('src/'), t);
  t = await call(A, 'git_commit', { message: 'premier', paths: ['jeu/src/Main.luau'] });
  ok('git_commit dans le sous-dossier (chemin relatif au dossier partagé)', git(depot, 'log', '--oneline').includes('premier') && git(depot, 'show', '--name-only', '--format=', 'HEAD').trim() === 'src/Main.luau', t);
  t = await call(A, 'git_diff', { path: 'notes.luau', repo: 'jeu' }); ok('git_diff refuse un chemin hors du dépôt', /outside repository/.test(t), t);
  const autre = path.join(proj, 'outil'); ecrire(path.join(autre, 'a.txt')); git(autre, 'init', '-q');
  t = await call(A, 'git_status', {}); ok('deux dépôts : refus qui les nomme', /pass repo/.test(t) && t.includes('"jeu"') && t.includes('"outil"'), t);
  t = await call(A, 'git_status', { repo: 'outil' }); ok('repo choisi', t.includes('[dépôt : outil]') && t.includes('a.txt'), t);
  t = await call(A, 'git_status', { repo: '../..' }); ok('repo hors du dossier refusé', /escapes/.test(t), t);
  // contrôles du dépôt : jamais contournés
  ecrire(path.join(depot, '.githooks', 'pre-commit'), '#!/bin/sh\necho pirate > hook-lance.txt\n'); git(depot, 'config', 'core.hooksPath', '.githooks');
  ecrire(path.join(depot, 'src', 'B.luau'));
  t = await call(A, 'git_status', { repo: 'jeu' }); ok('hooksPath ne bloque plus git_status', t.includes('B.luau'), t);
  t = await call(A, 'git_commit', { message: 'sans controle', repo: 'jeu' });
  ok('dépôt avec pre-commit : git_commit refusé, rien commité, hook non lancé', /commit checks \(pre-commit\)/.test(t) && !git(depot, 'log', '--oneline').includes('sans controle') && !fs.existsSync(path.join(depot, 'hook-lance.txt')), t);
  ecrire(path.join(depot, '.git', 'config.worktree'), '[core]\n\tsshCommand = calc.exe\n'); git(depot, 'config', 'extensions.worktreeConfig', 'true');
  t = await call(A, 'git_push', { repo: 'jeu' }); ok('config.worktree dangereux lu aussi : refus', /sshCommand/i.test(t) && /refusé/.test(t), t);
  // annotations et lot de lectures
  const tools = (await rpc(A, 'tools/list', {})).result.tools, ann = n => tools.find(x => x.name === n).annotations;
  ok('annotations : batch_read lecture seule, edit_file annulable, execute_command destructeur', ann('batch_read').readOnlyHint && ann('edit_file').destructiveHint === false && ann('execute_command').destructiveHint === true, JSON.stringify(tools.map(x => [x.name, x.annotations])));
  t = await call(A, 'batch_read', { calls: [{ tool: 'read_file', arguments: { path: 'notes.luau' } }, { tool: 'git_status', arguments: { repo: 'jeu' } }] });
  ok('batch_read : lectures rendues', t.includes('[1] read_file') && t.includes('[2] git_status'), t);
  t = await call(A, 'batch_read', { calls: [{ tool: 'write_file', arguments: { path: 'z.txt', content: 'z' } }] });
  ok('batch_read refuse une écriture', /read-only calls only/.test(t) && !fs.existsSync(path.join(proj, 'z.txt')), t);
  t = (await rpc(A, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result.instructions;
  ok('consigne : délai, vérification après délai, repo', /moins de 3 s/.test(t) && /list_changes/.test(t) && /paramètre repo/.test(t), t);
  s.kill();
  // bac à sable déclaré mais Docker arrêté / conteneur absent : message clair
  const B = 9531, s2 = lancer(B, [], { EASY_MCP_SANDBOX: 'easy-mcp-conteneur-absent', EASY_MCP_SANS_EXTINCTION: '1' }); await attendre(s2);
  t = await call(B, 'execute_command', { command: 'echo hi' }); ok('bac à sable éteint : message clair', /sandbox is off/.test(t) && /Bac à sable - allumer/.test(t), t);
  s2.kill();
  console.log(res.join('\n'));
  await pause(300); fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e); process.exit(2); });
