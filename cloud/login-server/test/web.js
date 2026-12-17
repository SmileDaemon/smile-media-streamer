// Tests for the website's routes (/web/*, used by docs/account.html), run against `wrangler dev` on this PC like
// test/run.js (local database, emails in dev_outbox, a stand-in Google on port 8799). Start the server first, then:
//   node test/web.js [http://127.0.0.1:8787]
// Run it on its own, not at the same time as test/run.js (both use port 8799).
'use strict';
const crypto = require('crypto');
const http = require('http');
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const SITE = 'http://localhost:8080', PAGE = SITE + '/account.html'; // dev mode lets localhost in
let pass = 0, failed = 0;
const ok = (cond, name, extra = '') => { if (cond) pass++; else { failed++; console.log('FAIL', name, extra); } };
const uniq = crypto.randomBytes(4).toString('hex');
let ipN = 0; const newIp = () => `203.0.113.${(crypto.randomBytes(1)[0] % 200) + 20 + (ipN++ % 30)}`;
let IP = newIp();

let lastPost = 0; // when the last POST went out (lastCode)
async function web(path, body, { token, origin = SITE, ip = IP, method = 'POST', headers = {} } = {}) {
  if (method === 'POST') lastPost = Date.now();
  const r = await fetch(BASE + path, { method, redirect: 'manual', headers: { 'content-type': 'application/json',
    ...(origin ? { origin } : {}), 'cf-connecting-ip': ip, ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j: j || {}, text, headers: r.headers };
}
async function pc(path, body, auth) {
  if (body !== undefined) lastPost = Date.now();
  const r = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j: j || {}, text, headers: r.headers };
}
// what the account page (and a PC) does with a password before it leaves
function stretch(password, salt, kdf = 'scrypt:32768:8:1') {
  const [, N, r, p] = kdf.split(':').map(Number);
  return crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N, r, p, maxmem: 128 * N * r * 2 }).toString('base64url');
}
const newSalt = () => crypto.randomBytes(16).toString('hex');
async function keyFor(identifier, password, opts) { const s = await web('/web/salt', { identifier }, opts); return stretch(password, s.j.salt, s.j.kdf); }
// The code in the newest email to that address. Some go out just after the answer (sendLater in src/index.js), so it
// waits up to about 2 seconds for one sent since the last POST, then takes the newest there is.
async function lastCode(to) {
  let m;
  for (let i = 0; i < 30; i++) {
    m = ((await pc('/dev/outbox')).j || []).find(x => x.to_addr === to);
    if (m && m.at >= lastPost - 20) break;
    await new Promise(r => setTimeout(r, 50));
  }
  return m ? (/\b(\d{6})\b/.exec(m.body) || [])[1] : null;
}
let nextIdToken = null;
const fakeGoogle = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    res.writeHead(nextIdToken ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextIdToken ? { id_token: nextIdToken, access_token: 'x' } : { error: 'invalid_grant' }));
  });
});
const idToken = claims => ['e30', Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com',
  exp: Date.now() / 1000 + 600, email_verified: true, ...claims })).toString('base64url'), 'sig'].join('.');
async function googleBack(flow, claims) { // Google signs the person in and sends the browser back to the page
  nextIdToken = idToken(claims);
  const cb = await pc(`/google/callback?state=${flow}&code=gc-${uniq}`);
  return new URL(cb.headers.get('location') || 'http://x/');
}

