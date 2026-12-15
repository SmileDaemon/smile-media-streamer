'use strict';
// Movie, show, anime and comic info through a linked PC (the user's request: "if one user has an API key, share the
// information", only between linked PCs). Public installers come without built-in keys, so a PC with no key of its
// own can ask a linked PC that has one. Created by lib/peers.js.
//
// The keys never leave the PC that has them: it makes the lookup itself and sends back only the answer.
//  - A (has the key): POST /peer/lookup { service, path, params }, only from a linked PC (the peer key) that's allowed
//    lookups (rules(c).lookups, on by default, switchable per PC). Only the requests this app makes are accepted,
//    rebuilt from a fixed list (see allowed below): no other path, parameter or address reaches the provider, Adult
//    results are always turned off, and A never asks a third PC on B's behalf (realKey: its own or built-in key only).
//    Limited to 30 lookups a minute and 1500 a day per linked PC; answers are cached 6 hours, and a cached one is
//    free. GET /peer/lookups says which sources A can serve.
//  - B (no key): lib/builtin-keys.js reads the setting as LINKED while some linked PC offers that source, and
//    tmdb.js / mal.js / bookinfo.js send the lookup here. B asks one PC after another, checks and caps the answer
//    (3 MB, a JSON object) and caches it too. If none answers, the error says so (MyAnimeList falls back to the free
//    mirror). Adult anime searches never go to a linked PC. Only the title or id being looked up is sent.
//  - Older linked PCs without this: GET /peer/lookups is 404, so they simply aren't asked.
//  - Spread across the PCs (the user's cluster plan: keys of different people are rotated to spread the requests and keep
//    costs down): each key holder counts its own lookups per provider and day (lib/builtin-keys.js) and reports in
//    GET /peer/lookups how many it has left (`left`). B asks the holder with the most left first and moves on to the next
//    when one fails, is switched off or is at its limit (429: rested for 10 minutes). A PC with a key of its own does the
//    same once its own use passes a share of the provider's free daily budget (spread() below), and uses its own key
//    when no linked PC has more left or none answers. Answering a linked PC never spreads further (opts.spread false).
const keysLib = require('./builtin-keys');
const tmdbLib = require('./tmdb');
const malLib = require('./mal');
const bookinfo = require('./bookinfo');

const MB = 1024 * 1024, TTL = 6 * 3600e3, PER_MIN = 30, PER_DAY = 1500, B_PER_MIN = 60;
const NAMES = { tmdb: 'TMDB', mal: 'MyAnimeList', comicvine: 'Comic Vine' };
const KEY_OF = { tmdb: 'tmdbKey', mal: 'malClientId', comicvine: 'comicVineKey' };
const str = (x, max) => typeof x === 'string' && x.length >= 1 && x.length <= max && !/[\u0000-\u001f]/.test(x);

