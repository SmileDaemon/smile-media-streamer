// Smile Media Streamer login server: a Cloudflare Worker with a D1 database (see README.md).
//
// Who talks to it: each Smile Media Streamer PC, server to server, with its own PC key. Phones and other devices sign
// in through their PC as before. Browsers come for Google's redirect back after "Continue with Google", and the
// website's account page (docs/account.html) uses the /web/* routes: only from the website's origin (CORS), rate
// limited by IP address where the PC routes use the PC, with a short-lived session token (a bearer header, no cookies).
// Passwords never reach this server: the PC (or the account page, with the same scrypt settings) stretches them first,
// and only an HMAC of that is stored.
// It knows who people are (email, optional username, Google ID), never what is in anyone's library. Roles, kids
// profiles and who may use which PC stay on the PCs.

import { SCHEMA } from './schema.js';
import { GMAIL_SCOPE, buildMessage, seal, unseal, accessToken, sendGmail } from './gmail.js';
import { MEDIA_SCHEMA, mediaRoutes, refreshMedia } from './media.js'; // the shared media-info cache

const VERSION = 1;
const DAILY_CRON = '17 4 * * *';                 // wrangler.jsonc: the cleanup; any other cron there is the media refresh
const KDF = 'scrypt:32768:8:1';                     // what the PC runs on the password (sent with each salt)
const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const CODE_MINUTES = 15, FLOW_MINUTES = 10;
const LOCK_MAX = 10, LOCK_WINDOW = 15 * MIN;        // wrong passwords per account before it is locked for a while
const MAIL_PER_DAY = 280;                           // well under Gmail's ~500 a day for a personal account
// emails per network (an IPv4 address, or an IPv6 /64): one network can use at most a seventh of MAIL_PER_DAY, so
// nobody can use it up on purpose and block everyone else's codes
const MAIL_PER_NET_HOUR = 20, MAIL_PER_NET_DAY = 40;
const WEB_ORIGIN = 'https://smiledaemon.github.io'; // the website (GitHub Pages); its account page is the only one let in
const WEB_PAGE = WEB_ORIGIN + '/smile-media-streamer/account.html';
const SESSION_MINUTES = 60, WEB_FAIL_MAX = 60;      // website sign-ins last an hour; wrong passwords per IP address an hour

