// Test réel du mode bac à sable : Easy MCP local (sans tunnel) avec EASY_MCP_SANDBOX vers un conteneur déjà lancé
// par bac-a-sable/boite.ps1 (Start-Conteneurs). Usage : node test-bac-a-sable.js <conteneur> <dossier de travail>
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), path = require('path');
const [CONT, WORK] = process.argv.slice(2);
if (!CONT || !WORK) { console.log('usage: node test-bac-a-sable.js <conteneur> <dossier>'); process.exit(2); }
const DOCKER = fs.existsSync('C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe') ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe' : 'docker';
const PORT = 9498, TOKEN = 'c'.repeat(48);
const srv = spawn(process.execPath, [path.join(__dirname, 'server.js'), WORK, '--port', String(PORT)], {
  env: { ...process.env, EASY_MCP_TOKEN: TOKEN, EASY_MCP_TUNNEL: 'none', EASY_MCP_SANDBOX: CONT, EASY_MCP_SANS_EXTINCTION: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => log += d); srv.stderr.on('data', d => log += d);
let sid = '', id = 0;
async function rpc(method, params) {
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp/${TOKEN}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  if (r.headers.get('mcp-session-id')) sid = r.headers.get('mcp-session-id');
  const t = await r.text(); const m = t.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : t;
}
const call = async (name, a) => JSON.stringify(await rpc('tools/call', { name, arguments: a }));
const inBox = cmd => { try { return execFileSync(DOCKER, ['exec', CONT, 'sh', '-c', cmd], { encoding: 'utf8' }); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } };
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < 50 && !log.includes(String(PORT)); i++) await wait(100);
  await wait(300);
  const res = []; const ok = (n, c, info = '') => res.push(`${c ? 'OK   ' : 'ECHEC'} ${n}${c ? '' : '  -> ' + info.slice(0, 300)}`);
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  await rpc('notifications/initialized', {});
  const tools = JSON.stringify(await rpc('tools/list', {}));
  ok('fetch_url absent de la liste', !tools.includes('"fetch_url"'), tools);
  ok('description Linux du shell', tools.includes('Linux sandbox'), tools);
  let r = await call('execute_command', { command: 'uname -s; id -u; pwd; echo err >&2; exit 4' });
  ok('commande dans le conteneur (Linux, root, /travail, code 4)', /Exit code: 4/.test(r) && /Linux/.test(r) && /\/travail/.test(r) && /err/.test(r), r);
  r = await call('execute_command', { command: 'echo "$EASY_MCP_TOKEN|$EASY_MCP_SANDBOX"' });
  ok('jeton absent de l\'environnement de la boîte', !r.includes(TOKEN) && !r.includes(CONT) && r.includes('|'), r);
  await call('write_file', { path: 'depuis-mcp.txt', content: 'salut' });
  ok('fichier écrit par MCP vu dans la boîte', inBox('cat /travail/depuis-mcp.txt').includes('salut'));
  r = await call('execute_command', { command: 'echo boite > /travail/depuis-boite.txt' });
  ok('fichier écrit dans la boîte vu par MCP', (await call('read_file', { path: 'depuis-boite.txt' })).includes('boite'));
  r = await call('execute_command', { command: 'sleep 40; echo trop-tard', timeout_ms: 2000 });
  await wait(4000);
  ok('délai dépassé : commande tuée dans la boîte', /timed out/.test(r) && !inBox('ps -eo args').includes('sleep 40'), r + ' | ' + inBox('ps -eo args'));
  r = await call('start_job', { command: 'while true; do date >> /tmp/j.log; sleep 1; done' });
  const job = (r.match(/job-\d+/) || [])[0];
  await wait(3000);
  ok('tâche longue tourne', Number(inBox('wc -l < /tmp/j.log').trim()) >= 2, inBox('cat /tmp/j.log'));
  await call('stop_job', { id: job });
  await wait(4000);
  const n1 = inBox('wc -l < /tmp/j.log').trim(); await wait(2000); const n2 = inBox('wc -l < /tmp/j.log').trim();
  ok('stop_job arrête la tâche dans la boîte', n1 === n2, `${n1} -> ${n2}`);
  ok('aucun zombie', !/ Z /.test(inBox('ps -eo stat,args | grep -v "ps -eo"').replace(/^/gm, ' ')), inBox('ps -eo stat,pid,args'));
  r = await call('execute_command', { command: 'cd /travail && git init -q depot && cd depot && echo a > a && git status --short', timeout_ms: 30000 });
  ok('git dans la boîte', /\?\? a/.test(r), r);
  r = await call('execute_command', { command: 'apt-get update -qq >/dev/null 2>&1 && apt-get install -y -qq jq >/dev/null 2>&1 && echo \'{"x":1}\' | jq .x', timeout_ms: 300000 });
  ok('apt-get install dans la boîte', /Exit code: 0\\n\\n1"/.test(r), r);
  r = await call('execute_command', { command: 'timeout 5 bash -c "</dev/tcp/host.docker.internal/9498" && echo HOTE-JOINT || echo hote-refuse' });
  ok('hôte injoignable depuis la boîte', /hote-refuse/.test(r), r);
  console.log(res.join('\n'));
  fs.rmSync(path.join(WORK, 'depuis-mcp.txt'), { force: true }); fs.rmSync(path.join(WORK, 'depuis-boite.txt'), { force: true }); fs.rmSync(path.join(WORK, 'depot'), { recursive: true, force: true });
  srv.kill(); process.exit(res.some(x => x.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e, '\nLOG:', log); srv.kill(); process.exit(2); });
