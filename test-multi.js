// hardened: one instance per project (Windows). Launches A, B, then A again, no tunnel.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
const mk = n => { const d = path.join(home, n); fs.mkdirSync(d); return d; };
const A = mk('project A'), B = mk('projectB'); // one with a space, one without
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
  const res = []; const ok = (n, c) => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n);
  const a1 = await launch(A); await wait(800);
  const b = await launch(B); await wait(800);
  ok(`A (${a1.port}) and B (${b.port}) on separate ports`, a1.port !== b.port);
  ok('A and B both respond', await alive(a1.port) && await alive(b.port));
  const a2 = await launch(A); await wait(1200);
  ok(`relaunch A: new instance (${a2.port}) responds`, await alive(a2.port));
  ok('B still alive', await alive(b.port));
  ok('old instance of A stopped', a1.p.exitCode !== null || a2.port === a1.port);
  console.log(res.join('\n'));
  procs.forEach(p => { try { p.kill(); } catch {} });
  await wait(500); fs.rmSync(home, { recursive: true, force: true });
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e.message); procs.forEach(p => { try { p.kill(); } catch {} }); process.exit(2); });