const EMAIL = /^[^\s@"<>,;]{1,64}@[^\s@"<>,;]{1,190}\.[^\s@"<>,;]{2,63}$/;
const USERNAME = /^[a-zA-Z0-9_.-]{3,32}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;                  // 32 bytes from the PC's scrypt, base64url
const SALT = /^[a-f0-9]{32}$/;
const FLOW_ID = /^[A-Za-z0-9_-]{22}$/;

const enc = new TextEncoder();
const now = () => Date.now();
const rand = n => crypto.getRandomValues(new Uint8Array(n));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function same(a, b) { // constant-time compare of two hex/base64 strings
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function sixDigits() {
  const max = 4294000000; // a multiple of 1,000,000, so every code is equally likely
  for (;;) { const n = crypto.getRandomValues(new Uint32Array(1))[0]; if (n < max) return String(n % 1e6).padStart(6, '0'); }
}
const normEmail = e => { const s = String(e || '').trim().toLowerCase(); return s.length <= 254 && EMAIL.test(s) ? s : null; };
const verifierOf = (env, key) => hmac(env.PEPPER, 'v1|' + key);
const codeHash = (env, email, purpose, code) => hmac(env.PEPPER, `code|${purpose}|${email}|${code}`);
// Emails go out from the Gmail account the owner connected at /gmail/connect (README.md step 5)
async function gmailLink(env) { // the connected account, while it is still the one GMAIL_USER names
  const who = normEmail(env.GMAIL_USER);
  if (!who || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'gmail'").first();
  let g = null; try { g = row && JSON.parse(row.value); } catch {}
  return g && g.user === who && g.token ? g : null;
}
const mailReady = async env => env.DEV_OUTBOX === '1' || !!(await gmailLink(env));
const gmailTokens = {}; // the current access token, kept for this running copy of the Worker
const tokenUrlOf = env => (env.DEV_OUTBOX === '1' && env.DEV_GOOGLE_TOKEN_URL) || 'https://oauth2.googleapis.com/token'; // a stand-in Google for local tests only
const googleReady = env => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
// Google sends people back to this same address (PUBLIC_URL only if it has to be another one)
const redirectUri = (env, origin) => (env.PUBLIC_URL || origin).replace(/\/+$/, '') + '/google/callback';

class HttpError extends Error { constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; } }
const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };
const EXPIRED = 'That code has expired. Ask for a new one.';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(status, title, text) {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><body style="font:16px system-ui,sans-serif;background:#0f1115;color:#e8e8e8;display:grid;place-items:center;min-height:90vh;margin:0">
<main style="max-width:28em;padding:2em;text-align:center"><h1 style="font-size:1.3em">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-frame-options': 'DENY' } });
}
async function readJson(req) {
  if (Number(req.headers.get('content-length') || 0) > 8192) fail(413, 'Too much data.');
  const text = await req.text();
  if (text.length > 8192) fail(413, 'Too much data.');
  let j; try { j = JSON.parse(text || '{}'); } catch { fail(400, 'Bad request.'); }
  return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
}

// ---------- rate limits and lockouts (rows in `limits`) ----------
async function bump(env, key, windowMs) {
  const t = now();
  return env.DB.prepare(`INSERT INTO limits (key, count, reset) VALUES (?1, 1, ?2)
    ON CONFLICT(key) DO UPDATE SET count = CASE WHEN reset <= ?3 THEN 1 ELSE count + 1 END,
                                   reset = CASE WHEN reset <= ?3 THEN ?2 ELSE reset END
    RETURNING count, reset`).bind(key, t + windowMs, t).first();
}
async function limit(env, key, max, windowMs, message) {
  const r = await bump(env, key, windowMs);
  if (r.count > max) fail(429, message, { retryAt: r.reset });
}
async function lockedUntil(env, key, max) {
  const r = await env.DB.prepare('SELECT count, reset FROM limits WHERE key = ?').bind(key).first();
  return r && r.reset > now() && r.count >= max ? r.reset : 0;
}
const unlock = (env, key) => env.DB.prepare('DELETE FROM limits WHERE key = ?').bind(key).run();

// ---------- accounts ----------
const byId = (env, id) => env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
function findAccount(env, identifier) { // an email, or the username people picked
  const id = String(identifier || '').trim().slice(0, 254);
  if (!id) return null;
  return env.DB.prepare(id.includes('@') ? 'SELECT * FROM accounts WHERE email = ?' : 'SELECT * FROM accounts WHERE username = ?').bind(id).first();
}
const pub = a => ({ id: a.id, email: a.email, username: a.username || null, google: !!a.google_sub, password: !!a.verifier });
function checkUsername(u) {
  if (u === null) return null;
  const s = String(u).trim();
  if (!USERNAME.test(s)) fail(400, 'Usernames are 3–32 letters, numbers, or . _ -', { field: 'username' });
  return s;
}
async function usernameFree(env, username, ownId) {
  if (!username) return;
  const t = await env.DB.prepare('SELECT id, email_verified, created FROM accounts WHERE username = ?').bind(username).first();
  if (!t || t.id === ownId) return;
  if (!t.email_verified && now() - t.created > DAY) { // never confirmed: the name is free again
    await env.DB.prepare('UPDATE accounts SET username = NULL WHERE id = ?').bind(t.id).run();
    return;
  }
  fail(409, 'That username is taken. Pick another one.', { field: 'username' });
}
function newKeyFields(b) {
  if (!SALT.test(String(b.salt || '')) || !KEY.test(String(b.key || b.newKey || ''))) fail(400, 'Bad request.');
  return { salt: b.salt, key: b.key || b.newKey };
}

// The password check. The PC sends the stretched key, never the password.
async function checkPassword(env, ctx, identifier, key) {
  if (!KEY.test(String(key || ''))) fail(400, 'Bad request.');
  const acct = await findAccount(env, identifier);
  const lockKey = 'lock:' + (acct ? acct.id : 'x:' + String(identifier || '').trim().toLowerCase().slice(0, 254));
  const until = await lockedUntil(env, lockKey, LOCK_MAX);
  if (until) fail(423, 'Too many wrong passwords. This account is locked for a few minutes.', { lockedUntil: until });
  // per PC, or per network for the website (ctx.pc is then "ip:<networkOf>"; fewer tries, as anyone can send them)
  const pcUntil = await lockedUntil(env, `pcfail:${ctx.pc}`, ctx.web ? WEB_FAIL_MAX : 300);
  if (pcUntil) fail(429, 'Too many wrong passwords from this PC. Try again later.', { retryAt: pcUntil });
  const v = await verifierOf(env, key);
  if (acct && acct.verifier && same(acct.verifier, v)) { await unlock(env, lockKey); return acct; }
  const r = await bump(env, lockKey, LOCK_WINDOW);
  await bump(env, `pcfail:${ctx.pc}`, HOUR);
  fail(401, 'Wrong email, username or password.', { remaining: Math.max(0, LOCK_MAX - r.count) });
}

// ---------- email ----------
async function sendMail(env, to, subject, text) {
  if (env.DEV_OUTBOX === '1') { // local testing: kept in the database instead (see README.md)
    await env.DB.prepare('INSERT INTO dev_outbox (at, to_addr, subject, body) VALUES (?1, ?2, ?3, ?4)').bind(now(), to, subject, text).run();
    return;
  }
  const g = await gmailLink(env);
  if (!g) fail(503, "The login server can't send emails yet.");
  const html = escapeHtml(text).replace(/\n/g, '<br>').replace(/\b(\d{6})\b/, '<b style="font-size:1.6em;letter-spacing:.15em">$1</b>');
  try {
    const opts = { fetch: (u, o) => fetch(u, o), tokenUrl: tokenUrlOf(env), clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
      refreshToken: await unseal(env.PEPPER, g.token), cache: gmailTokens };
    const message = buildMessage({ from: g.user, fromName: env.SENDER_NAME || 'Smile Media Streamer', to, subject, text,
      html: `<div style="font:15px system-ui,sans-serif">${html}</div>` });
    try { await sendGmail({ fetch: opts.fetch, token: await accessToken(opts), message }); }
    catch (e) { if (e.status !== 401) throw e; gmailTokens.token = null; await sendGmail({ fetch: opts.fetch, token: await accessToken(opts), message }); }
  } catch (e) {
    console.error('gmail', e.status || '', String(e.message).slice(0, 200), e.reconnect ? '(connect Gmail again: open /gmail/connect)' : '');
    fail(502, "The login server couldn't send the email. Try again later.");
  }
}
// The network a request comes from (cf-connecting-ip), for the per-network email limit: an IPv4 address as it is, an
// IPv6 address by its first 64 bits, since one home or phone network gets a whole /64 and could rotate addresses in it.
function networkOf(ip) {
  const s = String(ip || 'local').trim().toLowerCase().slice(0, 64);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return mapped[1];
  if (!s.includes(':')) return s;
  const halves = s.split('::');
  if (halves.length > 2) return 'x:' + s;
  const part = h => (h ? h.split(':') : []).flatMap(g => g.includes('.') ? ['0', '0'] : [g]); // a trailing IPv4 is two groups
  const head = part(halves[0]), tail = halves.length === 2 ? part(halves[1]) : [];
  const groups = halves.length === 2 ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return 'x:' + s;
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64';
}
const LOOPBACK = /^(local|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/; // this PC itself (no cf-connecting-ip under wrangler dev)
// The email limits, checked in this order: per network, per address, for the whole server. The network comes first,
// so a network past its limit can't use up anyone's per-address allowance or the server's either (each check counts
// even when a later one refuses). With DEV_OUTBOX (local tests) the PC's own address isn't held to the per-network
// numbers; the tests stand in other networks with cf-connecting-ip, which keep them.
function netLimits(env, ip) {
  const net = networkOf(ip), dev = env.DEV_OUTBOX === '1' && LOOPBACK.test(String(ip || 'local'));
  return [
    [`mailnet:${net}`, dev ? 1000 : MAIL_PER_NET_HOUR, HOUR, 'Too many emails from this network. Try again in an hour.'],
    [`mailnetday:${net}`, dev ? 1000 : MAIL_PER_NET_DAY, DAY, 'Too many emails from this network today. Try again tomorrow.'],
  ];
}
const MAIL_DAY_LIMIT = ['mail:day', MAIL_PER_DAY, DAY, 'The login server has sent all the emails it can today. Try again tomorrow.'];
// netCounted: the route already counted this email against its network (mailNetBudget)
function mailLimits(env, email, ip, netCounted) {
  return [...(netCounted ? [] : netLimits(env, ip)), [`mail:${email}`, 6, HOUR, 'Too many emails to this address. Try again in an hour.'], MAIL_DAY_LIMIT];
}
async function mailBudget(env, email, ip, netCounted) { // counts one email against every limit, or refuses it
  for (const [key, max, windowMs, message] of mailLimits(env, email, ip, netCounted)) await limit(env, key, max, windowMs, message);
}
// Forgot password and "send the code again" count the network's email before they look the account up, whether or
// not it exists: if the network's counters moved only for real accounts, a sign-up's 429 afterwards would tell which
// addresses have one. Those routes answer the same either way, so this answers false instead of refusing.
async function mailNetBudget(env, ip) {
  try { for (const [key, max, windowMs, message] of netLimits(env, ip)) await limit(env, key, max, windowMs, message); return true; }
  catch (e) { if (e instanceof HttpError) return false; throw e; }
}
// Only looks: would an email from this network be refused, or the server's day be used up? /register asks before it
// looks the address up, so the answer is the same either way. Not the per-address limit: that one moves only for
// addresses that have an account (Forgot password), so a 429 from it would tell; /register is quiet about it instead.
async function mailBudgetLeft(env, ip) {
  for (const [key, max, , message] of [...netLimits(env, ip), MAIL_DAY_LIMIT]) {
    const until = await lockedUntil(env, key, max);
    if (until) fail(429, message, { retryAt: until });
  }
}
async function sendCode(env, email, purpose, ip, netCounted) {
  await mailBudget(env, email, ip, netCounted);
  const code = sixDigits();
  await env.DB.prepare(`INSERT INTO codes (email, purpose, code_hash, expires, tries) VALUES (?1, ?2, ?3, ?4, 0)
    ON CONFLICT(email, purpose) DO UPDATE SET code_hash = ?3, expires = ?4, tries = 0`)
    .bind(email, purpose, await codeHash(env, email, purpose, code), now() + CODE_MINUTES * MIN).run();
  const what = purpose === 'reset' ? 'set a new password' : 'confirm your email address';
  await sendMail(env, email, `${code} is your Smile Media Streamer code`,
    `Use this code to ${what} in Smile Media Streamer:\n\n${code}\n\nIt works for ${CODE_MINUTES} minutes. ` +
    `If you didn't ask for it, ignore this email: nothing changes without the code.`);
}
async function useCode(env, email, purpose, code) {
  const c = String(code || '').replace(/\D/g, '');
  const row = await env.DB.prepare('SELECT * FROM codes WHERE email = ?1 AND purpose = ?2').bind(email, purpose).first();
  if (!row || row.expires < now()) fail(400, EXPIRED, { expired: true });
  if (row.tries >= 5) fail(429, 'Too many wrong codes. Ask for a new one.', { expired: true });
  if (c.length !== 6 || !same(row.code_hash, await codeHash(env, email, purpose, c))) {
    await env.DB.prepare('UPDATE codes SET tries = tries + 1 WHERE email = ?1 AND purpose = ?2').bind(email, purpose).run();
    fail(400, 'Wrong code.', { remaining: Math.max(0, 4 - row.tries) });
  }
  await env.DB.prepare('DELETE FROM codes WHERE email = ?1 AND purpose = ?2').bind(email, purpose).run();
}
const quietly = async p => { try { await p; } catch (e) { if (!(e instanceof HttpError)) throw e; } }; // don't reveal limits
// An email that goes out after the answer has (ctx.later: the Worker's waitUntil), for the answers that must not tell
// whether an address has an account: how long they take would tell otherwise. Refusals stay quiet; other errors are logged.
async function sendLater(ctx, p) {
  const q = quietly(p).catch(e => console.error('mail', e?.stack || e));
  if (ctx.later) ctx.later(q); else await q;
}

// ---------- PCs ----------
async function pcRegister(env, ip) {
  await limit(env, `pcreg:${networkOf(ip)}`, env.DEV_OUTBOX === '1' ? 1000 : 20, DAY, 'Too many new PCs from this address today.');
  const id = b64u(rand(12)), secret = b64u(rand(32));
  await env.DB.prepare('INSERT INTO pcs (id, secret_hash, created, last_seen) VALUES (?1, ?2, ?3, ?3)').bind(id, await sha256(secret), now()).run();
  return { pc: id, secret };
}
async function pcAuth(req, env) {
  const m = /^PC ([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/.exec(req.headers.get('authorization') || '');
  const row = m && await env.DB.prepare('SELECT * FROM pcs WHERE id = ?').bind(m[1]).first();
  if (!row || !same(row.secret_hash, await sha256(m[2]))) fail(401, 'This PC is not registered with the login server.', { register: true });
  if (now() - row.last_seen > HOUR) await env.DB.prepare('UPDATE pcs SET last_seen = ?1 WHERE id = ?2').bind(now(), row.id).run();
  return row.id;
}

// ---------- the API (POST, JSON, called by a PC) ----------
const ROUTES = {
  // Salt and stretching settings for a sign-in. Unknown names get a made-up salt that stays the same, so this
  // doesn't tell anyone which emails or usernames have accounts.
  async '/login/salt'(env, b) {
    const a = await findAccount(env, b.identifier);
    if (a && a.salt) return { salt: a.salt, kdf: a.kdf || KDF };
    return { salt: (await hmac(env.PEPPER, 'salt|' + String(b.identifier || '').trim().toLowerCase())).slice(0, 32), kdf: KDF };
  },
  async '/login'(env, b, ctx) {
    const a = await checkPassword(env, ctx, b.identifier, b.key);
    if (!a.email_verified) { await quietly(sendCode(env, a.email, 'verify', ctx.ip)); return { needsVerify: true, email: a.email }; }
    return { account: pub(a) };
  },
  // A new account with a password. Nothing says whether the address already has one: its owner gets an email instead.
  async '/register'(env, b, ctx) {
    const email = normEmail(b.email);
    if (!email) fail(400, 'Enter a valid email address.', { field: 'email' });
    const username = b.username ? checkUsername(b.username) : null;
    const { salt, key } = newKeyFields(b);
    if (!(await mailReady(env))) fail(503, "The login server can't send emails yet, so new accounts can't be confirmed. Use Continue with Google, or ask the owner to finish setting up email.");
    await limit(env, `reg:${ctx.pc}`, 30, HOUR, 'Too many sign-ups from this PC. Try again later.');
    await mailBudgetLeft(env, ctx.ip); // before looking the address up: the same answer either way
    const existing = await env.DB.prepare('SELECT * FROM accounts WHERE email = ?').bind(email).first();
    await usernameFree(env, username, existing?.id);
    if (existing?.email_verified) {
      await sendLater(ctx, (async () => { await mailBudget(env, email, ctx.ip); await sendMail(env, email, 'Your Smile Media Streamer account',
        'Someone tried to make a new Smile Media Streamer account with this email address, but it already has one.\n\n' +
        "If it was you, sign in instead, or use \"Forgot password\" to set a new one. If it wasn't you, you can ignore this email."); })());
      return { ok: true, verify: true };
    }
    const t = now(), v = await verifierOf(env, key);
    try {
      if (existing) await env.DB.prepare('UPDATE accounts SET username = ?1, salt = ?2, kdf = ?3, verifier = ?4, updated = ?5 WHERE id = ?6')
        .bind(username, salt, KDF, v, t, existing.id).run();
      else await env.DB.prepare(`INSERT INTO accounts (id, email, email_verified, username, salt, kdf, verifier, created, updated)
        VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?7)`).bind(b64u(rand(16)), email, username, salt, KDF, v, t).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e?.message))) fail(409, 'That username is taken. Pick another one.', { field: 'username' });
      throw e;
    }
    // quiet and after the answer, like the existing-account email above: a refusal here (6 emails an hour to this
    // address) would tell, and so would the time it takes
    await sendLater(ctx, sendCode(env, email, 'verify', ctx.ip));
    return { ok: true, verify: true };
  },
  async '/verify'(env, b) {
    const email = normEmail(b.email);
    if (!email) fail(400, 'Bad request.');
    await useCode(env, email, 'verify', b.code);
    const a = await env.DB.prepare('SELECT * FROM accounts WHERE email = ?').bind(email).first();
    if (!a) fail(400, EXPIRED, { expired: true });
    await env.DB.prepare('UPDATE accounts SET email_verified = 1, updated = ?1 WHERE id = ?2').bind(now(), a.id).run();
    return { account: pub(a) };
  },
  async '/verify/resend'(env, b, ctx) {
    const email = normEmail(b.email);
    const netOk = await mailNetBudget(env, ctx.ip); // before the lookup: see mailNetBudget
    const a = email && await env.DB.prepare('SELECT email_verified FROM accounts WHERE email = ?').bind(email).first();
    if (a && !a.email_verified && netOk) await sendLater(ctx, sendCode(env, email, 'verify', ctx.ip, true));
    return { ok: true };
  },
  // Forgot password (also how Google-only accounts add a password)
  async '/reset/start'(env, b, ctx) {
    if (!(await mailReady(env))) fail(503, "The login server can't send emails yet, so passwords can't be reset.");
    await limit(env, `resetpc:${ctx.pc}`, 30, HOUR, 'Too many requests from this PC. Try again later.');
    const netOk = await mailNetBudget(env, ctx.ip); // before the lookup: see mailNetBudget
    const a = await findAccount(env, b.identifier);
    if (a && netOk) await sendLater(ctx, sendCode(env, a.email, 'reset', ctx.ip, true));
    return { ok: true };
  },
  async '/reset/finish'(env, b) {
    const { salt, key } = newKeyFields(b);
    const a = await findAccount(env, b.identifier);
    if (!a) fail(400, EXPIRED, { expired: true });
    await useCode(env, a.email, 'reset', b.code);
    await env.DB.prepare('UPDATE accounts SET salt = ?1, kdf = ?2, verifier = ?3, email_verified = 1, updated = ?4 WHERE id = ?5')
      .bind(salt, KDF, await verifierOf(env, key), now(), a.id).run();
    await unlock(env, `lock:${a.id}`);
    await endSessions(env, a.id); // a new password signs the website out everywhere
    return { account: pub(await byId(env, a.id)) };
  },
  // Change the username or password, or drop the Google link. Needs the password, or a code from /reset/start.
  async '/account/update'(env, b, ctx) {
    let a;
    if (b.code) { a = await findAccount(env, b.identifier); if (!a) fail(400, EXPIRED, { expired: true }); await useCode(env, a.email, 'reset', b.code); }
    else a = await checkPassword(env, ctx, b.identifier, b.key);
    const sets = [], vals = [];
    if ('username' in b) {
      const u = b.username ? checkUsername(b.username) : null;
      await usernameFree(env, u, a.id);
      sets.push('username = ?'); vals.push(u);
    }
    if (b.newKey) {
      const { salt, key } = newKeyFields({ salt: b.salt, newKey: b.newKey });
      sets.push('salt = ?', 'kdf = ?', 'verifier = ?'); vals.push(salt, KDF, await verifierOf(env, key));
    }
    if (b.removeGoogle) {
      if (!a.verifier && !b.newKey) fail(400, 'Set a password first, or there would be no way to sign in.');
      sets.push('google_sub = NULL');
    }
    if (sets.length) {
      sets.push('updated = ?'); vals.push(now());
      try { await env.DB.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, a.id).run(); }
      catch (e) { if (/UNIQUE/i.test(String(e?.message))) fail(409, 'That username is taken. Pick another one.', { field: 'username' }); throw e; }
    }
    if (b.newKey || b.removeGoogle) await endSessions(env, a.id, ctx.keep); // website sign-ins end, except the one making the change
    return { account: pub(await byId(env, a.id)) };
  },
  async '/account/delete'(env, b, ctx) {
    let a;
    if (b.code) { a = await findAccount(env, b.identifier); if (!a) fail(400, EXPIRED, { expired: true }); await useCode(env, a.email, 'reset', b.code); }
    else a = await checkPassword(env, ctx, b.identifier, b.key);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(a.id),
      env.DB.prepare('DELETE FROM codes WHERE email = ?').bind(a.email),
      env.DB.prepare('DELETE FROM limits WHERE key = ?').bind('lock:' + a.id),
      env.DB.prepare('DELETE FROM web_sessions WHERE account_id = ?').bind(a.id),
    ]);
    return { ok: true, id: a.id };
  },
  // "Continue with Google": the PC opens the returned address in the system browser (Google refuses app webviews).
  // Google sends the browser back here, then on to the PC's own /api/login/google/done with a one-time code, and the
  // PC collects the account with that code. The account only ever goes to the PC that started, with the code from
  // the browser that signed in.
  async '/google/start'(env, b, ctx) {
    if (!googleReady(env)) fail(501, 'Google sign-in is not set up on the login server.');
    const ret = String(b.returnTo || '');
    let u; try { u = new URL(ret); } catch { fail(400, 'Bad request.'); }
    if (ret.length > 300 || !/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash
      || !u.pathname.endsWith('/api/login/google/done')) fail(400, 'Bad request.');
    await limit(env, `gflow:${ctx.pc}`, 60, HOUR, 'Too many Google sign-ins from this PC. Try again later.');
    return googleFlow(env, ctx.pc, u.href, ctx.origin);
  },
  async '/google/finish'(env, b, ctx) {
    const id = String(b.flow || '');
    const f = FLOW_ID.test(id) && await env.DB.prepare('SELECT * FROM google_flows WHERE id = ?').bind(id).first();
    if (!f || f.pc_id !== ctx.pc || now() - f.created > FLOW_MINUTES * MIN) fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    const drop = () => env.DB.prepare('DELETE FROM google_flows WHERE id = ?').bind(id).run();
    if (f.error) { await drop(); fail(400, flowError(f.error), { expired: true }); }
    if (!f.account_id || !f.done_hash) fail(409, 'Google sign-in is not finished yet.', { pending: true });
    if (!same(f.done_hash, await sha256(String(b.code || '')))) {
      if (f.tries >= 2) await drop(); else await env.DB.prepare('UPDATE google_flows SET tries = tries + 1 WHERE id = ?').bind(id).run();
      fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    }
    await drop();
    const a = await byId(env, f.account_id);
    if (!a) fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    return { account: pub(a) };
  },
};
Object.assign(ROUTES, mediaRoutes({ limit, fail, networkOf })); // /media/get, /media/search, /media/put (src/media.js)

