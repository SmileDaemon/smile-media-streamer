'use strict';
// Anime information from MyAnimeList. With a free MAL Client ID (myanimelist.net → Account Settings →
// API → Create ID) it uses the official API; without one it uses Jikan (api.jikan.moe), an unofficial
// read-only mirror of MAL that needs no key but is rate-limited. Cast (voice actors) comes from AniList
// (or Jikan), because the official API doesn't expose characters; if neither answers, cast is left out.
const fs = require('fs');
const keys = require('./builtin-keys');
const mediadb = require('./mediadb'); // the shared info on the login server: asked first, by MAL ID only

const MAL = () => process.env.MAL_BASE || 'https://api.myanimelist.net/v2';
const JIKAN = () => process.env.JIKAN_BASE || 'https://api.jikan.moe/v4';
const FIELDS = 'alternative_titles,start_date,synopsis,mean,genres,media_type,num_episodes,average_episode_duration,main_picture,rating';

async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) throw new Error('MyAnimeList rejected the Client ID.');
  if (r.status === 429) throw new Error('MyAnimeList is busy (too many requests). Try again in a minute.');
  if (!r.ok) throw new Error(`MyAnimeList error ${r.status}`);
  return r.json();
}
// clientId may be keys.LINKED: a linked PC makes the call with its own Client ID (lib/peerlookups.js). If no linked PC
// answers, the free mirror (Jikan) is used, as without a Client ID. Adult (hentai) searches never go to a linked PC.
// opts.spread === false: never hand this one to a linked PC (lib/peerlookups.js answering a linked PC)
const official = (clientId, pathname, params, opts = {}) => {
  if (clientId === keys.LINKED) return keys.linkedLookup('mal', pathname, params);
  return keys.ownLookup('mal', pathname, params, clientId, () => {
    const url = new URL(MAL() + pathname);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return get(url, { 'X-MAL-CLIENT-ID': clientId });
  }, opts);
};
const jikan = (pathname, params = {}) => {
  const url = new URL(JIKAN() + pathname);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return get(url).catch(e => {
    throw new Error(/busy/.test(e.message) ? e.message
      : 'Jikan (the free MyAnimeList mirror) is not answering. Try again later, or add a MyAnimeList Client ID in Settings.');
  });
};

const typeOf = mediaType => /movie/i.test(mediaType || '') ? 'movie' : 'tv';
const round1 = n => n ? Math.round(n * 10) / 10 : null;

// Both sources → the same shape lib/tmdb.js returns, plus source/malId/originalTitle/episodes.
function fromOfficial(n) {
  const alt = n.alternative_titles || {};
  return {
    source: 'mal', malId: n.id, type: typeOf(n.media_type),
    title: alt.en || n.title || '', originalTitle: alt.en && alt.en !== n.title ? n.title : '',
    altTitles: [n.title, alt.en, alt.ja, ...(alt.synonyms || [])].filter(Boolean),
    year: n.start_date ? +n.start_date.slice(0, 4) : null, overview: n.synopsis || '', rating: round1(n.mean),
    genres: (n.genres || []).map(g => g.name), posterUrl: (n.main_picture && (n.main_picture.large || n.main_picture.medium)) || null,
    runtime: n.average_episode_duration ? Math.round(n.average_episode_duration / 60) : null,
    episodes: n.num_episodes || null, seasons: null, cast: [], certification: n.rating || '',
  };
}
function fromJikan(d) {
  const en = d.title_english || '';
  const mins = /(\d+)\s*hr/.exec(d.duration || ''), m2 = /(\d+)\s*min/.exec(d.duration || '');
  const runtime = (mins ? +mins[1] * 60 : 0) + (m2 ? +m2[1] : 0);
  const from = d.aired && d.aired.from;
  return {
    source: 'mal', malId: d.mal_id, type: typeOf(d.type),
    title: en || d.title || '', originalTitle: en && en !== d.title ? d.title : '',
    altTitles: [d.title, en, d.title_japanese, ...(d.title_synonyms || [])].filter(Boolean),
    year: d.year || (from ? +from.slice(0, 4) : null), overview: (d.synopsis || '').replace(/\s*\[Written by MAL Rewrite\]\s*$/, ''),
    rating: round1(d.score), genres: [...(d.genres || []), ...(d.themes || [])].map(g => g.name),
    posterUrl: (d.images && d.images.jpg && (d.images.jpg.large_image_url || d.images.jpg.image_url)) || null,
    runtime: runtime || null, episodes: d.episodes || null, seasons: null, cast: [], certification: d.rating || '',
  };
}

// Search; returns up to 8 candidates. adult: include adult (hentai) entries; server.js only passes it for videos
// in the Adult section, and never for accounts under 18.
async function search(clientId, query, type, adult = false) {
  query = String(query || '').trim().slice(0, 64);
  if (query.length < 3) throw new Error('MyAnimeList needs at least 3 letters to search.');
  let res;
  if (clientId === keys.LINKED && adult) clientId = '';
  if (clientId) {
    try { res = ((await official(clientId, '/anime', { q: query, limit: '10', fields: FIELDS, nsfw: adult ? 'true' : 'false' })).data || []).map(x => fromOfficial(x.node)); }
    catch (e) { if (clientId !== keys.LINKED) throw e; }
  }
  // without a Client ID of its own: the login server's (official data, so the chosen show's info can be shared), never
  // for the Adult section; Jikan if the server can't
  if (!res && !adult) res = await mediadb.search('mal', 'anime', query, { type }) || undefined;
  if (!res) {
    const j = await jikan('/anime', { q: query, limit: 10, ...(adult ? {} : { sfw: 'true' }) });
    res = (j.data || []).map(fromJikan);
  }
  // Put entries of the wanted kind (movie / series) first, keeping MAL's order otherwise.
  if (type) res = [...res.filter(r => r.type === type), ...res.filter(r => r.type !== type)];
  return res.slice(0, 8);
}

