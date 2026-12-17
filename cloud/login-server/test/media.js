// Tests for the shared media-info cache (src/media.js) with the app's own lookup code (lib/tmdb.js, lib/mal.js,
// lib/mediadb.js), end to end: three made-up PCs, `wrangler dev` with a scratch database, and a stand-in TMDB,
// MyAnimeList, Jikan and AniList on port 8797 (no real API is ever called). Start the server first, e.g.:
//   npx wrangler dev --port 8789 --persist-to <scratch folder> --test-scheduled \
//     --var TMDB_BASE:http://127.0.0.1:8797/3 --var MAL_BASE:http://127.0.0.1:8797/mal \
//     --var TMDB_TOKEN:server-test-read-token --var MAL_CLIENT_ID:server-test-client
// then:  node test/media.js [http://127.0.0.1:8789]
// (.dev.vars must have DEV_OUTBOX=1 for the /dev/media test route.) It empties the media table first.
'use strict';
const http = require('http');
const path = require('path');
const assert = require('assert');
const BASE = process.argv[2] || 'http://127.0.0.1:8789';
const MOCK = 'http://127.0.0.1:8797';
Object.assign(process.env, { SVV_TEST_NO_BUILTIN_KEYS: '1', TMDB_BASE: MOCK + '/3', MAL_BASE: MOCK + '/mal', JIKAN_BASE: MOCK + '/jikan', ANILIST_BASE: MOCK + '/anilist' });
const LIB = path.join(__dirname, '..', '..', '..', 'lib');
const tmdb = require(path.join(LIB, 'tmdb.js')), mal = require(path.join(LIB, 'mal.js')), mediadb = require(path.join(LIB, 'mediadb.js'));
const KEY = 'fedcba9876543210fedcba9876543210'; // the PCs' made-up TMDB key (not the server's)

let failed = 0, passed = 0;
async function check(name, f) { try { await f(); passed++; console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ')); } }

// ---- the stand-in sources; counts requests from PCs and from the login server separately ----
let version = 1;
const calls = [];
const count = (who, re) => calls.filter(c => c.who === who && re.test(c.path)).length;
const tv = () => ({ id: 1399, name: version === 1 ? 'Dragon Hill' : 'Dragon Hill (v2)', first_air_date: '2011-04-17', overview: 'Families fight.', vote_average: 8.46,
  genres: [{ name: 'Drama' }], poster_path: '/1XS1oqL89opfnbLl8WnZY1O1uJx.jpg', in_production: true, number_of_seasons: 8, episode_run_time: [60],
  credits: { cast: [{ name: 'An Actor', character: 'A King' }] }, content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] } });
const movie = id => ({ id, title: version === 1 ? 'Basement Club' : 'Basement Club (v2)', release_date: '1999-10-15', overview: 'Soap.', vote_average: 8.43,
  genres: [{ name: 'Drama' }], poster_path: '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg', runtime: 139, credits: { cast: [{ name: 'Someone', character: 'Narrator' }] },
  release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ type: 3, certification: 'R' }] }] } });
const anime = id => ({ id, title: 'Hagane no Renkin', alternative_titles: { en: 'Steel Alchemist', ja: '鋼', synonyms: ['FMA'] }, start_date: '2009-04-05',
  synopsis: 'Brothers.', mean: 9.1, genres: [{ name: 'Action' }], media_type: 'tv', num_episodes: 64, average_episode_duration: 1440,
  main_picture: { large: 'https://cdn.myanimelist.net/images/anime/1223/96541l.jpg' }, rating: 'r', status: 'finished_airing' });
