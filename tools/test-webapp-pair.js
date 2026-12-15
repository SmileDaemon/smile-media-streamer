'use strict';
// API checks for the iPhone web app pairing (/api/webapp/pair, /api/webapp/redeem). Runs against a test server you
// start yourself, from source, with its own data folders, e.g. (bash):
//   PORT=8474 VB_DATA=<scratch>/data VB_ACCOUNTS=<scratch>/appdata VB_LOGIN_SERVER=off SVV_TEST_WEBAPP_ADDRESS=http://localhost:8474 node server.js
// Then create the first account "parent" with password "webapp-test-8474" (the setup page), and run:
//   node tools/test-webapp-pair.js            (WEBAPP_TEST_BASE=http://127.0.0.1:<port> for another port)
// It turns two-step sign-in on and off again for that account and adds a kid account "kiddo". Never point it at real data.
const assert = require('assert');
const totp = require('../lib/totp');
const base = process.env.WEBAPP_TEST_BASE || 'http://127.0.0.1:8474', PW = 'webapp-test-8474';
let failed = 0;
const check = async (n, f) => { try { await f(); console.log('ok   ' + n); } catch (e) { failed++; console.log('FAIL ' + n + ': ' + e.message); } };
async function call(p, { body, ck = '', headers = {} } = {}) {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie: ck, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); return { status: r.status, ck: sc ? sc.split(';')[0] : '', j: await r.json().catch(() => ({})) };
}
const away = { 'x-forwarded-for': '192.168.1.50' }; // looks like a phone on the home network (not this PC)
(async () => {
  const me = (await call('/api/login', { body: { username: 'parent', password: PW } })).ck;
  assert.ok(me, 'login');
  let pair;
  await check('a grown-up makes a pairing (secret, name, addresses)', async () => { const r = await call('/api/webapp/pair', { body: {}, ck: me }); assert.strictEqual(r.status, 200); pair = r.j; assert.match(pair.secret, /^[A-Za-z0-9_-]{43}$/); assert.ok(pair.addresses.length && pair.expires - Date.now() > 9 * 60000); });
  await check('not signed in: no pairing', async () => assert.strictEqual((await call('/api/webapp/pair', { body: {} })).status, 401));
  let phone;
  await check('the phone redeems it and is signed in', async () => { const r = await call('/api/webapp/redeem', { body: { secret: pair.secret }, headers: away }); assert.strictEqual(r.status, 200); phone = r.ck; assert.ok(phone); assert.strictEqual((await call('/api/account/security', { ck: phone })).status, 200); });
  await check('the same secret again is refused (one use)', async () => assert.strictEqual((await call('/api/webapp/redeem', { body: { secret: pair.secret }, headers: away })).status, 401));
  await check('a made-up or malformed secret is refused', async () => { for (const s of ['x'.repeat(43), 'short', 42, null]) assert.strictEqual((await call('/api/webapp/redeem', { body: { secret: s }, headers: away })).status, 401); });
  await check('it is in the sign-in history as "iPhone web app pairing"', async () => { const r = await call('/api/account/security', { ck: me }); assert.ok(r.j.signins.some(s => s.method === 'iPhone web app pairing' && s.ok)); });
  await check('"Sign out all other devices" signs the phone out', async () => { const r = await call('/api/sessions/others', { body: {}, ck: me }); assert.ok(r.j.signedOut >= 1); assert.strictEqual((await call('/api/account/security', { ck: phone })).status, 401); });

  await check('a pairing not used yet stops working after "Sign out all other devices"', async () => {
    const w = (await call('/api/webapp/pair', { body: {}, ck: me })).j; await call('/api/sessions/others', { body: {}, ck: me });
    assert.strictEqual((await call('/api/webapp/redeem', { body: { secret: w.secret }, headers: away })).status, 401);
  });
  await check('every request gives a new QR code, and only the newest one works', async () => {
    const a = (await call('/api/webapp/pair', { body: {}, ck: me })).j, b = (await call('/api/webapp/pair', { body: {}, ck: me })).j;
    assert.notStrictEqual(a.secret, b.secret);
    assert.strictEqual((await call('/api/webapp/redeem', { body: { secret: a.secret }, headers: away })).status, 401, 'the earlier code still worked');
    const r = await call('/api/webapp/redeem', { body: { secret: b.secret }, headers: away }); assert.strictEqual(r.status, 200, JSON.stringify(r.j));
    await call('/api/sessions/others', { body: {}, ck: me }); // sign that phone out again for the checks below
  });

  // two-step sign-in
  const setup = await call('/api/2fa/setup', { body: { currentPassword: PW }, ck: me });
  const en = await call('/api/2fa/enable', { body: { code: totp.codeAt(setup.j.secret, Math.floor(Date.now() / 30000)) }, ck: me });
  await check('two-step sign-in turned on for the test account', () => assert.strictEqual(en.status, 200, JSON.stringify(en.j)));
  const p2 = (await call('/api/webapp/pair', { body: {}, ck: me })).j;
  let ticket;
  await check('with two-step on, redeeming asks for the code (no cookie yet)', async () => { const r = await call('/api/webapp/redeem', { body: { secret: p2.secret }, headers: away }); assert.ok(r.j.needsCode && r.j.ticket && !r.ck, JSON.stringify(r.j)); ticket = r.j.ticket; });
  await check('a wrong code is refused', async () => assert.strictEqual((await call('/api/login/2fa', { body: { ticket, code: '000000' }, headers: away })).status, 401));
  await check('the right code signs the phone in', async () => {
    await new Promise(r => setTimeout(r, 31000)); // the code used to turn it on can't be used again: wait for the next one
    const r = await call('/api/login/2fa', { body: { ticket, code: totp.codeAt(setup.j.secret, Math.floor(Date.now() / 30000)) }, headers: away }); assert.strictEqual(r.status, 200, JSON.stringify(r.j)); assert.ok(r.ck);
  });
  await call('/api/2fa/disable', { body: { currentPassword: PW }, ck: me });

  // kids
  const mk = await call('/api/users', { body: { username: 'kiddo', password: 'kid-pass-12345', role: 'kid', birthDate: '2016-01-01' }, ck: me });
  await check('a kid account can’t make a pairing', async () => { assert.ok(mk.status === 200 || mk.j.error?.includes('exists'), JSON.stringify(mk.j)); const kid = (await call('/api/login', { body: { username: 'kiddo', password: 'kid-pass-12345' } })).ck; assert.strictEqual((await call('/api/webapp/pair', { body: {}, ck: kid })).status, 403); });
  console.log(failed ? `\n${failed} failed` : '\nall passed'); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
