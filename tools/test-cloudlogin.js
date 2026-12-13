// End-to-end test of email / Google sign-in (lib/cloudlogin.js + public/signin.js's API) against a throwaway app
// server and the login server running locally (`wrangler dev` with DEV_OUTBOX=1, see cloud/login-server/README.md).
// Both must be running first, or every check fails: in the Claude app, the launch configurations "login-server-dev"
// (port 8787) and "login-app-test" (port 8441, with an empty data folder); otherwise see cloud/login-server/README.md.
//   node tools/test-cloudlogin.js <app url> <login server url>            the full run (needs a fresh data folder)
//   node tools/test-cloudlogin.js <app url> <login server url> --offline  after stopping the login server
// "Another device" requests carry X-Forwarded-For, which the server treats like a request through a proxy.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const [APP = 'http://127.0.0.1:8441', LOGIN = 'http://127.0.0.1:8787'] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const OFFLINE = process.argv.includes('--offline');
const STATE = path.join(os.tmpdir(), 'svv-cloudlogin-test.json'); // what the offline run needs from the full run
let pass = 0, failed = 0;
const ok = (c, name, extra = '') => { if (c) pass++; else { failed++; console.log('FAIL', name, extra); } };

function device(ip) { // a cookie jar; ip = null for "this PC"
  const jar = {};
  return async function call(p, body, extraHeaders = {}) {
    const r = await fetch(APP + p, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}),
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body) });
    for (const c of r.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch {}
    return { status: r.status, j, text, headers: r.headers };
  };
}
const lastCode = async to => { const r = await (await fetch(LOGIN + '/dev/outbox')).json(); const m = r.find(x => x.to_addr === to); return m && (/\b(\d{6})\b/.exec(m.body) || [])[1]; };
let nextIdToken = null;
const fakeGoogle = http.createServer((req, res) => { req.resume(); req.on('end', () => {
  res.writeHead(nextIdToken ? 200 : 400, { 'content-type': 'application/json' });
  res.end(JSON.stringify(nextIdToken ? { id_token: nextIdToken } : { error: 'invalid_grant' }));
}); });
const idToken = c => ['e30', Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Date.now() / 1000 + 600, email_verified: true, ...c })).toString('base64url'), 's'].join('.');
// What Google + the browser do between "start" and the PC's done page: returns the done page's address on the PC
async function googleBrowser(startUrl, claims) {
  nextIdToken = idToken(claims);
  const state = new URL(startUrl).searchParams.get('state');
  const r = await fetch(`${LOGIN}/google/callback?state=${state}&code=fake`, { redirect: 'manual' });
  const to = new URL(r.headers.get('location'));
  return to.pathname + to.search;
}

async function offlineRun() {
  const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const pc = device(null);
  const r = await pc('/api/login', { username: s.email, password: s.password });
  ok(r.status === 200 && r.j.user === 'owner', 'offline: the password remembered from the last sign-in still works', r.text);
  const w = await device(null)('/api/login', { username: s.email, password: 'wrong wrong wrong' });
  ok(w.status === 503, 'offline: a wrong password is refused', w.text);
  const g = await device(null)('/api/login', { username: s.googleOnly, password: 'anything at all' });
  ok(g.status === 503, 'offline: an account with no remembered password is refused', g.text);
  // wrong passwords still count while the login server can't be reached (SEC-20261212-17)
  const far = device('100.64.0.40'); let locked = false;
  for (let i = 0; i < 12 && !locked; i++) locked = (await far('/api/login', { username: s.email, password: 'wrong guess ' + i })).status === 423;
  ok(locked, 'offline: wrong passwords still lock the account');
}