(async () => {
  await new Promise(r => fakeGoogle.listen(8799, '127.0.0.1', r));

  // ---- only the website's page gets in (CORS) ----
  let r = await web('/web/salt', { identifier: 'x' }, { origin: null });
  ok(r.status === 404 && !r.headers.get('access-control-allow-origin'), 'no Origin: refused', r.status);
  r = await web('/web/salt', { identifier: 'x' }, { origin: 'https://evil.example' });
  ok(r.status === 404 && !r.headers.get('access-control-allow-origin'), 'another site: refused', r.status);
  r = await web('/web/salt', null, { method: 'OPTIONS', headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type, authorization' } });
  ok(r.status === 204 && r.headers.get('access-control-allow-origin') === SITE && /authorization/.test(r.headers.get('access-control-allow-headers') || ''), 'preflight from the site', r.status);
  r = await web('/web/salt', { identifier: 'nobody-' + uniq });
  ok(r.status === 200 && r.headers.get('access-control-allow-origin') === SITE && /^[a-f0-9]{32}$/.test(r.j.salt) && r.j.kdf === 'scrypt:32768:8:1', 'salt for the site', r.text);
  ok((await web('/web/nope', {})).status === 404, 'unknown web route 404');
  ok((await web('/web/salt', {}, { method: 'GET' })).status === 404, 'GET refused');
  ok((await pc('/web/salt', { identifier: 'x' })).status === 404, 'PC-style call without Origin refused');

  // ---- create an account on the website, confirm, sign in ----
  const email = `wendy-${uniq}@example.com`, user = `wendy_${uniq}`, pw = 'website pass 1';
  const salt = newSalt(), key = stretch(pw, salt);
  r = await web('/web/register', { email, username: user, salt, key });
  ok(r.status === 200 && r.j.verify, 'register on the website', r.text);
  r = await web('/web/login', { identifier: email, key });
  ok(r.j.needsVerify && !r.j.token, 'not confirmed yet: no token', r.text);
  ok((await web('/web/verify', { email, code: '000000' })).status === 400, 'wrong code refused');
  r = await web('/web/verify', { email, code: await lastCode(email) });
  ok(r.status === 200 && r.j.ok && !r.j.account, 'email confirmed', r.text);
  r = await web('/web/login', { identifier: user, key: await keyFor(user, pw) });
  ok(r.status === 200 && /^[\w-]{43}$/.test(r.j.token) && r.j.expires > Date.now() + 50 * 60e3 && r.j.expires < Date.now() + 61 * 60e3 && r.j.account.username === user, 'signed in with a token for about an hour', r.text);
  const t1 = r.j.token;

  // the same verifier works on a PC
  const reg = await pc('/pc/register', {}), PC = `PC ${reg.j.pc}.${reg.j.secret}`;
  const ps = await pc('/login/salt', { identifier: email }, PC);
  r = await pc('/login', { identifier: email, key: stretch(pw, ps.j.salt) }, PC);
  ok(r.status === 200 && r.j.account?.email === email, 'a PC signs in with the password set on the website', r.text);

  // ---- the session ----
  r = await web('/web/me', {}, { token: t1 });
  ok(r.status === 200 && r.j.account.email === email && r.j.account.password && !r.j.account.google, '/web/me', r.text);
  ok(!/salt|verifier|google_sub/.test(r.text), 'no secrets in the account info');
  r = await web('/web/me', {});
  ok(r.status === 401 && r.j.signedOut, 'no token: signed out');
  ok((await web('/web/me', {}, { token: 'x'.repeat(43) })).j.signedOut, 'made-up token refused');
  ok((await web('/web/me', {}, { token: t1, origin: 'https://evil.example' })).status === 404, 'token from another site refused');

  // ---- changes need the password again, or an emailed code ----
  r = await web('/web/account/update', { username: 'newname_' + uniq }, { token: t1 });
  ok(r.status === 400, 'username change without the password refused', r.text);
  r = await web('/web/account/update', { username: 'newname_' + uniq, key: await keyFor(email, 'wrong pass') }, { token: t1 });
  ok(r.status === 401 && r.j.remaining >= 0, 'wrong password refused', r.text);
  r = await web('/web/account/update', { username: 'newname_' + uniq, key: await keyFor(email, pw) }, { token: t1 });
  ok(r.status === 200 && r.j.account.username === 'newname_' + uniq, 'username changed with the password', r.text);
  r = await web('/web/account/update', { identifier: 'someone-else@example.com', username: 'hijack_' + uniq, key: await keyFor(email, pw) }, { token: t1 });
  ok(r.status === 200 && r.j.account.email === email, 'an identifier in the body is ignored: only the signed-in account changes', r.text);
  r = await web('/web/code', {}, { token: t1 });
  ok(r.status === 200 && r.j.email === email, 'code for a change emailed', r.text);
  r = await web('/web/account/update', { username: null, code: await lastCode(email) }, { token: t1 });
  ok(r.status === 200 && r.j.account.username === null, 'username removed with an emailed code', r.text);

  // a new password ends the other website sign-ins, not this one
  const t2 = (await web('/web/login', { identifier: email, key: await keyFor(email, pw) })).j.token;
  const pw2 = 'website pass 2', s2 = newSalt();
  r = await web('/web/account/update', { key: await keyFor(email, pw), salt: s2, newKey: stretch(pw2, s2) }, { token: t1 });
  ok(r.status === 200, 'password changed', r.text);
  ok((await web('/web/me', {}, { token: t1 })).status === 200, 'this sign-in stays');
  ok((await web('/web/me', {}, { token: t2 })).j.signedOut, 'the other sign-in ended');
  ok((await web('/web/login', { identifier: email, key: await keyFor(email, pw2) })).j.token, 'new password works');

  // ---- sign out ----
  r = await web('/web/logout', {}, { token: t1 });
  ok(r.status === 200 && (await web('/web/me', {}, { token: t1 })).j.signedOut, 'signed out: the token is gone');

  // ---- forgot password ----
  ok((await web('/web/reset/start', { identifier: 'nobody-' + uniq })).j.ok, 'reset for an unknown name looks the same');
  const t3 = (await web('/web/login', { identifier: email, key: await keyFor(email, pw2) })).j.token;
  await web('/web/reset/start', { identifier: email });
  const pw3 = 'website pass 3', s3 = newSalt();
  r = await web('/web/reset/finish', { identifier: email, code: await lastCode(email), salt: s3, key: stretch(pw3, s3) });
  ok(r.status === 200 && r.j.ok && !r.j.account, 'new password by emailed code', r.text);
  ok((await web('/web/me', {}, { token: t3 })).j.signedOut, 'a reset ends website sign-ins');
  let tok = (await web('/web/login', { identifier: email, key: await keyFor(email, pw3) })).j.token;
  ok(!!tok, 'reset password works');

  // ---- Google: sign in from the website ----
  ok((await web('/web/google/start', { returnTo: 'https://evil.example/account.html' })).status === 400, 'Google: another page refused');
  ok((await web('/web/google/start', { returnTo: SITE + '/account.html?x=1' })).status === 400, 'Google: a page with a query refused');
  ok((await web('/web/google/start', { returnTo: SITE + '/other.html' })).status === 400, 'Google: another page on the site refused');
  let g = await web('/web/google/start', { returnTo: PAGE });
  ok(g.status === 200 && g.j.flow && /^[\w-]{43}$/.test(g.j.bind) && g.j.url.startsWith('https://accounts.google.com/'), 'Google: start', g.text);
  let back = await googleBack(g.j.flow, { sub: 'gw-' + uniq, email: `gwen-${uniq}@gmail.com` });
  ok(back.origin + back.pathname === PAGE && back.searchParams.get('flow') === g.j.flow && back.searchParams.get('code'), 'Google sends the browser back to the account page', back.href);
  ok((await pc('/google/finish', { flow: g.j.flow, code: back.searchParams.get('code') }, PC)).j.expired, 'a PC cannot collect a website flow');
  ok((await web('/web/google/finish', { flow: g.j.flow, code: back.searchParams.get('code'), bind: 'y'.repeat(43) })).j.expired, 'Google: without the page’s bind secret refused');
  g = await web('/web/google/start', { returnTo: PAGE });
  back = await googleBack(g.j.flow, { sub: 'gw-' + uniq, email: `gwen-${uniq}@gmail.com` });
  r = await web('/web/google/finish', { flow: g.j.flow, code: back.searchParams.get('code'), bind: g.j.bind });
  ok(r.status === 200 && r.j.token && r.j.account.google && r.j.account.email === `gwen-${uniq}@gmail.com`, 'Google: signed in on the website', r.text);
  ok((await web('/web/google/finish', { flow: g.j.flow, code: back.searchParams.get('code'), bind: g.j.bind })).j.expired, 'Google: collected only once');
  const pf = await pc('/google/start', { returnTo: 'http://localhost:8421/api/login/google/done' }, PC);
  const pb = await googleBack(pf.j.flow, { sub: 'gp-' + uniq, email: `pat-${uniq}@gmail.com` });
  ok((await web('/web/google/finish', { flow: pf.j.flow, code: pb.searchParams.get('code'), bind: '' })).j.expired, 'the website cannot collect a PC flow');

  // ---- Google: link to the signed-in account (needs the password), and unlink ----
  ok((await web('/web/google/link', { returnTo: PAGE }, { token: tok })).status === 400, 'link without the password refused');
  ok((await web('/web/google/link', { returnTo: PAGE, key: await keyFor(email, pw3) })).j.signedOut, 'link needs a sign-in');
  g = await web('/web/google/link', { returnTo: PAGE, key: await keyFor(email, pw3) }, { token: tok });
  back = await googleBack(g.j.flow, { sub: 'gw-' + uniq, email: `gwen-${uniq}@gmail.com` });
  ok(back.searchParams.get('error') === 'taken', 'a Google account that is another account’s is not linked', back.href);
  r = await web('/web/google/finish', { flow: g.j.flow, code: '', bind: g.j.bind });
  ok(r.status === 400 && /already linked/.test(r.j.error), 'and the page is told why', r.text);
  g = await web('/web/google/link', { returnTo: PAGE, key: await keyFor(email, pw3) }, { token: tok });
  back = await googleBack(g.j.flow, { sub: 'gl-' + uniq, email: `other-address-${uniq}@gmail.com` });
  r = await web('/web/google/finish', { flow: g.j.flow, code: back.searchParams.get('code'), bind: g.j.bind });
  ok(r.status === 200 && r.j.linked && r.j.account.google && r.j.account.email === email && !r.j.token, 'Google linked (another address is fine)', r.text);
  g = await web('/web/google/start', { returnTo: PAGE });
  back = await googleBack(g.j.flow, { sub: 'gl-' + uniq, email: `other-address-${uniq}@gmail.com` });
  r = await web('/web/google/finish', { flow: g.j.flow, code: back.searchParams.get('code'), bind: g.j.bind });
  ok(r.j.account?.email === email, 'Continue with Google now signs in to that account', r.text);
  r = await web('/web/account/update', { removeGoogle: true, key: await keyFor(email, pw3) }, { token: tok });
  ok(r.status === 200 && !r.j.account.google, 'Google unlinked with the password', r.text);

  // ---- lockouts: per account, and per IP address ----
  const lockEmail = `lock-${uniq}@example.com`, ls = newSalt();
  await web('/web/register', { email: lockEmail, salt: ls, key: stretch('lock pass', ls) });
  await web('/web/verify', { email: lockEmail, code: await lastCode(lockEmail) });
  IP = newIp();
  const bad = stretch('nope', ls);
  for (let i = 0; i < 10; i++) r = await web('/web/login', { identifier: lockEmail, key: bad });
  r = await web('/web/login', { identifier: lockEmail, key: stretch('lock pass', ls) });
  ok(r.status === 423, 'account locked after 10 wrong passwords', r.text);
  const ipHit = newIp(); let last;
  for (let i = 0; i < 61; i++) last = await web('/web/login', { identifier: `ip-${i}-${uniq}@example.com`, key: bad }, { ip: ipHit });
  ok(last.status === 429 && /this network/.test(last.j.error), 'too many wrong passwords from one IP address', last.text);
  ok((await web('/web/login', { identifier: email, key: await keyFor(email, pw3, { ip: ipHit }) }, { ip: ipHit })).status === 429, 'that address waits, even with the right password');
  ok((await web('/web/login', { identifier: email, key: await keyFor(email, pw3) }, { ip: newIp() })).j.token, 'another address is not affected');

  // ---- delete the account ----
  tok = (await web('/web/login', { identifier: email, key: await keyFor(email, pw3) })).j.token;
  ok((await web('/web/account/delete', {}, { token: tok })).status === 400, 'delete without the password refused');
  await web('/web/code', {}, { token: tok });
  r = await web('/web/account/delete', { code: await lastCode(email) }, { token: tok });
  ok(r.status === 200 && r.j.ok, 'account deleted with an emailed code', r.text);
  ok((await web('/web/me', {}, { token: tok })).j.signedOut, 'its sign-ins are gone');
  ok((await pc('/login', { identifier: email, key: stretch(pw3, s3) }, PC)).status === 401, 'and the PC cannot sign in with it any more');

  fakeGoogle.close();
  console.log(`${pass} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
