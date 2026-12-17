'use strict';
// The shared media-info cache on the login server (cloud/login-server/src/media.js), from this PC's side.
// Before lib/tmdb.js or lib/mal.js looks a title up by its ID, it asks here: another PC may have looked it up
// already, so this PC makes no API request at all. After its own lookup, it sends the result back for the next PC.
// A PC without a key of its own asks the login server to look it up with the server's key ("fill").
//
// Only online IDs go out: a TMDB movie, show or season, a MyAnimeList anime. The search that finds the ID
// (from a file's parsed title) stays on this PC, so no file name, path, hash or home video ever leaves it.
// Off until server.js connects it to the login server (use({ call })), and whenever no login server is set.
// Anything going wrong here just means a normal lookup: it never blocks or breaks one.

let ctx = { call: null, on: () => false };
const use = x => { ctx = { ...ctx, ...x }; };
const on = () => !!ctx.call && ctx.on() && process.env.SVV_MEDIADB !== 'off';

const WAIT_MS = 25;            // ask for lookups made within this long in one request
const MAX_ITEMS = 20;          // per request (the server's limit)
const TIMEOUT_MS = 4000;       // a slow login server must not hold a lookup up
const MISS_MS = 10 * 60e3;     // a title not on the server isn't asked for again this soon
const DOWN_MS = 5 * 60e3;      // after the server fails, leave it alone this long

const key = (source, kind, id) => `${source}:${kind}:${id}`;
const misses = new Map();      // key -> until
let downUntil = 0, queue = [], timer = null;
const stats = { asked: 0, hits: 0, filled: 0, sent: 0, errors: 0 }; // for tests and the logs

const withTimeout = p => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timed out')), TIMEOUT_MS).unref?.())]);
function failed(e) { stats.errors++; downUntil = Date.now() + DOWN_MS; if (process.env.SVV_MEDIADB_DEBUG) console.warn('[mediadb]', e?.message || e); }

async function flush() {
  timer = null;
  const batch = queue.splice(0, MAX_ITEMS);
  if (queue.length) timer = setTimeout(flush, 0);
  const fill = [...new Set(batch.filter(x => x.fill).map(x => x.source))];
  let got = {};
  try { got = (await withTimeout(ctx.call('/media/get', { items: batch.map(({ source, kind, id }) => ({ source, kind, id })), fill })))?.items || {}; }
  catch (e) { failed(e); }
  for (const x of batch) {
    const hit = got[key(x.source, x.kind, x.id)];
    if (hit?.info) { stats.hits++; if (x.fill) stats.filled++; } else misses.set(key(x.source, x.kind, x.id), Date.now() + MISS_MS);
    x.resolve(hit?.info ? hit : null);
  }
}
// { info, fetched, stale } or null. fill: this PC has no key for that source.
function get(source, kind, id, { fill = false } = {}) {
  if (!on() || Date.now() < downUntil) return Promise.resolve(null);
  const k = key(source, kind, id);
  if ((misses.get(k) || 0) > Date.now() && !fill) return Promise.resolve(null);
  stats.asked++;
  return new Promise(resolve => {
    queue.push({ source, kind, id: String(id), fill, resolve });
    if (queue.length >= MAX_ITEMS) { clearTimeout(timer); flush(); } else timer ||= setTimeout(flush, WAIT_MS);
  });
}
// this PC's own lookup, for the next PC (in the background; the server checks it and keeps only what it allows)
function put(source, kind, id, info) {
  if (!on() || Date.now() < downUntil || !info) return;
  misses.delete(key(source, kind, id));
  stats.sent++;
  withTimeout(ctx.call('/media/put', { items: [{ source, kind, id: String(id), info }] })).catch(failed);
}

// The usual pattern for a lookup by ID: the shared copy if it is fresh; otherwise this PC's own lookup (sent back),
// or the shared copy after all if that fails or this PC has no key.
async function cached(source, kind, id, { hasKey, lookup, shareable = x => x }) {
  const hit = await get(source, kind, id, { fill: !hasKey }).catch(() => null);
  if (hit && (!hit.stale || !hasKey)) return hit.info;
  let info;
  try { info = await lookup(); } catch (e) { if (hit) return hit.info; throw e; }
  const share = info && shareable(info);
  if (share) put(source, kind, id, share);
  return info;
}

// A title search through the login server, for a PC without a key of its own (the owner's decision, 2026-12-17).
// Only the parsed title, year and kind go: never a file name, path, folder or hash. The server keeps nothing of it.
// Never for adult videos (the callers don't ask). Results, or null when the server can't help (then the old way).
async function search(source, kind, query, { year, type } = {}) {
  if (!on() || Date.now() < downUntil) return null;
  stats.searches = (stats.searches || 0) + 1;
  try {
    const r = await withTimeout(ctx.call('/media/search', { source, kind, query: String(query), ...(Number.isInteger(+year) && +year ? { year: +year } : {}), ...(type ? { type } : {}) }));
    return Array.isArray(r?.results) ? r.results : null;
  } catch (e) { if (!e?.status || e.status >= 500) failed(e); return null; } // a 429 (used up) isn't the server being down
}

const reset = () => { misses.clear(); downUntil = 0; for (const k of Object.keys(stats)) stats[k] = 0; }; // tests
module.exports = { use, on, get, put, cached, search, stats, reset };
