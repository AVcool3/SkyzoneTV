/* "Play button" check, in a browser set up like an Android TV WebView.
 *
 * Google TV / Fire TV WebViews paint a play-button placeholder on any
 * <video> that has no poster and no frame to show. Chromium exposes the same
 * hook (the defaultVideoPosterURL setting), so this test points it at a
 * magenta stand-in glyph, plays real playlists through the real player, and
 * screenshots ~30 times a second: any magenta on screen = the placeholder
 * the TVs would show.
 *
 * Scenarios (where it used to appear):
 *   fade    — fade transitions, files already stored (every item change)
 *   slownet — first play over slow Wi-Fi (frames take seconds to arrive)
 *   loop    — plain cuts, files stored (control)
 *
 * Needs ffmpeg on PATH and Playwright. About 3 minutes. Not part of CI.
 *   node scripts/test-play-glyph.js
 */
import net from 'net';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const { chromium } = createRequire(import.meta.url)('playwright');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const PORT = 8098, PROXY = 8099, GLYPH_PORT = 8097;
const SCENARIOS = {
  fade:    { transition: 'fade', throttle: 0,      warm: true },
  slownet: { transition: 'none', throttle: 700000, warm: false },
  loop:    { transition: 'none', throttle: 0,      warm: true },
};
let failures = 0;
const check = (n, c) => { console.log(`${c ? '  ok ' : 'FAIL '} ${n}`); if (!c) failures++; };

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'parkcast-glyph-'));
const ff = args => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args]);
// Grayscale clips, so nothing in the content itself is magenta.
for (const n of [1, 2, 3]) {
  ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-vf', 'hue=s=0', '-t', '6',
    '-c:v', 'libvpx', '-b:v', '4M', '-minrate', '4M', '-maxrate', '4M', '-bufsize', '4M', path.join(work, `g${n}.webm`)]);
}
ff(['-f', 'lavfi', '-i', 'color=c=0x404040:s=160x160', '-frames:v', '1',
  '-vf', 'drawbox=x=40:y=40:w=80:h=80:color=0xFF00FF@1:t=fill', path.join(work, 'glyph.png')]);
const glyphServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'image/png' });
  res.end(fs.readFileSync(path.join(work, 'glyph.png')));
}).listen(GLYPH_PORT);

async function magenta(helper, png) {
  return helper.evaluate(async b64 => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 70 && d[i + 2] > 200) n++;
    return n;
  }, png.toString('base64'));
}

async function run(name) {
  const sc = SCENARIOS[name];
  const data = fs.mkdtempSync(path.join(work, 'data-'));
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
    env: { ...process.env, PORT: String(PORT), ADMIN_PASSWORD: 'x', DATA_DIR: data, REQUIRE_TV_APPROVAL: '' }, stdio: 'ignore'
  });
  // Proxy so media can be slowed to park-Wi-Fi speeds.
  const proxy = net.createServer(c => {
    const s = net.connect(PORT, 'localhost'); let cur = '';
    c.on('data', d => { const m = d.toString('latin1').match(/^GET (\S+)/m); if (m) cur = m[1]; s.write(d); });
    s.on('data', d => {
      if (sc.throttle && cur.startsWith('/media/')) { s.pause(); setTimeout(() => s.resume(), d.length / sc.throttle * 1000); }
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
    const ids = [];
    for (const n of [1, 2, 3]) {
      const fd = new FormData();
      fd.append('file', new Blob([fs.readFileSync(path.join(work, `g${n}.webm`))], { type: 'video/webm' }), `g${n}.webm`);
      ids.push((await (await fetch(B + '/api/media', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: fd })).json()).media.id);
    }
    const pl = (await j('POST', '/api/playlists', { name: 'P', transition: sc.transition, items: ids.map(mediaId => ({ mediaId })) }, token)).playlist;
    br = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required',
      '--disk-cache-size=20971520', // a TV-sized browser cache
      `--blink-settings=defaultVideoPosterURL=http://localhost:${GLYPH_PORT}/glyph.png`] });
    const pg = await (await br.newContext({ viewport: { width: 480, height: 270 } })).newPage();
    const helper = await br.newPage();
    await pg.goto(`http://localhost:${PROXY}/player/`);
    let tvId = null;
    for (let i = 0; i < 40 && !tvId; i++) { await sleep(250); tvId = await pg.evaluate(() => localStorage.getItem('parkcast.tvId')); }
    for (let i = 0; i < 40; i++) { if (await pg.evaluate(() => !!(navigator.serviceWorker && navigator.serviceWorker.controller))) break; await sleep(250); }
    await j('POST', `/api/tvs/${tvId}/playlist`, { playlistId: pl.id }, token);
    if (sc.warm) await sleep(3 * 6000 + 3000); // one loop: files stored, like a TV that's been running
    let samples = 0, glyph = 0, noFrame = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 30000) {
      const [shot, blank] = await Promise.all([pg.screenshot(), pg.evaluate(() => [...document.querySelectorAll('video')]
        .some(v => v.offsetParent !== null && getComputedStyle(v).opacity > 0.05 && v.readyState < 2))]);
      samples++;
      if (await magenta(helper, shot) > 40) glyph++;
      if (blank) noFrame++;
    }
    return { samples, glyph, noFrame };
  } finally {
    if (br) await br.close();
    srv.kill(); proxy.close();
    await sleep(300);
  }
}

try {
  for (const name of Object.keys(SCENARIOS)) {
    const r = await run(name);
    console.log(`   ${name}: ${r.samples} screenshots, placeholder in ${r.glyph}, visible video without a frame in ${r.noFrame}`);
    check(`${name}: no play-button placeholder on screen`, r.samples > 100 && r.glyph === 0);
    if (name === 'fade') check('fade: the outgoing video keeps its picture while fading', r.noFrame === 0);
  }
} finally {
  glyphServer.close();
  fs.rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} FAILURES` : '\nPlay-button check passed.');
process.exit(failures ? 1 : 0);