// A "Continue with Google" flow. owner: the PC's id, or for the website "web|<hash of the page's bind secret>|<account
// id to link Google to, or empty>"; a PC's id never contains "|", so neither side can collect the other's flows.
async function googleFlow(env, owner, returnTo, origin) {
  const id = b64u(rand(16)), verifier = b64u(rand(32));
  await env.DB.prepare('INSERT INTO google_flows (id, pc_id, verifier, return_to, created) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(id, owner, verifier, returnTo, now()).run();
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(env, origin), response_type: 'code',
    scope: 'openid email', state: id, prompt: 'select_account', code_challenge_method: 'S256',
    code_challenge: b64u(await crypto.subtle.digest('SHA-256', enc.encode(verifier))) });
  return { flow: id, url: 'https://accounts.google.com/o/oauth2/v2/auth?' + q };
}
const flowError = e => e === 'cancelled' ? 'Google sign-in was cancelled.'
  : e === 'email' ? 'Google has not confirmed the email address on that Google account.'
  : e === 'taken' ? 'That Google account is already linked to another Smile Media Streamer account.'
  : "Google sign-in didn't work. Try again.";

// The ID token comes straight from Google's token endpoint over HTTPS, so its claims can be read without
// checking the signature (OpenID Connect Core 3.1.3.7); the issuer, audience and expiry are still checked.
function idClaims(env, ok, tok) {
  let c = null;
  try { c = ok && JSON.parse(atob(String(tok.id_token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch {}
  return c && ['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) && c.aud === env.GOOGLE_CLIENT_ID
    && c.exp * 1000 > now() && c.sub ? c : null;
}
const verifiedEmail = c => c.email_verified === true || c.email_verified === 'true';

async function googleCallback(env, url) {
  const id = url.searchParams.get('state') || '';
  const f = FLOW_ID.test(id) && await env.DB.prepare('SELECT * FROM google_flows WHERE id = ?').bind(id).first();
  if (!f || now() - f.created > FLOW_MINUTES * MIN || f.account_id || f.error)
    return page(400, 'This sign-in has expired', 'Go back to Smile Media Streamer and press Continue with Google again.');
  const back = params => new Response(null, { status: 302, headers: { location: f.return_to + '?' + new URLSearchParams({ flow: id, ...params }),
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  const failFlow = async why => { await env.DB.prepare('UPDATE google_flows SET error = ?1 WHERE id = ?2').bind(why, id).run(); return back({ error: why }); };
  const code = url.searchParams.get('code');
  if (!code) return failFlow('cancelled');
  const r = await fetch(tokenUrlOf(env), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(env, url.origin), grant_type: 'authorization_code', code_verifier: f.verifier }) });
  const tok = await r.json().catch(() => ({}));
  const c = idClaims(env, r.ok, tok);
  if (!c) { console.error('google token', r.status, tok.error || ''); return failFlow('google'); }
  const email = normEmail(c.email);
  if (!email || !verifiedEmail(c)) return failFlow('email');
  const link = String(f.pc_id).startsWith('web|') ? String(f.pc_id).split('|')[2] : ''; // the website links Google to a signed-in account
  const a = link ? await linkGoogle(env, link, String(c.sub)) : await googleAccount(env, String(c.sub), email);
  if (!a) return failFlow('taken');
  const done = b64u(rand(24));
  await env.DB.prepare('UPDATE google_flows SET account_id = ?1, done_hash = ?2 WHERE id = ?3').bind(a.id, await sha256(done), id).run();
  return back({ code: done });
}
// Linking from the website: the Google account may have another email address; it must not be another account's already.
async function linkGoogle(env, accountId, sub) {
  const bySub = await env.DB.prepare('SELECT id FROM accounts WHERE google_sub = ?').bind(sub).first();
  if (bySub && bySub.id !== accountId) return null;
  const a = await byId(env, accountId);
  if (!a) return null;
  if (!bySub) await env.DB.prepare('UPDATE accounts SET google_sub = ?1, updated = ?2 WHERE id = ?3').bind(sub, now(), accountId).run();
  return a;
}
async function googleAccount(env, sub, email) {
  const t = now();
  const bySub = await env.DB.prepare('SELECT * FROM accounts WHERE google_sub = ?').bind(sub).first();
  if (bySub) return bySub;
  const byEmail = await env.DB.prepare('SELECT * FROM accounts WHERE email = ?').bind(email).first();
  if (byEmail) {
    // Google vouches for the address. If it was never confirmed here, whoever set its password may not own it: drop that.
    if (byEmail.email_verified) await env.DB.prepare('UPDATE accounts SET google_sub = ?1, updated = ?2 WHERE id = ?3').bind(sub, t, byEmail.id).run();
    else await env.DB.prepare(`UPDATE accounts SET google_sub = ?1, email_verified = 1, username = NULL, salt = NULL, kdf = NULL,
      verifier = NULL, updated = ?2 WHERE id = ?3`).bind(sub, t, byEmail.id).run();
    return byId(env, byEmail.id);
  }
  const id = b64u(rand(16));
  await env.DB.prepare(`INSERT INTO accounts (id, email, email_verified, google_sub, created, updated) VALUES (?1, ?2, 1, ?3, ?4, ?4)`)
    .bind(id, email, sub, t).run();
  return byId(env, id);
}

// ---------- connecting the Gmail account the emails come from (README.md, step 5) ----------
// The owner opens /gmail/connect once and signs in to Google as GMAIL_USER; Google asks to let this server send email
// as that account (only send: gmail.send), and hands back a refresh token, kept sealed in `settings`. Only that one
// account can be connected, so a visitor can't make the codes come from their address. The state is signed with
// PEPPER and the PKCE verifier made from it, so nothing is stored until Google answers.
const gmailRedirect = (env, origin) => (env.PUBLIC_URL || origin).replace(/\/+$/, '') + '/gmail/callback';
const gmailState = (env, t, nonce) => hmac(env.PEPPER, `gmail-state|${t}|${nonce}`);
const gmailVerifier = (env, nonce) => hmac(env.PEPPER, 'gmail-pkce|' + nonce);
async function gmailConnect(env, url, ip) {
  const who = normEmail(env.GMAIL_USER);
  if (!googleReady(env) || !who) return page(503, 'Gmail isn’t set up yet', 'Add the GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GMAIL_USER secrets first (README.md, step 4).');
  await limit(env, 'gmailc:' + networkOf(ip), 20, DAY, 'Too many tries. Try again tomorrow.');
  const t = now(), nonce = b64u(rand(16));
  const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: gmailRedirect(env, url.origin), response_type: 'code',
    scope: 'openid email ' + GMAIL_SCOPE, access_type: 'offline', prompt: 'consent', login_hint: who,
    state: `${t}.${nonce}.${await gmailState(env, t, nonce)}`, code_challenge_method: 'S256',
    code_challenge: b64u(await crypto.subtle.digest('SHA-256', enc.encode(await gmailVerifier(env, nonce)))) });
  return new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
}
async function gmailCallback(env, url) {
  const who = normEmail(env.GMAIL_USER);
  const [t, nonce, sig] = String(url.searchParams.get('state') || '').split('.');
  const fresh = /^\d{13}$/.test(t || '') && now() - +t < FLOW_MINUTES * MIN && +t < now() + MIN;
  if (!who || !googleReady(env) || !fresh || !nonce || !same(sig || '', await gmailState(env, t, nonce)))
    return page(400, 'This link has expired', 'Open /gmail/connect on the login server again.');
  const again = 'Open /gmail/connect on the login server to try again.';
  const code = url.searchParams.get('code');
  if (!code) return page(400, 'Gmail wasn’t connected', 'Google sign-in was cancelled. ' + again);
  const r = await fetch(tokenUrlOf(env), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: gmailRedirect(env, url.origin), grant_type: 'authorization_code', code_verifier: await gmailVerifier(env, nonce) }) });
  const tok = await r.json().catch(() => ({}));
  const c = idClaims(env, r.ok, tok);
  if (!c) { console.error('gmail connect', r.status, tok.error || ''); return page(502, 'Gmail wasn’t connected', 'Google didn’t accept the sign-in. ' + again); }
  if (normEmail(c.email) !== who || !verifiedEmail(c)) return page(403, 'That’s a different Google account', `Sign in to Google as ${who} (the GMAIL_USER secret). ` + again);
  if (!String(tok.scope || '').split(/\s+/).includes(GMAIL_SCOPE))
    return page(400, 'Gmail wasn’t connected', 'Tick “Send email on your behalf” on Google’s screen. ' + again);
  if (!tok.refresh_token) return page(400, 'Gmail wasn’t connected', 'Google didn’t hand over a lasting key. Remove “Smile Media Streamer” at myaccount.google.com/connections, then ' + again.charAt(0).toLowerCase() + again.slice(1));
  const value = JSON.stringify({ user: who, token: await seal(env.PEPPER, tok.refresh_token), at: now() });
  await env.DB.prepare("INSERT INTO settings (key, value, updated) VALUES ('gmail', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?1, updated = ?2")
    .bind(value, now()).run();
  gmailTokens.token = null;
  return page(200, 'Gmail connected', `Sign-in codes now come from ${who}. You can close this page.`);
}