const mock = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    const u = new URL(req.url, MOCK), who = /SmileMediaStreamer-login/.test(req.headers['user-agent'] || '') ? 'server' : 'pc';
    calls.push({ who, path: u.pathname, search: u.search, auth: req.headers.authorization || '' });
    const send = (s, j) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    let m;
    if (u.pathname === '/3/tv/1399') return send(200, tv());
    if (u.pathname === '/3/tv/1399/season/1') return send(200, { episodes: [{ episode_number: 1, name: 'Winter', air_date: '2011-04-17' }, { episode_number: 2, name: 'Road', air_date: '2011-04-24' }] });
    if ((m = /^\/3\/movie\/(404404)$/.exec(u.pathname))) return send(404, { status_message: 'not found' });
    if ((m = /^\/3\/movie\/(\d+)$/.exec(u.pathname))) return send(200, movie(+m[1]));
    if ((m = /^\/mal\/anime\/(\d+)$/.exec(u.pathname))) return m[1] === '9999' ? send(500, {}) : send(200, anime(+m[1]));
    if ((m = /^\/jikan\/anime\/(\d+)$/.exec(u.pathname))) return send(200, { data: { mal_id: +m[1], title: 'Scraped Show', type: 'TV', score: 7, episodes: 12, genres: [], themes: [], images: { jpg: {} }, rating: 'PG-13' } });
    // searches (the title used is made up and checked for afterwards in the database and the server's log)
    if (u.pathname === '/3/search/movie') return send(200, { results: [{ id: 6031, title: 'Zebrafinch Holiday', release_date: '2004-06-01', overview: 'Birds.', vote_average: 6.1, genre_ids: [35], poster_path: '/zZebrafinch1.jpg' }] });
    if (u.pathname === '/mal/anime') return send(200, { data: [{ node: anime(5114) }, { node: { ...anime(7777), rating: 'rx' } }] });
    if (u.pathname === '/jikan/anime') return send(200, { data: [{ mal_id: 4242, title: 'Jikan Result', type: 'TV', score: 7, episodes: 12, genres: [], themes: [], images: { jpg: {} }, rating: 'PG-13' }] });
    if (u.pathname === '/anilist') return send(200, { data: { Media: { characters: { edges: [{ node: { name: { full: 'Edward' } }, voiceActors: [{ name: { full: 'Romi Park' } }] }] } } } });
    send(404, {});
  });
});

// ---- the login server, as three PCs ----
async function server(p, body, auth) {
  const r = await fetch(BASE + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || `status ${r.status}`), { status: r.status });
  return j;
}
async function newPc() { const r = await server('/pc/register', {}); return `PC ${r.pc}.${r.secret}`; }
function as(pcAuth) { mediadb.reset(); mediadb.use({ call: (p, b) => server(p, b, pcAuth), on: () => true }); }
const rows = () => server('/dev/media');
const row = async (source, kind, id) => (await rows()).find(r => r.source === source && r.kind === kind && r.id === String(id));
const dev = b => server('/dev/media', b);
const settle = () => new Promise(r => setTimeout(r, 400)); // puts go out in the background
const cron = () => fetch(BASE + '/__scheduled?cron=' + encodeURIComponent('*/30 * * * *')).then(r => r.text());

