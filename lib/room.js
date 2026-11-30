/*
 * Party rules: who can do what, and how the shared playback state changes.
 * The state is plain JSON so it can live in Redis.
 */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const LEAD_MS = 2500;      // head start before a song begins, so every device hears about it in time
const ACTIVE_MS = 75_000;         // a device that hasn't checked in for this long is gone
const HOST_AWAY_MS = 45_000;      // host rights move on if the host disappears this long
const MAX_TRACKS = 100;

export const CODE_RE = /^[A-Z0-9]{5}$/;
export const CID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

// Server time in epoch ms with sub-ms precision. Vercel servers are NTP-synced.
export const now = () => performance.timeOrigin + performance.now();

export const makeCode = () =>
  Array.from(crypto.randomBytes(5), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

const newId = () => crypto.randomBytes(6).toString('hex');

export const cleanUserName = (name) =>
  String(name || '').replace(/\s+/g, ' ').trim().slice(0, 24) || 'Guest';

export function cleanTitle(name) {
  const n = String(name || '')
    .replace(/\.[A-Za-z0-9]{1,5}$/, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (n || 'Untitled').slice(0, 120);
}

export function newRoom(code, cid, name) {
  const t = Date.now();
  return {
    code,
    hostId: cid,
    createdAt: t,
    members: { [cid]: { name: cleanUserName(name), seen: t, joined: t } },
    tracks: [],
    trackId: null,
    playing: false,
    startedAt: 0, // server time (ms) at which second 0 of the song is heard
    position: 0,  // seconds, used while paused
    beepAt: 0,
  };
}

function activeMembers(s) {
  const cutoff = Date.now() - ACTIVE_MS;
  return Object.entries(s.members)
    .filter(([, m]) => m.seen > cutoff)
    .sort((a, b) => a[1].joined - b[1].joined);
}

function ensureHost(s) {
  const host = s.members[s.hostId];
  if (host && host.seen > Date.now() - HOST_AWAY_MS) return;
  const next = activeMembers(s)[0];
  if (next) s.hostId = next[0];
}

function pruneMembers(s) {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const [cid, m] of Object.entries(s.members)) if (m.seen < cutoff) delete s.members[cid];
}

export function publicState(s) {
  return {
    code: s.code,
    hostId: s.hostId,
    members: activeMembers(s).map(([cid, m]) => ({ cid, name: m.name })),
    tracks: s.tracks.map(({ id, kind, name, url, videoId, duration, addedBy }) => ({ id, kind, name, url, videoId, duration, addedBy })),
    trackId: s.trackId,
    playing: s.playing,
    startedAt: s.startedAt,
    position: s.position,
    beepAt: s.beepAt,
  };
}

const findTrack = (s, id) => s.tracks.find((t) => t.id === id);
const positionOf = (s, t = now()) => (s.playing ? Math.max(0, (t - s.startedAt) / 1000) : s.position);

function startTrack(s, trackId, position = 0, lead = LEAD_MS) {
  s.trackId = trackId;
  s.playing = true;
  s.position = position;
  s.startedAt = now() + lead - position * 1000;
}

function advance(s) {
  const i = s.tracks.findIndex((t) => t.id === s.trackId);
  const next = s.tracks[i + 1];
  if (next) startTrack(s, next.id, 0);
  else {
    s.playing = false;
    s.position = 0;
  }
}

/**
 * Apply one action to the state (in place).
 * Returns { error }, { noop: true }, or extra info for the caller ({ removed }).
 */
export function apply(s, cid, type, b, ctx = {}) {
  const t = Date.now();
  const me = s.members[cid];

  if (type === 'join' || type === 'hb') {
    s.members[cid] = { name: cleanUserName(b.name || (me && me.name)), seen: t, joined: me ? me.joined : t };
    // First person back into an empty party gets host rights.
    if (!activeMembers(s).some(([id]) => id !== cid) && type === 'join') s.hostId = cid;
    ensureHost(s);
    pruneMembers(s);
    return {};
  }
  if (type === 'leave') {
    if (!me) return { noop: true };
    delete s.members[cid];
    if (s.hostId === cid) {
      const next = activeMembers(s)[0];
      if (next) s.hostId = next[0];
    }
    return {};
  }

  if (!me) return { error: 'Join the party first' };
  me.seen = t;

  switch (type) {
    /* ------------------------------------------- anyone in the party */
    case 'addFile': {
      if (s.tracks.length >= MAX_TRACKS) return { error: 'The party already has 100 songs' };
      if (!ctx.validFileUrl || !ctx.validFileUrl(b.url)) return { error: 'Invalid song link' };
      s.tracks.push({ id: newId(), kind: 'file', name: cleanTitle(b.name), url: b.url, duration: null, addedBy: me.name });
      return {};
    }
    case 'addYouTube': {
      if (s.tracks.length >= MAX_TRACKS) return { error: 'The party already has 100 songs' };
      if (!ctx.videoId) return { error: "That doesn't look like a YouTube video link" };
      s.tracks.push({ id: newId(), kind: 'yt', videoId: ctx.videoId, name: cleanTitle(ctx.title || 'YouTube video'), duration: null, addedBy: me.name });
      return {};
    }
    case 'duration': {
      const tr = findTrack(s, b.trackId);
      const d = Number(b.duration);
      if (!tr || tr.duration || !(d > 0 && d < 36_000)) return { noop: true };
      tr.duration = d;
      return {};
    }
    case 'ended': {
      // Any device can say "the song finished"; only the first report counts.
      if (!s.playing || s.trackId !== b.trackId || s.startedAt !== b.startedAt) return { noop: true };
      const tr = findTrack(s, s.trackId);
      if (tr && tr.duration && positionOf(s) < tr.duration - 2) return { noop: true };
      advance(s);
      return {};
    }
  }

  /* --------------------------------------------- host only */
  if (s.hostId !== cid) return { error: 'Only the host can do that' };

  switch (type) {
    case 'play': {
      const tr = findTrack(s, b.trackId || s.trackId) || s.tracks[0];
      if (!tr) return { error: 'Add a song first' };
      let pos = Number.isFinite(b.position) ? b.position : tr.id === s.trackId ? positionOf(s) : 0;
      if (tr.duration && pos >= tr.duration - 0.5) pos = 0;
      startTrack(s, tr.id, Math.max(0, pos));
      return {};
    }
    case 'pause':
      if (!s.playing) return { noop: true };
      s.position = positionOf(s);
      s.playing = false;
      return {};
    case 'seek': {
      const pos = Math.max(0, Number(b.position) || 0);
      if (s.playing) startTrack(s, s.trackId, pos);
      else s.position = pos;
      return {};
    }
    case 'skip': {
      const i = s.tracks.findIndex((x) => x.id === s.trackId);
      if (b.dir < 0 && i >= 0 && positionOf(s) > 3) startTrack(s, s.trackId, 0);
      else {
        const next = s.tracks[i + (b.dir < 0 ? -1 : 1)];
        if (!next) return { noop: true };
        startTrack(s, next.id, 0);
      }
      return {};
    }
    case 'remove': {
      const i = s.tracks.findIndex((x) => x.id === b.trackId);
      if (i < 0) return { noop: true };
      const [removed] = s.tracks.splice(i, 1);
      if (s.trackId === removed.id) {
        s.trackId = null;
        s.playing = false;
        s.position = 0;
      }
      return { removed };
    }
    case 'transfer':
      if (!s.members[b.to]) return { error: 'That device has left' };
      s.hostId = b.to;
      return {};
    case 'beep':
      s.beepAt = now() + LEAD_MS;
      return {};
  }
  return { error: 'Unknown action' };
}