// ---------- the website's account page (docs/account.html): POST /web/*, JSON ----------
// Only the website's origin is let in (CORS; with DEV_OUTBOX=1 also http://localhost and 127.0.0.1 for testing). Limits
// and lockouts count per network (cf-connecting-ip; an IPv6 /64 is one network, see networkOf) where the PC routes count
// per PC; the per-account lockout is the same. The page stretches the password with the same scrypt settings as a PC, so one verifier works for both.
// Signing in gives a random session token (only its hash is kept), sent back as "authorization: Bearer <token>" and
// kept in the page's sessionStorage: no cookies. Changes need the password again, or an emailed code (/web/code).
const DEV_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const webOriginOk = (env, o) => o === WEB_ORIGIN || (env.DEV_OUTBOX === '1' && DEV_ORIGIN.test(o));
function webPageOk(env, s) { // where Google sends the browser back: exactly the account page
  if (s === WEB_PAGE) return true;
  if (env.DEV_OUTBOX !== '1' || s.length > 300) return false;
  let u; try { u = new URL(s); } catch { return false; }
  return DEV_ORIGIN.test(u.origin) && u.href === s && /\/account\.html$/.test(u.pathname) && !u.search && !u.hash;
}
const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;
async function newSession(env, accountId) {
  const token = b64u(rand(32)), t = now(), expires = t + SESSION_MINUTES * MIN;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM web_sessions WHERE account_id = ?1 AND expires < ?2').bind(accountId, t),
    env.DB.prepare('INSERT INTO web_sessions (token_hash, account_id, created, expires) VALUES (?1, ?2, ?3, ?4)').bind(await sha256(token), accountId, t, expires),
  ]);
  return { token, expires };
}
function endSessions(env, accountId, keepHash = '') {
  return env.DB.prepare('DELETE FROM web_sessions WHERE account_id = ?1 AND token_hash != ?2').bind(accountId, keepHash).run();
}
async function webSession(req, env) {
  const m = TOKEN.exec(req.headers.get('authorization') || '');
  const hash = m && await sha256(m[1]);
  const s = hash && await env.DB.prepare('SELECT * FROM web_sessions WHERE token_hash = ?').bind(hash).first();
  const a = s && s.expires > now() && await byId(env, s.account_id);
  if (!a) fail(401, 'You were signed out. Sign in again.', { signedOut: true });
  return { a, hash, expires: s.expires };
}
const pick = (b, keys) => Object.fromEntries(keys.filter(k => k in b).map(k => [k, b[k]]));
async function reauth(env, ctx, a, b) { // the password again, or a code from /web/code
  if (b.code) await useCode(env, a.email, 'reset', b.code);
  else if ((await checkPassword(env, ctx, a.email, b.key)).id !== a.id) fail(401, 'Wrong password.');
}
const WEB = {
  '/web/salt': { async run(env, b, ctx) { await limit(env, `websalt:${ctx.net}`, 120, HOUR, 'Too many tries from this network. Try again later.'); return ROUTES['/login/salt'](env, b, ctx); } },
  '/web/login': { async run(env, b, ctx) {
    const a = await checkPassword(env, ctx, b.identifier, b.key);
    if (!a.email_verified) { await quietly(sendCode(env, a.email, 'verify', ctx.ip)); return { needsVerify: true, email: a.email }; }
    return { account: pub(a), ...(await newSession(env, a.id)) };
  } },
  '/web/register': { run: (env, b, ctx) => ROUTES['/register'](env, pick(b, ['email', 'username', 'salt', 'key']), ctx) },
  // the page signs in again afterwards with the key it still holds
  '/web/verify': { async run(env, b, ctx) { await limit(env, `webcode:${ctx.net}`, 30, HOUR, 'Too many codes from this network. Try again later.'); await ROUTES['/verify'](env, b); return { ok: true }; } },
  '/web/verify/resend': { async run(env, b, ctx) { await limit(env, `webmail:${ctx.net}`, 20, HOUR, 'Too many emails from this network. Try again later.'); return ROUTES['/verify/resend'](env, b, ctx); } },
  '/web/reset/start': { run: (env, b, ctx) => ROUTES['/reset/start'](env, b, ctx) },
  '/web/reset/finish': { async run(env, b, ctx) { await limit(env, `webcode:${ctx.net}`, 30, HOUR, 'Too many codes from this network. Try again later.'); await ROUTES['/reset/finish'](env, b); return { ok: true }; } },
  '/web/google/start': { async run(env, b, ctx) { return webGoogleStart(env, ctx, b.returnTo, ''); } },
  '/web/google/finish': { async run(env, b) {
    const id = String(b.flow || '');
    const f = FLOW_ID.test(id) && await env.DB.prepare('SELECT * FROM google_flows WHERE id = ?').bind(id).first();
    const [kind, bindHash, link] = String(f?.pc_id || '').split('|');
    if (!f || kind !== 'web' || !same(bindHash, await sha256(String(b.bind || ''))) || now() - f.created > FLOW_MINUTES * MIN)
      fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    const drop = () => env.DB.prepare('DELETE FROM google_flows WHERE id = ?').bind(id).run();
    if (f.error) { await drop(); fail(400, flowError(f.error), { expired: true }); }
    if (!f.account_id || !f.done_hash || !same(f.done_hash, await sha256(String(b.code || '')))) {
      await drop(); fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    }
    await drop();
    const a = await byId(env, f.account_id);
    if (!a) fail(400, 'This Google sign-in has expired. Try again.', { expired: true });
    return link ? { account: pub(a), linked: true } : { account: pub(a), ...(await newSession(env, a.id)) };
  } },
  // signed in (authorization: Bearer <token>)
  '/web/me': { auth: true, run: (env, b, ctx, s) => ({ account: pub(s.a), expires: s.expires }) },
  '/web/logout': { auth: true, async run(env, b, ctx, s) { await env.DB.prepare('DELETE FROM web_sessions WHERE token_hash = ?').bind(s.hash).run(); return { ok: true }; } },
  '/web/code': { auth: true, async run(env, b, ctx, s) { // instead of the password: for accounts without one, or forgotten
    if (!(await mailReady(env))) fail(503, "The login server can't send emails yet.");
    await limit(env, `webmail:${ctx.net}`, 20, HOUR, 'Too many emails from this network. Try again later.');
    await sendCode(env, s.a.email, 'reset', ctx.ip);
    return { ok: true, email: s.a.email };
  } },
  '/web/account/update': { auth: true, run: (env, b, ctx, s) => ROUTES['/account/update'](env,
    { ...pick(b, ['key', 'code', 'username', 'salt', 'newKey', 'removeGoogle']), identifier: s.a.email }, { ...ctx, keep: s.hash }) },
  '/web/account/delete': { auth: true, async run(env, b, ctx, s) {
    await ROUTES['/account/delete'](env, { ...pick(b, ['key', 'code']), identifier: s.a.email }, ctx);
    return { ok: true };
  } },
  '/web/google/link': { auth: true, async run(env, b, ctx, s) { await reauth(env, ctx, s.a, b); return webGoogleStart(env, ctx, b.returnTo, s.a.id); } },
};
async function webGoogleStart(env, ctx, returnTo, linkId) {
  if (!googleReady(env)) fail(501, 'Google sign-in is not set up on the login server.');
  if (!webPageOk(env, String(returnTo || ''))) fail(400, 'Bad request.');
  await limit(env, `gflow:${ctx.pc}`, 30, HOUR, 'Too many Google sign-ins from this network. Try again later.');
  const bind = b64u(rand(32)); // kept by the page: only the browser that started can finish
  return { ...(await googleFlow(env, `web|${await sha256(bind)}|${linkId}`, String(returnTo), ctx.origin)), bind };
}
const laterOf = exec => typeof exec?.waitUntil === 'function' ? p => exec.waitUntil(p) : null; // ctx.later (sendLater)
async function webRoute(req, env, url, exec) {
  const origin = req.headers.get('origin') || '';
  if (!webOriginOk(env, origin)) return json({ error: 'Not found.' }, 404); // only the website's own page
  const withCors = res => { res.headers.set('access-control-allow-origin', origin); res.headers.set('vary', 'Origin'); return res; };
  if (req.method === 'OPTIONS') return withCors(new Response(null, { status: 204, headers: { 'access-control-allow-methods': 'POST',
    'access-control-allow-headers': 'content-type, authorization', 'access-control-max-age': '600' } }));
  try {
    const h = req.method === 'POST' && Object.hasOwn(WEB, url.pathname) && WEB[url.pathname];
    if (!h) fail(404, 'Not found.');
    const ip = req.headers.get('cf-connecting-ip') || 'local';
    // per network (networkOf: an IPv6 /64), not per address: a /64 has far too many addresses to count them one by one
    const net = networkOf(ip);
    const ctx = { pc: 'ip:' + net, ip, net, web: true, origin: url.origin, later: laterOf(exec) };
    await limit(env, `web:${net}`, 600, HOUR, 'Too many requests from this network. Try again later.');
    const body = await readJson(req);
    const s = h.auth ? await webSession(req, env) : null;
    return withCors(json(await h.run(env, body, ctx, s)));
  } catch (e) {
    if (!(e instanceof HttpError)) { console.error(e?.stack || e); return withCors(json({ error: 'The login server had a problem. Try again.' }, 500)); }
    return withCors(json({ error: e.message.replace(/this PC/g, 'this network'), ...e.extra }, e.status)); // shared limits say "PC"
  }
}

