// Test des dossiers prêtés en lecture (@nom) et de git sur la machine (git_commit, git_push, repli quand le bac à sable est éteint).
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const SERVER = path.join(__dirname, 'server.js');
const TOKEN = 'e'.repeat(48);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-git-'));
const proj = path.join(tmp, 'projet'), home = path.join(tmp, 'home'), prete = path.join(tmp, 'competences'), bare = path.join(tmp, 'distant.git');
for (const d of [proj, home, prete]) fs.mkdirSync(d);
fs.mkdirSync(path.join(prete, 'outil')); fs.writeFileSync(path.join(prete, 'outil', 'SKILL.md'), 'compétence prêtée');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'hors du dossier prêté');
fs.writeFileSync(path.join(tmp, 'dehors.txt'), 'hors du dossier prêté');
const cible =path.join(tmp, 'cible-lien'); fs.mkdirSync(cible); fs.writeFileSync(path.join(cible, 'vrai.md'), 'cible du lien');
fs.symlinkSync(cible, path.join(prete, 'lie'), 'junction');                   // lien de racine (comme ~/.claude/skills)
fs.symlinkSync(tmp, path.join(prete, 'outil', 'fuite'), 'junction');          // lien profond qui ressort
fs.writeFileSync(path.join(prete, 'outil', '.env'), 'CLE=1'); fs.writeFileSync(path.join(prete, 'outil', 'cle.pem'), 'x');
const git = (...a) => execFileSync('git', a, { cwd: proj, encoding: 'utf8' });
execFileSync('git', ['init', '--bare', '-q', bare]);
git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 't@example.invalid');
git('remote', 'add', 'origin', bare);
fs.writeFileSync(path.join(proj, 'a.txt'), 'un');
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
const attendre = async p => { for (let i = 0; i < 50 && !p.log.includes('127.0.0.1'); i++) await new Promise(r => setTimeout(r, 100)); await new Promise(r => setTimeout(r, 300)); };
(async () => {
  const res = []; const ok = (n, c, info = '') => res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n + (c ? '' : '  → ' + info));
  const A = 9520, s = lancer(A); await attendre(s);
  let t;
  // dossiers prêtés en lecture
  t = (await rpc(A, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).result.instructions;
  ok('consigne : dossiers en lecture annoncés', t.includes('@comp'), t);
  t = await call(A, 'list_directory', { path: '@' }); ok('list_directory @ liste les dossiers prêtés', t.includes('@comp/'), t);
  t = await call(A, 'read_file', { path: '@comp/outil/SKILL.md' }); ok('lecture @comp/…', t.includes('compétence prêtée') && t.includes('@comp/outil/SKILL.md'), t);
  t = await call(A, 'find_files', { pattern: '**/SKILL.md', path: '@comp' }); ok('find_files dans @comp', t.trim() === 'outil/SKILL.md', t);
  t = await call(A, 'search_files', { query: 'prêtée', path: '@comp' }); ok('search_files dans @comp', t.includes('@comp/outil/SKILL.md:1'), t);
  t = await call(A, 'write_file', { path: '@comp/outil/SKILL.md', content: 'x' }); ok('écriture dans @comp refusée', /Read-only/.test(t) && fs.readFileSync(path.join(prete, 'outil', 'SKILL.md'), 'utf8') === 'compétence prêtée', t);
  t = await call(A, 'delete_path', { path: '@comp/outil' }); ok('suppression dans @comp refusée', /Read-only/.test(t) && fs.existsSync(path.join(prete, 'outil')), t);
  t = await call(A, 'read_file', { path: '@comp/../secret.txt' }); ok('sortie de @comp refusée', /escapes/.test(t), t);
  t = await call(A, 'read_file', { path: '@inconnu/x' }); ok('dossier prêté inconnu refusé', /inconnu/.test(t), t);
  // liens : celui de racine suivi (comme les compétences), un lien plus profond qui ressort refusé ; secrets jamais prêtés
  t = await call(A, 'read_file', { path: '@comp/lie/vrai.md' }); ok('lien de racine suivi', t.includes('cible du lien'), t);
  t = await call(A, 'find_files', { pattern: '**/*.md', path: '@comp' }); ok('find_files suit le lien de racine', t.includes('lie/vrai.md'), t);
  t = await call(A, 'read_file', { path: '@comp/outil/fuite/dehors.txt' }); ok('lien profond vers l\'extérieur refusé', /extérieur|escapes/.test(t), t);
  t = await call(A, 'search_files', { query: 'hors du dossier', path: '@comp' }); ok('search_files ne passe pas par le lien profond', t === 'No matches.', t);
  t = await call(A, 'read_file', { path: '@comp/outil/.env' }); ok('.env jamais prêté', /secrets/.test(t), t);
  t = await call(A, 'find_files', { pattern: '*', path: '@comp' }); ok('find_files cache les fichiers de secrets', !t.includes('.env') && !t.includes('cle.pem'), t);
  // git sur la machine
  t = await call(A, 'git_commit', { message: 'premier' }); ok('git_commit (tout)', git('log', '--oneline').includes('premier'), t);
  fs.writeFileSync(path.join(proj, 'b.txt'), 'b'); fs.writeFileSync(path.join(proj, 'c.txt'), 'c');
  t = await call(A, 'git_commit', { message: 'seulement b', paths: ['b.txt'] });
  ok('git_commit (chemins choisis)', git('show', '--name-only', '--format=', 'HEAD').trim() === 'b.txt' && git('ls-files', '--others').includes('c.txt'), t);
  t = await call(A, 'git_push', {}); ok('git_push sans branche suivie : refus clair', /échoué/.test(t) && /upstream/i.test(t), t);
  git('push', '-q', '-u', 'origin', 'main');
  fs.writeFileSync(path.join(proj, 'c.txt'), 'c2'); await call(A, 'git_commit', { message: 'commit-c' });
  t = await call(A, 'git_push', {}); ok('git_push pousse le commit', execFileSync('git', ['--git-dir', bare, 'log', '--oneline', 'main'], { encoding: 'utf8' }).includes('commit-c'), t);
  // hook du dépôt jamais lancé
  fs.mkdirSync(path.join(proj, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(proj, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho pirate > hook-lance.txt\n');
  fs.writeFileSync(path.join(proj, 'd.txt'), 'd'); await call(A, 'git_commit', { message: 'sans hook' });
  ok('hook pre-commit du dépôt jamais lancé', !fs.existsSync(path.join(proj, 'hook-lance.txt')));
  // config dangereuse → refus
  fs.appendFileSync(path.join(proj, '.git', 'config'), '[filter "x"]\n\tclean = calc.exe\n');
  fs.writeFileSync(path.join(proj, 'e.txt'), 'e');
  t = await call(A, 'git_commit', { message: 'piege' }); ok('config avec filtre : git_commit refusé', /refusé/.test(t) && !git('log', '--oneline').includes('piege'), t);
  s.kill();
  // repli : bac à sable déclaré mais conteneur absent (Docker éteint ou conteneur inexistant) → git_status sur la machine
  const cfg = path.join(proj, '.git', 'config'); fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace(/\[filter "x"\]\n\tclean = calc.exe\n/, ''));
  const B = 9521, s2 = lancer(B, { EASY_MCP_SANDBOX: 'easy-mcp-conteneur-absent', EASY_MCP_SANS_EXTINCTION: '1' }); await attendre(s2);
  t = await call(B, 'git_status', {}); ok('bac à sable éteint : git_status replié sur la machine', t.includes('bac à sable éteint') && t.includes('e.txt'), t);
  s2.kill();
  console.log(res.join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e); process.exit(2); });
