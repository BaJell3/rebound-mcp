// durci: one instance per project (Windows). Launches A, B, then A again, no tunnel.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
const mk = n => { const d = path.join(home, n); fs.mkdirSync(d); return d; };
const A = mk('projet A'), B = mk('projetB'); // one with a space, one without
const procs = [];
function launch(dir) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'easy-mcp.js'), dir, '--no-tunnel', '--no-open', '--port', '9600'],
      { env: { ...process.env, USERPROFILE: home, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p); let out = '';
    p.stdout.on('data', d => { out += d; const m = out.match(/Dashboard: http:\/\/127\.0\.0\.1:(\d+)/); if (m) resolve({ p, port: +m[1] }); });
    p.on('exit', () => reject(new Error('exited early: ' + out)));
    setTimeout(() => reject(new Error('timeout: ' + out)), 15000);
  });
}
const alive = async port => { try { return (await fetch(`http://127.0.0.1:${port}/mcp`)).status === 401; } catch { return false; } };
const wait = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const res = []; const ok = (n, c) => res.push((c ? 'OK   ' : 'ECHEC') + ' ' + n);
  const a1 = await launch(A); await wait(800);
  const b = await launch(B); await wait(800);
  ok(`A (${a1.port}) et B (${b.port}) sur deux ports`, a1.port !== b.port);
  ok('A et B répondent ensemble', await alive(a1.port) && await alive(b.port));
  const a2 = await launch(A); await wait(1200);
  ok(`relance de A : nouvelle instance (${a2.port}) répond`, await alive(a2.port));
  ok('B toujours vivant', await alive(b.port));
  ok('ancienne instance de A arrêtée', a1.p.exitCode !== null || a2.port === a1.port);
  console.log(res.join('\n'));
  procs.forEach(p => { try { p.kill(); } catch {} });
  await wait(500); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('ECHEC')) ? 1 : 0);
})().catch(e => { console.log('ERREUR', e.message); procs.forEach(p => { try { p.kill(); } catch {} }); process.exit(2); });
