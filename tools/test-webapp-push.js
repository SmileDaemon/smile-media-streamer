'use strict';
// Checks the iPhone web app's new-episode notifications (Web Push: lib/webpush.js, server.js pushNewEpisode,
// /api/webapp/push) end to end, without an iPhone or the internet:
//   node tools/test-webapp-push.js
// It starts its own server from source (node server.js, a free port) with scratch data folders in the temp folder,
// VB_LOGIN_SERVER=off and no built-in keys, plus a local mock push service that checks the VAPID signature and
// decrypts each message like a phone would. Two tiny made-up "episodes" are added: one show matched online (a seeded
// TMDB info entry), one home video (no match). Opens no windows; the scratch folders are removed at the end.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');

let failed = 0;
const check = async (n, f) => { try { await f(); console.log('ok   ' + n); } catch (e) { failed++; console.log('FAIL ' + n + ': ' + e.message); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(s, 'base64url');
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

// ---- a "phone": its own keys, as PushSubscription would have them ----
function phone() {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { ecdh, auth: crypto.randomBytes(16) };
}
// RFC 8291 receiving side
function decrypt(body, ph) {
  const salt = body.subarray(0, 16), rs = body.readUInt32BE(16), idlen = body[20], as = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  assert.strictEqual(rs, 4096); assert.strictEqual(idlen, 65);
  const ua = ph.ecdh.getPublicKey(), secret = ph.ecdh.computeSecret(as);
  const ikm = hkdf(secret, ph.auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = plain.length - 1; while (end >= 0 && plain[end] === 0) end--;
  assert.strictEqual(plain[end], 2, 'last-record delimiter');
  return JSON.parse(plain.subarray(0, end).toString());
}
function checkVapid(header, publicKey, origin) {
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header || '');
  assert.ok(m, 'Authorization: vapid t=…, k=…');
  assert.strictEqual(m[4], publicKey, 'k is the PC public key');
  const p = unb64u(publicKey), key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33)) }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, unb64u(m[3])), 'ES256 signature');
  const claims = JSON.parse(unb64u(m[2]));
  assert.strictEqual(claims.aud, origin); assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 86400); assert.match(claims.sub, /^(https:|mailto:)/);
}

