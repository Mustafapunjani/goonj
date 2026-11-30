/*
 * Party storage.
 *
 * On Vercel every request can land on a different server, so the party lives
 * in Upstash Redis (one hash per party: `ver` + `data`). Changes use a tiny
 * Lua compare-and-set so two devices acting at once never overwrite each other.
 *
 * Locally (npm run dev) everything is kept in memory instead.
 */
import { Redis } from '@upstash/redis';

const TTL_SECONDS = 60 * 60 * 24; // a party disappears 24 h after the last change
const READ_CACHE_MS = 350;        // many devices polling the same server share one read

const CREATE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'ver', '1', 'data', ARGV[1])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return 1`;

const CAS_LUA = `
if redis.call('HGET', KEYS[1], 'ver') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'ver', tostring(tonumber(ARGV[1]) + 1), 'data', ARGV[2])
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1`;

export class ConfigError extends Error {}

const key = (code) => `goonj:room:${code}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- backends */

function redisBackend() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const redis = new Redis({ url, token, automaticDeserialization: false });
  return {
    async load(code) {
      const [ver, data] = await redis.hmget(key(code), 'ver', 'data').then((r) => (Array.isArray(r) ? r : [r?.ver, r?.data]));
      if (!ver || !data) return null;
      return { ver: Number(ver), state: JSON.parse(data) };
    },
    async create(code, state) {
      return Number(await redis.eval(CREATE_LUA, [key(code)], [JSON.stringify(state), String(TTL_SECONDS)])) === 1;
    },
    async cas(code, ver, state) {
      return Number(await redis.eval(CAS_LUA, [key(code)], [String(ver), JSON.stringify(state), String(TTL_SECONDS)])) === 1;
    },
  };
}

function memoryBackend() {
  const rooms = globalThis.__goonjRooms || (globalThis.__goonjRooms = new Map());
  return {
    async load(code) {
      const r = rooms.get(code);
      return r ? { ver: r.ver, state: JSON.parse(r.data) } : null;
    },
    async create(code, state) {
      if (rooms.has(code)) return false;
      rooms.set(code, { ver: 1, data: JSON.stringify(state) });
      return true;
    },
    async cas(code, ver, state) {
      const r = rooms.get(code);
      if (!r || r.ver !== ver) return false;
      rooms.set(code, { ver: ver + 1, data: JSON.stringify(state) });
      return true;
    },
  };
}

let backend;
function db() {
  if (backend) return backend;
  backend = redisBackend();
  if (!backend && process.env.GOONJ_LOCAL) backend = memoryBackend();
  if (!backend) {
    throw new ConfigError(
      'Database not connected. In Vercel open your project → Storage → Create → Upstash (Redis), connect it to this project, then redeploy.'
    );
  }
  return backend;
}

export const mode = () => (redisBackend() ? 'redis' : process.env.GOONJ_LOCAL ? 'memory' : 'none');

/* ---------------------------------------------------------------- api */

const cache = new Map(); // code -> { at, value }

export async function load(code, { fresh = false } = {}) {
  const c = cache.get(code);
  if (!fresh && c && Date.now() - c.at < READ_CACHE_MS) return c.value;
  const value = await db().load(code);
  cache.set(code, { at: Date.now(), value });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

export async function create(code, state) {
  const ok = await db().create(code, state);
  if (ok) cache.set(code, { at: Date.now(), value: { ver: 1, state } });
  return ok;
}

/**
 * Read-modify-write with retries. `mutate(state)` changes the state in place and
 * may return { error } to refuse, or { noop: true } to skip writing.
 */
export async function update(code, mutate) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await load(code, { fresh: true });
    if (!cur) return { gone: true };
    const next = structuredClone(cur.state);
    const result = (await mutate(next)) || {};
    if (result.error) return { ...cur, error: result.error };
    if (result.noop) return { ...cur, result };
    if (await db().cas(code, cur.ver, next)) {
      const value = { ver: cur.ver + 1, state: next };
      cache.set(code, { at: Date.now(), value });
      return { ...value, result };
    }
    await sleep(15 + Math.random() * 60 * (attempt + 1));
  }
  return { error: 'The party is busy, please try again' };
}
