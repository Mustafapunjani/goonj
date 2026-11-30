/*
 * Goonj API: one Vercel Function, routed by ?r=
 *   GET  /api?r=time               server clock for sync
 *   GET  /api?r=config             what storage is connected
 *   GET  /api?r=state&code=&v=     party state (polled by every device)
 *   POST /api?r=action             everything that changes a party
 *   POST /api?r=blob               Vercel Blob client-upload tokens
 *   GET  /api?r=qr&code=           QR code PNG for the invite link
 */
import { handleUpload } from '@vercel/blob/client';
import { del } from '@vercel/blob';
import QRCode from 'qrcode';
import * as store from '../lib/store.js';
import * as R from '../lib/room.js';
import { parseYouTubeId, fetchYouTubeTitle } from '../lib/youtube.js';

const MAX_FILE_MB = 60;
const isLocal = () => !!process.env.GOONJ_LOCAL;
const hasBlob = () => !!process.env.BLOB_READ_WRITE_TOKEN;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

function validFileUrl(url) {
  if (typeof url !== 'string' || url.length > 600) return false;
  if (isLocal() && url.startsWith('/local-media/')) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.blob.vercel-storage.com');
  } catch {
    return false;
  }
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ routes */

async function getState(url) {
  const code = String(url.searchParams.get('code') || '').toUpperCase();
  if (!R.CODE_RE.test(code)) return json({ error: 'Bad code' }, 400);
  const room = await store.load(code);
  if (!room) return json({ error: 'gone' }, 404);
  if (url.searchParams.get('v') === String(room.ver)) return json({ ver: room.ver });
  return json({ ver: room.ver, state: R.publicState(room.state) });
}

async function postAction(request) {
  const b = await readJson(request);
  if (!b || typeof b !== 'object') return json({ error: 'Bad request' }, 400);
  const cid = String(b.cid || '');
  const type = String(b.type || '');
  if (!R.CID_RE.test(cid)) return json({ error: 'Bad client id' }, 400);

  if (type === 'create') {
    for (let i = 0; i < 6; i++) {
      const code = R.makeCode();
      const state = R.newRoom(code, cid, b.name);
      if (await store.create(code, state)) return json({ ok: true, ver: 1, state: R.publicState(state) });
    }
    return json({ error: 'Could not create a party, try again' }, 500);
  }

  const code = String(b.code || '').toUpperCase();
  if (!R.CODE_RE.test(code)) return json({ error: 'Bad code' }, 400);

  const ctx = { validFileUrl };
  if (type === 'addYouTube') {
    ctx.videoId = parseYouTubeId(b.url);
    if (ctx.videoId) {
      const info = await fetchYouTubeTitle(ctx.videoId);
      if (!info.ok) return json({ error: "This video's owner doesn't allow it to play on other sites" }, 400);
      ctx.title = info.title;
    }
  }

  const res = await store.update(code, (s) => R.apply(s, cid, type, b, ctx));
  if (res.gone) return json({ error: type === 'join' ? 'No party with that code' : 'gone' }, 404);

  // Delete an uploaded song file once it's removed from the party.
  const removed = res.result && res.result.removed;
  if (removed && removed.kind === 'file' && hasBlob() && !res.error) {
    try { await del(removed.url); } catch {}
  }

  const body = { ver: res.ver, state: R.publicState(res.state) };
  if (res.error) return json({ ...body, error: res.error }, type === 'join' ? 400 : 200);
  return json({ ok: true, ...body });
}

async function postBlob(request) {
  if (!hasBlob()) return json({ error: 'Song uploads are not set up: connect Vercel Blob storage (see README).' }, 400);
  const body = await readJson(request);
  try {
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        let p = {};
        try { p = JSON.parse(clientPayload || '{}'); } catch {}
        const code = String(p.code || '').toUpperCase();
        const room = R.CODE_RE.test(code) && (await store.load(code, { fresh: true }));
        if (!room || !room.state.members[p.cid]) throw new Error('Join the party first');
        if (!pathname.startsWith(`goonj/${code}/`)) throw new Error('Bad upload path');
        return {
          allowedContentTypes: ['audio/*', 'video/mp4', 'video/webm', 'application/ogg', 'application/octet-stream'],
          maximumSizeInBytes: MAX_FILE_MB * 1024 * 1024,
          addRandomSuffix: true,
          ttlDays: 2, // songs delete themselves after 2 days
        };
      },
    });
    return json(result);
  } catch (e) {
    return json({ error: e.message || 'Upload failed' }, 400);
  }
}

async function getQr(url, request) {
  const code = String(url.searchParams.get('code') || '').toUpperCase();
  if (!R.CODE_RE.test(code)) return new Response('Bad code', { status: 400 });
  const host = request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host;
  const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
  const link = `${proto}://${host}/?room=${code}`;
  const png = await QRCode.toBuffer(link, { width: 360, margin: 1, color: { dark: '#0d0b14', light: '#ffffff' } });
  return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' } });
}

/* ------------------------------------------------------------------ entry */

export async function handle(request) {
  const url = new URL(request.url);
  const r = url.searchParams.get('r');
  try {
    if (r === 'time') return json({ t: R.now() });
    if (r === 'config') {
      return json({ db: store.mode(), uploads: hasBlob() ? 'blob' : isLocal() ? 'local' : 'none', maxFileMb: MAX_FILE_MB });
    }
    if (r === 'state' && request.method === 'GET') return await getState(url);
    if (r === 'action' && request.method === 'POST') return await postAction(request);
    if (r === 'blob' && request.method === 'POST') return await postBlob(request);
    if (r === 'qr') return await getQr(url, request);
    return json({ error: 'Not found' }, 404);
  } catch (e) {
    if (e instanceof store.ConfigError) return json({ error: e.message }, 503);
    console.error(e);
    return json({ error: 'Server error' }, 500);
  }
}

export default { fetch: handle };
