'use strict';
// 26. Upcoming episodes: the air dates of the shows each person follows (a show counts as followed once they've
// watched any of its episodes, the same rule as the new-episode alerts), shown as a calendar / agenda.
// Shows: TMDB (needs the TMDB key). Anime: AniList (no key). Adult videos are never included.
// Results are kept in <data>\calendar.json and refreshed in the background twice a day.
const fs = require('fs');
const path = require('path');

const PAST_DAYS = 3, AHEAD_DAYS = 60, STALE_MS = 12 * 3600e3;

function createCalendar(ctx) {
  const { send, allVideos, meta, config, ud, users, infoFor, tmdbLib, userCanSee, categoryOf, DATA, broadcast } = ctx;
  const FILE = path.join(DATA, 'calendar.json');
  let cache = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return { shows: {} }; } })();
  cache.shows ||= {};
  let job = null;

  const normShow = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const showOf = v => v.parsed && (v.parsed.season != null || v.parsed.episode != null) ? normShow(meta[v.id]?.series || v.parsed.title) : null;
  const day = offset => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);

  function libraryShows() {
    const byShow = new Map();
    for (const v of allVideos()) {
      const s = showOf(v);
      if (s && categoryOf(v) !== 'adult') (byShow.get(s) || byShow.set(s, []).get(s)).push(v);
    }
    return byShow;
  }
  // The shows one person follows: any episode of it watched, among the episodes they're allowed to see now
  // (a kid's age limit or a restricted account's allow list can hide a show later).
  function followed(user, byShow) {
    const watched = new Set(Object.entries(ud(user).videos || {}).filter(([, x]) => x.watchedAt).map(([id]) => id));
    return [...byShow].filter(([, eps]) => eps.some(v => watched.has(v.id) && userCanSee(user, v))).map(([k]) => k);
  }

  async function anilist(name) {
    const r = await fetch(process.env.ANILIST_BASE || 'https://graphql.anilist.co', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ variables: { s: name }, query: 'query($s:String){Page(perPage:5){media(search:$s,type:ANIME,status_in:[RELEASING,NOT_YET_RELEASED],isAdult:false){title{english romaji} airingSchedule(notYetAired:true,perPage:12){nodes{episode airingAt}}}}}' }),
    });
    if (!r.ok) throw new Error(`AniList error ${r.status}`);
    const media = (((await r.json()).data || {}).Page || {}).media || [];
    const m = media.find(x => x.airingSchedule?.nodes?.length);
    if (!m) return { name, episodes: [] };
    return { name: m.title.english || m.title.romaji || name,
      episodes: m.airingSchedule.nodes.map(n => ({ season: null, episode: n.episode, name: '', airDate: new Date(n.airingAt * 1000).toISOString().slice(0, 10) })) };
  }
  // One show's episodes airing from a few days ago to two months ahead.
  async function upcomingFor(eps) {
    let info = null; try { info = await infoFor(eps[0]); } catch {}
    const anime = eps.some(v => categoryOf(v) === 'anime') || info?.source === 'mal';
    const fallbackName = meta[eps[0].id]?.series || info?.title || eps[0].parsed.title;
    if (anime) return { source: 'anilist', ...(await anilist(info?.title || fallbackName)) };
    if (!config.tmdbKey) return { source: 'tmdb', name: fallbackName, episodes: [], error: 'needsKey' };
    if (!info || info.type !== 'tv' || !info.tmdbId) return { source: 'tmdb', name: fallbackName, episodes: [], error: 'notFound' };
    const from = day(-PAST_DAYS), to = day(AHEAD_DAYS), episodes = [];
    const seasons = (await tmdbLib.seasonList(config.tmdbKey, info.tmdbId)).slice(-2); // the latest season and the one being announced
    for (const s of seasons) {
      for (const e of await tmdbLib.season(config.tmdbKey, info.tmdbId, s.season))
        if (e.airDate && e.airDate >= from && e.airDate <= to) episodes.push({ season: s.season, episode: e.episode, name: e.name || '', airDate: e.airDate });
    }
    return { source: 'tmdb', name: info.title || fallbackName, episodes };
  }

  // Refresh every show anyone follows (stale ones only, unless forced).
  async function refresh(force = false) {
    if (job) return;
    const byShow = libraryShows();
    const wanted = new Set(Object.keys(users).flatMap(u => followed(u, byShow)));
    const todo = [...wanted].filter(k => force || !cache.shows[k] || Date.now() - (cache.shows[k].at || 0) > STALE_MS);
    for (const k of Object.keys(cache.shows)) if (!byShow.has(k)) delete cache.shows[k]; // show left the library
    if (!todo.length) return;
    job = { done: 0, total: todo.length };
    try {
      for (const k of todo) {
        try { cache.shows[k] = { ...(await upcomingFor(byShow.get(k))), at: Date.now() }; }
        catch (e) { cache.shows[k] = { name: k, episodes: [], error: e.message, at: Date.now() }; }
        job.done++;
        await new Promise(r => setTimeout(r, 600)); // stay well inside TMDB / AniList rate limits
      }
      cache.at = Date.now();
      try { fs.writeFileSync(FILE, JSON.stringify(cache)); } catch {}
    } finally { job = null; broadcast?.('calendar', { done: true }); }
  }
  setTimeout(() => refresh().catch(() => {}), 90e3).unref?.();
  setInterval(() => refresh().catch(() => {}), 6 * 3600e3).unref?.();

  // What one person sees: their followed shows they're allowed to see, episodes in date order.
  function itemsFor(user) {
    const byShow = libraryShows(), items = [];
    let needsKey = false;
    for (const k of followed(user, byShow)) {
      const eps = byShow.get(k).filter(v => userCanSee(user, v));
      if (!eps.length) continue;
      const c = cache.shows[k]; if (!c) continue;
      if (c.error === 'needsKey') needsKey = true;
      // Already in the library? TMDB gives season + episode; AniList only the episode of the season that's airing,
      // which is the newest season in the library.
      const have = new Set(eps.map(v => `${v.parsed.season ?? 1}x${v.parsed.episode}`));
      const newest = Math.max(...eps.map(v => v.parsed.season ?? 1));
      for (const e of c.episodes || [])
        items.push({ show: c.name, key: k, season: e.season, episode: e.episode, name: e.name, airDate: e.airDate, source: c.source,
          have: have.has(`${e.season ?? newest}x${e.episode}`), sampleId: eps[0].id });
    }
    items.sort((a, b) => a.airDate.localeCompare(b.airDate) || a.show.localeCompare(b.show) || (a.episode - b.episode));
    const following = followed(user, byShow).length;
    return { items, following, needsKey, at: cache.at || 0, running: job ? { ...job } : null, from: day(-PAST_DAYS), to: day(AHEAD_DAYS) };
  }

  async function handle(req, res, { p, method, session }) {
    if (p === '/api/calendar' && method === 'GET') {
      const r = itemsFor(session.user);
      if (!r.at && !job) refresh().catch(() => {}); // first time: fill it in the background
      send(res, 200, r); return true;
    }
    if (p === '/api/calendar/refresh' && method === 'POST') { refresh(true).catch(() => {}); send(res, 200, { started: true }); return true; }
    return false;
  }
  return { handle, refresh, itemsFor };
}

module.exports = { createCalendar };
