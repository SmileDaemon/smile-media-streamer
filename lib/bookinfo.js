'use strict';
// Book information for lib/books.js: Open Library (books), AniList (manga), Comic Vine (comics, needs a key).
const { unxml } = require('./bookfiles');
const keys = require('./builtin-keys');
const UA = { 'User-Agent': 'SmileVideoViewer/1.4', Accept: 'application/json' };
const COVER_HOSTS = /^https:\/\/(covers\.openlibrary\.org|s4\.anilist\.co|comicvine\.gamespot\.com)\//;

async function getJson(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...UA, ...opts.headers }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(r.status === 429 ? 'The book database is busy. Try again in a minute.' : r.status === 401 ? 'The book database didn’t accept the key.' : `The book database said ${r.status}.`);
  return r.json();
}
const strip = s => unxml(String(s || '').replace(/<br\s*\/?>/gi, '\n')).slice(0, 3000);

async function search(kind, q, { author = '', comicVineKey = '' } = {}) {
  if (kind === 'manga') {
    const query = 'query($q:String){Page(perPage:8){media(search:$q,type:MANGA){id title{romaji english native} startDate{year} description(asHtml:false) genres averageScore isAdult siteUrl coverImage{extraLarge} staff(perPage:1){nodes{name{full}}}}}}';
    const j = await getJson('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, variables: { q } }) });
    return (j.data?.Page?.media || []).map(m => ({ source: 'AniList', ref: String(m.id), title: m.title.english || m.title.romaji, alt: [m.title.romaji, m.title.native].filter(Boolean), author: m.staff?.nodes?.[0]?.name?.full || '', year: m.startDate?.year || null,
      overview: strip(m.description), genres: m.genres || [], rating: m.averageScore ? m.averageScore / 10 : null, adult: !!m.isAdult, url: m.siteUrl, coverUrl: m.coverImage?.extraLarge || '' }));
  }
  if (kind === 'comic') {
    if (!comicVineKey) throw Object.assign(new Error('Comic info needs a free Comic Vine key (Settings → Books).'), { needsKey: true });
    const j = comicVineKey === keys.LINKED ? await keys.linkedLookup('comicvine', '/search', { query: String(q).slice(0, 120) }) : await comicVine(comicVineKey, q); // keys.LINKED: a linked PC asks with its key
    if (j.status_code !== 1) throw new Error(j.status_code === 100 ? 'Comic Vine didn’t accept the key.' : 'Comic Vine couldn’t answer.');
    return (j.results || []).map(m => ({ source: 'Comic Vine', ref: String(m.id), title: m.name, alt: [], author: m.publisher?.name || '', year: +m.start_year || null, overview: strip(m.deck || m.description), genres: [], rating: null, url: m.site_detail_url, coverUrl: m.image?.medium_url || '' }));
  }
  const j = await getJson('https://openlibrary.org/search.json?' + new URLSearchParams({ title: q, ...(author ? { author } : {}), limit: '8', fields: 'key,title,author_name,first_publish_year,cover_i,subject,ratings_average' }));
  return (j.docs || []).map(d => ({ source: 'Open Library', ref: d.key, title: d.title, alt: [], author: (d.author_name || []).slice(0, 2).join(', '), year: d.first_publish_year || null, overview: '', genres: (d.subject || []).slice(0, 6),
    rating: d.ratings_average ? Math.round(d.ratings_average * 20) / 10 : null, url: 'https://openlibrary.org' + d.key, coverUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : '' }));
}
async function comicVine(key, q, opts = {}) { // also used by lib/peerlookups.js to answer a linked PC (opts.spread === false)
  const query = String(q).slice(0, 120);
  return keys.ownLookup('comicvine', '/search', { query }, key, () => comicVineNow(key, q), opts);
}
async function comicVineNow(key, q) {
  return getJson((process.env.COMICVINE_BASE || 'https://comicvine.gamespot.com/api') + '/search/?' + new URLSearchParams({ api_key: key, format: 'json', resources: 'volume', query: q, limit: '8', field_list: 'id,name,start_year,deck,description,image,publisher,site_detail_url' }));
}
async function overview(m) { // Open Library keeps the description on another page
  if (m.source !== 'Open Library' || !/^\/works\/OL\d+W$/.test(m.ref)) return m.overview;
  try { const w = await getJson(`https://openlibrary.org${m.ref}.json`); return strip(typeof w.description === 'string' ? w.description : w.description?.value); } catch { return ''; }
}
async function cover(m) { // the picture as a Buffer, or null
  if (!COVER_HOSTS.test(m.coverUrl || '')) return null;
  try {
    const r = await fetch(m.coverUrl, { headers: UA, signal: AbortSignal.timeout(20000) }), b = Buffer.from(await r.arrayBuffer());
    return r.ok && b.length > 2000 && b.length < 8e6 && ((b[0] === 0xff && b[1] === 0xd8) || b.toString('latin1', 1, 4) === 'PNG') ? b : null;
  } catch { return null; }
}
module.exports = { search, overview, cover, comicVine };
