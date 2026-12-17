// The shared media-info cache: movie and show information that Smile Media Streamer PCs looked up once, kept so the
// next PC that needs the same title gets it from here instead of asking TMDB or MyAnimeList again. The public build
// ships without API keys, so this is also how PCs without a key of their own get posters and show info.
//
// What is kept: only information about a title, keyed by its ID at the online source (a TMDB movie, show or season,
// a MyAnimeList anime). Never file names, paths, hashes or home videos, and nothing about who has what: no PC or
// account is stored with an entry. (A PC asking for an ID is seen while it asks, as with any web request, and not kept.)
// The owner decided (2026-12-17, "No owner record") that this stays an anonymous lookup service: an ID goes in, info
// comes out, and nothing is kept about who asked. So:
//   - entries have no "added by", PC or account: only the info, the source, and when it was fetched and asked for;
//   - nothing here logs a title ID together with a PC or IP address (the logs below name the source and counts only),
//     and IDs travel only in POST bodies, never in URLs, so request logs can't show them;
//   - the rate limits (`limits` table) count per PC or per source, with no title ID in their keys.
// Never add a table or column that says which PC or account has, or asked for, a title.
//
// Sources and their terms (checked 2026-12-17):
//   TMDB         allowed with attribution (the app shows it); nothing may be cached longer than 6 months, so every
//                entry is refreshed well before that, and anything older than MAX_AGE is deleted.
//   MyAnimeList  official API data only (not Jikan, which scrapes MAL), never user-generated content; cast comes from
//                AniList on each PC and is not kept here. Entries MAL removes are removed here when a refresh gets a 404.
//   Comic Vine, OpenSubtitles, Trakt, PornDB: not kept here (search-only, not title info, per-user, or adult).
//
// Routes (POST, a registered PC's key, like the sign-in routes):
//   /media/get  { items: [{ source, kind, id }], fill }  -> { items: { "<source>:<kind>:<id>": { info, fetched, stale } } }
//               fill: the PC has no key for that source, so this server looks missing ones up with its own key (if set).
//   /media/put  { items: [{ source, kind, id, info }] }  -> { queued }
//               a PC looked an ID up itself: the ID is queued for this server's own lookup (cron). Nothing the PC
//               sent is kept or handed out: anyone can register a PC, so what one PC sends can't be trusted for the
//               next one (a made-up age rating would reach kids' profiles everywhere, SEC-20261217-03). /media/get
//               hands out only what this server looked up itself (verified = 1).
//   /media/search { source, kind, query, year, type } -> { results }
//               a title search for a PC without a key, with this server's key. Nothing of it is stored or logged.
// The cron (scheduled in index.js) refreshes the entries that are due, a few at a time, with this server's keys.

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const MAX_AGE = 175 * DAY;              // TMDB: never cache longer than 6 months
const UNUSED = 180 * DAY;               // nobody asked for it in this long: dropped
const MAX_ITEMS = 20;                   // per request
const MAX_QUEUE = 2000;                 // IDs waiting for this server's own lookup: more puts are ignored until the cron catches up
const MAL_FIELDS = 'alternative_titles,start_date,synopsis,mean,genres,media_type,num_episodes,average_episode_duration,main_picture,rating';