// Cast: AniList (free, no key, looks shows up by MAL id) first, Jikan if AniList fails.
async function anilistCast(malId) {
  const r = await fetch(process.env.ANILIST_BASE || 'https://graphql.anilist.co', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ variables: { id: +malId }, query: 'query($id:Int){Media(idMal:$id,type:ANIME){characters(sort:[ROLE,RELEVANCE],perPage:10){edges{node{name{full}} voiceActors(language:JAPANESE){name{full}}}}}}' }),
  });
  if (!r.ok) throw new Error(`AniList error ${r.status}`);
  const edges = (((await r.json()).data || {}).Media || { characters: { edges: [] } }).characters.edges;
  return edges.map(e => e.voiceActors && e.voiceActors[0]
    ? { name: e.voiceActors[0].name.full, character: e.node.name.full } : { name: e.node.name.full, character: '' });
}
async function cast(malId) {
  try { const c = await anilistCast(malId); if (c.length) return c; } catch {}
  try {
    const j = await jikan(`/anime/${malId}/characters`);
    return (j.data || []).sort((a, b) => (a.role === 'Main' ? 0 : 1) - (b.role === 'Main' ? 0 : 1)).slice(0, 10).map(c => {
      const va = (c.voice_actors || []).find(v => v.language === 'Japanese') || (c.voice_actors || [])[0];
      return va ? { name: va.person.name, character: c.character.name } : { name: c.character.name, character: '' };
    });
  } catch { return []; }
}
// Only what came from the official API is shared (Jikan scrapes MAL, which MAL's terms don't allow for others to use),
// and without the cast (it comes from AniList, on each PC). Without a Client ID, the login server is asked to look it up.
// adult: a video in the Adult section (Hentai). It is looked up on this PC only: never asked of the login server or sent to it.
async function details(clientId, malId, { adult = false } = {}) {
  let fromApi = false;
  const lookup = async () => {
    if (clientId) {
      try { const i = fromOfficial(await official(clientId, `/anime/${malId}`, { fields: FIELDS })); fromApi = true; return i; }
      catch (e) { if (clientId !== keys.LINKED) throw e; }
    }
    return fromJikan((await jikan(`/anime/${malId}`)).data);
  };
  const found = adult ? await lookup() : await mediadb.cached('mal', 'anime', String(malId), { hasKey: !!clientId, lookup,
    shareable: i => (fromApi && i.certification !== 'rx' ? { ...i, cast: [] } : null) });
  const info = { ...found };
  info.cast = await cast(malId);
  return info;
}

const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// MAL lists each season as its own entry ("… Season 2", "… 2nd Season", "… II").
const sequelRe = /\b(season [2-9]|\d+(nd|rd|th) season|part [2-9]|final season|ii|iii|iv)\b/;
const seasonRe = n => new RegExp(`\\b(season ${n}|${n}(st|nd|rd|th) season|s${n}|part ${n})\\b` + (n === 2 ? '|\\bii\\b' : n === 3 ? '|\\biii\\b' : ''), 'i');

function best(cands, query, type, year, season, adult) {
  const q = norm(query);
  const score = c => {
    const names = c.altTitles.map(norm);
    let s = 0;
    if (adult && c.genres.includes('Hentai')) s += 3;
    if (names.includes(q)) s += 10; else if (names.some(t => t.startsWith(q))) s += 4;
    if (c.type === type) s += 6;
    if (year && c.year === year) s += 3;
    if (season > 1 && names.some(t => seasonRe(season).test(t))) s += 8;
    // A first season or a movie shouldn't land on a sequel that MAL happened to list first.
    if (!(season > 1) && names.some(t => sequelRe.test(t)) && !sequelRe.test(q)) s -= 8;
    return s;
  };
  return cands.map((c, i) => ({ c, s: score(c) - i * 0.1 })).sort((a, b) => b.s - a.s)[0].c;
}

// Best match for a library item. Seasons after the first are looked up as "<show> Season N" first.
async function lookup(clientId, type, query, year, season, adult = false) {
  let res = [];
  if (season > 1) {
    res = (await search(clientId, `${query} Season ${season}`, type, adult)).filter(c => c.altTitles.some(t => seasonRe(season).test(norm(t))));
  }
  if (!res.length) res = await search(clientId, query, type, adult);
  if (!res.length) return null;
  return details(clientId, best(res, query, type, year, season, adult).malId, { adult });
}

async function downloadPoster(posterUrl, dest) {
  if (!/^https:\/\/cdn\.myanimelist\.net\//.test(posterUrl)) throw new Error('Unexpected poster address');
  const r = await fetch(posterUrl, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Poster download failed (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('Poster is not a JPEG');
  await fs.promises.writeFile(dest, buf);
}

module.exports = { search, details, lookup, downloadPoster, official, FIELDS };
