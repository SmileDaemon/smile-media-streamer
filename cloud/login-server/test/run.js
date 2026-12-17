// Tests for the login server, run against `wrangler dev` on this PC (local database, emails kept in dev_outbox,
// and a stand-in Google on port 8799). Start the server first, then:  node test/run.js [http://127.0.0.1:8787]
'use strict';
const crypto = require('crypto');
const http = require('http');
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
let pass = 0, failed = 0;
const ok = (cond, name, extra = '') => { if (cond) pass++; else { failed++; console.log('FAIL', name, extra); } };
const uniq = crypto.randomBytes(4).toString('hex');

let lastPost = 0; // when the last POST went out (lastCode)
async function call(path, body, auth) {
  if (body !== undefined) lastPost = Date.now();
  const r = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j: j || {}, text, headers: r.headers };
}
// what a PC does with a password before it leaves the PC
function stretch(password, salt, kdf = 'scrypt:32768:8:1') {
  const [, N, r, p] = kdf.split(':').map(Number);
  return crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N, r, p, maxmem: 128 * N * r * 2 }).toString('base64url');
}
const newSalt = () => crypto.randomBytes(16).toString('hex');
// The newest email to that address. Some go out just after the answer (sendLater in src/index.js), so it waits up to
// about 2 seconds for one sent since the last POST, then takes the newest there is.
async function lastCode(to) {
  let m;
  for (let i = 0; i < 30; i++) {
    m = ((await call('/dev/outbox')).j || []).find(x => x.to_addr === to);
    if (m && m.at >= lastPost - 20) break;
    await new Promise(r => setTimeout(r, 50));
  }
  return m ? { code: (/\b(\d{6})\b/.exec(m.body) || [])[1], subject: m.subject, body: m.body } : null;
}

// a stand-in for Google's token endpoint: hands back whatever ID token the test set up
let nextIdToken = null, lastTokenRequest = null, nextExtra = {};
const fakeGoogle = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    lastTokenRequest = new URLSearchParams(body);
    res.writeHead(nextIdToken ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(nextIdToken ? { id_token: nextIdToken, access_token: 'x', ...nextExtra } : { error: 'invalid_grant' }));
  });
});
const idToken = claims => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');

