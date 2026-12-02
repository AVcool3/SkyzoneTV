/* "TVs freeze when new media is added", reproduced and guarded.
 *
 * Three TVs (separate browsers, each with its own storage) share one
 * throttled 12 Mbps "park internet" and play a stored playlist. A new 20 MB
 * video is then uploaded and appended to the playlist the way the dashboard
 * does it. Every TV starts downloading it at once; before the fix, a TV that
 * reached it before its copy finished streamed it over the jammed link and
 * the picture froze (32 s of frozen picture per TV in 75 s).
 *
 * Checks, over the 75 s after Save, per TV: no frozen picture, no black
 * screen, the new video still arrives, and it is downloaded once per TV.
 *
 * Needs ffmpeg on PATH and Playwright. About 3 minutes. Not part of CI.
 *   node scripts/test-new-media.js
 */
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const { chromium } = createRequire(import.meta.url)('playwright');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 8098, PROXY = 8099, TVS = 3, RATE = 1500000; // bytes/s shared by every TV
let failures = 0;
const check = (n, c) => { console.log(`${c ? '  ok ' : 'FAIL '} ${n}`); if (!c) failures++; };

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'parkcast-newmedia-'));
const ff = args => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
for (const n of [1, 2, 3]) {
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-vf', 'hue=s=0', '-t', '6',
    '-c:v', 'libvpx', '-b:v', '4M', '-minrate', '4M', '-maxrate', '4M', '-bufsize', '4M', path.join(work, `g${n}.webm`)]);
}
// noise keeps it from compressing below a realistic size (~20 MB)
ff(['-f', 'lavfi', '-i', 'testsrc=size=1920x1080:rate=25', '-vf', 'noise=alls=30:allf=t,hue=s=0', '-t', '20',
  '-c:v', 'libvpx', '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '8M', '-deadline', 'realtime', '-cpu-used', '8',
  path.join(work, 'new.webm')]);

const data = path.join(work, 'data');
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
  env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'x', DATA_DIR: data, REQUIRE_TV_APPROVAL: '' }, stdio: 'ignore'
});
// One shared pipe for all media downloads: the venue's internet connection.
let nextFree = Date.now();
const served = {};
const proxy = net.createServer(c => {
  const s = net.connect(PORT, 'localhost'); let cur = '';
  c.on('data', d => { const m = d.toString('latin1').match(/^GET (\S+)/m); if (m) cur = m[1]; s.write(d); });
  s.on('data', d => {
    if (cur.startsWith('/media/')) {
      served[cur] = (served[cur] || 0) + d.length;
      const now = Date.now(); nextFree = Math.max(nextFree, now) + d.length / RATE * 1000;
      const wait = nextFree - now; if (wait > 2) { s.pause(); setTimeout(() => s.resume(), wait); }
    }
    c.write(d);
  });
  const end = () => { c.destroy(); s.destroy(); };
  c.on('error', end); s.on('error', end); c.on('close', end); s.on('close', end);
}).listen(PROXY);

let br;
try {
  const B = `http://localhost:${PORT}`;
  for (let i = 0; i < 40; i++) { try { if ((await fetch(B + '/healthz')).ok) break; } catch (_e) {} await sleep(250); }
  const j = async (m, p, body, tok) => (await fetch(B + p, { method: m,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
    body: body ? JSON.stringify(body) : undefined })).json();
  const token = (await j('POST', '/api/login', { password: 'x' })).token;
  const up = async f => {
    const fd = new FormData();
    fd.append('file', new Blob([fs.readFileSync(path.join(work, f))], { type: 'video/webm' }), f);
    return (await (await fetch(B + '/api/media', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd })).json()).media;
  };
  const base = [await up('g1.webm'), await up('g2.webm'), await up('g3.webm')];
  const pl = (await j('POST', '/api/playlists', { name: 'Lobby', items: base.map(m => ({ mediaId: m.id, enabled: true })) }, token)).playlist;

  br = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--disk-cache-size=20971520'] });
  const tvs = [];
  for (let i = 0; i < TVS; i++) {
    const pg = await (await br.newContext({ viewport: { width: 480, height: 270 } })).newPage();
    await pg.goto(`http://localhost:${PROXY}/player/`);
    let id = null;
    for (let k = 0; k < 40 && !id; k++) { await sleep(250); id = await pg.evaluate(() => localStorage.getItem('parkcast.tvId')); }
    for (let k = 0; k < 40; k++) { if (await pg.evaluate(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller))) break; await sleep(250); }
    await j('POST', `/api/tvs/${id}/playlist`, { playlistId: pl.id }, token);
    tvs.push({ pg, frozen: 0, black: 0, newAt: null, last: null, lastAt: null });
  }
  await sleep(26000); // every TV has played and stored the playlist once

  const nm = await up('new.webm');
  const t0 = Date.now();
  await j('POST', '/api/playlists', { id: pl.id, name: 'Lobby', items: [...base, nm].map(m => ({ mediaId: m.id, enabled: true })) }, token);
  const newName = nm.url.split('/').pop();
  while (Date.now() - t0 < 75000) {
    for (const tv of tvs) {
      const st = await tv.pg.evaluate(() => {
        const v = [...document.querySelectorAll('video.layer')].find(x => x.classList.contains('visible'));
        return v ? { src: v.src.split('/').pop(), t: v.currentTime, rs: v.readyState, ended: v.ended } : { none: true };
      });
      const now = Date.now(), dt = tv.lastAt ? (now - tv.lastAt) / 1000 : 0, L = tv.last;
      tv.lastAt = now;
      if (st.none || st.rs < 2) tv.black += dt;
      else if (L && !L.none && L.src === st.src && !st.ended && Math.abs(st.t - L.t) < 0.01) tv.frozen += dt;
      if (!st.none && st.src === newName && st.t > 0.5 && tv.newAt === null) tv.newAt = (now - t0) / 1000;
      tv.last = st;
    }
    await sleep(80);
  }
  const worst = k => Math.max(...tvs.map(t => t[k]));
  console.log(`   worst TV: ${worst('frozen').toFixed(1)} s frozen, ${worst('black').toFixed(1)} s black; new video first played after ${tvs.map(t => t.newAt === null ? 'never' : t.newAt.toFixed(0) + ' s').join(', ')}`);
  check('no frozen picture on any TV (under 1 s)', worst('frozen') < 1);
  check('no black screen on any TV (under 1 s)', worst('black') < 1);
  check('the new video reaches every TV', tvs.every(t => t.newAt !== null));
  const copies = (served[nm.url] || 0) / fs.statSync(path.join(work, 'new.webm')).size;
  console.log(`   new file downloaded ${copies.toFixed(2)} times for ${TVS} TVs`);
  check('the new file is downloaded once per TV', copies < TVS + 0.2);
} finally {
  if (br) await br.close();
  srv.kill(); proxy.close();
  await sleep(500);
  try { fs.rmSync(work, { recursive: true, force: true }); } catch (_e) {}
}
console.log(failures ? `\n${failures} FAILURES` : '\nNew-media check passed.');
process.exit(failures ? 1 : 0);