(async () => {
  if (OFFLINE) { await offlineRun(); console.log(`${pass} passed, ${failed} failed`); process.exit(failed ? 1 : 0); }
  await new Promise(r => fakeGoogle.listen(8799, '127.0.0.1', r));
  const u = Math.random().toString(36).slice(2, 8);
  const pc = device(null), phone = device('100.64.0.7'), other = device('100.64.0.9');
  let r = await pc('/api/status');
  ok(r.j.setupRequired === true, 'fresh app', r.text);

  // ---- before a login server: the old way ----
  r = await pc('/api/login/options');
  ok(r.j.cloud === null, 'no login server yet');
  r = await pc('/api/setup', { username: 'owner', password: 'old-local-pass-1' });
  ok(r.status === 200 && r.j.user === 'owner', 'first account the old way', r.text);
  await pc('/api/users', { username: 'oldkid', password: 'kid-password-1', role: 'kid' });
  await pc('/api/users', { username: 'oldone', password: 'old-one-pass-1', role: 'standard' }); // stays unlinked until the linking checks
  r = await pc('/api/cloud/server', { url: 'ftp://x' });
  ok(r.status === 400, 'login server must be https', r.text);
  r = await phone('/api/login', { username: 'owner', password: 'old-local-pass-1' });
  const phoneOwner = r.j.user === 'owner';
  r = await phone('/api/cloud/server', { url: LOGIN });
  ok(phoneOwner && r.status === 403, 'login server is set only on the PC itself', r.text);
  r = await pc('/api/cloud/server', { url: LOGIN });
  ok(r.status === 200 && r.j.info?.service === 'smile-media-streamer-login', 'login server set', r.text);
  r = await pc('/api/login/options');
  ok(r.j.cloud?.reachable && r.j.cloud.email && r.j.cloud.google, 'sign-in card learns about email and Google', r.text);

  // ---- the old profile links itself to a new email account ----
  r = await pc('/api/account/cloud');
  ok(r.j.on && r.j.needed && !r.j.linked, 'owner is asked to link', r.text);
  const email = `owner-${u}@example.com`, pw = 'cloud pass 2026';
  r = await pc('/api/account/cloud/register', { email, username: `owner_${u}`, password: pw });
  ok(r.status === 200 && r.j.verify, 'register to link', r.text);
  r = await pc('/api/account/cloud/verify', { email, code: '000000', password: pw });
  ok(r.status === 400 && r.j.remaining !== undefined, 'wrong code', r.text);
  r = await pc('/api/account/cloud/verify', { email, code: await lastCode(email), password: pw });
  ok(r.status === 200 && r.j.linked, 'linked', r.text);
  r = await pc('/api/account/cloud');
  ok(r.j.linked?.email === email && r.j.linked.username === `owner_${u}` && r.j.hasPassword && !r.j.needed, 'linked info', r.text);
  r = await pc('/api/users');
  ok(r.j.users.find(x => x.name === 'owner')?.cloud?.email === email, 'accounts list shows the email');

  // ---- signing in now goes through the login server ----
  r = await device(null)('/api/login', { username: 'owner', password: 'old-local-pass-1' });
  ok(r.status !== 200, 'the old local password no longer works', r.text);
  r = await device(null)('/api/login', { username: email.toUpperCase(), password: pw });
  ok(r.status === 200 && r.j.user === 'owner', 'sign in with the email', r.text);
  r = await device('100.64.0.7')('/api/login', { username: `owner_${u}`, password: pw });
  ok(r.status === 200 && r.j.user === 'owner', 'sign in with the username from another device', r.text);
  r = await device(null)('/api/login', { username: email, password: 'nope nope nope' });
  ok(r.status === 400 && /Wrong/.test(r.j.error) && r.j.remaining !== undefined, 'wrong password', r.text);
  r = await pc('/api/2fa/setup', { currentPassword: pw });
  ok(r.status === 200 && r.j.secret, '"enter your password to confirm" takes the email account password', r.text);

  // ---- adding people by email; kids with a PIN ----
  r = await pc('/api/users', { username: 'friend', role: 'standard', invite: `friend-${u}@example.com` });
  ok(r.status === 200, 'add a person by email', r.text);
  r = await pc('/api/users', { username: 'friend2', role: 'standard', invite: `friend-${u}@example.com` });
  ok(r.status === 400, 'the same email twice is refused', r.text);
  r = await pc('/api/users', { username: 'kiddo', role: 'kid', pin: '4321' });
  ok(r.status === 200, 'add a kids profile with a PIN, no email', r.text);
  r = await pc('/api/users', { username: 'nobody', role: 'standard' });
  ok(r.status === 400, 'a grown-up profile needs an email or username', r.text);
  r = await pc('/api/users');
  ok(r.j.users.find(x => x.name === 'friend')?.invite === `friend-${u}@example.com`, 'invite shows', r.text);

  // the friend signs up from their phone and lands in their profile
  const femail = `friend-${u}@example.com`, fpw = 'friend password';
  r = await phone('/api/register', { email: femail, password: fpw });
  ok(r.status === 200 && r.j.verify && r.j.email === femail, 'friend signs up', r.text);
  r = await phone('/api/login/verify', { email: femail, code: await lastCode(femail), password: fpw });
  ok(r.status === 200 && r.j.user === 'friend', 'friend confirms and lands in the friend profile', r.text);
  r = await phone('/api/account/cloud');
  ok(r.j.linked?.email === femail && r.j.kids.length === 0, 'friend is linked, opens no kids profiles', r.text);

  // a stranger with a real account isn't let in
  const semail = `stranger-${u}@example.com`;
  await other('/api/register', { email: semail, password: 'stranger pass' });
  r = await other('/api/login/verify', { email: semail, code: await lastCode(semail), password: 'stranger pass' });
  ok(r.status === 403 && r.j.notAdded, 'a stranger is not let in', r.text);
  r = await other('/api/login', { username: semail, password: 'stranger pass' });
  ok(r.status === 403 && r.j.notAdded, 'nor on later sign-ins', r.text);

  // unconfirmed account signs in: asked for the code
  const uemail = `slow-${u}@example.com`;
  await pc('/api/users', { username: 'slow', role: 'standard', invite: uemail });
  await other('/api/register', { email: uemail, password: 'slow password' });
  r = await other('/api/login', { username: uemail, password: 'slow password' });
  ok(r.j.needsVerify && r.j.email === uemail, 'unconfirmed: the code is asked for', r.text);
  r = await other('/api/login/verify', { email: uemail, code: await lastCode(uemail), password: 'slow password' });
  ok(r.j.user === 'slow', 'then it opens its profile', r.text);

  // ---- kids: a PIN on this PC, a grown-up's sign-in, or a switch ----
  r = await pc('/api/profiles');
  const kp = r.j.profiles.find(p => p.name === 'kiddo');
  ok(kp?.kid && kp.hasPin, 'kids profile on "Who\'s watching?"', r.text);
  r = await device(null)('/api/login/pin', { username: 'kiddo', pin: '4321' });
  ok(r.j.user === 'kiddo', 'kid opens with the PIN', r.text);
  r = await device(null)('/api/login', { username: email, password: pw, asKid: 'oldkid' });
  ok(r.j.user === 'oldkid', 'a grown-up signs in to open a kids profile', r.text);
  r = await device('100.64.0.7')('/api/login', { username: email, password: pw, asKid: 'oldkid' });
  ok(r.status === 403, 'not from another device', r.text);
  r = await device(null)('/api/login', { username: femail, password: fpw, asKid: 'kiddo' });
  ok(r.status === 403, 'a grown-up who is not a parent or admin cannot', r.text);
  r = await device(null)('/api/login', { username: 'oldkid', password: 'kid-password-1' });
  ok(r.status !== 200, "a kid's old password no longer signs in", r.text);
  const sw = device('100.64.0.7');
  await sw('/api/login', { username: email, password: pw });
  r = await sw('/api/login/kid', { name: 'kiddo' });
  ok(r.j.user === 'kiddo' && (await sw('/api/status')).j.user === 'kiddo', 'a grown-up switches to a kids profile from any device', r.text);
  r = await sw('/api/login/kid', { name: 'oldkid' });
  ok(r.status === 403, 'a kid cannot switch on', r.text);

  // ---- linking needs this profile's own proof, and never takes over a profile (SEC-20261212-17) ----
  r = await sw('/api/login/google/start', { link: true });
  ok(r.status === 403, 'a kids profile cannot link Google', r.text);
  const lg = device('100.64.0.30'), x = device('100.64.0.31');
  r = await lg('/api/login', { username: 'oldone', password: 'old-one-pass-1' });
  ok(r.j.user === 'oldone', 'an unlinked profile still signs in with its old password', r.text);
  const xemail = `taker-${u}@example.com`, xpw = 'taker password 1';
  r = await x('/api/register', { email: xemail, password: xpw });
  ok(r.status === 200 && r.j.verify, 'someone signs up an account of their own', r.text);
  const xcode = await lastCode(xemail);
  r = await lg('/api/account/cloud/verify', { email: xemail, code: xcode, password: xpw });
  ok(r.status === 400 && !/linked/.test(r.text), "a code alone cannot link a profile that didn't start linking", r.text);
  r = await x('/api/login/verify', { email: xemail, code: xcode, password: xpw });
  ok(r.status === 403 && r.j.notAdded, 'that account is confirmed but not let in', r.text);
  const lemail = `oldone-${u}@example.com`, lpw = 'old one cloud pass';
  r = await lg('/api/account/cloud/register', { email: lemail, password: lpw });
  ok(r.status === 200 && r.j.verify, 'the profile itself starts linking a new account', r.text);
  const lcode = await lastCode(lemail);
  r = await phone('/api/account/cloud/verify', { email: lemail, code: lcode, password: lpw });
  ok(r.status === 400, 'another profile cannot finish that link', r.text);
  r = await lg('/api/account/cloud/verify', { email: lemail, code: lcode, password: lpw });
  ok(r.status === 200 && r.j.linked, 'the profile that started it finishes the link', r.text);
  r = await lg('/api/account/cloud/verify', { email: lemail, code: lcode, password: lpw });
  ok(r.status === 400, 'only once', r.text);
  r = await lg('/api/account/cloud/link', { identifier: xemail, password: xpw });
  ok(r.status === 409, 'a linked profile is not re-pointed to another account', r.text);
  r = await device('100.64.0.32')('/api/login', { username: xemail, password: xpw });
  ok(r.status === 403 && r.j.notAdded, 'so that account still cannot get in', r.text);
  r = await device('100.64.0.33')('/api/login', { username: lemail, password: lpw });
  ok(r.j.user === 'oldone', 'the real owner still can', r.text);

  // ---- Continue with Google ----
  const g1 = device(null);
  r = await g1('/api/login/google/start', {});
  ok(r.status === 200 && r.j.url.startsWith('https://accounts.google.com/') && r.j.nonce, 'Google start', r.text);
  const ret = new URL(new URL(r.j.url).searchParams.get('redirect_uri'));
  ok(ret.pathname === '/google/callback', 'Google comes back to the login server first');
  r = await device('100.64.0.9')('/api/login/google/poll', { nonce: r.j.nonce });
  ok(r.status === 400, 'another device cannot collect it');
  let st = await g1('/api/login/google/start', {});
  let done = await googleBrowser(st.j.url, { sub: 'g-owner-' + u, email });
  ok(done.startsWith('/api/login/google/done?flow='), 'the browser is sent to the PC', done);
  r = await g1('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.j.pending, 'still waiting before the done page');
  r = await device('100.64.0.9')(done);
  ok(r.status === 403 && /same device/.test(r.text), 'the done page only works on the device that started', r.status);
  r = await device(null)(done);
  ok(r.status === 200 && /signed in/i.test(r.text), 'done page on this PC', r.text.slice(0, 200));
  r = await g1('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.status === 200 && r.j.user === 'owner', 'Google opens the owner profile (same email)', r.text);
  r = await g1('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.status === 400, 'collected only once');
  r = await g1('/api/account/cloud');
  ok(r.j.linked?.google, 'Google now shows as linked', r.text);

  // Google from a phone: same phone address finishes it
  const gp = device('100.64.0.20');
  st = await gp('/api/login/google/start', {});
  done = await googleBrowser(st.j.url, { sub: 'g-friend-' + u, email: femail });
  r = await device(null)(done);
  ok(r.status === 403, 'phone flow cannot be finished on the PC', r.status);
  r = await device('100.64.0.20')(done);
  ok(r.status === 200, "phone's browser finishes it", r.status);
  r = await gp('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.j.user === 'friend', 'Google on the phone opens the friend profile', r.text);

  // a Google account the admin added by its email, never signed up with a password
  const gemail = `gonly-${u}@gmail.com`;
  await pc('/api/users', { username: 'gonly', role: 'standard', invite: gemail });
  const gg = device(null);
  st = await gg('/api/login/google/start', {});
  done = await googleBrowser(st.j.url, { sub: 'g-only-' + u, email: gemail });
  await device(null)(done);
  r = await gg('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.j.user === 'gonly', 'Google-only person lands in their profile', r.text);
  r = await gg('/api/account/cloud');
  ok(r.j.linked && !r.j.hasPassword, 'no password on that account', r.text);
  r = await gg('/api/2fa/setup', { currentPassword: '' });
  ok(r.status === 200, 'a fresh Google sign-in counts as "confirm it\'s you"', r.text);
  st = await device(null)('/api/login/google/start', {});
  r = await device(null)(`/api/login/google/done?flow=x&code=y`);
  ok(r.status === 400, 'unknown flow refused');
  st = await gg('/api/login/google/start', {});
  r = await gg(`/api/login/google/done?flow=${new URL(st.j.url).searchParams.get('state')}&error=cancelled`);
  r = await gg('/api/login/google/poll', { nonce: st.j.nonce });
  ok(r.status === 400 && /cancel/i.test(r.j.error), 'cancelled Google sign-in', r.text);

  // ---- password change, forgot password ----
  const pw2 = 'second cloud pass';
  r = await pc('/api/password', { current: 'wrong current pw', next: pw2 });
  ok(r.status === 400, 'password change needs the current one', r.text);
  r = await pc('/api/password', { current: pw, next: pw2 });
  ok(r.status === 200, 'password changed', r.text);
  ok((await device(null)('/api/login', { username: email, password: pw })).status !== 200, 'old password refused');
  ok((await device(null)('/api/login', { username: email, password: pw2 })).j.user === 'owner', 'new password works');
  r = await other('/api/login/reset', { identifier: `owner_${u}` });
  ok(r.status === 200, 'forgot password: code sent', r.text);
  const pw3 = 'third cloud pass';
  r = await other('/api/login/reset/finish', { identifier: `owner_${u}`, code: await lastCode(email), password: pw3 });
  ok(r.status === 200 && r.j.user === 'owner', 'reset signs in (from another device)', r.text);
  r = await pc('/api/account/cloud');
  ok(r.status === 401, 'reset signed the other devices out', r.status);
  ok((await device(null)('/api/login', { username: email, password: pw3 })).j.user === 'owner', 'new password after reset');

  // ---- username change; admins unlink ----
  const admin = device(null); await admin('/api/login', { username: email, password: pw3 });
  r = await admin('/api/account/cloud/username', { username: `boss_${u}`, password: pw3 });
  ok(r.j.username === `boss_${u}`, 'username changed', r.text);
  ok((await device(null)('/api/login', { username: `boss_${u}`, password: pw3 })).j.user === 'owner', 'new username signs in');
  r = await admin('/api/users/friend/cloud', { unlink: true });
  ok(r.status === 200, 'admin unlinks friend', r.text);
  r = await device('100.64.0.7')('/api/login', { username: femail, password: fpw });
  ok(r.status === 403, 'unlinked friend is not let in', r.text);
  r = await admin('/api/users/friend/cloud', { invite: femail });
  r = await device('100.64.0.7')('/api/login', { username: femail, password: fpw });
  ok(r.j.user === 'friend', 'added again: friend is back', r.text);

  fs.writeFileSync(STATE, JSON.stringify({ email, password: pw3, googleOnly: gemail }));
  fakeGoogle.close();
  console.log(`${pass} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