(async () => {
  await new Promise(r => fakeGoogle.listen(8799, '127.0.0.1', r));
  const info = await call('/');
  ok(info.status === 200 && info.j.service === 'smile-media-streamer-login' && info.j.email && info.j.google, 'service info', info.text);

  // ---- PC registration and its key ----
  ok((await call('/login/salt', { identifier: 'x' })).j.register === true, 'API needs a PC key');
  ok((await call('/login/salt', { identifier: 'x' }, 'PC aaaaaaaaaaaaaaaa.' + 'b'.repeat(43))).status === 401, 'unknown PC key refused');
  const reg = await call('/pc/register', {});
  ok(reg.status === 200 && /^[\w-]{16}$/.test(reg.j.pc) && /^[\w-]{43}$/.test(reg.j.secret), 'PC registers', reg.text);
  const PC = `PC ${reg.j.pc}.${reg.j.secret}`;
  ok((await call('/login/salt', { identifier: 'x' }, `PC ${reg.j.pc}.${'c'.repeat(43)}`)).status === 401, 'wrong PC secret refused');
  ok((await call('/nope', {}, PC)).status === 404, 'unknown route 404');
  ok((await call('/login', { identifier: 'a', key: 'x'.repeat(43), pad: 'y'.repeat(9000) }, PC)).status === 413, 'big body refused');

  // ---- sign-up with a username, confirm the email ----
  const email = `alice-${uniq}@example.com`, user = `alice_${uniq}`, pw = 'correct horse battery';
  let salt = newSalt();
  ok((await call('/register', { email: 'not-an-email', salt, key: stretch(pw, salt) }, PC)).status === 400, 'bad email refused');
  ok((await call('/register', { email, username: 'a b', salt, key: stretch(pw, salt) }, PC)).j.field === 'username', 'bad username refused');
  let r = await call('/register', { email, username: user, salt, key: stretch(pw, salt) }, PC);
  ok(r.status === 200 && r.j.verify, 'register', r.text);
  const code1 = await lastCode(email);
  ok(code1 && /^\d{6}$/.test(code1.code) && code1.subject.startsWith(code1.code), 'code email sent', JSON.stringify(code1));
  r = await call('/login', { identifier: user, key: stretch(pw, (await call('/login/salt', { identifier: user }, PC)).j.salt) }, PC);
  ok(r.j.needsVerify && r.j.email === email, 'unconfirmed account asks for the code', r.text);
  const code2 = (await lastCode(email)).code; // that sign-in sent a fresh code
  const wrong = code2 === '000000' ? '111111' : '000000';
  r = await call('/verify', { email, code: wrong }, PC);
  ok(r.status === 400 && r.j.remaining === 4, 'wrong code', r.text);
  r = await call('/verify', { email: email.toUpperCase(), code: code2 }, PC);
  ok(r.status === 200 && r.j.account?.email === email && r.j.account.username === user && r.j.account.password, 'code confirms the email', r.text);
  ok((await call('/verify', { email, code: code2 }, PC)).j.expired, 'code works only once');

  // ---- sign-in with the username or the email ----
  const s1 = await call('/login/salt', { identifier: user }, PC), s2 = await call('/login/salt', { identifier: email.toUpperCase() }, PC);
  ok(s1.j.salt === salt && s2.j.salt === salt && s1.j.kdf === 'scrypt:32768:8:1', 'salt for username and email');
  const u1 = await call('/login/salt', { identifier: 'nobody-' + uniq }, PC), u2 = await call('/login/salt', { identifier: 'nobody-' + uniq }, PC);
  ok(/^[a-f0-9]{32}$/.test(u1.j.salt) && u1.j.salt === u2.j.salt && u1.j.salt !== salt, 'unknown names get a steady made-up salt');
  r = await call('/login', { identifier: user, key: stretch(pw, salt) }, PC);
  ok(r.status === 200 && r.j.account?.email === email, 'sign in with username', r.text);
  const accountId = r.j.account.id;
  r = await call('/login', { identifier: email, key: stretch(pw, salt) }, PC);
  ok(r.j.account?.id === accountId, 'sign in with email');
  r = await call('/login', { identifier: user, key: stretch('wrong password', salt) }, PC);
  ok(r.status === 401 && r.j.remaining === 9, 'wrong password', r.text);
  r = await call('/login', { identifier: 'nobody-' + uniq, key: stretch(pw, u1.j.salt) }, PC);
  ok(r.status === 401 && r.j.error === 'Wrong email, username or password.', 'unknown name: same answer as a wrong password');

  // ---- someone signs up again with the same address: no new account, the owner is told ----
  salt = newSalt();
  r = await call('/register', { email, username: `mallory_${uniq}`, salt, key: stretch('other password', salt) }, PC);
  ok(r.status === 200 && r.j.verify, 'same answer for an address that already has an account');
  const notice = await lastCode(email);
  ok(notice && !notice.code && /already has one/.test(notice.body), 'owner gets a notice, not a code', JSON.stringify(notice));
  ok((await call('/login', { identifier: user, key: stretch('other password', salt) }, PC)).status === 401, 'the old password is unchanged');
  r = await call('/register', { email: `bob-${uniq}@example.com`, username: user.toUpperCase(), salt, key: stretch('x'.repeat(10), salt) }, PC);
  ok(r.status === 409 && r.j.field === 'username', 'username taken (any case)', r.text);

  // ---- an unconfirmed sign-up can be redone by the real owner ----
  const bob = `bob-${uniq}@example.com`;
  salt = newSalt(); await call('/register', { email: bob, salt, key: stretch('squatter pass', salt) }, PC);
  const bobSalt = newSalt();
  r = await call('/register', { email: bob, username: `bob_${uniq}`, salt: bobSalt, key: stretch('bob real pass', bobSalt) }, PC);
  const bc = (await lastCode(bob)).code;
  r = await call('/verify', { email: bob, code: bc }, PC);
  ok(r.j.account?.username === `bob_${uniq}`, 'unconfirmed sign-up replaced', r.text);
  ok((await call('/login', { identifier: bob, key: stretch('squatter pass', bobSalt) }, PC)).status === 401, 'first sign-up password gone');

  // ---- forgot password ----
  r = await call('/reset/start', { identifier: 'nobody-' + uniq }, PC);
  ok(r.status === 200 && r.j.ok, 'reset for unknown name looks the same');
  r = await call('/reset/start', { identifier: user }, PC);
  const rc = (await lastCode(email)).code;
  const pw2 = 'new password 2026', salt2 = newSalt();
  r = await call('/reset/finish', { identifier: user, code: rc, salt: salt2, key: stretch(pw2, salt2) }, PC);
  ok(r.status === 200 && r.j.account?.id === accountId, 'reset finished', r.text);
  ok((await call('/login', { identifier: user, key: stretch(pw, salt2) }, PC)).status === 401, 'old password refused after reset');
  ok((await call('/login', { identifier: email, key: stretch(pw2, salt2) }, PC)).j.account?.id === accountId, 'new password works');

  // ---- change username, remove it ----
  const user2 = `alice2_${uniq}`;
  r = await call('/account/update', { identifier: email, key: stretch('nope nope', salt2), username: user2 }, PC);
  ok(r.status === 401, 'update needs the password');
  r = await call('/account/update', { identifier: email, key: stretch(pw2, salt2), username: user2 }, PC);
  ok(r.j.account?.username === user2, 'username changed', r.text);
  ok((await call('/login', { identifier: user, key: stretch(pw2, salt2) }, PC)).status === 401, 'old username no longer signs in');
  r = await call('/account/update', { identifier: user2, key: stretch(pw2, salt2), username: null }, PC);
  ok(r.j.account && r.j.account.username === null, 'username removed', r.text);
  const salt3 = newSalt();
  r = await call('/account/update', { identifier: email, key: stretch(pw2, salt2), salt: salt3, newKey: stretch(pw, salt3) }, PC);
  ok(r.status === 200 && (await call('/login', { identifier: email, key: stretch(pw, salt3) }, PC)).j.account, 'password changed');

  // ---- lockout after 10 wrong passwords ----
  const victim = `bob_${uniq}`;
  for (let i = 0; i < 9; i++) r = await call('/login', { identifier: victim, key: stretch('guess ' + i, bobSalt) }, PC);
  ok(r.status === 401 && r.j.remaining === 0, 'tenth wrong password (one came earlier)', r.text);
  r = await call('/login', { identifier: bob, key: stretch('bob real pass', bobSalt) }, PC);
  ok(r.status === 423 && r.j.lockedUntil > Date.now(), 'locked, even with the right password, by email too', r.text);

  // ---- Google ----
  ok((await call('/google/start', { returnTo: 'https://evil.example/x' }, PC)).status === 400, 'Google: return address must be a PC done page');
  ok((await call('/google/start', { returnTo: 'http://127.0.0.1:8421/api/login/google/done?x=1' }, PC)).status === 400, 'Google: no query allowed');
  const g = await call('/google/start', { returnTo: 'http://127.0.0.1:8421/api/login/google/done' }, PC);
  const gu = new URL(g.j.url || 'http://x');
  ok(g.status === 200 && gu.hostname === 'accounts.google.com' && gu.searchParams.get('state') === g.j.flow
    && gu.searchParams.get('code_challenge_method') === 'S256' && gu.searchParams.get('redirect_uri') === 'http://127.0.0.1:8787/google/callback', 'Google start', g.text);
  ok((await call('/google/finish', { flow: g.j.flow, code: 'x' }, PC)).j.pending, 'Google: not finished yet');
  nextIdToken = idToken({ iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600,
    sub: 'g-' + uniq, email: email.toUpperCase(), email_verified: true });
  let cb = await call(`/google/callback?state=${g.j.flow}&code=google-code-1`);
  const loc = new URL(cb.headers.get('location') || 'http://x');
  ok(cb.status === 302 && loc.pathname === '/api/login/google/done' && loc.searchParams.get('flow') === g.j.flow && loc.searchParams.get('code'), 'Google sends the browser back to the PC', cb.status + ' ' + cb.headers.get('location'));
  ok(lastTokenRequest?.get('code_verifier') && lastTokenRequest.get('client_secret') === 'test-secret', 'token request carries PKCE verifier');
  ok((await call(`/google/callback?state=${g.j.flow}&code=again`)).status === 400, 'callback works only once');
  const reg2 = await call('/pc/register', {}), PC2 = `PC ${reg2.j.pc}.${reg2.j.secret}`;
  ok((await call('/google/finish', { flow: g.j.flow, code: loc.searchParams.get('code') }, PC2)).j.expired, 'another PC cannot collect the account');
  ok((await call('/google/finish', { flow: g.j.flow, code: 'wrong' }, PC)).j.expired, 'wrong done code refused');
  r = await call('/google/finish', { flow: g.j.flow, code: loc.searchParams.get('code') }, PC);
  ok(r.j.account?.id === accountId && r.j.account.google, 'Google signs in to the account with that email and links it', r.text);
  ok((await call('/google/finish', { flow: g.j.flow, code: loc.searchParams.get('code') }, PC)).j.expired, 'collected only once');

  // a new person with Google: a new account without a password
  const g2 = await call('/google/start', { returnTo: 'http://localhost:8421/api/login/google/done' }, PC);
  nextIdToken = idToken({ iss: 'accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600,
    sub: 'g2-' + uniq, email: `carol-${uniq}@gmail.com`, email_verified: true });
  cb = await call(`/google/callback?state=${g2.j.flow}&code=c2`);
  r = await call('/google/finish', { flow: g2.j.flow, code: new URL(cb.headers.get('location')).searchParams.get('code') }, PC);
  ok(r.j.account && r.j.account.email === `carol-${uniq}@gmail.com` && !r.j.account.password && r.j.account.google, 'Google makes a new account', r.text);
  const carolSalt = (await call('/login/salt', { identifier: `carol-${uniq}@gmail.com` }, PC)).j.salt;
  ok((await call('/login', { identifier: `carol-${uniq}@gmail.com`, key: stretch('anything', carolSalt) }, PC)).status === 401, 'Google-only account has no password');

  // Google for an address someone else signed up with but never confirmed: their password is dropped
  const dave = `dave-${uniq}@gmail.com`, dsalt = newSalt();
  await call('/register', { email: dave, username: `dave_${uniq}`, salt: dsalt, key: stretch('squatter', dsalt) }, PC);
  const g3 = await call('/google/start', { returnTo: 'http://localhost:8421/api/login/google/done' }, PC);
  nextIdToken = idToken({ iss: 'accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600, sub: 'g3-' + uniq, email: dave, email_verified: 'true' });
  cb = await call(`/google/callback?state=${g3.j.flow}&code=c3`);
  r = await call('/google/finish', { flow: g3.j.flow, code: new URL(cb.headers.get('location')).searchParams.get('code') }, PC);
  ok(r.j.account && !r.j.account.password && r.j.account.username === null, "unconfirmed sign-up's password and username dropped", r.text);

  // bad tokens from "Google"
  for (const [name, claims] of [['wrong audience', { aud: 'other' }], ['expired', { exp: Date.now() / 1000 - 5 }], ['email not confirmed', { email_verified: false }], ['wrong issuer', { iss: 'https://evil.example' }]]) {
    const gx = await call('/google/start', { returnTo: 'http://localhost:8421/api/login/google/done' }, PC);
    nextIdToken = idToken({ iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600, sub: 'gx', email: `x-${uniq}@gmail.com`, email_verified: true, ...claims });
    cb = await call(`/google/callback?state=${gx.j.flow}&code=cx`);
    const l = new URL(cb.headers.get('location') || 'http://x/');
    const fin = await call('/google/finish', { flow: gx.j.flow, code: 'x' }, PC);
    ok(l.searchParams.get('error') && !l.searchParams.get('code') && fin.j.expired, 'Google refused: ' + name, cb.headers.get('location') + ' ' + fin.text);
  }
  const gc = await call('/google/start', { returnTo: 'http://localhost:8421/api/login/google/done' }, PC);
  cb = await call(`/google/callback?state=${gc.j.flow}&error=access_denied`);
  ok(new URL(cb.headers.get('location')).searchParams.get('error') === 'cancelled', 'Google cancelled');
  ok((await call('/google/callback?state=nonsense')).status === 400, 'unknown Google state');

  // ---- connecting the Gmail account the emails come from (GMAIL_USER in .dev.vars) ----
  const SENDER = 'sender.test@gmail.com', SCOPE = 'https://www.googleapis.com/auth/gmail.send';
  const pepper = (require('fs').readFileSync(require('path').join(__dirname, '..', '.dev.vars'), 'utf8').match(/^PEPPER=(.*)$/m) || [])[1].trim();
  await call('/dev/gmail/forget', {}); // start from no connection (the local database keeps the last run's)
  const gc1 = await call('/gmail/connect');
  const gu1 = gc1.headers.get('location') ? new URL(gc1.headers.get('location')) : null;
  const gq = k => gu1?.searchParams.get(k);
  ok(gc1.status === 302 && gu1.origin === 'https://accounts.google.com' && gq('scope').split(' ').includes(SCOPE) && gq('login_hint') === SENDER
    && gq('access_type') === 'offline' && gq('prompt') === 'consent' && gq('redirect_uri') === 'http://127.0.0.1:8787/gmail/callback'
    && gq('code_challenge_method') === 'S256' && gq('state'), 'Gmail connect sends the owner to Google', gc1.headers.get('location'));
  const gstate = gq('state');
  const gcb = (extra, claims, params = {}) => { nextExtra = extra; nextIdToken = claims ? idToken(claims) : null;
    return call('/gmail/callback?' + new URLSearchParams({ state: gstate, code: 'gmail-code', ...params })); };
  const senderClaims = { iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600, sub: 'gsender', email: SENDER, email_verified: true };
  const full = { refresh_token: '1//test-refresh', scope: 'openid ' + SCOPE + ' https://www.googleapis.com/auth/userinfo.email' };
  const connected = async () => (await call('/dev/gmail')).j.connected;
  const tampered = gstate.slice(0, -1) + (gstate.slice(-1) === 'a' ? 'b' : 'a'); // always differs from the real signature
  r = await call('/gmail/callback?' + new URLSearchParams({ state: tampered, code: 'x' }));
  ok(r.status === 400 && /expired/.test(r.text), 'Gmail: a tampered link is refused', r.status);
  const old = Date.now() - 11 * 60e3, oldNonce = 'n'.repeat(22);
  const oldSig = crypto.createHmac('sha256', pepper).update(`gmail-state|${old}|${oldNonce}`).digest('hex');
  r = await call('/gmail/callback?' + new URLSearchParams({ state: `${old}.${oldNonce}.${oldSig}`, code: 'x' }));
  ok(r.status === 400 && /expired/.test(r.text), 'Gmail: a link older than 10 minutes is refused', r.status);
  r = await call('/gmail/callback?' + new URLSearchParams({ state: gstate, error: 'access_denied' }));
  ok(r.status === 400 && /cancelled/.test(r.text) && !(await connected()), 'Gmail: cancelled', r.text.slice(0, 200));
  r = await gcb(full, { ...senderClaims, sub: 'gother', email: 'someone.else@gmail.com' });
  ok(r.status === 403 && !(await connected()), 'Gmail: another Google account cannot become the sender', r.status);
  r = await gcb({ refresh_token: '1//x', scope: 'openid email' }, senderClaims);
  ok(r.status === 400 && /Send email/.test(r.text) && !(await connected()), 'Gmail: without the send permission it is not connected', r.status);
  r = await gcb({ scope: full.scope }, senderClaims);
  ok(r.status === 400 && /lasting key/.test(r.text) && !(await connected()), 'Gmail: without a refresh token it is not connected', r.status);
  r = await gcb(full, senderClaims);
  const challenge = gq('code_challenge'), verifier = lastTokenRequest.get('code_verifier');
  ok(r.status === 200 && /Gmail connected/.test(r.text) && (await connected()) === SENDER, 'Gmail connected', r.text.slice(0, 300));
  ok(crypto.createHash('sha256').update(verifier).digest('base64url') === challenge && lastTokenRequest.get('redirect_uri') === 'http://127.0.0.1:8787/gmail/callback',
    'Gmail: PKCE verifier and redirect match', verifier);
  ok(!/test-refresh/.test(r.text), 'Gmail: the page never shows the key');
  nextExtra = {};

  // ---- delete an account ----
  r = await call('/account/delete', { identifier: bob, key: stretch('bob real pass', bobSalt) }, PC);
  ok(r.status === 423, 'delete needs the account unlocked');
  await call('/reset/start', { identifier: bob }, PC);
  r = await call('/account/delete', { identifier: bob, code: (await lastCode(bob)).code }, PC);
  ok(r.status === 200 && r.j.ok, 'delete with an emailed code', r.text);
  ok((await call('/login/salt', { identifier: bob }, PC)).j.salt !== bobSalt, 'deleted account is gone');

  fakeGoogle.close();
  console.log(`${pass} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