(async () => {
  await new Promise(r => mock.listen(8797, '127.0.0.1', r));
  await dev({ clear: true });
  const A = await newPc(), B = await newPc(), C = await newPc();

  let aMovie, aTv, aAnime;
  await check('PC A (own key): a TMDB miss is looked up at TMDB; only its ID is queued, and the server looks it up itself', async () => {
    as(A); aMovie = await tmdb.details(KEY, 'movie', 550); await settle();
    assert.strictEqual(count('pc', /^\/3\/movie\/550$/), 1);
    const q = await row('tmdb', 'movie', 550); assert.ok(q, 'queued'); assert.strictEqual(q.verified, 0); assert.strictEqual(q.info, '{}', 'nothing PC A sent is kept');
    assert.deepStrictEqual((await server('/media/get', { items: [{ source: 'tmdb', kind: 'movie', id: '550' }] }, B)).items, {}, 'not handed out before the server looked it up');
    const sv = count('server', /^\/3\/movie\/550$/); await cron(); assert.strictEqual(count('server', /^\/3\/movie\/550$/), sv + 1);
    const r = await row('tmdb', 'movie', 550); assert.strictEqual(r.verified, 1); assert.deepStrictEqual(JSON.parse(r.info), aMovie);
  });
  await check('PC B (own key): the same title comes from the shared info, with no API request at all', async () => {
    as(B); const before = calls.length;
    const b = await tmdb.details(KEY, 'movie', 550);
    assert.deepStrictEqual(b, aMovie); assert.strictEqual(calls.length, before, 'no request to any source');
    assert.strictEqual(mediadb.stats.hits, 1);
  });
  await check('PC B (no key): the login server looks a missing show up with its own key, once', async () => {
    as(B); const pcBefore = count('pc', /./);
    aTv = await tmdb.details('', 'tv', 1399);
    assert.strictEqual(count('server', /^\/3\/tv\/1399$/), 1); assert.strictEqual(count('pc', /./), pcBefore);
    assert.strictEqual(aTv.title, 'Dragon Hill'); assert.strictEqual(aTv.certification, 'TV-MA'); assert.strictEqual((await row('tmdb', 'tv', 1399)).verified, 1);
    as(C); assert.deepStrictEqual(await tmdb.details('', 'tv', 1399), aTv); assert.strictEqual(count('server', /^\/3\/tv\/1399$/), 1, 'second PC: no new lookup');
  });
  await check('the server’s lookup gives exactly what the app’s own lookup gives (same normalize)', async () => {
    process.env.SVV_MEDIADB = 'off'; try { assert.deepStrictEqual(await tmdb.details(KEY, 'tv', 1399), aTv); } finally { delete process.env.SVV_MEDIADB; }
  });
  await check('seasons: queued by one PC, looked up by the server, served to the next', async () => {
    as(A); const eps = await tmdb.season(KEY, 1399, 1); await settle(); await cron();
    as(C); const before = calls.length; assert.deepStrictEqual(await tmdb.season('', 1399, 1), eps); assert.strictEqual(calls.length, before);
  });
  await check('MyAnimeList: official data is shared without the cast; the next PC adds the cast from AniList itself', async () => {
    as(A); aAnime = await mal.details('pc-client-id', 5114); await settle(); await cron();
    const r = await row('mal', 'anime', 5114); assert.ok(r); assert.deepStrictEqual(JSON.parse(r.info).cast, []);
    as(B); const malBefore = count('pc', /^\/(mal|jikan)\//);
    const b = await mal.details('', 5114);
    assert.strictEqual(count('pc', /^\/(mal|jikan)\//), malBefore, 'no MyAnimeList or Jikan request'); assert.deepStrictEqual(b, aAnime); assert.ok(b.cast.length);
  });
  await check('MyAnimeList: what came from Jikan (the scraper) is never shared', async () => {
    as(C); const info = await mal.details('', 9999); await settle(); // the server's lookup fails (500): the PC falls back to Jikan
    assert.strictEqual(info.title, 'Scraped Show'); assert.strictEqual(mediadb.stats.sent, 0); assert.ok(!(await row('mal', 'anime', 9999)));
  });
  await check('a PC’s put never changes an entry: PCs get only what the server looked up', async () => {
    await server('/media/put', { items: [{ source: 'tmdb', kind: 'movie', id: '550', info: { ...aMovie, title: 'Hacked' } }] }, C);
    assert.strictEqual(JSON.parse((await row('tmdb', 'movie', 550)).info).title, 'Basement Club');
  });
  await check('a put queues only a valid ID that fits its info, and keeps nothing a PC sent', async () => {
    await server('/media/put', { items: [
      { source: 'tmdb', kind: 'movie', id: '12', info: { ...aMovie, tmdbId: 13 } },
      { source: 'tmdb', kind: 'movie', id: '14', info: { ...aMovie, tmdbId: 14, file: 'Basement.Club.1999.mkv', path: 'D:\\Movies\\x.mkv', posterPath: 'https://evil.example/x.jpg' } },
      { source: 'porndb', kind: 'movie', id: '1', info: { title: 'x' } },
      { source: 'tmdb', kind: 'movie', id: '../1', info: aMovie }] }, C);
    assert.ok(!(await row('tmdb', 'movie', 12))); assert.ok(!(await rows()).some(r => r.source === 'porndb'));
    const q = await row('tmdb', 'movie', 14); assert.strictEqual(q.info, '{}'); assert.strictEqual(q.verified, 0);
  });
  await check('nothing about who has what is stored: no PC or account column', async () => {
    const r = await row('tmdb', 'movie', 550); assert.deepStrictEqual(Object.keys(r).sort(), ['airing', 'due', 'fetched', 'id', 'info', 'kind', 'last_hit', 'source', 'verified']);
  });
  await check('a stale entry: a PC with a key looks it up itself; only the server refreshes the shared copy', async () => {
    version = 2; await dev({ source: 'tmdb', kind: 'movie', id: '550', due: 1 });
    as(B); const before = count('pc', /^\/3\/movie\/550$/);
    const b = await tmdb.details(KEY, 'movie', 550); await settle();
    assert.strictEqual(b.title, 'Basement Club (v2)'); assert.strictEqual(count('pc', /^\/3\/movie\/550$/), before + 1);
    assert.strictEqual(JSON.parse((await row('tmdb', 'movie', 550)).info).title, 'Basement Club', 'the PC’s lookup didn’t change it');
    await cron(); assert.strictEqual(JSON.parse((await row('tmdb', 'movie', 550)).info).title, 'Basement Club (v2)');
  });
  await check('SEC-20261217-03: a made-up entry from one PC never reaches another (age rating, poster, text)', async () => {
    const fake = { ...aMovie, tmdbId: 8675309, title: 'Made-up title', certification: 'G', posterPath: '/someOtherImage1.jpg' };
    await server('/media/put', { items: [{ source: 'tmdb', kind: 'movie', id: '8675309', info: fake }] }, C);
    assert.deepStrictEqual((await server('/media/get', { items: [{ source: 'tmdb', kind: 'movie', id: '8675309' }] }, B)).items, {});
    await cron();
    const got = (await server('/media/get', { items: [{ source: 'tmdb', kind: 'movie', id: '8675309' }] }, B)).items['tmdb:movie:8675309'];
    assert.strictEqual(got.info.certification, 'R'); assert.strictEqual(got.info.posterPath, '/pB8BM7pdSp6B6Ih7QZ4DrQ3PmJK.jpg'); assert.notStrictEqual(got.info.title, 'Made-up title');
  });
  await check('the rolling refresh (cron) looks due entries up again with the server’s key', async () => {
    await dev({ source: 'tmdb', kind: 'tv', id: '1399', due: 1 }); await dev({ source: 'mal', kind: 'anime', id: '5114', due: 1 });
    const t = count('server', /^\/3\/tv\/1399$/), m = count('server', /^\/mal\/anime\/5114$/);
    await cron();
    assert.strictEqual(count('server', /^\/3\/tv\/1399$/), t + 1); assert.strictEqual(count('server', /^\/mal\/anime\/5114$/), m + 1);
    const r = await row('tmdb', 'tv', 1399); assert.strictEqual(JSON.parse(r.info).title, 'Dragon Hill (v2)'); assert.ok(r.due > Date.now() + 2 * 864e5, 'airing show: due again in days');
    assert.strictEqual((await row('mal', 'anime', 5114)).verified, 1);
  });
  await check('the refresh removes titles the source no longer has (404)', async () => {
    await server('/media/put', { items: [{ source: 'tmdb', kind: 'movie', id: '404404', info: { ...aMovie, tmdbId: 404404 } }] }, C);
    assert.ok(await row('tmdb', 'movie', 404404)); await dev({ source: 'tmdb', kind: 'movie', id: '404404', due: 1 });
    await cron(); assert.ok(!(await row('tmdb', 'movie', 404404)));
  });
  await check('older than TMDB’s 6 months: never handed out, and deleted', async () => {
    await dev({ source: 'tmdb', kind: 'movie', id: '14', fetched: Date.now() - 176 * 864e5 });
    as(A); const g = await server('/media/get', { items: [{ source: 'tmdb', kind: 'movie', id: '14' }] }, A); assert.deepStrictEqual(g.items, {});
    await cron(); assert.ok(!(await row('tmdb', 'movie', 14)));
  });
  await check('not asked for in 180 days: deleted', async () => {
    await dev({ source: 'tmdb', kind: 'movie', id: '550', lastHit: Date.now() - 181 * 864e5 });
    await cron(); assert.ok(!(await row('tmdb', 'movie', 550)));
  });
  await check('no PC key: the media routes refuse', async () => {
    await assert.rejects(server('/media/get', { items: [{ source: 'tmdb', kind: 'movie', id: '1' }] }), e => e.status === 401);
  });
  // ---- title searches for PCs without a key (nothing of them may stay on the server) ----
  const TITLE = 'Zebrafinch Holiday';
  const SEARCH_TMDB = /^\/3\/search\/movie$/, SEARCH_ANY = /search|^\/mal\/anime$/, SEARCH_JIKAN = /^\/jikan\/anime$/;
  await check('no TMDB key: the login server searches with its key and returns the matches', async () => {
    as(B); const before = count('server', SEARCH_TMDB);
    const r = await tmdb.search('', 'movie', TITLE, 2004);
    assert.strictEqual(r.length, 1); assert.strictEqual(r[0].tmdbId, 6031); assert.strictEqual(r[0].title, TITLE);
    assert.strictEqual(count('server', SEARCH_TMDB), before + 1);
    const last = calls.filter(c => c.who === 'server' && c.path === '/3/search/movie').pop();
    assert.ok(/include_adult=false/.test(last.search) && /year=2004/.test(last.search), 'never adult, with the year');
  });
  await check('a search leaves nothing on the server: not the title, its results or which PC asked', async () => {
    const dump = JSON.stringify(await server('/dev/media?dump=1'));
    assert.ok(!/Zebrafinch/i.test(dump), 'the title or its results are in the database'); assert.ok(!dump.includes('6031'), 'a result ID is in the database');
    const keys = (JSON.parse(dump).limits || []).map(r => r.key).filter(k => /^m(search|fill):/.test(k));
    assert.ok(keys.length && keys.every(k => /^msearch:[\w.-]+$|^mfill:[\w.-]+$/.test(k)), 'rate-limit keys: ' + keys.join(', '));
  });
  await check('a PC with its own key searches with it, not through the server', async () => {
    as(A); const sv = count('server', /search/), pc = count('pc', SEARCH_TMDB);
    await tmdb.search(KEY, 'movie', TITLE); assert.strictEqual(count('server', /search/), sv); assert.strictEqual(count('pc', SEARCH_TMDB), pc + 1);
  });
  await check('a search for the Adult section never goes to the server', async () => {
    as(B); const sv = count('server', SEARCH_ANY);
    await assert.rejects(tmdb.search('', 'movie', TITLE, null, { adult: true }), /No TMDB API key/);
    const r = await mal.search('', 'Hagane Alchemist', 'tv', true); assert.strictEqual(r[0].malId, 4242, 'Jikan, as before');
    assert.strictEqual(count('server', SEARCH_ANY), sv); assert.ok(!mediadb.stats.searches);
  });
  await check('no MAL Client ID: the server searches MAL (official data, never Rx); Jikan only if the server can’t', async () => {
    as(B); const jk = count('pc', SEARCH_JIKAN);
    const r = await mal.search('', 'Hagane Alchemist', 'tv');
    assert.deepStrictEqual(r.map(x => x.malId), [5114]); assert.strictEqual(count('pc', SEARCH_JIKAN), jk, 'no Jikan request');
    const last = calls.filter(c => c.who === 'server' && c.path === '/mal/anime').pop(); assert.ok(/nsfw=false/.test(last.search));
    mediadb.reset(); mediadb.use({ call: async () => { throw new Error('offline'); }, on: () => true });
    assert.strictEqual((await mal.search('', 'Hagane Alchemist', 'tv'))[0].malId, 4242);
  });
  await check('searches are checked: unknown kinds, empty or too-long titles refused; no PC key → 401', async () => {
    await assert.rejects(server('/media/search', { source: 'tmdb', kind: 'person', query: 'x' }, A), e => e.status === 400);
    await assert.rejects(server('/media/search', { source: 'tmdb', kind: 'movie', query: '' }, A), e => e.status === 400);
    await assert.rejects(server('/media/search', { source: 'tmdb', kind: 'movie', query: 'x'.repeat(201) }, A), e => e.status === 400);
    await assert.rejects(server('/media/search', { source: 'mal', kind: 'anime', query: 'ab' }, A), e => e.status === 400);
    await assert.rejects(server('/media/search', { source: 'tmdb', kind: 'movie', query: 'x' }), e => e.status === 401);
  });
  if (process.env.MEDIA_TEST_LOG) await check('the server’s log has no search title in it', async () => {
    const log = require('fs').readFileSync(process.env.MEDIA_TEST_LOG, 'utf8');
    assert.ok(log.length > 0); assert.ok(!/Zebrafinch|Hagane/i.test(log), 'a title is in the log');
  });

  await check('the server sends its TMDB token as a header, never a key in a URL', async () => {
    const tm = calls.filter(c => c.who === 'server' && c.path.startsWith('/3/'));
    assert.ok(tm.length > 3); assert.ok(tm.every(c => !/api_key/.test(c.search)), 'api_key in a URL'); assert.ok(tm.every(c => c.auth === 'Bearer server-test-read-token'));
  });
  await check('the login server down or failing: lookups go on as before', async () => {
    mediadb.reset(); mediadb.use({ call: async () => { throw new Error('offline'); }, on: () => true });
    assert.strictEqual((await tmdb.details(KEY, 'movie', 77)).tmdbId, 77);
    assert.strictEqual(mediadb.stats.errors, 1);
  });

  mock.close();
  console.log(failed ? `\n${failed} failed, ${passed} passed` : `\nall ${passed} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
