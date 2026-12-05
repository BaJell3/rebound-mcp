// hardened: one instance per project (Windows). Launches A, B, then A again, no tunnel.
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easymcp-home-'));
const mk = n => { const d = path.join(home, n); fs.mkdirSync(d); return d; };
const A = mk('project A'), B = mk('projectB'); // one with a space, one without
const procs = [];
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
function launch(dir, basePort) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, 'easy-mcp.js'), dir, '--no-tunnel', '--no-open', '--port', String(basePort)],
      { env: { ...process.env, USERPROFILE: home, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p); let out = '';
    p.stdout.on('data', d => { out += d; const m = out.match(/Dashboard: http:\/\/127\.0\.0\.1:(\d+)/); if (m) resolve({ p, port: +m[1] }); });
    p.on('exit', () => reject(new Error('exited early: ' + out)));
    setTimeout(() => reject(new Error('timeout: ' + out)), 15000);
  });
}
const alive = async port => { try { return (await fetch(`http://127.0.0.1:${port}/mcp`)).status === 401; } catch { return false; } };
async function waitUntil(fn, ms = 4000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise(r => setTimeout(r, step));
  }
  return await fn();
}
(async () => {
  const basePort = await freePort();
  const res = []; const ok = (n, c) => res.push((c ? 'OK   ' : 'FAIL ') + ' ' + n);
  const a1 = await launch(A, basePort);
  await waitUntil(() => alive(a1.port));
  const b = await launch(B, basePort);
  await waitUntil(() => alive(b.port));
  ok(`A (${a1.port}) and B (${b.port}) on separate ports`, a1.port !== b.port);
  ok('A and B both respond', await alive(a1.port) && await alive(b.port));
  const a2 = await launch(A, basePort);
  await waitUntil(() => alive(a2.port));
  const oldStopped = await waitUntil(() => a1.p.exitCode !== null || a2.port === a1.port, 4000);
  ok(`relaunch A: new instance (${a2.port}) responds`, await alive(a2.port));
  ok('B still alive', await alive(b.port));
  ok('old instance of A stopped', oldStopped);
  console.log(res.join('\n'));
  await Promise.all(procs.map(p => new Promise(resolve => {
    if (p.exitCode !== null) return resolve();
    p.once('exit', resolve);
    try { p.kill(); } catch {}
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} resolve(); }, 1500);
  })));
  await waitUntil(async () => !(await alive(a2.port)) && !(await alive(b.port)), 2000, 50);
  await waitUntil(() => { try { fs.rmSync(home, { recursive: true, force: true }); return true; } catch { return false; } }, 2000, 50);
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  process.exit(res.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log('ERROR', e.message); procs.forEach(p => { try { p.kill(); } catch {} }); process.exit(2); });