// The only lookups a linked PC may have made: → { params } rebuilt from scratch, or null.
function allowed(service, path, params) {
  if (typeof path !== 'string' || path.length > 80 || !params || typeof params !== 'object' || Array.isArray(params)) return null;
  const p = { ...params }, take = (...ks) => Object.keys(p).every(k => ks.includes(k));
  let m;
  if (service === 'tmdb') {
    if ((m = /^\/search\/(movie|tv)$/.exec(path))) {
      const yk = m[1] === 'movie' ? 'year' : 'first_air_date_year';
      if (!take('query', 'include_adult', yk) || !str(p.query, 200) || (p.include_adult != null && p.include_adult !== 'false')) return null;
      if (p[yk] != null && !/^\d{4}$/.test(String(p[yk]))) return null;
      return { query: p.query, include_adult: 'false', ...(p[yk] != null ? { [yk]: String(p[yk]) } : {}) };
    }
    if ((m = /^\/(movie|tv)\/\d{1,10}$/.exec(path))) {
      const ap = m[1] === 'movie' ? 'credits,release_dates' : 'credits,content_ratings';
      if (!take('append_to_response') || (p.append_to_response != null && p.append_to_response !== ap)) return null;
      return p.append_to_response ? { append_to_response: ap } : {};
    }
    if (/^\/tv\/\d{1,10}\/season\/\d{1,3}$/.test(path) || /^\/(movie|tv)\/\d{1,10}\/videos$/.test(path)) return take() ? {} : null;
    return null;
  }
  if (service === 'mal') {
    if (path === '/anime') {
      if (!take('q', 'limit', 'fields', 'nsfw') || !str(p.q, 64) || String(p.limit) !== '10' || p.fields !== malLib.FIELDS || (p.nsfw != null && p.nsfw !== 'false')) return null;
      return { q: p.q, limit: '10', fields: malLib.FIELDS, nsfw: 'false' };
    }
    if (/^\/anime\/\d{1,10}$/.test(path)) return take('fields') && p.fields === malLib.FIELDS ? { fields: malLib.FIELDS } : null;
    return null;
  }
  if (service === 'comicvine') return path === '/search' && take('query') && str(p.query, 120) ? { query: p.query } : null;
  return null;
}
const cacheKey = (service, path, params) => `${service} ${path} ${JSON.stringify(Object.keys(params).sort().map(k => [k, String(params[k])]))}`;
// Capped by count and by size (SEC-20261212-7): a hostile linked PC answering every lookup with 3 MB can't fill memory.
function makeCache(max, maxBytes = 64 * MB) {
  const m = new Map();
  let bytes = 0;
  const drop = k => { const e = m.get(k); if (e) { bytes -= e.size; m.delete(k); } };
  return {
    get(k) { const e = m.get(k); if (!e || Date.now() - e.at > TTL) { drop(k); return null; } return e.data; },
    set(k, data, size) {
      drop(k);
      size = Number.isFinite(size) && size > 0 ? size : JSON.stringify(data).length;
      if (size > maxBytes) return;
      m.set(k, { at: Date.now(), data, size }); bytes += size;
      while (m.size > max || bytes > maxBytes) drop(m.keys().next().value);
    },
    clear: () => { m.clear(); bytes = 0; },
    stats: () => ({ entries: m.size, bytes }),
  };
}

