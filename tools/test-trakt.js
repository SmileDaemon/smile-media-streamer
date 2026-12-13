'use strict';
// node tools/test-trakt.js: Trakt sign-in with a public app (Client ID, no secret) and an older one (with a secret),
// against a stand-in Trakt on this PC. Made-up keys only.
process.env.TRAKT_BASE = 'http://127.0.0.1:0'; // replaced below once the stand-in has a port
const http = require('http'), assert = require('assert');
const seen = [];
const fake = http.createServer((req, res) => {
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    const body = b ? JSON.parse(b) : null; seen.push({ path: req.url, body, apiKey: req.headers['trakt-api-key'] });
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(o ? JSON.stringify(o) : ''); };
    if (req.url === '/oauth/device/code') return json(200, { device_code: 'dev', user_code: 'ABCD1234', verification_url: 'https://trakt.tv/activate', expires_in: 600, interval: 0.05 });
    if (req.url === '/oauth/device/token') return seen.filter(x => x.path === req.url).length < 2 ? json(400) : json(200, { access_token: 'acc', refresh_token: 'ref', expires_in: 1 });
    if (req.url === '/oauth/token') return json(200, { access_token: 'acc2', refresh_token: 'ref2', expires_in: 7776000 });
    if (req.url === '/users/settings') return json(200, { user: { username: 'someone' } });
    if (req.url === '/oauth/revoke') return json(200);
    if (req.url === '/scrobble/stop') return json(201, {});
    json(404);
  });
});
const ID = 'a'.repeat(64), SECRET = 'b'.repeat(64);
(async () => {
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  process.env.TRAKT_BASE = `http://127.0.0.1:${fake.address().port}`;
  const { createTrakt } = require('../lib/trakt');
  const { withBuiltinKeys } = require('../lib/builtin-keys');
  async function run(label, config, admin) {
    seen.length = 0;
    const userdata = {}, sent = [];
    const t = createTrakt({ config, userdata, meta: {}, ud: u => (userdata[u] ||= {}), save() {}, infoCached: () => null, getVideo: () => null, userCanSee: () => true, categoryOf: () => 'movies', isAdmin: u => u === 'admin', allVideos: () => [],
      send: (res, s, o) => sent.push({ s, o }), readJson: async req => req.body });
    const go = async (method, p, body, user = 'admin') => { sent.length = 0; await t.handle({ body }, {}, { p, method, session: { user } }); return sent[0]; };
    if (admin) { const r = await go('POST', '/api/trakt/app', admin); assert.strictEqual(r.s, 200, label + ': saving ' + JSON.stringify(r.o)); }
    assert.strictEqual((await go('GET', '/api/trakt')).o.configured, true, label + ': configured');
    const c = await go('POST', '/api/trakt/connect'); assert.strictEqual(c.s, 200, label + ': connect'); assert.strictEqual(c.o.pending.user_code, 'ABCD1234');
    for (let i = 0; i < 60 && !(await go('GET', '/api/trakt')).o.linked; i++) await new Promise(r => setTimeout(r, 50));
    const st = (await go('GET', '/api/trakt')).o; assert(st.linked && st.username === 'someone', label + ': linked ' + JSON.stringify(st));
    userdata.admin.trakt.expires_at = Date.now(); // make the next call refresh the token
    const v = { id: 'v1', name: 'Film', parsed: { title: 'Film', year: 2000 } };
    t.onProgress.call(null, 'admin', v, 0); // no duration: nothing sent; refresh is tested through onRating instead
    await t.onRating('admin', v, 4);
    await go('POST', '/api/trakt/disconnect'); await new Promise(r => setTimeout(r, 100));
    const by = p => seen.filter(x => x.path === p).map(x => x.body);
    return { device: by('/oauth/device/token'), refresh: by('/oauth/token'), revoke: by('/oauth/revoke'), code: by('/oauth/device/code'), keys: [...new Set(seen.map(x => x.apiKey))] };
  }
  // 1. public app saved in Settings: Client ID only
  let r = await run('public app', {}, { clientId: ID, clientSecret: '' });
  for (const b of [...r.device, ...r.refresh, ...r.revoke, ...r.code]) { assert.strictEqual(b.client_id, ID); assert(!('client_secret' in b), 'no secret sent: ' + JSON.stringify(b)); }
  assert(r.device.length >= 2 && r.refresh.length === 1 && r.revoke.length === 1, 'all calls made ' + JSON.stringify([r.device.length, r.refresh.length, r.revoke.length]));
  assert.deepStrictEqual(r.keys, [ID]);
  console.log('public app (Client ID only, saved in Settings): sign-in, refresh and unlink work, no secret sent');
  // 2. older app with a secret: still sent
  r = await run('older app', {}, { clientId: ID, clientSecret: SECRET });
  for (const b of [...r.device, ...r.refresh, ...r.revoke]) assert.strictEqual(b.client_secret, SECRET);
  console.log('older app (with a secret): the secret is still sent');
  // 3. built-in Client ID only (lib/builtin-keys.json with traktClientId and no secret)
  r = await run('built-in', withBuiltinKeys({}, { trakt: { clientId: ID } }), null);
  for (const b of [...r.device, ...r.refresh, ...r.revoke]) assert(!('client_secret' in b));
  console.log('built-in Client ID only: works the same');
  // 4. what Settings accepts
  const t = createTrakt({ config: {}, userdata: {}, meta: {}, ud: () => ({}), save() {}, isAdmin: () => true, send: (res, s, o) => (t.last = { s, o }), readJson: async q => q.body });
  for (const [body, want] of [[{ clientId: ID }, 200], [{ clientId: 'Ab3_x-9QzLm2' }, 200], [{ clientId: ' ' + ID + ' ' }, 200], [{ clientId: ID, clientSecret: 'short' }, 400], [{ clientId: 'nope' }, 400], [{ clientId: 'has space in it' }, 400], [{ clientId: 'x'.repeat(201) }, 400], [{ clientSecret: SECRET }, 400]]) {
    await t.handle({ body }, {}, { p: '/api/trakt/app', method: 'POST', session: { user: 'admin' } });
    assert.strictEqual(t.last.s, want, JSON.stringify(body) + ' → ' + JSON.stringify(t.last.o));
  }
  console.log('Settings: a Client ID alone is accepted, in the old (64 hex) or a newer format; a malformed secret or ID is refused');
  console.log('trakt: all checks passed');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => fake.close());
