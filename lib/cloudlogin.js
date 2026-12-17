'use strict';
// Sign-in with an email (or a username the person picks) and a password, or with Google, through the login server:
// cloud/login-server, a Cloudflare Worker the owner runs (see its README). This PC talks to it; browsers, phones and
// TVs keep talking to this PC. While no login server is set, local usernames and passwords work as before.
//
// The login server says who someone is. This PC still decides who may come in and what they may do:
//   users[name].cloud  = { id, email, username, google, salt, at }   a profile linked to a login server account
//   users[name].invite = { to, at }                                   added by an admin by email or username, not here yet
// Kids profiles stay on this PC: their PIN, or a grown-up's sign-in on "Who's watching?", opens them.
// After a password sign-in the profile keeps a local hash of that password (the usual salt/hash/kdf fields; cloud.salt
// says which login server password it belongs to), so "enter your password to confirm" keeps working and people can
// sign in on this PC while the login server can't be reached. A sign-in the login server refuses forgets it.
// Profiles that aren't linked yet keep their old password until they link (the screen after signing in, or Settings).
const crypto = require('crypto');

// The login server a new install uses: the owner's, once it is deployed (cloud/login-server/README.md, last step).
// Builds read it from lib/login-server.local.json ({ "url": "https://…" }): it goes into the app, like
// lib/builtin-keys.json, but not into the published source (*.local.json is git-ignored). No file: sign-in stays as
// before. VB_LOGIN_SERVER overrides it (tests, or someone running their own login server; 'off' = the old sign-in only).
// Admins can change it in Settings.
const USER_AGENT = `SmileMediaStreamer/${require('../package.json').version}`;
const DEFAULT_URL = process.env.VB_LOGIN_SERVER === 'off' ? '' : process.env.VB_LOGIN_SERVER || (() => {
  try { const u = String(require('./login-server.local.json').url || '').trim(); return /^https:\/\/[^\s/]+/.test(u) ? u : ''; } catch { return ''; }
})();
const NEW_KDF = 'scrypt:32768:8:1';
const FLOW_MS = 10 * 60e3, PENDING_MS = 30 * 60e3, RECENT_MS = 15 * 60e3, INFO_MS = 10 * 60e3;
const PASS_ON = ['remaining', 'lockedUntil', 'retryAt', 'field', 'expired', 'pending', 'notAdded'];

