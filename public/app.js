/*
 * Goonj — client
 *
 * How the sync works:
 * 1. Clock sync: we ask the server for its time many times and keep the
 *    fastest replies, which tells us (server clock - this device's clock).
 * 2. The party state says "second 0 of song X is heard at server time T".
 * 3. Uploaded songs: we convert T into this device's audio clock and schedule
 *    the song with Web Audio (sample-accurate). Every 2 s we check for drift.
 * 4. YouTube songs: YouTube's own player can't be scheduled that precisely, so
 *    we keep seeking it towards the right position and learn how much lag
 *    each seek has on this device.
 * Devices check the party for changes about once a second.
 */
(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };
  const session = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
    del(k) { try { sessionStorage.removeItem(k); } catch {} },
  };

  // A per-tab id, so a refresh keeps you in the party (and keeps host rights).
  const clientId = (() => {
    let id = session.get('goonj:cid');
    if (!id) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
      session.set('goonj:cid', id);
    }
    return id;
  })();

  let room = null;          // latest party state
  let roomVer = 0;
  let joinedCode = null;
  let myName = store.get('goonj:name', '');
  let nudgeMs = Number(store.get('goonj:nudge', 0)) || 0;
  let volume = Number(store.get('goonj:vol', 1));
  if (!Number.isFinite(volume)) volume = 1;
  let config = null;

  const isHost = () => !!room && room.hostId === clientId;
  const currentTrack = () => room && room.tracks.find((t) => t.id === room.trackId);

  /* ============================================================ server */

  async function api(params, body) {
    const opts = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' };
    const res = await fetch('/api?' + new URLSearchParams(params), opts);
    let data = {};
    try { data = await res.json(); } catch {}
    data.status = res.status;
    return data;
  }

  // Send an action; the reply carries the new party state.
  async function act(type, data = {}, { quiet = false } = {}) {
    try {
      const res = await api({ r: 'action' }, { type, cid: clientId, code: joinedCode, ...data });
      if (res.state) applyState(res.ver, res.state);
      if (res.status === 404 && joinedCode) partyEnded();
      else if (res.error && !quiet) toast(res.error);
      return res;
    } catch {
      if (!quiet) toast('Network problem, try again');
      return { error: 'network' };
    }
  }

  async function getConfig() {
    if (!config) {
      try { config = await api({ r: 'config' }); } catch { config = { uploads: 'none' }; }
    }
    return config;
  }

  /* ============================================================ clock */

  const clock = { offset: 0, rtt: 0, ready: false };
  const localNow = () => performance.timeOrigin + performance.now();
  const serverNow = () => localNow() + clock.offset;

  async function pingOnce() {
    const t0 = performance.now();
    try {
      const res = await fetch('/api?r=time&_=' + Math.random(), { cache: 'no-store' });
      const j = await res.json();
      const t1 = performance.now();
      return { rtt: t1 - t0, offset: j.t - (performance.timeOrigin + (t0 + t1) / 2) };
    } catch {
      return null;
    }
  }

  let syncPromise = null;
  function syncClock(samples = 10) {
    if (!syncPromise) syncPromise = runSync(samples).finally(() => { syncPromise = null; });
    return syncPromise;
  }
  async function runSync(samples) {
    const got = [];
    for (let i = 0; i < samples; i++) {
      const s = await pingOnce();
      if (s) got.push(s);
      await sleep(60);
    }
    if (!got.length) return;
    // The fastest round trips are the least distorted by network delays.
    got.sort((a, b) => a.rtt - b.rtt);
    const best = got.slice(0, Math.max(2, Math.ceil(got.length / 4)));
    const offset = best.reduce((a, s) => a + s.offset, 0) / best.length;
    clock.offset = clock.ready && Math.abs(offset - clock.offset) < 25 ? clock.offset * 0.6 + offset * 0.4 : offset;
    clock.rtt = best[0].rtt;
    clock.ready = true;
    renderSync();
  }

  /* ============================================================ web audio (uploaded songs) */

  let ctx = null;
  let master = null;
  let current = null;          // the song this device is playing via Web Audio
  let lastDriftMs = 0;
  const buffers = new Map();   // trackId -> Promise<AudioBuffer>

  function initAudio() {
    if (ctx) return ctx;
    // iPhone: play even when the ring/silent switch is on (Safari 16.4+).
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
    const AC = window.AudioContext || window.webkitAudioContext;
    try { ctx = new AC({ latencyHint: 'interactive' }); } catch { ctx = new AC(); }
    master = ctx.createGain();
    master.gain.value = volume;
    master.connect(ctx.destination);
    // Play one silent sample inside the tap so iOS fully unlocks audio.
    const s = ctx.createBufferSource();
    s.buffer = ctx.createBuffer(1, 1, 22050);
    s.connect(ctx.destination);
    s.start(0);
    ctx.onstatechange = () => { if (ctx.state !== 'running' && joinedCode) showUnlock(true); };
    return ctx;
  }

  async function unlockAudio() {
    const wasRunning = !!ctx && ctx.state === 'running';
    initAudio();
    requestWakeLock();
    primeYouTube();
    if (wasRunning) return;
    try { await ctx.resume(); } catch {}
    if (ctx.state === 'running') {
      showUnlock(false);
      forceResync();
    }
  }

  function forceResync() {
    if (current) current.force = true;
    yt.lastSeekAt = 0;
    applyPlayback();
  }

  // A matched pair: "this AudioContext time is heard at this server time".
  function anchor() {
    if (ctx.getOutputTimestamp) {
      const ts = ctx.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        return { ctxT: ts.contextTime, srvT: performance.timeOrigin + ts.performanceTime + clock.offset };
      }
    }
    const latency = ctx.outputLatency || ctx.baseLatency || 0;
    return { ctxT: ctx.currentTime, srvT: serverNow() + latency * 1000 };
  }
  const ctxFromServer = (srv, a) => a.ctxT + (srv - a.srvT) / 1000;
  const serverFromCtx = (c, a) => a.srvT + (c - a.ctxT) * 1000;

  async function fetchWithProgress(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('content-length')) || 0;
    if (!res.body || !total) return res.arrayBuffer();
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(Math.min(1, got / total));
    }
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out.buffer;
  }

  function loadBuffer(track, showProgress) {
    if (!buffers.has(track.id)) {
      const p = (async () => {
        const data = await fetchWithProgress(track.url, (f) => {
          if (showProgress && room && room.trackId === track.id) setStatus(`Downloading song… ${Math.round(f * 100)}%`);
        });
        if (showProgress) setStatus('Preparing…');
        const buf = await new Promise((ok, fail) => {
          const r = ctx.decodeAudioData(data, ok, fail);
          if (r && r.then) r.then(ok, fail);
        });
        reportDuration(track, buf.duration);
        return buf;
      })();
      p.catch(() => buffers.delete(track.id));
      buffers.set(track.id, p);
    }
    return buffers.get(track.id);
  }

  const reportedDurations = new Set();
  function reportDuration(track, duration) {
    if (track.duration || reportedDurations.has(track.id) || !(duration > 0)) return;
    reportedDurations.add(track.id);
    act('duration', { trackId: track.id, duration }, { quiet: true });
  }

  // Keep memory low on phones: only the current and next song stay decoded.
  function pruneBuffers() {
    if (!room) return;
    const i = room.tracks.findIndex((t) => t.id === room.trackId);
    const keep = new Set([room.trackId, room.tracks[i + 1] && room.tracks[i + 1].id]);
    for (const id of buffers.keys()) if (!keep.has(id)) buffers.delete(id);
  }

  function preloadNext() {
    if (!room || !ctx) return;
    const i = room.tracks.findIndex((t) => t.id === room.trackId);
    const next = room.tracks[i + 1];
    if (next && next.kind === 'file') loadBuffer(next, false).catch(() => {});
  }

  function fadeOut(p, at) {
    const t = Math.max(at, ctx.currentTime);
    try {
      p.gain.gain.cancelScheduledValues(t);
      p.gain.gain.setTargetAtTime(0, t, 0.005);
      p.src.stop(t + 0.06);
    } catch {}
  }

  function stopCurrent() {
    if (current && ctx) fadeOut(current, ctx.currentTime);
    current = null;
  }

  function schedule(buf, trackId, startedAt) {
    const a = anchor();
    const minWhen = ctx.currentTime + 0.08;
    let when = ctxFromServer(startedAt + nudgeMs, a); // context time at which second 0 is heard here
    let offset = 0;
    if (when < minWhen) { offset = minWhen - when; when = minWhen; }
    if (offset >= buf.duration) { stopCurrent(); return; }

    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + 0.015);
    gain.connect(master);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.start(when, offset);

    const old = current;
    current = { trackId, startedAt, nudge: nudgeMs, src, gain, when, offset, buf };
    if (old) fadeOut(old, when);
    src.onended = () => { if (current && current.src === src) current = null; };
  }

  let playToken = 0;
  async function applyPlayback() {
    if (!room) return;
    const track = currentTrack();
    const showYT = !!track && track.kind === 'yt';
    $('#ytBox').classList.toggle('hidden', !showYT);
    if (showYT) ensureYTPlayer(track.videoId);

    if (!ctx || ctx.state !== 'running') return;
    const token = ++playToken;
    if (!room.playing || !track || track.kind !== 'file') {
      stopCurrent();
      if (!track || track.kind === 'file' || !room.playing) setStatus('');
      return;
    }
    if (current && !current.force && current.trackId === track.id && current.startedAt === room.startedAt && current.nudge === nudgeMs) return;
    if (!clock.ready) await syncClock();

    let buf;
    try {
      buf = await loadBuffer(track, true);
    } catch {
      if (token === playToken) setStatus("This device couldn't load that song (try MP3 format).");
      return;
    }
    if (token !== playToken || !room.playing || room.trackId !== track.id) return;
    setStatus('');
    schedule(buf, track.id, room.startedAt);
    pruneBuffers();
    preloadNext();
  }

  // Drift check for uploaded songs.
  setInterval(() => {
    if (!ctx || !current || !room || !room.playing || current.trackId !== room.trackId) return;
    const c = ctx.currentTime;
    if (c < current.when + 0.5) return;
    const actual = current.offset + (c - current.when);
    const should = (serverFromCtx(c, anchor()) - current.nudge - current.startedAt) / 1000;
    lastDriftMs = (actual - should) * 1000;
    if (Math.abs(lastDriftMs) > 30) schedule(current.buf, current.trackId, current.startedAt);
    renderSync();
  }, 2000);

  // Sync test: 8 clicks, the first of each bar higher. All devices should click together.
  let lastBeepAt = 0;
  function playBeeps(at) {
    if (!ctx || ctx.state !== 'running') return;
    const a = anchor();
    for (let i = 0; i < 8; i++) {
      const t = ctxFromServer(at + i * 500 + nudgeMs, a);
      if (t < ctx.currentTime + 0.01) continue;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = i % 4 === 0 ? 1320 : 880;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.9, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
      o.connect(g);
      g.connect(master);
      o.start(t);
      o.stop(t + 0.1);
    }
  }

  /* ============================================================ youtube */

  const yt = {
    api: null, player: null, ready: false, videoId: null,
    bias: 0.15,          // learned delay between "seek" and "actually playing there", in seconds
    lastSeekAt: 0, justSeeked: false, startTimer: null, failed: false,
  };

  function loadYouTubeAPI() {
    if (yt.api) return yt.api;
    yt.api = new Promise((resolve, reject) => {
      if (window.YT && window.YT.Player) return resolve();
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); resolve(); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { yt.api = null; reject(new Error('blocked')); };
      document.head.appendChild(s);
    });
    return yt.api;
  }

  let ytCreating = null;
  async function ensureYTPlayer(videoId) {
    try {
      await loadYouTubeAPI();
    } catch {
      setStatus("Couldn't load YouTube on this device.");
      return;
    }
    if (yt.player && yt.ready) {
      if (yt.videoId !== videoId) {
        yt.videoId = videoId;
        yt.failed = false;
        yt.lastSeekAt = 0;
        clearTimeout(yt.startTimer);
        yt.startTimer = null;
        yt.player.cueVideoById(videoId);
      }
      return;
    }
    if (ytCreating) return ytCreating;
    yt.videoId = videoId;
    ytCreating = new Promise((resolve) => {
      yt.player = new window.YT.Player('ytPlayer', {
        videoId,
        playerVars: { playsinline: 1, rel: 0, enablejsapi: 1, origin: location.origin },
        events: {
          onReady: () => {
            yt.ready = true;
            try { yt.player.setVolume(Math.round(volume * 100)); } catch {}
            resolve();
            ytSync();
          },
          onStateChange: onYTState,
          onError: () => {
            yt.failed = true;
            setStatus("This YouTube video can't play here (the owner blocked it on other sites). Skip to the next one.");
          },
        },
      });
    }).finally(() => { ytCreating = null; });
    return ytCreating;
  }

  // Calling play inside the user's tap helps phones allow YouTube to start.
  function primeYouTube() {
    if (!yt.ready || !room || !room.playing) return;
    const t = currentTrack();
    if (t && t.kind === 'yt') { try { yt.player.unMute(); yt.player.playVideo(); } catch {} }
  }

  function onYTState(e) {
    // 0 = ended: tell the party so it moves on (only the first report counts).
    if (e.data === 0 && room && room.playing) {
      const t = currentTrack();
      if (t && t.kind === 'yt' && t.videoId === yt.videoId) act('ended', { trackId: t.id, startedAt: room.startedAt }, { quiet: true });
    }
  }

  function ytSync() {
    if (!yt.ready || !yt.player) return;
    const p = yt.player;
    const t = currentTrack();
    let st;
    try { st = p.getPlayerState(); } catch { return; }

    if (!t || t.kind !== 'yt' || t.videoId !== yt.videoId) {
      if (st === 1 || st === 3) p.pauseVideo();
      return;
    }
    const dur = p.getDuration();
    if (dur > 0) reportDuration(t, dur);
    if (yt.failed) return;

    if (!room.playing) {
      clearTimeout(yt.startTimer);
      yt.startTimer = null;
      if (st === 1 || st === 3) p.pauseVideo();
      if (Math.abs(p.getCurrentTime() - room.position) > 1) p.seekTo(room.position, true);
      return;
    }
    if (!ctx || ctx.state !== 'running') return; // waiting for the "tap to turn on sound"

    const expected = (serverNow() - nudgeMs - room.startedAt) / 1000;
    if (dur > 0 && expected > dur) return;

    // Before the start time: park at 0 and start right on time.
    if (expected < 0) {
      if (st === 1) p.pauseVideo();
      if (p.getCurrentTime() > 0.5) p.seekTo(0, true);
      if (!yt.startTimer) {
        const wait = Math.max(0, -expected * 1000 - yt.bias * 1000);
        const startedAt = room.startedAt;
        yt.startTimer = setTimeout(() => {
          yt.startTimer = null;
          if (!room || !room.playing || room.startedAt !== startedAt) return;
          p.playVideo();
          yt.lastSeekAt = performance.now();
          yt.justSeeked = true;
        }, wait);
      }
      return;
    }
    if (yt.startTimer) return;

    if (st !== 1 && st !== 3) {
      p.seekTo(expected + yt.bias, true);
      p.playVideo();
      yt.lastSeekAt = performance.now();
      yt.justSeeked = true;
      return;
    }
    if (st === 3 || performance.now() - yt.lastSeekAt < 1500) return; // buffering / settling

    const err = p.getCurrentTime() - expected;
    lastDriftMs = err * 1000;
    if (Math.abs(err) > 0.09) {
      // If we just seeked and are still off, that error is this device's seek lag: learn it.
      if (yt.justSeeked) yt.bias = clamp(yt.bias - err * 0.8, -0.3, 1.5);
      p.seekTo(expected + yt.bias, true);
      yt.lastSeekAt = performance.now();
      yt.justSeeked = true;
    } else {
      // Close enough not to seek again, but still learn so the next seek lands closer.
      if (yt.justSeeked) yt.bias = clamp(yt.bias - err * 0.5, -0.3, 1.5);
      yt.justSeeked = false;
    }
    renderSync();
  }
  setInterval(ytSync, 400);

  /* ============================================================ wake lock */

  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {}
  }

  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !joinedCode) return;
    requestWakeLock();
    pollNow();
    await syncClock();
    if (ctx && ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
    if (ctx && ctx.state === 'running') forceResync();
    else showUnlock(true);
  });

  /* ============================================================ party state */

  function applyState(ver, state) {
    if (!state || (joinedCode && state.code !== joinedCode)) return;
    if (ver < roomVer && room) return; // older than what we have
    roomVer = ver;
    room = state;
    render();
    applyPlayback();
    if (room.beepAt && room.beepAt !== lastBeepAt) {
      lastBeepAt = room.beepAt;
      if (room.beepAt > serverNow()) playBeeps(room.beepAt);
    }
  }

  let pollId = 0;
  let pollWake = null;
  function pollNow() { if (pollWake) pollWake(); }

  async function pollLoop(id) {
    let failures = 0;
    while (joinedCode && id === pollId) {
      try {
        const res = await api({ r: 'state', code: joinedCode, v: roomVer });
        if (id !== pollId) return;
        if (res.status === 404) return partyEnded();
        if (res.state) applyState(res.ver, res.state);
        if (failures) setStatus('');
        failures = 0;
      } catch {
        failures++;
        if (failures > 1) setStatus('Reconnecting…');
      }
      const wait = document.hidden ? 4000 : failures ? 2500 : 1100;
      await new Promise((r) => { pollWake = r; setTimeout(r, wait); });
    }
  }

  // Song-end detection for uploaded songs (YouTube reports its own end).
  setInterval(() => {
    if (!room || !room.playing) return;
    const t = currentTrack();
    if (!t || !t.duration || t.kind !== 'file') return;
    if (serverNow() - room.startedAt > t.duration * 1000 + 300) {
      const key = t.id + ':' + room.startedAt;
      if (endedSent === key) return;
      endedSent = key;
      act('ended', { trackId: t.id, startedAt: room.startedAt }, { quiet: true });
    }
  }, 500);
  let endedSent = '';

  setInterval(() => { if (joinedCode) act('hb', { name: myName || defaultName() }, { quiet: true }); }, 25000);
  setInterval(() => { if (joinedCode && !document.hidden) syncClock(6); }, 20000);

  function enterParty(res) {
    joinedCode = res.state.code;
    roomVer = 0;
    session.set('goonj:room', joinedCode);
    history.replaceState(null, '', '/?room=' + joinedCode);
    $('#home').classList.add('hidden');
    $('#party').classList.remove('hidden');
    $('#qrImg').src = '/api?r=qr&code=' + joinedCode;
    $('#inviteLink').value = location.origin + '/?room=' + joinedCode;
    applyState(res.ver, res.state);
    syncClock();
    pollLoop(++pollId);
    if (!ctx || ctx.state !== 'running') showUnlock(true);
  }

  function partyEnded() {
    toast('That party has ended');
    leaveParty(false);
  }

  function leaveParty(tellServer = true) {
    if (tellServer && joinedCode) act('leave', {}, { quiet: true });
    session.del('goonj:room');
    joinedCode = null;
    room = null;
    roomVer = 0;
    pollId++;
    stopCurrent();
    buffers.clear();
    if (yt.ready) { try { yt.player.stopVideo(); } catch {} }
    history.replaceState(null, '', '/');
    $('#party').classList.add('hidden');
    $('#home').classList.remove('hidden');
    $('#invitePanel').classList.add('hidden');
    $('#ytBox').classList.add('hidden');
    showUnlock(false);
  }

  function saveName() {
    myName = $('#nameInput').value.trim();
    store.set('goonj:name', myName);
    return myName || defaultName();
  }

  function defaultName() {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android phone';
    if (/Mac/.test(ua)) return 'Mac';
    if (/Windows/.test(ua)) return 'Windows PC';
    return 'Device';
  }

  function homeError(msg) { $('#homeError').textContent = msg || ''; }

  async function joinParty(code) {
    homeError('');
    const res = await api({ r: 'action' }, { type: 'join', code, cid: clientId, name: saveName() }).catch(() => null);
    if (!res) return homeError('Could not reach the server');
    if (!res.state || (res.error && res.status !== 200)) return homeError(res.error || 'Could not join');
    enterParty(res);
  }

  $('#createBtn').addEventListener('click', async () => {
    unlockAudio();
    homeError('');
    const btn = $('#createBtn');
    btn.disabled = true;
    const res = await api({ r: 'action' }, { type: 'create', cid: clientId, name: saveName() }).catch(() => null);
    btn.disabled = false;
    if (!res || !res.state) return homeError((res && res.error) || 'Could not reach the server');
    enterParty(res);
  });

  $('#joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('#codeInput').value.trim().toUpperCase();
    if (code.length !== 5) return homeError('Party codes have 5 characters');
    unlockAudio();
    joinParty(code);
  });

  $('#leaveBtn').addEventListener('click', () => leaveParty(true));

  /* ============================================================ controls */

  $('#playBtn').addEventListener('click', () => {
    unlockAudio();
    if (!room) return;
    if (room.playing) act('pause');
    else if (room.tracks.length) act('play');
    else toast('Add a song first');
  });
  $('#prevBtn').addEventListener('click', () => act('skip', { dir: -1 }));
  $('#nextBtn').addEventListener('click', () => act('skip', { dir: 1 }));

  $('#progress').addEventListener('click', (e) => {
    const t = currentTrack();
    if (!isHost() || !t || !t.duration) return;
    const r = e.currentTarget.getBoundingClientRect();
    const f = clamp((e.clientX - r.left) / r.width, 0, 1);
    act('seek', { position: f * t.duration });
  });

  $('#trackList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    if (e.target.closest('.x')) {
      const name = li.querySelector('.t').textContent;
      if (window.confirm(`Remove "${name}" from the party?`)) act('remove', { trackId: li.dataset.id });
      return;
    }
    if (!isHost()) return toast('Only the host can change the song');
    unlockAudio();
    act('play', { trackId: li.dataset.id, position: 0 });
  });

  $('#memberList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-make-host]');
    if (b) act('transfer', { to: b.dataset.makeHost });
  });

  $('#inviteBtn').addEventListener('click', () => $('#invitePanel').classList.toggle('hidden'));
  $('#copyBtn').addEventListener('click', async () => {
    const link = $('#inviteLink').value;
    try {
      if (navigator.share && /Android|iPhone|iPad/.test(navigator.userAgent)) {
        await navigator.share({ title: 'Join my Goonj party', url: link });
        return;
      }
      await navigator.clipboard.writeText(link);
      toast('Link copied');
    } catch {
      $('#inviteLink').select();
    }
  });

  $('#unlockBtn').addEventListener('click', unlockAudio);

  $('#ytForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#ytInput');
    const url = input.value.trim();
    if (!url) return;
    const btn = e.currentTarget.querySelector('button');
    btn.disabled = true;
    const res = await act('addYouTube', { url });
    btn.disabled = false;
    if (res.ok) { input.value = ''; toast('Added from YouTube'); }
  });

  // Volume and timing are per-device.
  const volEl = $('#volume');
  volEl.value = volume;
  volEl.addEventListener('input', () => {
    volume = Number(volEl.value);
    store.set('goonj:vol', volume);
    if (master) master.gain.setTargetAtTime(volume, ctx.currentTime, 0.02);
    if (yt.ready) { try { yt.player.setVolume(Math.round(volume * 100)); } catch {} }
  });

  const nudgeEl = $('#nudge');
  let nudgeTimer = null;
  function setNudge(v) {
    nudgeMs = v;
    nudgeEl.value = v;
    $('#nudgeVal').textContent = (v > 0 ? '+' : '') + v + ' ms';
    store.set('goonj:nudge', v);
    clearTimeout(nudgeTimer);
    nudgeTimer = setTimeout(() => {
      if (current) schedule(current.buf, current.trackId, current.startedAt);
      yt.lastSeekAt = 0;
    }, 150);
  }
  nudgeEl.addEventListener('input', () => setNudge(Number(nudgeEl.value)));
  $('#nudgeReset').addEventListener('click', () => setNudge(0));
  setNudge(nudgeMs);

  $('#beepBtn').addEventListener('click', () => {
    unlockAudio();
    if (!isHost()) return toast('Ask the host to play the test clicks');
    if (room && room.playing) return toast('Pause the music first');
    act('beep');
  });

  /* ============================================================ upload */

  const safeName = (n) => n.normalize('NFKD').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '-').slice(-80) || 'song';

  function localUpload(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', '/local-upload?name=' + encodeURIComponent(file.name));
      xhr.upload.onprogress = (ev) => ev.lengthComputable && onProgress(ev.loaded / ev.total);
      xhr.onload = () => (xhr.status < 400 ? resolve(JSON.parse(xhr.responseText).url) : reject(new Error('Upload failed')));
      xhr.onerror = () => reject(new Error('Upload failed'));
      xhr.send(file);
    });
  }

  async function blobUpload(file, onProgress) {
    if (!window.GoonjBlob) throw new Error('Uploader did not load, refresh the page');
    const blob = await window.GoonjBlob.upload(`goonj/${joinedCode}/${safeName(file.name)}`, file, {
      access: 'public',
      handleUploadUrl: '/api?r=blob',
      clientPayload: JSON.stringify({ code: joinedCode, cid: clientId }),
      multipart: file.size > 8 * 1024 * 1024,
      onUploadProgress: ({ percentage }) => onProgress(percentage / 100),
    });
    return blob.url;
  }

  $('#fileInput').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length || !joinedCode) return;
    const cfg = await getConfig();
    if (cfg.uploads === 'none') return toast('Song uploads need Vercel Blob connected (see README). YouTube links still work.');

    const box = $('#uploadStatus');
    const bar = box.querySelector('.upload-bar');
    const label = box.querySelector('span');
    box.classList.remove('hidden');
    let added = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const prefix = files.length > 1 ? `(${i + 1}/${files.length}) ` : '';
      if (f.size > (cfg.maxFileMb || 60) * 1024 * 1024) { toast(`${f.name} is bigger than ${cfg.maxFileMb || 60} MB`); continue; }
      bar.style.width = '0';
      label.textContent = `${prefix}Uploading ${f.name}…`;
      const onProgress = (p) => {
        bar.style.width = p * 100 + '%';
        label.textContent = `${prefix}Uploading… ${Math.round(p * 100)}%`;
      };
      try {
        const url = cfg.uploads === 'blob' ? await blobUpload(f, onProgress) : await localUpload(f, onProgress);
        const res = await act('addFile', { url, name: f.name });
        if (res.ok) added++;
      } catch (err) {
        toast((err && err.message) || 'Upload failed');
      }
    }
    box.classList.add('hidden');
    if (added) toast(`Added ${added} song${added > 1 ? 's' : ''}`);
  });

  /* ============================================================ render */

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (s) => {
    if (!Number.isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    return m + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  };

  function render() {
    if (!room) return;
    const host = isHost();
    const track = currentTrack();
    $('#roomCode').textContent = room.code;
    $('#party').classList.toggle('playing', room.playing);
    $('#nowTitle').textContent = track ? track.name : room.tracks.length ? 'Ready to play' : 'Nothing playing';
    $('#nowSub').textContent = track
      ? `${track.kind === 'yt' ? 'YouTube · ' : ''}Added by ${track.addedBy}`
      : room.tracks.length ? (host ? 'Press play to start the party' : 'Waiting for the host') : 'Add songs below to get started';

    for (const id of ['#playBtn', '#prevBtn', '#nextBtn']) $(id).disabled = !host;
    $('#playBtn').setAttribute('aria-label', room.playing ? 'Pause' : 'Play');
    $('#progress').classList.toggle('locked', !host);
    const hostName = (room.members.find((m) => m.cid === room.hostId) || {}).name;
    $('#hostNote').textContent = host
      ? 'You are the host: you control the music for everyone.'
      : `${hostName ? hostName + ' is the host' : 'The host'} and controls the music. You can still add songs.`;
    $('#beepBtn').disabled = !host;

    $('#trackList').innerHTML = room.tracks.map((t, i) => `
      <li class="track ${t.id === room.trackId ? 'current' : ''}" data-id="${esc(t.id)}">
        <span class="num">${t.id === room.trackId && room.playing ? '▶' : i + 1}</span>
        <div class="meta"><div class="t">${t.kind === 'yt' ? '<span class="badge">YT</span>' : ''}${esc(t.name)}</div><div class="s">${t.duration ? fmt(t.duration) + ' · ' : ''}${esc(t.addedBy)}</div></div>
        ${host ? '<button class="x" aria-label="Remove song">×</button>' : ''}
      </li>`).join('');
    $('#emptyTracks').classList.toggle('hidden', room.tracks.length > 0);

    $('#memberCount').textContent = `(${room.members.length})`;
    $('#memberList').innerHTML = room.members.map((m) => {
      const isH = m.cid === room.hostId;
      const mine = m.cid === clientId;
      return `<li>
        <span class="avatar">${esc((m.name[0] || '?').toUpperCase())}</span>
        <span class="who">${esc(m.name)}${mine ? ' (this device)' : ''}</span>
        ${isH ? '<span class="tag host">HOST</span>' : host ? `<button class="btn small ghost" data-make-host="${esc(m.cid)}">Make host</button>` : ''}
      </li>`;
    }).join('');
    renderSync();
  }

  function renderSync() {
    const pill = $('#syncPill');
    if (!clock.ready) { pill.textContent = 'syncing…'; pill.className = 'sync-pill'; return; }
    const err = Math.max(clock.rtt / 2, Math.abs(lastDriftMs));
    const good = clock.rtt < 300;
    pill.textContent = good ? `in sync · ±${Math.max(1, Math.round(err))} ms` : `slow network · ±${Math.round(err)} ms`;
    pill.className = 'sync-pill ' + (good ? 'good' : 'meh');
  }

  function tick() {
    if (room) {
      const t = currentTrack();
      const dur = t && t.duration ? t.duration : 0;
      let pos = room.playing ? (serverNow() - room.startedAt) / 1000 : room.position;
      if (!t) pos = 0;
      pos = Math.max(0, dur ? Math.min(pos, dur) : pos);
      $('#progressBar').style.width = dur ? (pos / dur) * 100 + '%' : '0';
      $('#timeCur').textContent = fmt(pos);
      $('#timeDur').textContent = fmt(dur);
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  function setStatus(msg) { $('#status').textContent = msg; }
  function showUnlock(show) { $('#unlock').classList.toggle('hidden', !show); }

  let toastTimer;
  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // Handy in the browser console: goonjDebug()
  window.goonjDebug = () => ({
    audio: ctx ? ctx.state : 'off',
    playingTrack: current ? current.trackId : null,
    positionSec: current && ctx ? +(current.offset + ctx.currentTime - current.when).toFixed(3) : null,
    youtube: yt.ready ? { state: yt.player.getPlayerState(), timeSec: +yt.player.getCurrentTime().toFixed(3), seekBiasSec: +yt.bias.toFixed(3) } : null,
    expectedSec: room && room.playing ? +((serverNow() - nudgeMs - room.startedAt) / 1000).toFixed(3) : null,
    clockOffsetMs: +clock.offset.toFixed(2),
    rttMs: +clock.rtt.toFixed(2),
    driftMs: +lastDriftMs.toFixed(2),
    nudgeMs,
    ver: roomVer,
  });

  /* ============================================================ start */

  $('#nameInput').value = myName;
  const urlCode = (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 5);
  if (urlCode) {
    $('#codeInput').value = urlCode;
    $('#createBtn').classList.add('hidden');
    $('.divider span').textContent = 'you were invited to a party';
    $('#joinForm button').classList.add('primary');
    // Page was refreshed while in this party: jump straight back in.
    if (session.get('goonj:room') === urlCode) joinParty(urlCode);
  }
  syncClock();
  getConfig();
})();