function createPeerLookups(ctx, { rules, peerFetch }) {
  const { send, readJson, config } = ctx;
  const log = (...a) => console.log('[peers]', ...a);

  // ---------------- A: answering a linked PC ----------------
  const answers = makeCache(3000), use = new Map(); // clientId -> { min: [times], day, dayStart }
  const offers = () => Object.fromEntries(Object.entries(KEY_OF).map(([s, k]) => [s, !!keysLib.realKey(config, k)]));
  function overLimit(id) {
    const u = use.get(id) || { min: [], day: 0, dayStart: Date.now() }, now = Date.now();
    if (now - u.dayStart > 864e5) { u.day = 0; u.dayStart = now; }
    u.min = u.min.filter(t => now - t < 60e3);
    use.set(id, u);
    if (u.min.length >= PER_MIN || u.day >= PER_DAY) return true;
    u.min.push(now); u.day++; return false;
  }
  async function lookUp(service, path, params) {
    const key = keysLib.realKey(config, KEY_OF[service]);
    if (!key) throw Object.assign(new Error('no key'), { status: 404 });
    const once = { spread: false }; // answering a linked PC: this PC's own key, never a third PC
    if (service === 'tmdb') return tmdbLib.call(key, path, params, once);
    if (service === 'mal') return malLib.official(key, path, params, once);
    return bookinfo.comicVine(key, params.query, once);
  }
  async function handlePeer(req, res, { p, method, c }) {
    if (p === '/peer/lookups' && method === 'GET') { // which sources, and how many lookups this PC has left today for each
      if (!rules(c).lookups) { send(res, 200, {}); return true; }
      const o = offers();
      send(res, 200, { ...o, left: Object.fromEntries(Object.keys(o).filter(s => o[s]).map(s => [s, keysLib.ownLeft(s)])) }); return true;
    }
    if (p !== '/peer/lookup') return false;
    if (method !== 'POST') { send(res, 405, { error: 'Not allowed.' }); return true; }
    if (!rules(c).lookups) { send(res, 403, { error: 'Lookups are turned off for this PC.' }); return true; }
    let b; try { b = await readJson(req); } catch { send(res, 400, { error: 'Bad request.' }); return true; }
    const service = Object.hasOwn(KEY_OF, b?.service) ? b.service : null, params = service && allowed(service, b.path, b.params);
    if (!params) { send(res, 400, { error: 'That lookup isn’t one this app makes.' }); return true; }
    if (!keysLib.realKey(config, KEY_OF[service])) { send(res, 404, { error: 'This PC has no key for that.' }); return true; }
    const k = cacheKey(service, b.path, params), hit = answers.get(k);
    if (hit) { send(res, 200, { data: hit }); return true; }
    if (overLimit(c.id)) { send(res, 429, { error: 'Too many lookups from your PC right now.' }); return true; }
    try {
      const data = await lookUp(service, b.path, params);
      const text = data && typeof data === 'object' ? JSON.stringify(data) : '';
      if (!text || text.length > 3 * MB || text.includes(keysLib.realKey(config, KEY_OF[service]))) throw new Error('unusable answer'); // never the key, even if a provider echoed it
      answers.set(k, data, text.length);
      send(res, 200, { data });
    } catch (e) {
      // Never e.message as it is: the provider's error is reduced to a status, so nothing about the key can leak.
      const st = /\b(4\d\d|5\d\d)\b/.exec(String(e.message))?.[1];
      send(res, st === '404' ? 404 : 502, { error: st === '404' ? 'Not found.' : `${NAMES[service]} couldn’t answer.` });
    }
    return true;
  }

  // ---------------- B: asking a linked PC ----------------
  const caps = new Map(); // peerId -> { at, tmdb, mal, comicvine, left: { service: n }, rest: { service: until } }
  const mine = makeCache(3000);
  let sent = [];
  let refreshing = null;
  const refresh = () => (refreshing ||= refreshNow().finally(() => { refreshing = null; }));
  async function refreshNow() {
    for (const peer of config.peers || []) {
      const c = caps.get(peer.id);
      if (c && Date.now() - c.at < 10 * 60e3) continue;
      let got = {};
      try {
        const r = await peerFetch(peer, '/peer/lookups', { signal: AbortSignal.timeout(8000) });
        if (r.ok) {
          const j = await r.json(); got.left = {};
          for (const s of Object.keys(KEY_OF)) { got[s] = j?.[s] === true; const n = j?.left?.[s]; if (got[s] && Number.isSafeInteger(n) && n >= 0) got.left[s] = n; }
        }
        else r.body?.cancel().catch(() => {});
      } catch { got = {}; } // off, or an older version: not asked
      caps.set(peer.id, { at: Date.now(), ...got });
    }
    for (const id of caps.keys()) if (!(config.peers || []).some(x => x.id === id)) caps.delete(id);
  }
  // The PCs that can look this up, the one with the most left today first (an older PC that doesn't say counts as 0).
  // One that answered 429 (at its limit for this PC) rests for 10 minutes.
  const leftOf = (id, service) => caps.get(id)?.left?.[service] ?? 0;
  const peersFor = service => (config.peers || []).filter(x => caps.get(x.id)?.[service] && !(caps.get(x.id).rest?.[service] > Date.now()))
    .sort((a, b) => leftOf(b.id, service) - leftOf(a.id, service));
  // Ask the PCs in `list` one after another → { data } or { notFound, switchedOff }
  async function tryPeers(service, path, clean, list) {
    let notFound = false, switchedOff = false;
    for (const peer of list) {
      try {
        const r = await peerFetch(peer, '/peer/lookup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ service, path, params: clean }), signal: AbortSignal.timeout(25000) });
        if (+r.headers.get('content-length') > 3 * MB) { r.body?.cancel().catch(() => {}); continue; }
        const parts = []; let n = 0;
        for await (const d of r.body || []) { n += d.length; if (n > 3 * MB) throw new Error('too big'); parts.push(d); }
        if (r.status === 404) { notFound = true; continue; }
        if (r.status === 403) { caps.set(peer.id, { at: Date.now() }); switchedOff = true; continue; } // switched off there: not offered any more (until the next refresh)
        if (r.status === 429) { const c = caps.get(peer.id); if (c) (c.rest ||= {})[service] = Date.now() + 10 * 60e3; continue; }
        if (!r.ok) continue;
        const j = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!j || typeof j.data !== 'object' || j.data === null || Array.isArray(j.data)) continue;
        const c = caps.get(peer.id); if (c?.left?.[service] > 0) c.left[service]--; // a rough count until the next refresh
        return { data: j.data, size: n };
      } catch { /* that PC is off or sent something unusable: try the next */ }
    }
    return { notFound, switchedOff };
  }
  async function ask(service, path, params) {
    const clean = allowed(service, path, Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])));
    if (!clean) throw new Error(`This ${NAMES[service]} lookup can’t go to a linked PC.`);
    const k = cacheKey(service, path, clean), hit = mine.get(k);
    if (hit) return hit;
    sent = sent.filter(t => Date.now() - t < 60e3);
    if (sent.length >= B_PER_MIN) throw new Error(`Too many lookups at once. The linked PC with the ${NAMES[service]} API key is asked again shortly.`);
    sent.push(Date.now());
    const got = await tryPeers(service, path, clean, peersFor(service));
    if (got.data) { mine.set(k, got.data, got.size); return got.data; }
    const { notFound, switchedOff } = got;
    if (notFound) throw new Error(`${NAMES[service]} error 404`);
    if (switchedOff && !peersFor(service).length) throw new Error(`The linked PC no longer offers ${NAMES[service]} lookups. Add your own key in Settings to keep using ${NAMES[service]}.`);
    throw new Error(`The linked PC with the ${NAMES[service]} API key isn’t answering right now.`);
  }
  // A PC with a key of its own, past its share for today: a linked PC with more left looks it up instead.
  // → the answer, or undefined (then this PC's own key is used). Only this PC's real key is spread, never one being tested.
  async function spread(service, path, params, key, ownLeft) {
    if (!KEY_OF[service] || key !== keysLib.realKey(config, KEY_OF[service])) return undefined;
    const clean = allowed(service, path, Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v != null && v !== '').map(([k, v]) => [k, String(v)])));
    if (!clean) return undefined; // not a lookup a linked PC may make
    const k = cacheKey(service, path, clean), hit = mine.get(k);
    if (hit) return hit;
    const list = peersFor(service).filter(x => leftOf(x.id, service) > ownLeft);
    if (!list.length) return undefined;
    sent = sent.filter(t => Date.now() - t < 60e3);
    if (sent.length >= B_PER_MIN) return undefined;
    sent.push(Date.now());
    const got = await tryPeers(service, path, clean, list);
    if (!got.data) return undefined;
    mine.set(k, got.data, got.size);
    return got.data;
  }
  // For Settings (admins): the linked PCs that offer a source and what they have left. Names and numbers only.
  const summary = service => (config.peers || []).filter(x => caps.get(x.id)?.[service])
    .map(x => ({ name: String(x.name || 'Linked PC').slice(0, 60), left: caps.get(x.id)?.left?.[service] ?? null, resting: caps.get(x.id).rest?.[service] > Date.now() }));
  keysLib.useLinkedKeys({ offers: service => { if ((config.peers || []).some(x => !caps.has(x.id))) refresh().catch(() => {}); return peersFor(service).length > 0; }, call: ask, spread, summary });
  setTimeout(() => refresh().catch(() => {}), 5000).unref?.();
  setInterval(() => refresh().catch(() => {}), 10 * 60e3).unref?.();

  // Which sources this PC is using a linked PC's key for right now (for Settings): names only.
  const usingLinked = () => Object.keys(KEY_OF).filter(s => keysLib.realKey(config, KEY_OF[s]) === '' && peersFor(s).length).map(s => NAMES[s]);
  return { handlePeer, refresh, usingLinked, forget: id => { caps.delete(id); }, clear: () => { caps.clear(); mine.clear(); answers.clear(); use.clear(); }, allowed };
}

module.exports = { createPeerLookups, allowed, makeCache };
