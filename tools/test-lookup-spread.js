'use strict';
// Test for spreading info lookups across linked PCs (lib/peerlookups.js + lib/builtin-keys.js ownLookup).
// Runs on its own: a stand-in TMDB server on localhost and several "PCs" in this one process, each with its own copy of
// the modules (its own counters), linked through a stand-in peerFetch. No real keys, no data folder, no network.
//   node tools/test-lookup-spread.js
process.env.SVV_TEST_NO_BUILTIN_KEYS = '1';
const http = require('http');
const path = require('path');
const assert = require('assert');
const LIB = path.join(__dirname, '..', 'lib');

let failed = 0;
const check = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); } };

// ---- stand-in TMDB: answers every request, remembers which key asked ----
const seen = [];
const tmdb = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); seen.push(u.searchParams.get('api_key'));
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ page: 1, results: [{ id: 7, title: u.searchParams.get('query') || 'x' }] }));
});

// ---- one PC: fresh copies of the modules, so each has its own counters ----
function makePC(id, key, peers) {
  for (const k of Object.keys(require.cache)) if (k.startsWith(LIB)) delete require.cache[k];
  const keys = require(path.join(LIB, 'builtin-keys'));
  const tmdbLib = require(path.join(LIB, 'tmdb'));
  const { createPeerLookups } = require(path.join(LIB, 'peerlookups'));
  keys.DAILY.tmdb = 40; // small budget for the test: spreading starts after 10 of this PC's own lookups
  const config = keys.withBuiltinKeys({ ...(key ? { tmdbKey: key } : {}), peers });
  const pc = { id, key, config, keys, tmdbLib, down: false, busy: false };
  const ctx = { config, send: (res, code, body) => { res.code = code; res.body = body; }, readJson: async req => req.body };
  pc.lookups = createPeerLookups(ctx, { rules: () => ({ lookups: true }), peerFetch: (peer, p, opts = {}) => fetchPeer(peer, p, opts) });
  return pc;
}
const pcs = new Map();
async function fetchPeer(peer, p, opts) { // B → A, as if over the network
  const a = pcs.get(peer.id);
  if (!a || a.down) throw new Error('offline');
  if (a.busy && p === '/peer/lookup') return new Response(JSON.stringify({ error: 'busy' }), { status: 429 });
  const req = { body: opts.body ? JSON.parse(opts.body) : null }, res = {};
  const handled = await a.lookups.handlePeer(req, res, { p, method: opts.method || 'GET', c: { id: 'client-' + peer.id } });
  if (!handled) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(res.body), { status: res.code, headers: { 'content-type': 'application/json' } });
}
const K = c => c.repeat(32); // 32 hex characters: TMDB v3 key form (sent as api_key)