async function cleanup(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM web_sessions WHERE expires < ?').bind(t),
    env.DB.prepare('DELETE FROM limits WHERE reset < ?').bind(t),
    env.DB.prepare('DELETE FROM codes WHERE expires < ?').bind(t),
    env.DB.prepare('DELETE FROM google_flows WHERE created < ?').bind(t - HOUR),
    env.DB.prepare('DELETE FROM accounts WHERE email_verified = 0 AND created < ?').bind(t - 7 * DAY),
    env.DB.prepare('DELETE FROM dev_outbox WHERE at < ?').bind(t - DAY),
  ]);
}

async function route(req, env, exec) {
  const url = new URL(req.url), p = url.pathname, m = req.method;
  if (!env.PEPPER || env.PEPPER.length < 32) return json({ error: 'The login server is not set up yet (the PEPPER secret is missing).' }, 503);
  if (m === 'GET' && p === '/') return json({ service: 'smile-media-streamer-login', version: VERSION, email: await mailReady(env), google: googleReady(env) });
  if (p.startsWith('/web/')) return webRoute(req, env, url, exec); // the website's account page
  if (m === 'GET' && p === '/google/callback') return googleCallback(env, url);
  if (m === 'GET' && p === '/gmail/connect') return gmailConnect(env, url, req.headers.get('cf-connecting-ip') || 'local');
  if (m === 'GET' && p === '/gmail/callback') return gmailCallback(env, url);
  if (m === 'GET' && p === '/dev/gmail' && env.DEV_OUTBOX === '1' && ['localhost', '127.0.0.1'].includes(url.hostname)) // tests only
    return json({ connected: (await gmailLink(env))?.user || null });
  if (m === 'POST' && p === '/dev/gmail/forget' && env.DEV_OUTBOX === '1' && ['localhost', '127.0.0.1'].includes(url.hostname)) { // tests only
    await env.DB.prepare("DELETE FROM settings WHERE key = 'gmail'").run();
    return json({ ok: true });
  }
  if (m === 'GET' && p === '/dev/outbox' && env.DEV_OUTBOX === '1' && ['localhost', '127.0.0.1'].includes(url.hostname))
    return json((await env.DB.prepare('SELECT * FROM dev_outbox ORDER BY at DESC LIMIT 20').all()).results);
  // tests only: the shared media info as stored, and making entries due or old (test/media.js)
  if (p === '/dev/media' && env.DEV_OUTBOX === '1' && ['localhost', '127.0.0.1'].includes(url.hostname)) {
    if (m === 'GET' && url.searchParams.get('dump') === '1') { // every table's rows, to check a search left nothing behind
      const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all()).results.map(r => r.name);
      const out = {}; for (const t of tables) out[t] = (await env.DB.prepare(`SELECT * FROM "${t}"`).all()).results;
      return json(out);
    }
    if (m === 'GET') return json((await env.DB.prepare('SELECT * FROM media_info ORDER BY source, kind, id').all()).results);
    const b = await readJson(req), set = [];
    if (Number.isFinite(b.due)) set.push(`due = ${Math.round(b.due)}`);
    if (Number.isFinite(b.fetched)) set.push(`fetched = ${Math.round(b.fetched)}`);
    if (Number.isFinite(b.lastHit)) set.push(`last_hit = ${Math.round(b.lastHit)}`);
    if (b.clear) await env.DB.prepare('DELETE FROM media_info').run();
    else if (set.length) await env.DB.prepare(`UPDATE media_info SET ${set.join(', ')} WHERE source = ?1 AND kind = ?2 AND id = ?3`).bind(String(b.source), String(b.kind), String(b.id)).run();
    return json({ ok: true });
  }
  if (m !== 'POST') return json({ error: 'Not found.' }, 404);
  const body = await readJson(req);
  const ip = req.headers.get('cf-connecting-ip') || 'local'; // the PC's network: what its emails count against
  if (p === '/pc/register') return json(await pcRegister(env, ip));
  const h = Object.hasOwn(ROUTES, p) && ROUTES[p];
  if (!h) return json({ error: 'Not found.' }, 404);
  const pc = await pcAuth(req, env);
  return json(await h(env, body, { pc, ip, origin: url.origin, later: laterOf(exec) }));
}

// The tables are made on first use (src/schema.js), once per running copy of the Worker; a failure is tried again next time
let schemaReady = null;
function ensureSchema(env) {
  return schemaReady ||= env.DB.batch([...SCHEMA, ...MEDIA_SCHEMA].map(sql => env.DB.prepare(sql))).catch(e => { schemaReady = null; throw e; });
}

export default {
  async fetch(req, env, exec) {
    try { await ensureSchema(env); return await route(req, env, exec); }
    catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
      console.error(e?.stack || e);
      return json({ error: 'The login server had a problem. Try again.' }, 500);
    }
  },
  // the daily cron cleans up; the other one refreshes the shared media info (src/media.js), a few entries each time
  async scheduled(event, env) {
    await ensureSchema(env);
    if (event.cron === DAILY_CRON) await cleanup(env);
    else console.log('media refresh', JSON.stringify(await refreshMedia(env)));
  },
};
