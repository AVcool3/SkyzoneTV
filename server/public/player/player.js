/* ParkCast screen player.
 * Registers itself with the server, then plays whatever the dashboard assigns.
 * Handles: playlist looping, birthday/event takeovers, power off (black screen),
 * reconnect with backoff, and keeps playing its current loop if the server
 * connection drops so one broken link never blanks a TV.
 */
(() => {
  const params = new URLSearchParams(location.search);
  if (params.get('fit') === 'cover') document.body.classList.add('fit-cover');
  const AUDIO = params.get('audio') === '1';

  const videoA = document.getElementById('videoA');
  const videoB = document.getElementById('videoB');
  const idle = document.getElementById('idle');
  const idleName = document.getElementById('idleName');
  const idleConn = document.getElementById('idleConn');
  const off = document.getElementById('off');
  const overrideEl = document.getElementById('override');
  const overrideVideo = document.getElementById('overrideVideo');
  const overrideHeadline = document.getElementById('overrideHeadline');
  const netdot = document.getElementById('netdot');

  // Read the current key, falling back to (and migrating) the pre-rename
  // key so no installed TV loses its identity over the rebrand.
  let tvId = null;
  try {
    tvId = localStorage.getItem('parkcast.tvId') || localStorage.getItem('skyzone.tvId') || null;
    if (tvId) localStorage.setItem('parkcast.tvId', tvId);
  } catch (_err) {} // blocked storage: the TV still boots, it just re-pairs each launch
  let ws = null;
  let reconnectDelay = 1000;
  let assetVersion = null;   // player build fingerprint from the server
  let clockSkewMs = 0;        // this TV's clock minus the server's
  const CLOCK_WARN_MS = 5 * 60000;
  function clockWarning() {
    if (Math.abs(clockSkewMs) < CLOCK_WARN_MS) return '';
    const says = new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `This TV's clock says ${says} — set the correct date and time, or it can stop connecting.`;
  }

  // --- health: count crashes and freezes so the dashboard can name a sick TV
  // Each list holds timestamps from the last 24 hours. A start this page did
  // not plan (app relaunched after a crash, stick rebooted, power cut) counts
  // as a restart; reloads the player asks for itself (updates, refreshes) don't.
  const DAY = 86400000;
  const pageStartedAt = Date.now();
  function recent(key) {
    try {
      const list = JSON.parse(localStorage.getItem(key) || '[]');
      const cut = Date.now() - DAY;
      return Array.isArray(list) ? list.filter(t => t > cut && t <= Date.now() + 60000) : [];
    } catch (_err) { return []; }
  }
  function bump(key) {
    const list = recent(key);
    list.push(Date.now());
    try { localStorage.setItem(key, JSON.stringify(list.slice(-50))); } catch (_err) {}
    return list;
  }
  let plannedStart = false;
  try {
    plannedStart = localStorage.getItem('parkcast.plannedReload') === '1';
    localStorage.removeItem('parkcast.plannedReload');
  } catch (_err) {}
  if (!plannedStart) bump('parkcast.restarts');
  function plannedReload() {
    try { localStorage.setItem('parkcast.plannedReload', '1'); } catch (_err) {}
    location.reload();
  }
  let state = null;           // last state from server
  let playlist = [];          // [{id,label,url}]
  let playlistKey = '';
  let current = 0;            // index in playlist
  const imageA = document.getElementById('imageA');
  const imageB = document.getElementById('imageB');
  const slotA = { video: videoA, image: imageA, slide: document.getElementById('slideA') };
  const slotB = { video: videoB, image: imageB, slide: document.getElementById('slideB') };
  let activeSlot = slotA, standbySlot = slotB;
  let imageTimer = null;      // advances image slides after their duration
  let transitionMode = 'none';
  let overrideTimer = null;
  let errorStreak = 0;        // consecutive unplayable items
  let errorRetryTimer = null;
  let videoRetryTimer = null; // pending play() retry for the active video
  let videoRevealTimer = null; // fallback reveal if 'playing' never fires
  let preloadTimer = null;     // deferred preload while a fade-out finishes

  function clearSlotHandlers(slot) {
    slot.video.onended = slot.video.onerror = slot.video.onplaying = null;
    slot.image.onerror = slot.image.onload = null;
  }
  function hideSlot(slot) {
    slot.video.classList.remove('visible');
    slot.image.classList.remove('visible');
    slot.slide.classList.remove('visible');
  }

  // Build a dashboard-made slide safely (text via textContent, never HTML).
  function renderSlide(el, s) {
    el.textContent = '';
    el.style.padding = ''; // restore the stylesheet padding a design may have zeroed
    el.style.background = `linear-gradient(135deg, ${s.bg[0]}, ${s.bg[1]})`;
    el.style.color = s.textColor || '#ffffff';
    if (s.badge) {
      const b = document.createElement('div');
      b.className = 's-badge';
      b.textContent = s.badge;
      el.appendChild(b);
    }
    const h = document.createElement('div');
    h.className = 's-headline';
    h.textContent = s.headline || '';
    el.appendChild(h);
    if (s.subtext) {
      const sub = document.createElement('div');
      sub.className = 's-sub';
      sub.textContent = s.subtext;
      el.appendChild(sub);
    }
  }

  // Build a layout design: positioned text/image/video/box elements over a
  // background, all validated server-side and rendered via DOM (never HTML
  // strings). Font sizes are stored as % of screen height -> vh here.
  function renderComp(el, comp) {
    el.textContent = '';
    el.style.padding = '0';
    const colors = (comp.bg && comp.bg.colors) || ['#000000'];
    el.style.background = colors.length > 1
      ? `linear-gradient(135deg, ${colors[0]}, ${colors[1]})`
      : colors[0];
    const els = (comp.elements || []).slice().sort((a, b) => (a.z || 0) - (b.z || 0));
    for (const e of els) {
      let node = null;
      if (e.type === 'text') {
        node = document.createElement('div');
        node.textContent = e.text || '';
        node.style.fontSize = (e.size || 6) + 'vh';
        node.style.fontWeight = e.weight || 700;
        node.style.color = e.color || '#ffffff';
        node.style.textAlign = e.align || 'center';
        node.style.lineHeight = '1.15';
        node.style.overflowWrap = 'anywhere';
        node.style.display = 'flex';
        node.style.flexDirection = 'column';
        node.style.justifyContent = 'center';
        node.style.alignItems = e.align === 'left' ? 'flex-start' : e.align === 'right' ? 'flex-end' : 'center';
        if (e.boxBg) { node.style.background = e.boxBg; node.style.borderRadius = '1vh'; node.style.padding = '0 1.5vh'; }
      } else if (e.type === 'image' && e.url) {
        node = document.createElement('img');
        node.src = e.url;
        node.style.objectFit = e.fit || 'cover';
        node.style.borderRadius = (e.radius || 0) + 'vh';
        node.onerror = () => { node.style.display = 'none'; };
      } else if (e.type === 'video' && e.url) {
        node = document.createElement('video');
        node.src = e.url;
        node.muted = !AUDIO;
        node.loop = true;
        node.autoplay = true;
        node.playsInline = true;
        node.style.objectFit = e.fit || 'cover';
        node.style.borderRadius = (e.radius || 0) + 'vh';
        // Invisible until frames render: old TV WebViews paint a play glyph
        // over visible paused videos (fallback reveal keeps a stalled decode
        // from leaving a hole in the design).
        node.style.opacity = '0';
        const revealEl = () => { node.style.opacity = '1'; };
        node.onplaying = revealEl;
        setTimeout(revealEl, 1200);
        // A broken video hides itself; the rest of the design keeps playing.
        node.onerror = () => { node.style.display = 'none'; };
        node.play().catch(() => {});
      } else if (e.type === 'box') {
        node = document.createElement('div');
        node.style.background = e.color || '#000000';
        node.style.borderRadius = (e.radius || 0) + 'vh';
      }
      if (!node) continue;
      node.style.position = 'absolute';
      node.style.left = e.x + '%';
      node.style.top = e.y + '%';
      node.style.width = e.w + '%';
      node.style.height = e.h + '%';
      if (e.rot) node.style.transform = `rotate(${e.rot}deg)`;
      el.appendChild(node);
    }
  }

  // Stop any videos playing inside a composed design in this slot.
  function stopCompVideos(el) {
    for (const v of el.querySelectorAll('video')) { v.pause(); v.removeAttribute('src'); v.load(); }
  }

  for (const v of [videoA, videoB, overrideVideo]) v.muted = !AUDIO;

  // --- registration ------------------------------------------------------
  // A server that isn't in service hands its screens to the one that is.
  function moveTo(origin) {
    try {
      const target = new URL(origin);
      if (target.origin === location.origin) return false;
      location.replace(`${target.origin}/player/${location.search}`);
      return true;
    } catch (_err) { return false; }
  }

  async function register() {
    try {
      const res = await fetch('/api/player/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ existingId: tvId })
      });
      const data = await res.json();
      if (data.moved && moveTo(data.moved)) return 'moved';
      tvId = data.tvId;
      try { localStorage.setItem('parkcast.tvId', tvId); } catch (_err) {}
      idleName.textContent = data.name;
      return true;
    } catch (_err) {
      return false;
    }
  }

  // --- websocket ---------------------------------------------------------
  let stableTimer = null;
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch (_err) {
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.7, 15000);
      return;
    }
    ws.onopen = () => {
      // The backoff only resets once the link has proven stable — a whole
      // fleet reconnecting to a crash-looping server must keep backing off.
      clearTimeout(stableTimer);
      stableTimer = setTimeout(() => { reconnectDelay = 1000; }, 30000);
      netdot.classList.remove('visible');
      ws.send(JSON.stringify({ type: 'hello', role: 'player', tvId }));
    };
    ws.onmessage = e => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (_err) { return; }
      if (msg.moved && moveTo(msg.moved)) return;
      if (msg.type === 'state') {
        if (Number.isFinite(msg.serverTime)) clockSkewMs = Date.now() - msg.serverTime;
        // A deploy changed the player files: reload once so the fix runs
        // here too. The baseline is whatever the first push after page load
        // reports; only a CHANGE afterwards triggers the reload.
        if (msg.assetVersion) {
          if (assetVersion && assetVersion !== msg.assetVersion) { plannedReload(); return; }
          assetVersion = msg.assetVersion;
        }
        applyState(msg);
        // Tell the cache which files this screen's state references (every
        // /media/ url in the push: playlist, designs, overrides) so it can
        // drop the rest, and remember the state so a reboot with no internet
        // can resume this loop from the cache.
        try {
          const urls = (e.data.match(/"\/media\/[^"]+"/g) || []).map(s => s.slice(1, -1));
          if (urls.length) {
            wantedMedia = urls;
            for (const u of urls) { const p = pathOf(u); if (!firstWanted[p]) firstWanted[p] = Date.now(); }
          }
          if (urls.length && navigator.serviceWorker && navigator.serviceWorker.controller) {
            navigator.serviceWorker.controller.postMessage({ type: 'retain', urls });
            // ask which files are stored, so new ones wait until they are
            navigator.serviceWorker.controller.postMessage({ type: 'stats', urls });
          }
          if (msg.approved !== false) localStorage.setItem('parkcast.lastState', e.data);
        } catch (_err) {}
      }
      else if (msg.type === 'adopt' && typeof msg.tvId === 'string' && msg.tvId) {
        // "Replace TV": this device takes over an existing screen's identity
        // (name, playlist, parties) instead of joining as a new one.
        tvId = msg.tvId;
        try { localStorage.setItem('parkcast.tvId', tvId); } catch (_err) {}
        ws.send(JSON.stringify({ type: 'hello', role: 'player', tvId }));
      }
      else if (msg.type === 'reregister') {
        try {
          localStorage.removeItem('parkcast.tvId');
          localStorage.removeItem('skyzone.tvId');
        } catch (_err) {}
        tvId = null;
        const attempt = () => register().then(ok => {
          if (ok === 'moved') return;
          if (!ws || ws.readyState !== WebSocket.OPEN) return; // reconnect will redo the hello
          if (ok) ws.send(JSON.stringify({ type: 'hello', role: 'player', tvId }));
          else setTimeout(attempt, 5000);
        });
        attempt();
      }
    };
    ws.onclose = () => {
      clearTimeout(stableTimer);
      netdot.classList.add('visible');
      idleConn.textContent = 'Reconnecting to server…';
      idleConn.classList.add('bad');
      // Jitter spreads a venue's screens out instead of stampeding together.
      setTimeout(connect, reconnectDelay * (1 + Math.random() * 0.4));
      reconnectDelay = Math.min(reconnectDelay * 1.7, 15000);
    };
    ws.onerror = () => ws.close();
  }

  function reportStatus() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    let nowPlaying = null;
    if (state && state.power === 'off') nowPlaying = 'Screen off';
    // Deliberately name-free: the heartbeat leaves the device, and the
    // dashboard already knows whose party it is from its own server data.
    else if (state && state.override) nowPlaying = 'Party takeover';
    else if (playlist[current]) nowPlaying = playlist[current].label;
    else nowPlaying = 'Idle';
    const health = {
      restarts: recent('parkcast.restarts').length,
      freezes: recent('parkcast.freezes').length,
      uptimeMin: Math.round((Date.now() - pageStartedAt) / 60000)
    };
    // What this TV really draws at (TV browsers lay out at e.g. 960x540 and
    // scale 2x), and the resolution of the file on screen, so the dashboard
    // can show which link is making a screen look soft.
    const dpr = window.devicePixelRatio || 1;
    const screenPx = { w: Math.round(innerWidth * dpr), h: Math.round(innerHeight * dpr) };
    let showing = null;
    const sv = activeSlot.video, si = activeSlot.image;
    if (sv.classList.contains('visible') && sv.videoWidth) showing = sv.videoWidth + 'x' + sv.videoHeight;
    else if (si.classList.contains('visible') && si.naturalWidth) showing = si.naturalWidth + 'x' + si.naturalHeight;
    ws.send(JSON.stringify({ type: 'status', nowPlaying, clockSkewMs, health, cache: cacheInfo,
      screen: screenPx, showing, device: { ua: navigator.userAgent } }));
  }
  setInterval(reportStatus, 10000);

  // --- is the media cache working here? ------------------------------------
  // A TV that can't cache re-downloads every video on every loop, all day —
  // by far the largest bandwidth cost. Report how many of this screen's
  // files are stored on the device, so the dashboard can flag a TV that
  // isn't caching. Checked once a minute, starting 30s after boot (the cache
  // worker takes a moment to install on first launch).
  let wantedMedia = [];
  let cacheInfo = null;
  // Which /media/ files are fully stored on this TV. A new video joins the
  // rotation only once its copy is complete: playing it earlier meant
  // streaming it over a park connection that every TV is busy downloading
  // the same file on, and the picture froze. Exceptions, so nothing is
  // skipped forever: a file the TV can't store (storage full) streams right
  // away, and any file still not stored 15 minutes after it arrived streams.
  // Without a working cache (storedKnown false) every item plays, as before.
  let storedMedia = new Set(), storedKnown = false;
  const cantStore = new Set();
  const firstWanted = {};
  const STREAM_AFTER_MS = 15 * 60000;
  function playable(item) {
    if (!storedKnown || !item || !item.url) return true;
    const p = pathOf(item.url);
    return storedMedia.has(p) || cantStore.has(p) || (firstWanted[p] && Date.now() - firstWanted[p] > STREAM_AFTER_MS);
  }
  // The next item to show after `from`, skipping files still downloading.
  // If nothing else is ready, the same item plays again; if nothing at all is
  // stored yet (a brand-new TV), items play in order as they always did.
  function nextPlayable(from) {
    for (let k = 1; k <= playlist.length; k++) { const i = (from + k) % playlist.length; if (playable(playlist[i])) return i; }
    return (from + 1) % playlist.length;
  }
  function firstPlayable() {
    for (let i = 0; i < playlist.length; i++) if (playable(playlist[i])) return i;
    return 0;
  }
  const pathOf = u => { try { return new URL(u, location.href).pathname; } catch (_err) { return u; } };
  function checkCache() {
    const want = Array.from(new Set(wantedMedia.map(pathOf)));
    if (!('serviceWorker' in navigator)) { cacheInfo = { on: false, reason: 'unsupported', cached: 0, total: want.length }; return; }
    if (!window.isSecureContext) { cacheInfo = { on: false, reason: 'insecure', cached: 0, total: want.length }; return; }
    const ctl = navigator.serviceWorker.controller;
    if (!ctl) { cacheInfo = { on: false, reason: 'inactive', cached: 0, total: want.length }; return; }
    // The list also lets the cache resume downloading anything still missing.
    try { ctl.postMessage({ type: 'stats', urls: want }); } catch (_err) {}
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', e => {
      const d = e.data || {};
      if (d.type === 'stored' && typeof d.path === 'string') {
        storedMedia.add(d.path);
        // keep the dashboard's "n/m files stored" current as files land
        if (cacheInfo && cacheInfo.on) {
          const want = Array.from(new Set(wantedMedia.map(pathOf)));
          cacheInfo = { on: true, cached: want.filter(p => storedMedia.has(p)).length, total: want.length };
        }
        return;
      }
      if (d.type === 'cantstore' && typeof d.path === 'string') { cantStore.add(d.path); return; }
      if (d.type !== 'stats' || !Array.isArray(d.cachedMedia)) return;
      const have = new Set(d.cachedMedia);
      storedMedia = have; storedKnown = true;
      const want = Array.from(new Set(wantedMedia.map(pathOf)));
      cacheInfo = { on: true, cached: want.filter(p => have.has(p)).length, total: want.length };
    });
  }
  setTimeout(() => { checkCache(); setInterval(checkCache, 60000); }, 30000);

  // --- self-healing --------------------------------------------------------
  // A video whose picture stops moving (decoder hang, stalled download, an
  // 'ended' event that never fires) used to sit frozen until someone power-
  // cycled the TV. Now: frozen 30s -> skip ahead; frozen again soon after ->
  // reload the player, which frees the decoder and memory. Reloads are
  // spaced so a truly broken file can never make a TV reload-loop.
  const FREEZE_MS = 30000;
  const REFRESH_AFTER_MS = 12 * 3600000; // long-running WebViews leak memory
  let lastVideoTime = -1;
  let lastVideoEl = null;
  let lastProgressAt = Date.now();
  const playlistShowing = () => !idle.classList.contains('visible') &&
    !off.classList.contains('visible') && !overrideEl.classList.contains('visible');
  function canReload() {
    let last = 0;
    try { last = Number(localStorage.getItem('parkcast.lastHeal')) || 0; } catch (_err) {}
    return Math.abs(Date.now() - last) > 30 * 60000;
  }
  function healReload() {
    try { localStorage.setItem('parkcast.lastHeal', String(Date.now())); } catch (_err) {}
    plannedReload();
  }
  function online() { return !!ws && ws.readyState === WebSocket.OPEN; }
  setInterval(() => {
    const uptime = Date.now() - pageStartedAt;
    const partyOn = !!(state && state.override);
    // Twice-a-day fresh start, done while the screen is off when possible,
    // and only while the server is reachable to reload from.
    if (uptime > REFRESH_AFTER_MS && online() && !partyOn &&
        (off.classList.contains('visible') || uptime > REFRESH_AFTER_MS + 3600000)) {
      plannedReload();
      return;
    }
    const item = playlist[current];
    const isVideo = !!item && item.type !== 'image' && item.type !== 'slide' && item.type !== 'comp';
    if (document.hidden || !playlistShowing() || !isVideo) { lastProgressAt = Date.now(); lastVideoEl = null; return; }
    const v = activeSlot.video;
    if (v !== lastVideoEl || v.currentTime !== lastVideoTime) {
      lastVideoEl = v;
      lastVideoTime = v.currentTime;
      lastProgressAt = Date.now();
      return;
    }
    if (Date.now() - lastProgressAt < FREEZE_MS) return;
    lastProgressAt = Date.now();
    const freezes = bump('parkcast.freezes');
    const recentFreezes = freezes.filter(t => t > Date.now() - 30 * 60000).length;
    reportStatus();
    if (recentFreezes >= 2 && canReload()) { healReload(); return; }
    if (playlist.length > 1) {
      // Empty the frozen element so it reloads cleanly next time round.
      const stuck = activeSlot.video;
      try { stuck.removeAttribute('src'); stuck.load(); } catch (_err) {}
      next();
    } else startCurrent(true);
  }, 5000);

  // --- rendering ---------------------------------------------------------
  function show(layer) {
    idle.classList.toggle('visible', layer === 'idle');
    off.classList.toggle('visible', layer === 'off');
    overrideEl.classList.toggle('visible', layer === 'override');
    if (layer !== 'playlist') {
      hideSlot(slotA);
      hideSlot(slotB);
      stopPlayback();
    }
    if (layer !== 'override') {
      overrideVideo.onerror = null;
      overrideVideo.pause();
      overrideVideo.removeAttribute('src');
      overrideVideo.load();
      BirthdayScene.stop();
    }
  }

  function stopPlayback() {
    clearTimeout(imageTimer);
    imageTimer = null;
    for (const s of [slotA, slotB]) { s.video.pause(); stopCompVideos(s.slide); }
  }

  function applyState(msg) {
    state = msg;
    // Screen fit is set per TV in the dashboard (URL ?fit=cover still wins).
    document.body.classList.toggle('fit-cover',
      params.get('fit') === 'cover' || (msg.fit === 'cover' && params.get('fit') !== 'contain'));
    if (msg.tv && msg.tv.name) idleName.textContent = msg.tv.name;
    idleConn.textContent = '';
    idleConn.classList.remove('bad');

    // Any pending error-retry must not survive into a different mode — it
    // would tear down a birthday screen or relight a powered-off TV.
    clearTimeout(errorRetryTimer);
    errorRetryTimer = null;

    if (msg.approved === false) {
      // Waiting for dashboard approval (cloud mode): show the pairing code.
      show('idle');
      idleName.textContent = msg.pairCode ? `Code ${msg.pairCode}` : (msg.tv && msg.tv.name) || '';
      // The pairing screen is the app's only lasting UI, so the privacy
      // policy link lives here (Play policy: reachable from within the app).
      idleConn.textContent = clockWarning() || `Privacy policy: ${location.origin}/privacy`;
      idleConn.classList.toggle('bad', !!clockWarning());
      document.getElementById('idleHint').textContent =
        'Open your ParkCast dashboard, press "+ Add screen", and type in this code.';
      reportStatus();
      return;
    }
    // A paired screen's idle state is deliberately quiet: logo + name only.
    document.getElementById('idleHint').textContent = '';
    if (msg.power === 'off') {
      show('off');
      reportStatus();
      return;
    }
    if (msg.override) {
      showOverride(msg.override);
      reportStatus();
      return;
    }
    clearTimeout(overrideTimer);
    overrideTimer = null;
    transitionMode = msg.transition === 'fade' ? 'fade' : 'none';
    document.body.dataset.transition = transitionMode;
    setPlaylist(msg.playlist || []);
    reportStatus();
  }

  // --- playlist playback --------------------------------------------------
  // Two stacked "slots" (each a video element + an image element). The active
  // slot shows the current item; the standby slot preloads the next one, so
  // item changes are instant — or a crossfade when the playlist uses fade.
  function setPlaylist(list) {
    const key = JSON.stringify(list.map(x => [x.url, x.type, x.durationSec, x.slide || x.comp || 0])) + '|' + transitionMode;
    if (key === playlistKey && !overrideEl.classList.contains('visible') && !off.classList.contains('visible')) {
      // Same playlist, already playing — don't restart mid-item.
      if (list.length > 0) { playlist = list; show('playlist'); resume(); return; }
    }
    // If the video on screen is still in the new list (say, a new video was
    // added), it keeps playing and the rotation carries on from there,
    // instead of every TV jumping back to the first item mid-video.
    // Otherwise the new list starts from the top.
    const onScreen = playlist[current];
    const showing = !overrideEl.classList.contains('visible') && !off.classList.contains('visible') && !idle.classList.contains('visible');
    const keepAt = showing && onScreen && onScreen.url ? list.findIndex(x => x.url === onScreen.url && x.type === onScreen.type) : -1;
    if (keepAt >= 0) {
      playlistKey = key; playlist = list; current = keepAt;
      activeSlot.video.loop = list.length === 1;
      if (onScreen.type === 'image' && list.length > 1 && !imageTimer) imageTimer = setTimeout(next, (list[keepAt].durationSec || 8) * 1000);
      clearTimeout(preloadTimer);
      if (transitionMode === 'fade') preloadTimer = setTimeout(preloadNext, 900); else preloadNext();
      return;
    }
    playlistKey = key;
    playlist = list;
    current = firstPlayable();
    if (playlist.length === 0) { show('idle'); return; }
    show('playlist');
    startCurrent();
  }

  function resume() {
    if (playlist.length === 0) { show('idle'); return; }
    const item = playlist[current];
    if (!item) { current = 0; startCurrent(); return; }
    if (item.type === 'slide' || item.type === 'comp') {
      startCurrent();
    } else if (item.type === 'image') {
      if (activeSlot.image.src) {
        activeSlot.image.classList.add('visible');
        // Keep the running clock: re-arming here on every push would let a
        // busy dashboard hold one image on screen indefinitely.
        if (playlist.length > 1 && !imageTimer) imageTimer = setTimeout(next, (item.durationSec || 8) * 1000);
      } else startCurrent();
    } else {
      if (activeSlot.video.src) {
        const v = activeSlot.video;
        if (!v.paused && !v.ended) v.classList.add('visible');
        else v.onplaying = () => { errorStreak = 0; v.classList.add('visible'); };
        v.play().catch(() => {});
      } else startCurrent();
    }
  }

  // fresh: reload the file even if this slot already holds it (freeze and
  // error recovery want a clean decoder).
  function startCurrent(fresh) {
    const item = playlist[current];
    if (!item) { show('idle'); return; }
    clearTimeout(errorRetryTimer);
    errorRetryTimer = null;
    clearTimeout(videoRetryTimer);
    videoRetryTimer = null;
    clearTimeout(videoRevealTimer);
    videoRevealTimer = null;
    clearTimeout(imageTimer);
    imageTimer = null;
    // The standby slot keeps handlers from its last active stint; a preload
    // failure there must not be mistaken for the ACTIVE item failing.
    clearSlotHandlers(standbySlot);
    clearSlotHandlers(activeSlot);
    hideSlot(standbySlot);
    standbySlot.video.pause();
    stopCompVideos(standbySlot.slide); // a design's video must not keep decoding hidden
    const slot = activeSlot;

    if (item.type === 'slide' || item.type === 'comp') {
      slot.video.pause();
      slot.video.classList.remove('visible');
      slot.image.classList.remove('visible');
      stopCompVideos(slot.slide);
      if (item.type === 'comp') renderComp(slot.slide, item.comp || { bg: { colors: ['#000000'] }, elements: [] });
      else renderSlide(slot.slide, item.slide || { bg: ['#222222', '#000000'], headline: item.label });
      slot.slide.classList.add('visible');
      errorStreak = 0;
      if (playlist.length > 1) imageTimer = setTimeout(next, (item.durationSec || 8) * 1000);
    } else if (item.type === 'image') {
      slot.video.pause();
      slot.video.classList.remove('visible');
      slot.slide.classList.remove('visible');
      stopCompVideos(slot.slide);
      const armed = () => {
        slot.image.classList.add('visible');
        errorStreak = 0;
        if (playlist.length > 1) imageTimer = setTimeout(next, (item.durationSec || 8) * 1000);
      };
      slot.image.onerror = onItemError;
      const abs = new URL(item.url, location.href).href;
      if (slot.image.src === abs && slot.image.complete && slot.image.naturalWidth > 0) armed();
      else { slot.image.onload = armed; slot.image.src = item.url; }
    } else {
      slot.image.classList.remove('visible');
      slot.slide.classList.remove('visible');
      stopCompVideos(slot.slide);
      // Keep the copy the standby slot already preloaded. Assigning src again
      // restarts loading from nothing: the preload is wasted and, on Android
      // TV, WebView shows its play-button placeholder until a frame arrives.
      const absUrl = new URL(item.url, location.href).href;
      if (fresh || slot.video.error || slot.video.src !== absUrl) slot.video.src = item.url;
      else if (slot.video.ended || slot.video.currentTime > 0) slot.video.currentTime = 0;
      slot.video.loop = playlist.length === 1;
      // Reveal only once frames are actually rendering: a VISIBLE paused
      // video makes old Android/Fire TV WebViews paint a big play glyph
      // that CSS cannot remove there. Fallback reveal after 1.2s so a slow
      // decode never leaves the screen black.
      const reveal = () => {
        clearTimeout(videoRevealTimer);
        videoRevealTimer = null;
        slot.video.classList.add('visible');
      };
      videoRevealTimer = setTimeout(() => {
        if (slot === activeSlot && playlist[current] === item) reveal();
      }, 1200);
      // A failing file can report through BOTH onerror and the play() chain;
      // it must only count once or a single bad file trips the all-failed
      // breaker and blanks a healthy loop.
      let failed = false;
      const failOnce = () => { if (!failed) { failed = true; onItemError(); } };
      slot.video.play().catch(() => {
        // Autoplay refused or file unreadable: retry shortly, skip after repeated failures.
        videoRetryTimer = setTimeout(() => {
          if (slot !== activeSlot || playlist[current] !== item) return; // moved on
          slot.video.play().catch(failOnce);
        }, 2000);
      });
      slot.video.onplaying = () => { errorStreak = 0; reveal(); };
      slot.video.onended = next;
      slot.video.onerror = failOnce;
    }
    // With a fade, the outgoing slot stays visible for 0.7s. Loading the next
    // file into it now would wipe its picture mid-fade (a placeholder, or a
    // flash of the next video's first frame), so preload once it has faded.
    clearTimeout(preloadTimer);
    if (transitionMode === 'fade') preloadTimer = setTimeout(preloadNext, 900);
    else preloadNext();
    reportStatus();
  }

  // A video that can't be decoded/loaded: skip it. If EVERY item in the
  // playlist fails, show the idle screen (instead of a silent black loop)
  // and retry in 30s — the file may still be uploading or being replaced.
  function onItemError() {
    errorStreak++;
    if (playlist.length > 0 && errorStreak >= playlist.length) {
      errorStreak = 0;
      show('idle');
      idleConn.textContent = 'Assigned media failed to play — check the files in the dashboard. Retrying…';
      idleConn.classList.add('bad');
      errorRetryTimer = setTimeout(() => {
        // Retry only if we're still in normal playlist mode by then.
        if (playlist.length > 0 && state && state.power !== 'off' && !state.override) {
          show('playlist');
          startCurrent(true);
        }
      }, 30000);
      return;
    }
    setTimeout(next, 1500);
  }

  function preloadNext() {
    if (playlist.length < 2) return;
    const nextItem = playlist[nextPlayable(current)];
    if (!nextItem.url) return; // slides/designs render live — nothing to fetch
    const abs = new URL(nextItem.url, location.href).href;
    if (nextItem.type === 'image') {
      if (standbySlot.image.src !== abs) standbySlot.image.src = nextItem.url;
    } else if (standbySlot.video.src !== abs) {
      standbySlot.video.src = nextItem.url;
      standbySlot.video.load();
    }
  }

  function next() {
    clearTimeout(imageTimer);
    imageTimer = null;
    if (playlist.length === 0) { show('idle'); return; }
    current = nextPlayable(current);
    if (playlist.length >= 2) {
      // Swap slots: standby already has the next item preloaded.
      const t = activeSlot; activeSlot = standbySlot; standbySlot = t;
    }
    startCurrent();
  }

  // --- birthday / event takeover -----------------------------------------
  // Rebuild the headline as letter spans (staggered comic pop-in) — but only
  // when the text actually changes, so repeated state pushes don't restart it.
  let lastHeadline = null;
  function setHeadline(text) {
    if (text === lastHeadline) return;
    lastHeadline = text;
    overrideHeadline.textContent = '';
    let i = 0;
    const words = String(text).split(' ');
    words.forEach((word, wi) => {
      const w = document.createElement('span');
      w.className = 'word';
      for (const ch of word) {
        const l = document.createElement('span');
        l.className = 'letter';
        l.textContent = ch;
        l.style.animationDelay = (i++ * 0.05) + 's';
        w.appendChild(l);
      }
      overrideHeadline.appendChild(w);
      if (wi < words.length - 1) overrideHeadline.appendChild(document.createTextNode(' '));
    });
  }

  function showOverride(o) {
    setHeadline(o.message || `Happy Birthday, ${o.name}!`);
    // The venue name is configurable per instance so a second venue never
    // shows another park's brand on its most photographed screen.
    const sub = document.getElementById('overrideSubline');
    if (sub) sub.textContent = (state && state.venueName) ? `from your friends at ${state.venueName}!` : '';
    overrideEl.dataset.theme = o.theme || 'party';
    // Custom themes carry their headline colors in the spec.
    if (o.theme === 'custom' && o.themeSpec && o.themeSpec.headline) {
      overrideEl.style.setProperty('--hl-fill', o.themeSpec.headline.fill);
      overrideEl.style.setProperty('--hl-stroke', o.themeSpec.headline.stroke);
      overrideEl.style.setProperty('--hl-glow', o.themeSpec.headline.fill + '88');
    } else {
      overrideEl.style.removeProperty('--hl-fill');
      overrideEl.style.removeProperty('--hl-stroke');
      overrideEl.style.removeProperty('--hl-glow');
    }
    let videoBehind = false;
    if (o.mediaUrl) {
      videoBehind = true;
      overrideVideo.onplaying = () => overrideEl.classList.add('has-video');
      if (!overrideVideo.paused && !overrideVideo.ended) overrideEl.classList.add('has-video');
      // If the birthday video can't play, fall back to the built-in comic
      // background rather than showing black behind the hero.
      overrideVideo.onerror = () => {
        overrideEl.classList.remove('has-video');
        BirthdayScene.start(canvas, o.theme || 'party', false, o.themeSpec);
      };
      const abs = new URL(o.mediaUrl, location.href).href;
      if (overrideVideo.src !== abs) {
        overrideVideo.src = o.mediaUrl;
        overrideVideo.play().catch(() => setTimeout(() => overrideVideo.play().catch(() => {}), 1500));
      } else if (overrideVideo.paused) {
        overrideVideo.play().catch(() => {});
      }
    } else {
      overrideEl.classList.remove('has-video');
    }
    stopPlayback();
    show('override');
    BirthdayScene.start(canvas, o.theme || 'party', videoBehind, o.themeSpec);

    // Local fallback: if the server connection is down when the event should
    // end, clear it ourselves so a TV never gets stuck on a birthday screen.
    clearTimeout(overrideTimer);
    // msRemaining is computed on the server at push time, so a TV whose
    // clock runs minutes fast no longer cuts the birthday short.
    const msLeft = Number.isFinite(o.msRemaining) ? o.msRemaining : Date.parse(o.endsAt) - Date.now();
    if (Number.isFinite(msLeft)) {
      overrideTimer = setTimeout(() => {
        if (state) { state.override = null; applyState(state); }
      }, Math.max(msLeft, 0) + 2000);
    }
  }

  // --- birthday scene canvas (rendering lives in birthday.js) -------------
  const canvas = document.getElementById('confetti');

  // Keep the screen awake where the platform allows it (Fully Kiosk / native
  // wrapper also enforce this on their side).
  async function keepAwake() {
    try { await navigator.wakeLock.request('screen'); } catch (_err) {}
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });

  // --- boot --------------------------------------------------------------
  // Cache media on-device so loops stop re-downloading from the server
  // (venue video loops were costing hundreds of GB of egress per month).
  // Secure contexts only — a plain-http LAN setup skips it, where repeat
  // traffic is free anyway. The player works identically without it.
  if ('serviceWorker' in navigator && window.isSecureContext) {
    try {
      navigator.serviceWorker.register('/player/sw.js').catch(() => {});
      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(() => {});
      }
    } catch (_err) {}
  }

  (async function boot() {
    show('idle');
    idleName.textContent = 'Connecting…';
    keepAwake();
    let ok = await register();
    if (ok === 'moved') return;
    let offlineResumed = false;
    while (!ok) {
      idleConn.textContent = 'Cannot reach server — retrying…';
      idleConn.classList.add('bad');
      // No internet, but we know what this screen was playing: resume the
      // loop from the on-device cache while retrying in the background.
      if (!offlineResumed) {
        try {
          const saved = JSON.parse(localStorage.getItem('parkcast.lastState') || 'null');
          if (saved) {
            delete saved.override; // a party takeover is time-boxed — never replay it stale
            applyState(saved);
            offlineResumed = true;
          }
        } catch (_err) {}
      }
      await new Promise(r => setTimeout(r, 3000));
      ok = await register();
      if (ok === 'moved') return;
    }
    connect();
  })();
})();