(async () => {
  await new Promise(r => tmdb.listen(0, '127.0.0.1', r));
  process.env.TMDB_BASE = `http://127.0.0.1:${tmdb.address().port}/3`;

  const A1 = makePC('a1', K('a'), []); pcs.set('a1', A1);
  const A2 = makePC('a2', K('c'), [{ id: 'b', name: 'B' }]); pcs.set('a2', A2);
  const B = makePC('b', K('b'), [{ id: 'a1', name: 'A1' }, { id: 'a2', name: 'A2' }]); pcs.set('b', B);
  const C = makePC('c', '', [{ id: 'a1', name: 'A1' }, { id: 'a2', name: 'A2' }]); pcs.set('c', C);
  for (let i = 0; i < 15; i++) await A1.tmdbLib.call(A1.config.tmdbKey, '/search/movie', { query: 'a1 own ' + i, include_adult: 'false' });
  await A2.lookups.refresh(); await B.lookups.refresh(); await C.lookups.refresh();

  check('A1 counted its own 15 lookups', () => assert.strictEqual(A1.keys.ownLeft('tmdb'), 25));
  check('GET /peer/lookups reports what is left', () => assert.deepStrictEqual(B.keys.budget().tmdb.peers.map(x => [x.name, x.left]), [['A1', 25], ['A2', 40]]));

  // B: its first 10 lookups use its own key
  seen.length = 0;
  for (let i = 0; i < 10; i++) await B.tmdbLib.call(B.config.tmdbKey, '/search/movie', { query: 'b ' + i, include_adult: 'false' });
  check('below its share, B uses its own key', () => assert.deepStrictEqual([...new Set(seen)], [K('b')]));
  check('B counted 10', () => assert.strictEqual(B.keys.ownLeft('tmdb'), 30));

  // past its share: A2 (40 left) has more than B (30); A1 (25) has less
  seen.length = 0;
  const r = await B.tmdbLib.call(B.config.tmdbKey, '/search/movie', { query: 'spread me', include_adult: 'false' });
  check('past its share, B’s lookup went to A2 (most left)', () => assert.deepStrictEqual(seen, [K('c')]));
  check('the answer came back', () => assert.strictEqual(r.results[0].title, 'spread me'));
  check('B’s own count did not grow', () => assert.strictEqual(B.keys.ownLeft('tmdb'), 30));
  check('A2 counted the lookup it answered', () => assert.strictEqual(A2.keys.ownLeft('tmdb'), 39));

  // A2 answering B never hands it on (A2 is linked to B, which has its own key)
  check('answering a linked PC used A2’s own key, not a third PC', () => assert.ok(!seen.includes(K('b'))));

  // a cached answer is free
  seen.length = 0;
  await B.tmdbLib.call(B.config.tmdbKey, '/search/movie', { query: 'spread me', include_adult: 'false' });
  check('the same lookup again comes from B’s cache', () => assert.strictEqual(seen.length, 0));

  // a key being tested in Settings (not this PC's saved key) is never spread
  seen.length = 0;
  await B.tmdbLib.call(K('d'), '/search/movie', { query: 'testing a key', include_adult: 'false' });
  check('a key being tested goes straight to TMDB', () => assert.deepStrictEqual(seen, [K('d')]));

  // the chosen PC is off: B falls back to its own key
  A2.down = true; seen.length = 0;
  await B.tmdbLib.call(B.config.tmdbKey, '/search/movie', { query: 'a2 is off', include_adult: 'false' });
  check('when the PC with the most left is off, B uses its own key', () => assert.deepStrictEqual(seen, [K('b')]));
  A2.down = false;

  // a PC at its limit (429) rests for 10 minutes
  A2.busy = true; seen.length = 0;
  await C.tmdbLib.call(C.config.tmdbKey, '/search/movie', { query: 'c first', include_adult: 'false' });
  check('keyless C: A2 at its limit, A1 answered', () => assert.deepStrictEqual(seen, [K('a')]));
  check('A2 is resting for C', () => assert.ok(C.keys.budget().tmdb.peers.find(x => x.name === 'A2').resting));
  A2.busy = false; seen.length = 0;
  await C.tmdbLib.call(C.config.tmdbKey, '/search/movie', { query: 'c second', include_adult: 'false' });
  check('while A2 rests, C keeps asking A1', () => assert.deepStrictEqual(seen, [K('a')]));

  // a lookup a linked PC may not make (not in the fixed list) is never spread
  seen.length = 0;
  await B.tmdbLib.call(B.config.tmdbKey, '/search/person', { query: 'not allowed' });
  check('a lookup outside the fixed list stays on B’s own key', () => assert.deepStrictEqual(seen, [K('b')]));

  // Adult results stay off when spread
  check('include_adult=true is refused for linked PCs', () => assert.strictEqual(B.lookups.allowed('tmdb', '/search/movie', { query: 'x', include_adult: 'true' }), null));

  // A2 past its own share, with B (more left) linked: A2's own lookups spread to B, but what it answers for C never does
  for (let i = 0; i < 14; i++) await A2.tmdbLib.call(A2.config.tmdbKey, '/search/movie', { query: 'a2 own ' + i, include_adult: 'false', }, { spread: false });
  await A2.lookups.refresh(); A2.lookups.forget('b'); await A2.lookups.refresh();
  seen.length = 0;
  await A2.tmdbLib.call(A2.config.tmdbKey, '/search/movie', { query: 'a2 spreads', include_adult: 'false' });
  check('A2 past its share spreads its own lookup to B', () => assert.deepStrictEqual(seen, [K('b')]));
  seen.length = 0;
  for (const p of C.config.peers) C.lookups.forget(p.id);
  C.config.peers = [{ id: 'a2', name: 'A2' }]; await C.lookups.refresh();
  await C.tmdbLib.call(C.config.tmdbKey, '/search/movie', { query: 'c asks a2', include_adult: 'false' });
  check('A2 answering C uses its own key, never B’s', () => assert.deepStrictEqual(seen, [K('c')]));

  // the budget for Settings carries numbers and names only
  check('budget() has no key values', () => { const s = JSON.stringify(B.keys.budget()); for (const c of ['a', 'b', 'c']) assert.ok(!s.includes(K(c))); });

  tmdb.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