function createCloudLogin(ctx) {
  const { users, config, save, send, readJson } = ctx;
  const err = (status, message, data = {}) => Object.assign(new Error(message), { status, data });
  const hasPw = u => !!(u && u.salt && u.hash);
  const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

  // ===================== the login server =====================
  const serverUrl = () => String(config.loginServer?.url ?? DEFAULT_URL).trim().replace(/\/+$/, '');
  const on = () => !!serverUrl();
  let registering = null;
  function registerPc() { // this PC's own key for the login server, made the first time it is needed
    registering ||= (async () => {
      const base = serverUrl();
      const r = await call('/pc/register', {}, { auth: false });
      config.loginServer = { ...(config.loginServer || {}), pc: r.pc, secret: r.secret, for: base };
      save('config.json', config);
    })().finally(() => { registering = null; });
    return registering;
  }
  async function call(path, body, { auth = true, retry = true, base = serverUrl() } = {}) {
    if (!base) throw err(503, 'No login server is set.', { offline: true });
    if (auth && (!config.loginServer?.pc || config.loginServer.for !== base)) await registerPc();
    let r, j = {};
    try {
      r = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT,
          ...(auth ? { authorization: `PC ${config.loginServer.pc}.${config.loginServer.secret}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      j = await r.json().catch(() => ({}));
    } catch { throw err(503, "Can't reach the login server. Check the internet connection, or try again later.", { offline: true }); }
    if (r.status === 401 && j.register && auth && retry) { delete config.loginServer.pc; await registerPc(); return call(path, body, { auth, retry: false, base }); }
    if (!r.ok) {
      const offline = r.status >= 500 && !j.error; // Cloudflare's own error page, not an answer from the login server
      throw err(r.status === 401 ? 400 : r.status, j.error || (offline ? "Can't reach the login server right now. Try again later." : `The login server answered ${r.status}.`), { ...j, offline });
    }
    return j;
  }
  let info = null, infoAt = 0, infoP = null; // what the login server offers (email codes, Google)
  function refreshInfo() {
    if (!on()) { info = null; return Promise.resolve(null); }
    infoP ||= call('/', undefined, { auth: false })
      .then(j => { info = j.service === 'smile-media-streamer-login' ? j : null; infoAt = Date.now(); })
      .catch(() => { if (Date.now() - infoAt > 6 * INFO_MS) info = null; infoAt = Date.now(); })
      .finally(() => { infoP = null; });
    return infoP.then(() => info);
  }
  async function currentInfo() {
    if (!on()) return null;
    if (!infoAt) await Promise.race([refreshInfo(), new Promise(r => setTimeout(r, 4000))]);
    else if (Date.now() - infoAt > INFO_MS) refreshInfo();
    return info;
  }
  if (on()) refreshInfo();

  // What the PC does with a password before it leaves: the login server only ever sees this stretched key.
  function stretch(password, salt, kdf) {
    const m = /^scrypt:(\d+):(\d+):(\d+)$/.exec(String(kdf || ''));
    const [N, r, p] = m ? [+m[1], +m[2], +m[3]] : [];
    if (!m || N < 16384 || N > 1 << 20 || (N & (N - 1)) || r < 1 || r > 16 || p < 1 || p > 4 || !/^[a-f0-9]{32}$/.test(String(salt)))
      throw err(502, 'The login server sent password settings this version does not understand. Update Smile Media Streamer.');
    return ctx.kdfSlot(() => new Promise((ok, no) => crypto.scrypt(String(password).normalize('NFKC'), Buffer.from(salt, 'hex'), 32,
      { N, r, p, maxmem: 128 * N * r * 2 + (1 << 20) }, (e, k) => e ? no(e) : ok(k.toString('base64url')))));
  }
  async function newPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, kdf: NEW_KDF, key: await stretch(password, salt, NEW_KDF) };
  }
  async function passwordSignin(identifier, password) { // → { account, salt } or { needsVerify, email }
    const s = await call('/login/salt', { identifier });
    const key = await stretch(password, s.salt, s.kdf);
    const r = await call('/login', { identifier, key });
    if (r.needsVerify) pending.set(String(r.email).toLowerCase(), { salt: s.salt, kdf: s.kdf, keyHash: sha(key), at: Date.now() });
    return { ...r, salt: s.salt };
  }
  // Sign-ups and sign-ins waiting for their email code: what the password stretched to, so the verify step can check
  // the password typed with it and remember it locally (above) without asking the login server again.
  const pending = new Map();
  setInterval(() => { for (const m of [pending, linking]) for (const [k, v] of m) if (Date.now() - v.at > PENDING_MS) m.delete(k); }, 60e3).unref();

  // ===================== accounts ↔ profiles on this PC =====================
  function linkedTo(id) { return Object.keys(users).find(n => users[n].cloud?.id === id) || null; }
  function link(name, account) {
    const u = users[name];
    u.cloud = { id: account.id, email: account.email, username: account.username || null, google: !!account.google,
      at: u.cloud?.at || Date.now(), ...(u.cloud?.id === account.id && u.cloud.salt ? { salt: u.cloud.salt } : {}) };
    delete u.invite;
    save('users.json', users);
  }
  function freeName(base) {
    let b = String(base || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 28);
    if (b.length < 3) b = 'user';
    let n = b, i = 2;
    while (users[n]) n = b + i++;
    return n;
  }
  // Which profile an account opens: its linked one, or one an admin added for its email or username.
  function resolve(account, { linkTo } = {}) {
    const mine = linkedTo(account.id);
    if (linkTo) {
      if (mine && mine !== linkTo) throw err(409, `That account is already linked to the profile "${mine}" on this PC.`);
      // never re-points a linked profile: that would let one account take over another's profile (SEC-20261212-17)
      if (users[linkTo]?.cloud && users[linkTo].cloud.id !== account.id) throw err(409, 'This profile is already linked to another account. An admin can unlink it in Settings → Accounts.');
      link(linkTo, account);
      return linkTo;
    }
    if (mine) { link(mine, account); return mine; } // keeps the email and username up to date
    const e = account.email.toLowerCase(), un = (account.username || '').toLowerCase();
    const invited = Object.keys(users).find(n => !users[n].cloud && users[n].invite && (users[n].invite.to === e || (un && users[n].invite.to === un)));
    if (invited) { link(invited, account); return invited; }
    if (!Object.keys(users).length) { // the first account on a new PC becomes its admin (like the first local account did)
      const name = freeName(account.username || e.split('@')[0]);
      users[name] = { created: Date.now(), role: 'admin' };
      link(name, account);
      config.setupWizard = true; save('config.json', config);
      return name;
    }
    throw err(403, `${account.email} hasn't been added to this PC yet. Ask whoever runs it to add you in Settings → Accounts.`, { notAdded: true });
  }
  async function remember(name, password, salt) { // the local copy of the login server password (see the top)
    const u = users[name];
    if (!u?.cloud || !salt || (u.cloud.salt === salt && hasPw(u))) return;
    Object.assign(u, await ctx.hashPassword(password));
    u.cloud.salt = salt;
    save('users.json', users);
  }
  function forget(name) {
    const u = users[name]; if (!u) return;
    delete u.salt; delete u.hash; delete u.kdf; if (u.cloud) delete u.cloud.salt;
    save('users.json', users);
  }
  const legacy = name => { const u = users[name]; return !!u && !u.cloud && hasPw(u) && u.role !== 'kid'; };
  const byCloudName = id => { const l = String(id || '').trim().toLowerCase(); return Object.keys(users).find(n => users[n].cloud && (users[n].cloud.email === l || (users[n].cloud.username || '').toLowerCase() === l)) || null; };
  const mayOpenKid = (adult, kid) => users[kid]?.role === 'kid' && users[adult] && users[adult].role !== 'kid'
    && (ctx.isAdmin(adult) || (users[kid].parents || []).includes(adult));
  const recent = session => Date.now() - (session.s.created || 0) < RECENT_MS;
  // Linking decides who can sign in to a profile from now on, so every way of linking (password, new account + emailed
  // code, Google) needs the same proof first: the password used on this PC, or a sign-in in the last 15 minutes. Never
  // for kids profiles. A code or Google sign-in then only links a profile that passed that check (SEC-20261212-17).
  async function mayLink(session, current) {
    if (users[session.user]?.role === 'kid') throw err(403, 'Kids profiles stay on this PC.');
    if (!recent(session) && !(await confirm(session, current))) throw err(400, 'Enter the password you use on this PC to link it.', { field: 'current' });
  }
  const linking = new Map(); // email → { user, at }: links that passed mayLink and wait for their emailed code

  // "Enter your password to confirm": the password, or for accounts without one (Google only) a sign-in in the last 15 minutes
  async function confirm(session, password) {
    const u = users[session.user];
    if (hasPw(u)) return !!password && ctx.verifyPassword(u, String(password));
    if (u?.cloud && password) {
      try { const r = await passwordSignin(u.cloud.email, String(password)); if (r.account?.id === u.cloud.id) { await remember(session.user, String(password), r.salt); return true; } }
      catch (e) { if (!e.status) throw e; }
      return false;
    }
    return recent(session);
  }

  // A sign-in worked: two-step code if the account has it and this isn't the PC itself, else a session.
  function signedIn(req, res, name, method, asKid) {
    if (asKid) { // a grown-up opened a kids profile on "Who's watching?"
      if (!ctx.isThisPC(req)) return send(res, 403, { error: 'Kids profiles open from "Who\'s watching?" on the PC. Elsewhere, sign in and switch from your account menu.' });
      if (!mayOpenKid(name, asKid)) return send(res, 403, { error: `That account can't open ${asKid}'s profile. Ask an admin.` });
      return ctx.finishSignin(req, res, asKid, `opened by ${name}`);
    }
    if (ctx.needsTotp(name, req)) return send(res, 200, { needsCode: true, ticket: ctx.newTotpTicket(name, ctx.clientIp(req)) });
    return ctx.finishSignin(req, res, name, method);
  }
  function fail(res, e) {
    if (!e?.status) throw e;
    const out = { error: e.message };
    for (const k of PASS_ON) if (e.data?.[k] !== undefined) out[k] = e.data[k];
    return send(res, e.status, out);
  }
  // a little brake on sign-ups, resets and Google starts from one address (the login server has its own limits too)
  const brakes = new Map();
  function brake(req, what, max = 20) {
    const k = what + ':' + ctx.clientIp(req), b = brakes.get(k) || { n: 0, at: Date.now() };
    if (Date.now() - b.at > 3600e3) { b.n = 0; b.at = Date.now(); }
    b.n++; brakes.set(k, b);
    if (b.n > max) throw err(429, 'Too many tries from this device. Try again in an hour.');
  }
  setInterval(() => { for (const [k, b] of brakes) if (Date.now() - b.at > 3600e3) brakes.delete(k); }, 600e3).unref();

  // ===================== sign-in (no session) =====================
  async function login(req, res, body) {
    const ip = ctx.clientIp(req);
    const identifier = String(body.username || body.identifier || '').trim().slice(0, 254), lname = identifier.toLowerCase();
    const password = String(body.password || '').slice(0, 1000);
    const asKid = body.asKid ? String(body.asKid).toLowerCase().slice(0, 64) : null;
    const ipLock = ctx.lockInfo('ips', ip);
    if (ipLock) return send(res, 429, { error: 'Too many failed attempts from this device. Try again later.', lockedUntil: ipLock });
    if (!identifier || !password) return send(res, 400, { error: 'Enter your email or username and your password.' });
    // a linked profile's name on this PC works too ("Who's watching?" fills it in): it stands for that profile's email
    const local = users[lname]?.cloud ? lname : null;
    const cloudId = local ? users[local].cloud.email : identifier;
    const known = local || byCloudName(lname) || (users[lname] ? lname : null);
    const acctLock = known && ctx.lockInfo('accounts', known);
    if (acctLock) return send(res, 423, { error: 'This account is temporarily locked after too many wrong attempts.', lockedUntil: acctLock });
    // a profile here that isn't linked yet: its old password still works (then it is asked to link)
    if (legacy(lname) && await ctx.verifyPassword(users[lname], password)) return signedIn(req, res, lname, 'password', asKid);
    let r;
    try { r = await passwordSignin(cloudId, password); }
    catch (e) {
      if (!e.status) throw e;
      const name = local || byCloudName(lname);
      if (e.data?.offline) { // the login server can't be reached: the password this PC remembers from the last sign-in
        if (name && hasPw(users[name]) && await ctx.verifyPassword(users[name], password)) return signedIn(req, res, name, 'password (login server offline)', asKid);
        // a password checked here and wrong still counts, or a login server that can't be reached would switch the lock off
        if (!known) ctx.recordFailure('?' + lname.slice(0, 64), ip);
        else if ((name && hasPw(users[name])) || legacy(lname)) {
          ctx.logSignin(known, req, false, 'password', 'wrong password (login server offline)');
          const f = ctx.recordFailure(known, ip); if (f.lockedUntil) return send(res, 423, { error: 'Too many wrong attempts. Account locked.', lockedUntil: f.lockedUntil });
        }
        return send(res, 503, { error: "Can't reach the login server, and this PC has no saved sign-in for that account. Try again later." });
      }
      if (e.status === 400 && e.data?.remaining !== undefined) { // a wrong password, by the login server's count
        if (name && hasPw(users[name]) && await ctx.verifyPassword(users[name], password)) forget(name); // changed elsewhere since
        if (known) { ctx.logSignin(known, req, false, 'password', 'wrong password'); const f = ctx.recordFailure(known, ip); if (f.lockedUntil) return send(res, 423, { error: 'Too many wrong attempts. Account locked.', lockedUntil: f.lockedUntil }); }
        else ctx.recordFailure('?' + lname.slice(0, 64), ip);
      }
      return fail(res, e);
    }
    if (r.needsVerify) return send(res, 200, { needsVerify: true, email: r.email });
    let name; try { name = resolve(r.account); } catch (e) { return fail(res, e); }
    await remember(name, password, r.salt);
    return signedIn(req, res, name, 'password', asKid);
  }
  async function register(req, body) { // → { verify, email }
    brake(req, 'register');
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    const username = String(body.username || '').trim() || null, password = String(body.password || '');
    const pwBad = ctx.validatePassword(password), userBad = username ? ctx.validateUsername(username) : null;
    if (pwBad || userBad) throw err(400, pwBad || userBad, { field: pwBad ? 'password' : 'username' });
    const np = await newPassword(password);
    await call('/register', { email, username, salt: np.salt, key: np.key });
    pending.set(email, { salt: np.salt, kdf: np.kdf, keyHash: sha(np.key), at: Date.now() });
    return { verify: true, email };
  }
  async function verify(body, linkTo) { // the emailed code → the profile it opens (and the password remembered)
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    const r = await call('/verify', { email, code: String(body.code || '').slice(0, 12) });
    const name = resolve(r.account, { linkTo });
    const p = pending.get(email); pending.delete(email);
    if (p && body.password && sha(await stretch(String(body.password), p.salt, p.kdf)) === p.keyHash) await remember(name, String(body.password), p.salt);
    return name;
  }

  // ===================== "Continue with Google" =====================
  // The browser (or the Android app's / desktop app's system browser) goes to Google and back to this PC's
  // /api/login/google/done. Only the device that started may finish: the PC itself, or the same address, so a sign-in
  // link sent to someone else can't sign the sender in. The page that started it collects the session by polling.
  const flows = new Map(); // nonce → { flow, ip, thisPC, linkTo, at, result }
  setInterval(() => { for (const [k, f] of flows) if (Date.now() - f.at > FLOW_MS) flows.delete(k); }, 60e3).unref();
  function returnTo(req) {
    const host = String(req.headers.host || '');
    if (host.length > 200 || !/^([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/i.test(host)) throw err(400, 'Bad request.');
    const https = req.socket.encrypted || ctx.viaTailscale(req) || /^https$/i.test(String(req.headers['x-forwarded-proto'] || ''));
    return `${https ? 'https' : 'http'}://${host}/api/login/google/done`;
  }
  const sameDevice = (req, f) => (f.thisPC && ctx.isThisPC(req)) || (!f.thisPC && !ctx.isThisPC(req) && ctx.deviceIp(req) === f.ip);
  async function googleStart(req, linkTo) {
    brake(req, 'google', 30);
    const r = await call('/google/start', { returnTo: returnTo(req) });
    const nonce = crypto.randomBytes(24).toString('hex');
    flows.set(nonce, { flow: r.flow, ip: ctx.deviceIp(req), thisPC: ctx.isThisPC(req), linkTo: linkTo || null, at: Date.now(), result: null });
    return { url: r.url, nonce };
  }
  function page(res, status, title, text) {
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Frame-Options': 'DENY' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="font:16px system-ui,sans-serif;background:#0f1115;color:#e8e8e8;display:grid;place-items:center;min-height:90vh;margin:0">
<main style="max-width:28em;padding:2em;text-align:center"><h1 style="font-size:1.3em">${esc(title)}</h1><p>${esc(text)}</p></main>`);
  }
  async function googleDone(req, res, url) {
    const id = url.searchParams.get('flow') || '';
    const f = [...flows.values()].find(x => x.flow === id);
    if (!f || Date.now() - f.at > FLOW_MS) return page(res, 400, 'This sign-in has expired', 'Go back to Smile Media Streamer and press Continue with Google again.');
    if (!sameDevice(req, f)) return page(res, 403, 'Finish on the same device', 'Open this on the device where Continue with Google was pressed.');
    if (f.result) return page(res, 200, 'Already done', 'You can close this tab and go back to Smile Media Streamer.');
    if (url.searchParams.get('error')) {
      f.result = { error: url.searchParams.get('error') === 'cancelled' ? 'Google sign-in was cancelled.' : "Google sign-in didn't work. Try again." };
      return page(res, 200, 'Google sign-in was cancelled', 'You can close this tab and go back to Smile Media Streamer.');
    }
    try {
      const r = await call('/google/finish', { flow: f.flow, code: String(url.searchParams.get('code') || '').slice(0, 100) });
      f.result = { user: resolve(r.account, { linkTo: f.linkTo }) };
      return page(res, 200, f.linkTo ? 'Account linked' : 'You are signed in', 'You can close this tab and go back to Smile Media Streamer.');
    } catch (e) {
      if (!e.status) throw e;
      f.result = { error: e.message, status: e.status, data: e.data };
      return page(res, 200, "Couldn't sign in", e.message);
    }
  }
  function googlePoll(req, res, body) {
    const nonce = String(body.nonce || ''), f = flows.get(nonce);
    if (!f || Date.now() - f.at > FLOW_MS || !sameDevice(req, f)) return send(res, 400, { error: 'This Google sign-in has expired. Try again.', expired: true });
    if (!f.result) return send(res, 200, { pending: true });
    flows.delete(nonce);
    if (f.result.error) return fail(res, err(f.result.status || 400, f.result.error, f.result.data || {}));
    if (f.linkTo) return send(res, 200, { linked: true });
    return signedIn(req, res, f.result.user, 'Google');
  }

  // ===================== routes =====================
  async function handlePublic(req, res, { url, p, method }) {
    if (p === '/api/login/options' && method === 'GET') {
      const i = await currentInfo();
      return send(res, 200, { cloud: on() ? { reachable: !!i, email: i ? !!i.email : true, google: !!i?.google } : null }), true;
    }
    if (!on() || !p.startsWith('/api/login') && p !== '/api/register') return false;
    try {
      if (p === '/api/login' && method === 'POST') return await login(req, res, await readJson(req)), true;
      if (p === '/api/register' && method === 'POST') return send(res, 200, await register(req, await readJson(req))), true;
      if (p === '/api/login/verify' && method === 'POST') {
        const body = await readJson(req);
        return signedIn(req, res, await verify(body), 'password'), true;
      }
      if (p === '/api/login/resend' && method === 'POST') {
        brake(req, 'resend'); const { email } = await readJson(req);
        return send(res, 200, await call('/verify/resend', { email: String(email || '').slice(0, 254) })), true;
      }
      if (p === '/api/login/reset' && method === 'POST') {
        brake(req, 'reset'); const { identifier } = await readJson(req);
        await call('/reset/start', { identifier: String(identifier || '').trim().slice(0, 254) });
        return send(res, 200, { ok: true }), true;
      }
      if (p === '/api/login/reset/finish' && method === 'POST') {
        const body = await readJson(req), password = String(body.password || '');
        const bad = ctx.validatePassword(password); if (bad) throw err(400, bad);
        const np = await newPassword(password);
        const r = await call('/reset/finish', { identifier: String(body.identifier || '').trim().slice(0, 254), code: String(body.code || '').slice(0, 12), salt: np.salt, key: np.key });
        const name = resolve(r.account);
        await remember(name, password, np.salt);
        for (const [t, s] of ctx.sessions) if (s.user === name) ctx.sessions.delete(t); // a new password signs out other devices
        return signedIn(req, res, name, 'password reset'), true;
      }
      if (p === '/api/login/google/start' && method === 'POST') {
        const body = await readJson(req), session = body.link ? ctx.getSession(req) : null;
        if (body.link && !session) return send(res, 401, { error: 'Not logged in.' }), true;
        if (body.link) await mayLink(session, body.current);
        return send(res, 200, await googleStart(req, session?.user)), true;
      }
      if (p === '/api/login/google/done' && method === 'GET') return await googleDone(req, res, url), true;
      if (p === '/api/login/google/poll' && method === 'POST') return googlePoll(req, res, await readJson(req)), true;
    } catch (e) { return fail(res, e), true; }
    return false;
  }

  async function handle(req, res, { p, method, session }) {
    let m;
    const u = users[session.user];
    try {
      // ---- your own sign-in ----
      if (p === '/api/account/cloud' && method === 'GET') {
        const i = await currentInfo();
        return send(res, 200, { on: on(), email: i ? !!i.email : true, google: !!i?.google,
          linked: u.cloud ? { email: u.cloud.email, username: u.cloud.username, google: !!u.cloud.google } : null,
          hasPassword: hasPw(u), needed: on() && !u.cloud && u.role !== 'kid',
          kids: Object.keys(users).filter(n => n !== session.user && mayOpenKid(session.user, n)) }), true;
      }
      if (p.startsWith('/api/account/cloud/') && method === 'POST') {
        if (!on()) throw err(400, 'No login server is set.');
        const body = await readJson(req);
        if (p === '/api/account/cloud/link' || p === '/api/account/cloud/register') { // link this profile (it isn't yet)
          await mayLink(session, body.current);
          const waitFor = email => linking.set(String(email).toLowerCase(), { user: session.user, at: Date.now() });
          if (p === '/api/account/cloud/register') { const r = await register(req, body); waitFor(r.email); return send(res, 200, r), true; }
          const r = await passwordSignin(String(body.identifier || '').trim().slice(0, 254), String(body.password || ''));
          if (r.needsVerify) { waitFor(r.email); return send(res, 200, { needsVerify: true, email: r.email }), true; }
          await remember(resolve(r.account, { linkTo: session.user }), String(body.password), r.salt);
          return send(res, 200, { linked: true }), true;
        }
        if (p === '/api/account/cloud/verify') { // only finishes a link this profile started above
          const e = String(body.email || '').trim().toLowerCase(), l = linking.get(e);
          if (!l || l.user !== session.user || Date.now() - l.at > PENDING_MS) throw err(400, 'Start linking again: enter your details and the password you use on this PC.');
          await verify(body, session.user); linking.delete(e);
          return send(res, 200, { linked: true }), true;
        }
        if (!u.cloud) throw err(400, 'Link this profile first.');
        if (p === '/api/account/cloud/username') {
          const username = String(body.username || '').trim() || null;
          if (username) { const bad = ctx.validateUsername(username); if (bad) throw err(400, bad); }
          const s = await call('/login/salt', { identifier: u.cloud.email });
          const r = await call('/account/update', body.code ? { identifier: u.cloud.email, code: String(body.code), username }
            : { identifier: u.cloud.email, key: await stretch(String(body.password || ''), s.salt, s.kdf), username });
          link(session.user, r.account);
          return send(res, 200, { username: r.account.username }), true;
        }
        if (p === '/api/account/cloud/code') { // a code to the account's email: to add a password (Google-only accounts) or without the old one
          brake(req, 'reset');
          await call('/reset/start', { identifier: u.cloud.email });
          return send(res, 200, { ok: true, email: u.cloud.email }), true;
        }
      }
      // Change your password: on the login server for linked profiles (with the current one, or an emailed code)
      if (p === '/api/password' && method === 'POST' && on() && u.cloud) {
        const body = await readJson(req), next = String(body.next || '');
        const bad = ctx.validatePassword(next); if (bad) throw err(400, bad);
        const np = await newPassword(next);
        let r;
        if (body.code) r = await call('/account/update', { identifier: u.cloud.email, code: String(body.code).slice(0, 12), salt: np.salt, newKey: np.key });
        else {
          const s = await call('/login/salt', { identifier: u.cloud.email });
          try { r = await call('/account/update', { identifier: u.cloud.email, key: await stretch(String(body.current || ''), s.salt, s.kdf), salt: np.salt, newKey: np.key }); }
          catch (e) { if (e.data?.remaining !== undefined) throw err(400, 'Current password is wrong.', { remaining: e.data.remaining }); throw e; }
        }
        link(session.user, r.account);
        await remember(session.user, next, np.salt);
        for (const [t, s] of ctx.sessions) if (s.user === session.user && t !== session.token) ctx.sessions.delete(t); // sign out other devices
        return send(res, 200, { ok: true }), true;
      }
      // A grown-up switches to a kids profile (from any device)
      if (p === '/api/login/kid' && method === 'POST') {
        const kid = String((await readJson(req)).name || '').toLowerCase();
        if (!mayOpenKid(session.user, kid)) throw err(403, "You can't open that profile.");
        ctx.sessions.delete(session.token);
        return ctx.finishSignin(req, res, kid, `opened by ${session.user}`), true;
      }
      // ---- admins ----
      if ((m = /^\/api\/users\/([a-z0-9_.-]+)\/cloud$/.exec(p)) && method === 'POST') { // change who a profile is for
        if (!ctx.isAdmin(session.user)) throw err(403, 'Only admins can do this.');
        const t = users[m[1]]; if (!t) throw err(404, 'No such user.');
        const body = await readJson(req);
        if (body.unlink) { // the person can't sign in to it until it is linked again (or added again by email)
          if (m[1] === session.user) throw err(400, "You can't unlink your own profile.");
          if (t.cloud) { delete t.cloud; delete t.salt; delete t.hash; delete t.kdf; }
          for (const [k, s] of ctx.sessions) if (s.user === m[1]) ctx.sessions.delete(k);
        }
        if (body.invite !== undefined) {
          if (t.cloud) throw err(400, 'That profile is linked already. Unlink it first.');
          if (t.role === 'kid') throw err(400, 'Kids profiles stay on this PC.');
          const to = String(body.invite || '').trim().toLowerCase();
          if (to) { checkInvite(to); t.invite = { to, at: Date.now() }; } else delete t.invite;
        }
        save('users.json', users);
        return send(res, 200, { ok: true }), true;
      }
      // "Share movie & show info through the login server" (lib/mediadb.js): on unless an admin turns it off
      if (p === '/api/cloud/shared-info' && method === 'POST') {
        if (!ctx.isAdmin(session.user)) throw err(403, 'Only admins can do this.');
        const b = await readJson(req);
        if (typeof b.on !== 'boolean') throw err(400, 'Send on: true or false.');
        if (b.on) delete config.sharedMediaInfo; else config.sharedMediaInfo = false;
        save('config.json', config);
        return send(res, 200, { sharedInfo: config.sharedMediaInfo !== false }), true;
      }
      if (p === '/api/cloud/server') { // which login server this PC uses (admins, and setting it only on the PC itself)
        if (!ctx.isAdmin(session.user)) throw err(403, 'Only admins can do this.');
        if (method === 'GET') return send(res, 200, { url: serverUrl(), builtIn: DEFAULT_URL, info: on() ? await refreshInfo() : null, canSet: ctx.isThisPC(req), sharedInfo: config.sharedMediaInfo !== false,
          googleOnly: Object.keys(users).filter(n => users[n].cloud && !hasPw(users[n])) }), true;
        if (method === 'POST') {
          if (!ctx.isThisPC(req)) throw err(403, 'Change the login server on the PC itself.');
          const raw = String((await readJson(req)).url ?? '').trim().replace(/\/+$/, '');
          if (raw) {
            let x; try { x = new URL(raw); } catch { throw err(400, 'That is not a web address.'); }
            if (!(x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(x.hostname))) || x.username || x.password || x.search || x.hash)
              throw err(400, 'Use the https:// address of the login server.');
            const j = await call('/', undefined, { auth: false, base: x.origin + x.pathname.replace(/\/+$/, '') });
            if (j.service !== 'smile-media-streamer-login') throw err(400, "That address isn't a Smile Media Streamer login server.");
          }
          config.loginServer = { url: raw }; // a different server: this PC registers again on first use
          save('config.json', config);
          info = null; infoAt = 0;
          return send(res, 200, { url: serverUrl(), info: on() ? await refreshInfo() : null }), true;
        }
      }
    } catch (e) { return fail(res, e), true; }
    return false;
  }

  // For POST /api/users (server.js): a new profile without a password, once a login server is set.
  function checkInvite(to) {
    if (to.includes('@') ? !/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/.test(to) : !!ctx.validateUsername(to))
      throw err(400, 'Enter the email address, or the username, they sign in with.');
    const taken = Object.keys(users).find(n => users[n].invite?.to === to || users[n].cloud?.email === to || (users[n].cloud?.username || '').toLowerCase() === to);
    if (taken) throw err(400, `The profile "${taken}" is already for ${to}.`);
  }
  async function newProfileFields(body) { // → fields for users[name], or null when the old password way applies
    if (!on() || body.password) return null;
    if (body.role === 'kid') {
      const pin = String(body.pin || '');
      if (pin && !/^\d{4,8}$/.test(pin)) throw err(400, 'The PIN must be 4–8 digits.');
      return pin ? { switchPin: await ctx.hashPassword(pin) } : {};
    }
    const to = String(body.invite || '').trim().toLowerCase();
    checkInvite(to);
    return { invite: { to, at: Date.now() } };
  }
  const publicFields = u => ({ cloud: u.cloud ? { email: u.cloud.email, username: u.cloud.username || null, google: !!u.cloud.google } : null,
    invite: u.invite?.to || null, hasPassword: hasPw(u) });

  // call: also used by lib/mediadb.js (the shared movie & show info), with this PC's own login-server key
  return { on, call, handlePublic, handle, newProfileFields, publicFields, confirm, hasPassword: hasPw, fail };
}

module.exports = { createCloudLogin, DEFAULT_URL };
