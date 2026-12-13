'use strict';
// Info for videos in the Adult section (not hentai: that goes to MyAnimeList) from ThePornDB (theporndb.net).
// Needs a free API token (theporndb.net → profile → API Tokens), sent as a Bearer token. Scenes are matched by
// their file name (the API's own "parse" search); full movies by title. Never used for accounts under 18
// (server.js checks that before calling anything here).
const fs = require('fs');

const BASE = () => process.env.PORNDB_BASE || 'https://api.theporndb.net';

async function call(token, pathname, params = {}) {
  if (!token) throw new Error('No ThePornDB API token set (Settings → Movie & show info).');
  const url = new URL(BASE() + pathname);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') url.searchParams.set(k, v);
  const r = await fetch(url, { headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401 || r.status === 403) throw new Error('ThePornDB rejected the API token.');
  if (r.status === 429) throw new Error('ThePornDB is busy (too many requests). Try again in a minute.');
  if (!r.ok) throw new Error(`ThePornDB error ${r.status}`);
  return r.json();
}

const pic = x => typeof x === 'string' ? x : x && (x.large || x.full || x.medium || x.small) || null;
// → the same shape as lib/tmdb.js, plus source/pdbId/kind/studio.
function normalize(kind, d) {
  return {
    source: 'porndb', pdbId: String(d.id || d._id || ''), kind, type: 'movie',
    title: d.title || '', originalTitle: '', year: d.date ? +String(d.date).slice(0, 4) || null : null,
    overview: d.description || '', rating: null, genres: (d.tags || []).map(t => t.name).filter(Boolean).slice(0, 12),
    cast: (d.performers || []).slice(0, 10).map(p => ({ name: (p.parent && p.parent.name) || p.name || '', character: '' })).filter(c => c.name),
    runtime: d.duration ? Math.round(d.duration / 60) : null, seasons: null, episodes: null,
    studio: (d.site && d.site.name) || '', posterUrl: pic(d.posters) || d.poster || pic(d.background) || d.image || null,
  };
}

// kind: 'scene' (one clip, matched by file name) or 'movie' (a full-length film, matched by title).
async function search(token, query, kind = 'scene', fileName = '') {
  const pathname = kind === 'movie' ? '/movies' : '/scenes';
  const params = { per_page: 8, ...(fileName && kind === 'scene' ? { parse: fileName } : { q: query }) };
  const j = await call(token, pathname, params);
  return (j.data || []).slice(0, 8).map(d => normalize(kind, d));
}
async function details(token, kind, id) {
  const j = await call(token, `${kind === 'movie' ? '/movies' : '/scenes'}/${encodeURIComponent(id)}`);
  return normalize(kind, j.data || j);
}
// Best match for a library file: the file name first, then the cleaned-up title; scenes, then movies.
async function lookup(token, title, fileName) {
  let res = fileName ? await search(token, title, 'scene', fileName) : [];
  if (!res.length && title) res = await search(token, title, 'scene');
  if (!res.length && title) res = await search(token, title, 'movie');
  if (!res.length) return null;
  return details(token, res[0].kind, res[0].pdbId).catch(() => res[0]);
}

// ThePornDB serves JPEG, PNG or WebP; returns the extension it was saved with.
async function downloadPoster(posterUrl, destNoExt) {
  const fromApi = String(posterUrl).startsWith(new URL(BASE()).origin + '/');
  let host = ''; try { host = new URL(posterUrl).hostname; } catch {}
  // Images come from ThePornDB's CDN: https only, and never this PC or the home network.
  const local = /^(localhost|\[.*\]|\d+\.\d+\.\d+\.\d+)$/i.test(host) || /\.(local|lan|internal)$/i.test(host);
  if (!fromApi && (!/^https:\/\//.test(posterUrl) || local)) throw new Error('Unexpected poster address');
  const r = await fetch(posterUrl, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`Poster download failed (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  const ext = buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : buf.slice(0, 4).toString('hex') === '89504e47' ? 'png'
    : buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP' ? 'webp' : null;
  if (!ext) throw new Error('Poster is not an image');
  await fs.promises.writeFile(`${destNoExt}.${ext}`, buf);
  return ext;
}

module.exports = { search, details, lookup, downloadPoster };