(async () => {
  // ---- mock push service ----
  const got = []; let answer = 201;
  const mock = http.createServer((req, res) => { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(answer); res.end(); }); });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const MOCK = `http://127.0.0.1:${mock.address().port}`;

  // ---- scratch data and videos ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svv-push-test-'));
  const DATA = path.join(tmp, 'data'), VIDS = path.join(tmp, 'videos');
  fs.mkdirSync(DATA, { recursive: true }); fs.mkdirSync(VIDS);
  const ep = (show, n) => fs.writeFileSync(path.join(VIDS, `${show} S01E0${n}.mkv`), crypto.randomBytes(2048));
  ep('Pushtest Show', 1); ep('Backyard Clips', 1);
  // the matched show: an online info entry (as a TMDB lookup would leave it). "Backyard Clips" stays a home video.
  fs.writeFileSync(path.join(DATA, 'tmdb.json'), JSON.stringify({ cache: { 'tv:pushtest show': { tmdbId: 990001, type: 'tv', title: 'Pushtest Show', fetchedAt: Date.now() } } }));

  const port = await new Promise(r => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(port),
    VB_DATA: DATA, VB_ACCOUNTS: path.join(tmp, 'appdata'), VB_LOGIN_SERVER: 'off', SVV_TEST_NO_BUILTIN_KEYS: '1', SVV_TEST_PUSH_ORIGIN: MOCK } });
  let log = ''; srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
  const end = code => { try { srv.kill(); } catch {} mock.close(); setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} process.exit(code); }, 1500); };
  try {
    for (let i = 0; i < 60 && !/running at/.test(log); i++) await sleep(250);
    assert.ok(/running at/.test(log), 'server started:\n' + log.slice(-800));

    async function call(p, { body, ck = '', method } = {}) {
      const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie: ck }, body: body ? JSON.stringify(body) : undefined });
      const sc = r.headers.get('set-cookie'); return { status: r.status, ck: sc ? sc.split(';')[0] : '', j: await r.json().catch(() => ({})) };
    }
    const PW = 'webapp-push-test-1';
    const setup = await call('/api/setup', { body: { username: 'parent', password: PW } });
    assert.ok(setup.status === 200, 'setup ' + JSON.stringify(setup.j));
    const me = (await call('/api/login', { body: { username: 'parent', password: PW } })).ck; assert.ok(me, 'login');
    const ph = (await call('/api/login', { body: { username: 'parent', password: PW } })).ck; // the phone's own sign-in

    const add = await call('/api/dirs', { body: { dir: VIDS }, ck: me }); assert.strictEqual(add.status, 200, JSON.stringify(add.j));
    const vids = (await call('/api/videos', { ck: me })).j.videos || [];
    const e1 = n => vids.find(v => v.name.startsWith(n));
    assert.ok(e1('Pushtest Show') && e1('Backyard Clips'), 'both episodes are in the library');
    for (const n of ['Pushtest Show', 'Backyard Clips']) await call('/api/videos/' + e1(n).id, { method: 'PATCH', body: { position: 300 }, ck: me }); // watched: the user follows both
    await sleep(3000); // the first new-episode check only remembers what's there

    let key, sub;
    const device = phone();
    await check('GET /api/webapp/push gives this PC’s public key (65-byte P-256)', async () => { const r = await call('/api/webapp/push', { ck: ph }); assert.strictEqual(r.status, 200); key = r.j.publicKey; assert.strictEqual(unb64u(key).length, 65); assert.strictEqual(r.j.devices, 0); });
    await check('the same key next time (kept in the data folder)', async () => assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.publicKey, key));
    await check('not signed in: refused', async () => assert.strictEqual((await call('/api/webapp/push', { body: { subscription: {} } })).status, 401));
    await check('an endpoint that isn’t a push service is refused', async () => {
      for (const e of ['https://example.com/x', 'http://192.168.1.10/push', 'https://web.push.apple.com.evil.example/x', 'https://user:pw@web.push.apple.com/x', 'https://web.push.apple.com:8443/x'])
        assert.strictEqual((await call('/api/webapp/push', { body: { subscription: { endpoint: e, keys: { p256dh: b64u(device.ecdh.getPublicKey()), auth: b64u(device.auth) } } }, ck: ph })).status, 400, e);
    });
    await check('bad keys are refused', async () => {
      for (const k of [{ p256dh: 'abc', auth: b64u(device.auth) }, { p256dh: b64u(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)])), auth: b64u(device.auth) }, { p256dh: b64u(device.ecdh.getPublicKey()), auth: 'x' }])
        assert.strictEqual((await call('/api/webapp/push', { body: { subscription: { endpoint: MOCK + '/push/1', keys: k } }, ck: ph })).status, 400);
    });
    sub = { endpoint: MOCK + '/push/1', keys: { p256dh: b64u(device.ecdh.getPublicKey()), auth: b64u(device.auth) } };
    await check('the phone’s subscription is stored', async () => { const r = await call('/api/webapp/push', { body: { subscription: sub }, ck: ph }); assert.strictEqual(r.status, 200, JSON.stringify(r.j)); assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 1); });
    await check('the same subscription again replaces it (still one)', async () => { await call('/api/webapp/push', { body: { subscription: sub }, ck: ph }); assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 1); });

    // new episodes of both shows
    got.length = 0; ep('Pushtest Show', 2); ep('Backyard Clips', 2);
    await call('/api/rescan', { body: {}, ck: me });
    for (let i = 0; i < 60 && !got.length; i++) await sleep(250);
    await sleep(1500); // anything else that would arrive
    await check('a push was sent for the matched show, encrypted, signed, and correct', async () => {
      assert.strictEqual(got.length, 1, `got ${got.length} pushes`);
      const g = got[0];
      assert.strictEqual(g.url, '/push/1'); assert.strictEqual(g.headers['content-encoding'], 'aes128gcm'); assert.ok(+g.headers.ttl > 0); assert.ok(g.headers.urgency);
      checkVapid(g.headers.authorization, key, MOCK);
      const msg = decrypt(g.body, device);
      assert.strictEqual(msg.t, 'Pushtest Show'); assert.strictEqual(msg.b, 'New episode · S01E02'); assert.ok(msg.tag);
      console.log('     decrypted: ' + JSON.stringify(msg));
    });
    await check('the home video (no online match) sent nothing, though it got an in-app notice', async () => {
      const notices = (await call('/api/library/notices', { ck: me })).j.notices || [];
      assert.ok(notices.some(n => n.show === 'Backyard Clips') && notices.some(n => n.show === 'Pushtest Show'), 'both made a notice: ' + JSON.stringify(notices.map(n => n.show)));
      assert.ok(!got.some(g => { try { return decrypt(g.body, device).t === 'Backyard Clips'; } catch { return false; } }));
    });

    // the push service says the subscription is gone
    got.length = 0; answer = 410; ep('Pushtest Show', 3);
    await call('/api/rescan', { body: {}, ck: me });
    for (let i = 0; i < 60 && !got.length; i++) await sleep(250);
    await sleep(800);
    await check('a 410 answer removes the subscription', async () => { assert.strictEqual(got.length, 1); assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 0); });
    answer = 201;

    await check('remove: the phone turns them off', async () => {
      await call('/api/webapp/push', { body: { subscription: sub }, ck: ph });
      const r = await call('/api/webapp/push', { body: { remove: sub.endpoint }, ck: ph }); assert.strictEqual(r.j.removed, 1);
    });
    await check('turning new-episode alerts off removes them', async () => {
      await call('/api/webapp/push', { body: { subscription: sub }, ck: ph });
      await call('/api/library/notices', { body: { enabled: false }, ck: me });
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 0);
      await call('/api/library/notices', { body: { enabled: true }, ck: me });
    });
    await check('"Sign out all other devices" removes the phone’s subscription', async () => {
      await call('/api/webapp/push', { body: { subscription: sub }, ck: ph });
      await call('/api/sessions/others', { body: {}, ck: me });
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 0);
    });
    await check('signing out on the phone removes its subscription', async () => {
      const ph2 = (await call('/api/login', { body: { username: 'parent', password: PW } })).ck;
      await call('/api/webapp/push', { body: { subscription: sub }, ck: ph2 });
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 1);
      await call('/api/logout', { body: {}, ck: ph2 });
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 0);
    });
    // SEC-20261216-03 (b): a password change ends the other sign-ins, and their phones' notifications with them
    const subFor = n => { const d = phone(); return { endpoint: `${MOCK}/push/${n}`, keys: { p256dh: b64u(d.ecdh.getPublicKey()), auth: b64u(d.auth) } }; };
    await check('changing your own password drops the other sign-ins’ subscriptions, keeps this one’s', async () => {
      const ph3 = (await call('/api/login', { body: { username: 'parent', password: PW } })).ck;
      await call('/api/webapp/push', { body: { subscription: subFor('other-phone') }, ck: ph3 });
      await call('/api/webapp/push', { body: { subscription: subFor('this-one') }, ck: me });
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 2);
      const r = await call('/api/password', { body: { current: PW, next: PW + '-changed' }, ck: me }); assert.strictEqual(r.status, 200, JSON.stringify(r.j));
      assert.strictEqual((await call('/api/webapp/push', { ck: me })).j.devices, 1);
      assert.strictEqual((await call('/api/webapp/push', { ck: ph3 })).status, 401, 'the other sign-in ended');
    });
    await check('an admin resetting someone’s password drops all of their subscriptions', async () => {
      const mk = await call('/api/users', { body: { username: 'other', password: 'other-pass-12345', role: 'standard' }, ck: me }); assert.strictEqual(mk.status, 200, JSON.stringify(mk.j));
      const o = (await call('/api/login', { body: { username: 'other', password: 'other-pass-12345' } })).ck;
      await call('/api/webapp/push', { body: { subscription: subFor('other-user') }, ck: o });
      assert.strictEqual((await call('/api/webapp/push', { ck: o })).j.devices, 1);
      const r = await call('/api/users/other', { method: 'PATCH', body: { password: 'other-pass-reset-1' }, ck: me }); assert.strictEqual(r.status, 200, JSON.stringify(r.j));
      const o2 = (await call('/api/login', { body: { username: 'other', password: 'other-pass-reset-1' } })).ck;
      assert.strictEqual((await call('/api/webapp/push', { ck: o2 })).j.devices, 0);
    });
  } catch (e) { failed++; console.log('FAIL ' + e.message); }
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  end(failed ? 1 : 0);
})();