export const MEDIA_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS media_info (
    source TEXT NOT NULL,                     -- 'tmdb' | 'mal'
    kind TEXT NOT NULL,                       -- tmdb: 'movie' | 'tv' | 'season'; mal: 'anime'
    id TEXT NOT NULL,                         -- the source's ID; a season is '<tv id>:<season number>'
    info TEXT NOT NULL,                       -- JSON, the shape lib/tmdb.js and lib/mal.js give the app
    fetched INTEGER NOT NULL,                 -- when it was looked up at the source
    due INTEGER NOT NULL,                     -- when it should be looked up again
    airing INTEGER,                           -- 1 still airing, 0 finished, NULL not known (from a PC)
    verified INTEGER NOT NULL DEFAULT 0,      -- 1 = this server looked it up itself; 0 = queued by a PC, not looked up here yet: never handed out
    last_hit INTEGER NOT NULL,                -- last asked for (updated at most daily)
    PRIMARY KEY (source, kind, id)
  )`,
  `CREATE INDEX IF NOT EXISTS media_info_due ON media_info (due)`,
];

// ---------- checking IDs and info ----------
const KINDS = { tmdb: { movie: /^\d{1,9}$/, tv: /^\d{1,9}$/, season: /^\d{1,9}:\d{1,3}$/ }, mal: { anime: /^\d{1,9}$/ } };
export const keyOf = (source, kind, id) => `${source}:${kind}:${id}`;
function checkItem(x) {
  const source = String(x?.source || ''), kind = String(x?.kind || ''), id = String(x?.id ?? '');
  const re = KINDS[source]?.[kind];
  return re && re.test(id) ? { source, kind, id } : null;
}
const str = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n) : '');
const int = v => (Number.isInteger(v) && v >= 0 && v < 1e9 ? v : null);
const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10 ? Math.round(v * 10) / 10 : null);
const list = (v, n, f) => (Array.isArray(v) ? v.slice(0, n).map(f).filter(x => x !== null && x !== '') : []);
const POSTER = /^\/[A-Za-z0-9_-]{5,64}\.(jpg|jpeg|png)$/;
const MAL_IMG = /^https:\/\/cdn\.myanimelist\.net\/[A-Za-z0-9_./-]{5,200}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// MAL text, unchanged: a string of up to n characters (or nothing); a list of them, up to max items
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const asIs = (v, n) => v == null || (typeof v === 'string' && v.length <= n && !CONTROL.test(v));
const listAsIs = (v, max, n) => v == null || (Array.isArray(v) && v.length <= max && v.every(x => asIs(x, n) && x != null));

// The info, keeping only the fields the app uses, each checked; null when it doesn't fit the ID it is stored under.
export function cleanInfo(item, info) {
  if (!info || typeof info !== 'object') return null;
  const { source, kind, id } = item;
  if (source === 'tmdb' && kind === 'season') {
    if (!Array.isArray(info.episodes)) return null;
    return { episodes: list(info.episodes, 500, e => (int(e?.episode) === null ? null : { episode: e.episode, name: str(e.name, 300), airDate: DATE.test(e?.airDate) ? e.airDate : null })) };
  }
  if (source === 'tmdb') {
    if (String(info.tmdbId) !== id || info.type !== kind) return null;
    const out = {
      type: kind, tmdbId: +id, title: str(info.title, 300), year: int(info.year), overview: str(info.overview, 5000), rating: num(info.rating),
      genres: list(info.genres, 20, g => str(g, 60) || null), posterPath: POSTER.test(info.posterPath || '') ? info.posterPath : null,
      cast: list(info.cast, 10, c => (str(c?.name, 120) ? { name: str(c.name, 120), character: str(c.character, 200) } : null)),
      runtime: int(info.runtime), seasons: int(info.seasons),
    };
    if (typeof info.certification === 'string') out.certification = str(info.certification, 20);
    return out;
  }
  if (source === 'mal') {
    if (String(info.malId) !== id || info.source !== 'mal' || info.certification === 'rx') return null; // adult (Hentai) entries stay off this server
    // MAL's license (3(a)(xii)) forbids altering its content: text is kept exactly as sent, and an entry whose text is
    // too long or not plain text is refused (not cached here) instead of being cut
    if (![info.title, info.originalTitle].every(t => asIs(t, 1000)) || !asIs(info.overview, 20000) || !asIs(info.certification, 40)
      || !listAsIs(info.altTitles, 60, 1000) || !listAsIs(info.genres, 40, 100)) return null;
    return {
      source: 'mal', malId: +id, type: info.type === 'movie' ? 'movie' : 'tv', title: info.title || '', originalTitle: info.originalTitle || '',
      altTitles: info.altTitles || [], year: int(info.year), overview: info.overview || '', rating: num(info.rating),
      genres: info.genres || [], posterUrl: MAL_IMG.test(info.posterUrl || '') ? info.posterUrl : null,
      runtime: int(info.runtime), episodes: int(info.episodes), seasons: null, cast: [], certification: info.certification || '',
    };
  }
  return null;
}

// When to look it up again: often while a show airs, rarely for an old film; always well inside TMDB's 6 months.
export function dueAfter(item, info, airing, t) {
  const year = info?.year || 0, thisYear = new Date(t).getUTCFullYear();
  let wait;
  if (item.kind === 'movie') wait = year >= thisYear - 1 ? 14 * DAY : 90 * DAY;
  else if (airing === 0) wait = 60 * DAY;
  else wait = airing === 1 ? 3 * DAY : 7 * DAY; // a show or season not known to have ended
  return t + Math.min(wait, MAX_AGE - 25 * DAY);
}

// ---------- looking things up with this server's own keys ----------
// Secrets: TMDB_TOKEN (a TMDB "API Read Access Token", v4, sent as a Bearer header so no key is ever in a URL);
// TMDB_KEY (a v3 key, only a fallback when there's no token: it has to go in the URL); MAL_CLIENT_ID (a header).
function tmdbAuth(env) {
  if (env.TMDB_TOKEN) return { headers: { authorization: `Bearer ${env.TMDB_TOKEN}` }, apiKey: null };
  const key = env.TMDB_KEY || '';
  return /^[a-f0-9]{32}$/i.test(key) ? { headers: {}, apiKey: key } : { headers: { authorization: `Bearer ${key}` }, apiKey: null };
}
const tmdbBase = env => env.TMDB_BASE || 'https://api.themoviedb.org/3';
const malBase = env => env.MAL_BASE || 'https://api.myanimelist.net/v2';
export const canFetch = (env, source) => (source === 'tmdb' ? !!(env.TMDB_TOKEN || env.TMDB_KEY) : source === 'mal' ? !!env.MAL_CLIENT_ID : false);
async function getJson(url, headers) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'SmileMediaStreamer-login', ...headers }, signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return { gone: true };
  if (!r.ok) throw new Error(`source answered ${r.status}`);
  return { json: await r.json() };
}
// as lib/tmdb.js normalize() and certification(): keep these two in step with it
function tmdbCertification(d) {
  if (d.release_dates) {
    const us = (d.release_dates.results || []).find(r => r.iso_3166_1 === 'US');
    const dates = (us && us.release_dates) || [];
    const pick = dates.find(x => x.type === 3 && x.certification) || dates.find(x => x.certification);
    return pick ? pick.certification : '';
  }
  if (d.content_ratings) {
    const us = (d.content_ratings.results || []).find(r => r.iso_3166_1 === 'US');
    return (us && us.rating) || '';
  }
  return undefined;
}
function tmdbNormalize(type, d) {
  const date = d.release_date || d.first_air_date || '';
  return {
    type, tmdbId: d.id, title: d.title || d.name || '', year: date ? +date.slice(0, 4) : null,
    overview: d.overview || '', rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : null,
    genres: (d.genres || []).map(g => g.name), posterPath: d.poster_path || null,
    cast: ((d.credits && d.credits.cast) || []).slice(0, 10).map(c => ({ name: c.name, character: c.character || '' })),
    runtime: d.runtime || (d.episode_run_time && d.episode_run_time[0]) || null,
    seasons: d.number_of_seasons || null,
    certification: tmdbCertification(d),
  };
}
// as lib/mal.js fromOfficial(); cast stays empty (the PC adds it from AniList)
function malFromOfficial(n) {
  const alt = n.alternative_titles || {}, round1 = x => (x ? Math.round(x * 10) / 10 : null);
  return {
    source: 'mal', malId: n.id, type: /movie/i.test(n.media_type || '') ? 'movie' : 'tv',
    title: alt.en || n.title || '', originalTitle: alt.en && alt.en !== n.title ? n.title : '',
    altTitles: [n.title, alt.en, alt.ja, ...(alt.synonyms || [])].filter(Boolean),
    year: n.start_date ? +n.start_date.slice(0, 4) : null, overview: n.synopsis || '', rating: round1(n.mean),
    genres: (n.genres || []).map(g => g.name), posterUrl: (n.main_picture && (n.main_picture.large || n.main_picture.medium)) || null,
    runtime: n.average_episode_duration ? Math.round(n.average_episode_duration / 60) : null,
    episodes: n.num_episodes || null, seasons: null, cast: [], certification: n.rating || '',
  };
}
// One lookup at the source: { info, airing } | { gone: true }. Throws when the source can't be reached.
export async function fetchSource(env, item) {
  const { source, kind, id } = item;
  if (source === 'tmdb') {
    const { headers, apiKey } = tmdbAuth(env);
    const url = (path, params = {}) => { const u = new URL(tmdbBase(env) + path); for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v); if (apiKey) u.searchParams.set('api_key', apiKey); return u; };
    if (kind === 'season') {
      const [tv, n] = id.split(':');
      const r = await getJson(url(`/tv/${tv}/season/${n}`), headers);
      if (r.gone) return r;
      const eps = (r.json.episodes || []).map(e => ({ episode: e.episode_number, name: e.name || '', airDate: e.air_date || null }));
      const last = eps.map(e => e.airDate).filter(Boolean).sort().pop();
      return { info: { episodes: eps }, airing: last && Date.parse(last) > Date.now() - 30 * DAY ? 1 : 0 };
    }
    const r = await getJson(url(`/${kind}/${id}`, { append_to_response: kind === 'movie' ? 'credits,release_dates' : 'credits,content_ratings' }), headers);
    if (r.gone) return r;
    return { info: tmdbNormalize(kind, r.json), airing: kind === 'tv' ? (r.json.in_production ? 1 : 0) : 0 };
  }
  if (source === 'mal') {
    const u = new URL(`${malBase(env)}/anime/${id}`); u.searchParams.set('fields', MAL_FIELDS + ',status');
    const r = await getJson(u, { 'X-MAL-CLIENT-ID': env.MAL_CLIENT_ID });
    if (r.gone) return r;
    return { info: malFromOfficial(r.json), airing: r.json.status === 'currently_airing' || r.json.status === 'not_yet_aired' ? 1 : 0 };
  }
  throw new Error('unknown source');
}

// A title search for a PC without a key of its own (the owner's decision, 2026-12-17: "yes"). The search text can come
// from a home video's file name, so NOTHING of it is kept: not the text, not the results, not which PC asked; it is not
// logged, and it travels in the POST body only. Up to 8 candidates, in the shape lib/tmdb.js and lib/mal.js search() give.
// Never adult: TMDB's include_adult stays false, MAL's nsfw stays false and Rx entries are dropped.
export const SEARCH_KINDS = { tmdb: ['movie', 'tv'], mal: ['anime'] };
export async function searchSource(env, { source, kind, query, year, type }) {
  if (source === 'tmdb') {
    const { headers, apiKey } = tmdbAuth(env);
    const u = new URL(`${tmdbBase(env)}/search/${kind}`);
    u.searchParams.set('query', query); u.searchParams.set('include_adult', 'false');
    if (year) u.searchParams.set(kind === 'movie' ? 'year' : 'first_air_date_year', String(year));
    if (apiKey) u.searchParams.set('api_key', apiKey);
    const r = await getJson(u, headers);
    return ((r.json && r.json.results) || []).slice(0, 8).map(x => tmdbNormalize(kind, x));
  }
  const u = new URL(`${malBase(env)}/anime`);
  u.searchParams.set('q', query); u.searchParams.set('limit', '10'); u.searchParams.set('fields', MAL_FIELDS); u.searchParams.set('nsfw', 'false');
  const r = await getJson(u, { 'X-MAL-CLIENT-ID': env.MAL_CLIENT_ID });
  let res = ((r.json && r.json.data) || []).map(x => malFromOfficial(x.node)).filter(x => x.certification !== 'rx');
  if (type === 'movie' || type === 'tv') res = [...res.filter(x => x.type === type), ...res.filter(x => x.type !== type)]; // as lib/mal.js
  return res.slice(0, 8);
}

// ---------- storing ----------
function upsert(env, item, info, { airing = null, verified = 0, t = Date.now() } = {}) {
  return env.DB.prepare(`INSERT INTO media_info (source, kind, id, info, fetched, due, airing, verified, last_hit) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?5)
    ON CONFLICT(source, kind, id) DO UPDATE SET info = ?4, fetched = ?5, due = ?6, airing = ?7, verified = ?8`)
    .bind(item.source, item.kind, item.id, JSON.stringify(info), t, dueAfter(item, info, airing, t), airing, verified);
}
const remove = (env, item) => env.DB.prepare('DELETE FROM media_info WHERE source = ?1 AND kind = ?2 AND id = ?3').bind(item.source, item.kind, item.id);
// look it up here and keep it; null when the source doesn't have it (and it is removed here)
async function fetchAndStore(env, item) {
  const r = await fetchSource(env, item);
  if (r.gone) { await remove(env, item).run(); return null; }
  const info = cleanInfo(item, r.info);
  if (!info) { await remove(env, item).run(); return null; } // e.g. MAL now rates it Rx
  const t = Date.now();
  await upsert(env, item, info, { airing: r.airing, verified: 1, t }).run();
  return { info, fetched: t, stale: false };
}

// ---------- the routes ----------
// h: { limit, fail, networkOf } from index.js (rate limits in the `limits` table; per network: an IPv6 /64 is one)
export function mediaRoutes(h) {
  const items = b => {
    if (!Array.isArray(b?.items) || !b.items.length || b.items.length > MAX_ITEMS) h.fail(400, `Send 1–${MAX_ITEMS} items.`);
    return b.items;
  };
  return {
    async '/media/get'(env, b, ctx) {
      const asked = items(b).map(checkItem).filter(Boolean);
      await h.limit(env, `mget:${ctx.pc}`, 3000, HOUR, 'Too many info requests from this PC. Try again later.');
      const out = {}, t = Date.now();
      if (asked.length) {
        const where = asked.map((_, i) => `(source = ?${3 * i + 1} AND kind = ?${3 * i + 2} AND id = ?${3 * i + 3})`).join(' OR ');
        const rows = (await env.DB.prepare(`SELECT source, kind, id, info, fetched, due, last_hit, verified FROM media_info WHERE ${where}`)
          .bind(...asked.flatMap(x => [x.source, x.kind, x.id])).all()).results || [];
        const touch = [];
        for (const r of rows) {
          if (!r.verified) continue; // queued by a PC, not looked up here yet: never handed out (a fill below looks it up)
          if (t - r.fetched > MAX_AGE) continue; // too old to hand out (TMDB's 6 months); the cron deletes it
          out[keyOf(r.source, r.kind, r.id)] = { info: JSON.parse(r.info), fetched: r.fetched, stale: t > r.due };
          if (t - r.last_hit > DAY) touch.push(env.DB.prepare('UPDATE media_info SET last_hit = ?1 WHERE source = ?2 AND kind = ?3 AND id = ?4').bind(t, r.source, r.kind, r.id));
        }
        if (touch.length) await env.DB.batch(touch);
      }
      // missing ones, for a PC without a key of its own: this server's key, a few per request and per hour
      const fill = new Set(Array.isArray(b.fill) ? b.fill.map(String) : []);
      const todo = asked.filter(x => !out[keyOf(x.source, x.kind, x.id)] && fill.has(x.source) && canFetch(env, x.source)).slice(0, 5);
      for (const x of todo) {
        try {
          await h.limit(env, `mfill:${ctx.pc}`, 120, HOUR, 'This PC has used up its info lookups through the login server for now.');
          await h.limit(env, `mfillnet:${h.networkOf(ctx.ip)}`, 360, HOUR, 'This network has used up its info lookups through the login server for now.');
          await h.limit(env, `mfill:${x.source}`, x.source === 'mal' ? 600 : 3000, HOUR, 'The login server has used up its info lookups for now.');
          const got = await fetchAndStore(env, x);
          if (got) out[keyOf(x.source, x.kind, x.id)] = got;
        } catch (e) { if (e.status === 429) break; console.error('media fill', e?.message || e); }
      }
      return { items: out };
    },
    // nothing of a search is stored or logged (see searchSource); the limits count per PC and per source only
    async '/media/search'(env, b, ctx) {
      const source = String(b?.source || ''), kind = String(b?.kind || ''), query = typeof b?.query === 'string' ? b.query.trim() : '';
      if (!SEARCH_KINDS[source]?.includes(kind)) h.fail(400, 'Unknown source or kind.');
      if (source === 'mal' ? query.length < 3 || query.length > 64 : !query || query.length > 200) h.fail(400, 'Send a title to search for.');
      const year = Number.isInteger(b.year) && b.year > 1800 && b.year < 2200 ? b.year : null;
      if (!canFetch(env, source)) h.fail(503, 'The login server can’t search this source.');
      await h.limit(env, `msearch:${ctx.pc}`, 300, HOUR, 'This PC has used up its searches through the login server for now.');
      await h.limit(env, `msearchnet:${h.networkOf(ctx.ip)}`, 900, HOUR, 'This network has used up its searches through the login server for now.');
      await h.limit(env, `mfill:${source}`, source === 'mal' ? 600 : 3000, HOUR, 'The login server has used up its info lookups for now.'); // shared with fills
      try { return { results: await searchSource(env, { source, kind, query, year, type: b.type }) }; }
      catch (e) { // the status or the error's type only: never a message that could carry the search address
        console.error('media search', source, /^source answered \d+$/.test(e?.message) ? e.message : e?.name || 'error');
        h.fail(502, 'The search didn’t work. Try again later.');
      }
    },
    // A PC's own lookup: its ID is queued for this server's lookup (the cron), and nothing the PC sent is kept. The
    // info is still checked (it must fit the ID, MAL Rx refused), so only IDs a PC really looked up are queued. A source
    // this server has no key for is ignored: it could never check what a PC sends for it.
    async '/media/put'(env, b, ctx) {
      const list = items(b);
      await h.limit(env, `mput:${ctx.pc}`, 120, HOUR, 'Too many info updates from this PC. Try again later.');
      await h.limit(env, `mputnet:${h.networkOf(ctx.ip)}`, 600, HOUR, 'Too many info updates from this network. Try again later.');
      const waiting = (await env.DB.prepare('SELECT COUNT(*) AS n FROM media_info WHERE verified = 0').first())?.n || 0;
      if (waiting >= MAX_QUEUE) return { queued: 0 };
      const t = Date.now(), stmts = [];
      for (const raw of list) {
        const item = checkItem(raw);
        if (!item || !canFetch(env, item.source) || !cleanInfo(item, raw.info)) continue;
        // a placeholder ('{}', due now); an ID already here (looked up or queued) is left as it is
        stmts.push(env.DB.prepare(`INSERT INTO media_info (source, kind, id, info, fetched, due, airing, verified, last_hit) VALUES (?1, ?2, ?3, '{}', ?4, ?4, NULL, 0, ?4)
          ON CONFLICT(source, kind, id) DO NOTHING`).bind(item.source, item.kind, item.id, t));
      }
      const done = stmts.length ? await env.DB.batch(stmts) : [];
      return { queued: done.reduce((n, r) => n + (r?.meta?.changes || 0), 0) };
    },
  };
}

// ---------- the rolling refresh (cron) ----------
// Deletes what is too old or unused, then looks up the entries that are due (queued IDs included), oldest due first,
// BATCH at a time (the free plan allows 50 outside requests per run). Sources without a key here are left to the PCs:
// a PC with its own key refreshes an entry it is handed as stale.
export async function refreshMedia(env, batch = +env.MEDIA_REFRESH_BATCH || 15) {
  const t = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM media_info WHERE fetched < ?').bind(t - MAX_AGE),
    env.DB.prepare('DELETE FROM media_info WHERE last_hit < ?').bind(t - UNUSED),
  ]);
  const sources = ['tmdb', 'mal'].filter(s => canFetch(env, s));
  if (!sources.length) return { refreshed: 0, gone: 0, failed: 0 };
  const rows = (await env.DB.prepare(`SELECT source, kind, id FROM media_info WHERE due <= ?1 AND source IN (${sources.map((_, i) => `?${i + 2}`).join(', ')})
    ORDER BY due ASC LIMIT ${Math.max(1, Math.min(40, batch))}`).bind(t, ...sources).all()).results || [];
  let refreshed = 0, gone = 0, failed = 0;
  for (const r of rows) {
    try { (await fetchAndStore(env, r)) ? refreshed++ : gone++; }
    catch (e) {
      failed++; console.error('media refresh', r.source, e?.message || e);
      await env.DB.prepare('UPDATE media_info SET due = ?1 WHERE source = ?2 AND kind = ?3 AND id = ?4').bind(t + 6 * HOUR, r.source, r.kind, r.id).run(); // try later
    }
  }
  return { refreshed, gone, failed };
}
