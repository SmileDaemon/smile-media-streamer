'use strict';
// Movie & show information from The Movie Database (themoviedb.org). Needs a free API key
// (a v3 "API key" or a v4 "read access token" from themoviedb.org → Settings → API).
const fs = require('fs');
const keys = require('./builtin-keys');
const mediadb = require('./mediadb'); // the shared info on the login server: asked first, by TMDB ID only

const BASE = () => process.env.TMDB_BASE || 'https://api.themoviedb.org/3';
const IMG = () => process.env.TMDB_IMG || 'https://image.tmdb.org/t/p/w500';

// opts.spread === false: never hand this one to a linked PC (lib/peerlookups.js answering a linked PC)
async function call(key, pathname, params = {}, opts = {}) {
  if (key === keys.LINKED) return keys.linkedLookup('tmdb', pathname, params); // a linked PC looks it up with its key (lib/peerlookups.js)
  if (!key) throw new Error('No TMDB API key set (Settings → Movie & show info).');
  return keys.ownLookup('tmdb', pathname, params, key, () => direct(key, pathname, params), opts); // may go to a linked PC with more left
}
async function direct(key, pathname, params) {
  const url = new URL(BASE() + pathname);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  const headers = { accept: 'application/json' };
  if (/^[a-f0-9]{32}$/i.test(key)) url.searchParams.set('api_key', key); else headers.authorization = `Bearer ${key}`;
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw new Error('TMDB rejected the API key.');
  if (!r.ok) throw new Error(`TMDB error ${r.status}`);
  return r.json();
}

function normalize(type, d) {
  const date = d.release_date || d.first_air_date || '';
  return {
    type, tmdbId: d.id, title: d.title || d.name || '', year: date ? +date.slice(0, 4) : null,
    overview: d.overview || '', rating: d.vote_average ? Math.round(d.vote_average * 10) / 10 : null,
    genres: (d.genres || []).map(g => g.name), posterPath: d.poster_path || null,
    cast: ((d.credits && d.credits.cast) || []).slice(0, 10).map(c => ({ name: c.name, character: c.character || '' })),
    runtime: d.runtime || (d.episode_run_time && d.episode_run_time[0]) || null,
    seasons: d.number_of_seasons || null,
    certification: certification(d), // US age rating (used by kids profiles), '' when unknown
  };
}
// US rating from release_dates (movies) or content_ratings (TV), when details were asked for with those.
function certification(d) {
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

// Search; returns up to 8 candidates { tmdbId, title, year, overview, posterPath }.
// Without a key of its own (none, or only a linked PC's that didn't answer), the login server searches with its key;
// never for a video in the Adult section (opts.adult).
async function search(key, type, query, year, { adult = false } = {}) {
  const own = async () => {
    const j = await call(key, `/search/${type}`, { query, include_adult: 'false', ...(year ? (type === 'movie' ? { year } : { first_air_date_year: year }) : {}) });
    return (j.results || []).slice(0, 8).map(r => normalize(type, r));
  };
  if (key && key !== keys.LINKED) return own();
  let err;
  if (key) { try { return await own(); } catch (e) { err = e; } }
  const viaServer = adult ? null : await mediadb.search('tmdb', type, query, { year });
  if (viaServer) return viaServer;
  if (err) throw err;
  if (!adult && mediadb.on()) throw new Error('The login server couldn’t search TMDB right now. Try again later, or add a TMDB API key in Settings → Movie & show info.');
  return own(); // "No TMDB API key set"
}
// adult: a video in the Adult section (picked by hand): this PC's own key only, never the login server's shared info.
async function details(key, type, id, { adult = false } = {}) {
  const lookup = async () => normalize(type, await call(key, `/${type}/${id}`, { append_to_response: type === 'movie' ? 'credits,release_dates' : 'credits,content_ratings' }));
  return adult ? lookup() : mediadb.cached('tmdb', type, String(id), { hasKey: !!key, lookup });
}
// Best match: search, falling back to a search without the year.
async function lookup(key, type, query, year) {
  let res = await search(key, type, query, year);
  if (!res.length && year) res = await search(key, type, query);
  if (!res.length) return null;
  return details(key, type, res[0].tmdbId);
}
async function downloadPoster(posterPath, dest) {
  const r = await fetch(IMG() + posterPath, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Poster download failed (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('Poster is not a JPEG');
  await fs.promises.writeFile(dest, buf);
}

// Episodes of one season: [{ episode, name, airDate }] (used to list missing episodes)
async function season(key, tvId, n) {
  const info = await mediadb.cached('tmdb', 'season', `${tvId}:${n}`, { hasKey: !!key, lookup: async () => {
    const j = await call(key, `/tv/${tvId}/season/${n}`);
    return { episodes: (j.episodes || []).map(e => ({ episode: e.episode_number, name: e.name || '', airDate: e.air_date || null })) };
  } });
  return info.episodes;
}
// Season numbers of a show (without "specials", season 0)
async function seasonList(key, tvId) {
  const j = await call(key, `/tv/${tvId}`);
  return (j.seasons || []).filter(s => s.season_number > 0).map(s => ({ season: s.season_number, episodes: s.episode_count || 0, airDate: s.air_date || null }));
}
// Best trailer on YouTube: { key, name } or null
async function trailer(key, type, id) {
  const j = await call(key, `/${type}/${id}/videos`);
  const vids = (j.results || []).filter(x => x.site === 'YouTube' && typeof x.key === 'string' && /^[\w-]{6,20}$/.test(x.key));
  const rank = x => (x.type === 'Trailer' ? 0 : x.type === 'Teaser' ? 1 : 2) + (x.official ? 0 : 0.5);
  const best = vids.sort((a, b) => rank(a) - rank(b))[0];
  return best ? { key: best.key, name: best.name || 'Trailer' } : null;
}

module.exports = { search, details, lookup, downloadPoster, season, seasonList, trailer, call };
