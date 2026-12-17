'use strict';
// Smile Media Streamer — local, zero-dependency video library server.
// Run: node server.js   (then open http://localhost:8420)
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
// Programs started by bare name (powershell.exe, where, reg, attrib, sc.exe…) must never be taken from the current
// folder, which can be a video's folder (see electron/main.js). Children inherit this too.
process.env.NoDefaultCurrentDirectoryInExePath = '1';
const { parseTitle, formatDisplay } = require('./lib/titles');
const ffmpegLib = require('./lib/ffmpeg');
const vlcLib = require('./lib/vlc');
const os = require('os');
const { spawn } = require('child_process');
const tmdbLib = require('./lib/tmdb');
const malLib = require('./lib/mal');
const mediadb = require('./lib/mediadb'); // the login server's shared movie & show info (wired after cloudLogin below)
const pdbLib = require('./lib/porndb');
const ageGate = require('./lib/agegate');
const mediaInfo = require('./lib/mediainfo');
const tailscaleLib = require('./lib/tailscale');
const castLib = require('./lib/cast');
const tvLib = require('./lib/tvstream');
const remoteLib = require('./lib/remote');
const totpLib = require('./lib/totp');       // two-step sign-in codes
const ratingsLib = require('./lib/ratings'); // age ratings for kids profiles
const webpush = require('./lib/webpush');    // the iPhone web app's new-episode notifications
const PKG_VERSION = (() => { try { return require('./package.json').version; } catch { return '0.0.0'; } })();

const PORT = +process.env.PORT || 8420;
const HOST = process.env.HOST || '127.0.0.1'; // set HOST=0.0.0.0 to allow other devices on your network
const DATA = process.env.VB_DATA ? path.resolve(process.env.VB_DATA) : path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const APK_DIR = path.join(__dirname, 'apk'); // Android companion app, built by tools/build-android.js
const THUMBS = path.join(DATA, 'thumbs');
const POSTERS = path.join(DATA, 'posters');
const OFFLINE = path.join(DATA, 'offline');
require('./lib/logbuffer').install(DATA); // keeps server messages for Settings → Logs (<data>\logs\app.log)

// ---- Security policy ----
const MAX_ATTEMPTS = 5;               // wrong passwords before an account locks
const BASE_LOCK_MS = 5 * 60 * 1000;   // first lockout 5 min, doubles each repeat lockout
const MAX_LOCK_MS = 24 * 3600 * 1000;
const IP_MAX_ATTEMPTS = 20;           // failures from one address (any usernames) before it is blocked
const IP_LOCK_MS = 15 * 60 * 1000;
const SESSION_MS = 12 * 3600 * 1000;

const VIDEO_TYPES = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.ts': 'video/mp2t', '.3gp': 'video/3gpp',
};
const PLAYABLE = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov', '.ogv']);
const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
// Sections: auto-detected from folder names, fansub-style file names and tags; can be overridden per video.
const CATEGORIES = new Set(['none', 'anime', 'adult']);
function autoCategory(root, rel, fileName) {
  const parts = (path.basename(root) + '/' + path.dirname(rel)).toLowerCase();
  if (/(^|[^a-z])(adult|xxx|nsfw|porn|18\+|r18)([^a-z]|$)/.test(parts)) return 'adult';
  if (/(^|[^a-z])(anime|animes)([^a-z]|$)/.test(parts) || /^\[[^\]]+\]/.test(fileName)) return 'anime';
  return 'none';
}
function effectiveCategory(v, m) {
  if (m.category) return m.category;
  const tags = m.tags || [];
  if (tags.some(t => t === 'adult' || t === 'nsfw' || t === 'xxx')) return 'adult';
  if (v.autoCategory !== 'none') return v.autoCategory;
  if (tags.includes('anime')) return 'anime';
  return 'none';
}
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git']);

// ---------- JSON storage ----------
// Account data is encrypted at rest (lib/vault.js: AES-256-GCM, key protected by Windows DPAPI + a recovery key).
// The login files (users.json + the vault key) live in ACCOUNTS so they survive deleting or reinstalling the app:
// the packaged desktop app sets VB_ACCOUNTS to %APPDATA%\Smile Video Viewer (a few KB, nothing else goes there).
// From source / browser mode ACCOUNTS is the data folder itself.
const ACCOUNTS = process.env.VB_ACCOUNTS ? path.resolve(process.env.VB_ACCOUNTS) : DATA;
const ACCOUNT_FILES = new Set(['users.json']);
const ENCRYPTED = new Set(['users.json', 'userdata.json', 'signins.json', 'security.json', 'config.json']);
const fileOf = name => path.join(ACCOUNT_FILES.has(name) ? ACCOUNTS : DATA, name);
for (const d of [THUMBS, POSTERS, OFFLINE, ACCOUNTS]) fs.mkdirSync(d, { recursive: true });
// The data folder keeps an encrypted second copy of each account file (written together), so the accounts also
// survive %APPDATA%\Smile Video Viewer being deleted (then the recovery key opens them). Reads prefer ACCOUNTS.
const accountCopy = name => ACCOUNT_FILES.has(name) && ACCOUNTS !== DATA ? path.join(DATA, name) : null;
(function previousAccounts() { // a plain users.json from an older version, while %APPDATA% already has accounts
  for (const n of ACCOUNT_FILES) {
    const copy = accountCopy(n); if (!copy || !fs.existsSync(copy) || !fs.existsSync(path.join(ACCOUNTS, n))) continue;
    try {
      if (vaultLib.isEncrypted(JSON.parse(fs.readFileSync(copy, 'utf8')))) continue; // our own second copy
      const keep = path.join(DATA, n.replace('.json', '.previous.json'));
      fs.renameSync(copy, keep);
      console.warn(`[data] ${ACCOUNTS} already has ${n}; this folder's older copy was kept as ${path.basename(keep)}`);
    } catch {}
  }
})();
const vaultLib = require('./lib/vault');
const vault = vaultLib.createVault({ dir: ACCOUNTS, mirrorDir: DATA });
const vaultStart = vault.start({ existingEncrypted: [...ENCRYPTED].some(n => { try { return vaultLib.isEncrypted(JSON.parse(fs.readFileSync(fileOf(n), 'utf8'))); } catch { return false; } }) });
if (vaultStart.state === 'locked') console.warn(`[vault] locked: ${vaultStart.reason}`);
else console.log(`[vault] account data encrypted (key protected by ${vault.protection === 'dpapi' ? 'Windows DPAPI' : 'file permissions only'})`);
const unreadable = new Set(), plainLoaded = new Set(), unlockTries = new Map();
function load(name, fallback) {
  let text; try { text = fs.readFileSync(fileOf(name), 'utf8'); }
  catch { try { text = fs.readFileSync(accountCopy(name), 'utf8'); if (ENCRYPTED.has(name)) plainLoaded.add(name); } catch { return fallback; } } // from the data folder's copy; re-save to %APPDATA%
  try {
    if (!ENCRYPTED.has(name)) return JSON.parse(text);
    const obj = vault.decryptText(text, name);
    if (!vaultLib.isEncrypted(JSON.parse(text))) plainLoaded.add(name);
    unreadable.delete(name);
    return obj;
  } catch (e) {
    if (ENCRYPTED.has(name)) { unreadable.add(name); if (!e.locked) console.warn(`[data] could not open ${name}: ${e.message} (it will not be overwritten)`); }
    return fallback;
  }
}
const pending = new Map(), latest = new Map();
function writeNow(name) { // atomic write; encrypted files are never overwritten while they can't be opened
  const enc = ENCRYPTED.has(name);
  if (enc && (vault.state !== 'open' || unreadable.has(name))) return;
  const text = enc ? vault.encryptJson(latest.get(name), name) : JSON.stringify(latest.get(name), null, 2);
  for (const file of [fileOf(name), accountCopy(name)].filter(Boolean)) {
    try { fs.writeFileSync(file + '.tmp', text, enc ? { mode: 0o600 } : undefined); fs.renameSync(file + '.tmp', file); }
    catch (e) { if (file === fileOf(name)) throw e; console.warn(`[data] could not write the copy ${file}: ${e.message}`); }
  }
}
function save(name, obj) { // debounced
  latest.set(name, obj);
  clearTimeout(pending.get(name));
  pending.set(name, setTimeout(() => { pending.delete(name); writeNow(name); }, 200));
}
const users = load('users.json', {});              // username -> { salt, hash, created }
// keys built into the program (lib/builtin-keys.json) show through where this install has none of its own; they're never saved
const config = require('./lib/builtin-keys').withBuiltinKeys(load('config.json', { dirs: [] }));
const meta = load('meta.json', {});                // videoId -> { tags, title, duration, position, watchedAt, favorite }
const security = load('security.json', { accounts: {}, ips: {} });
const userdata = load('userdata.json', {});        // user -> { videos: {id: {position, watchedAt, favorite, rating, note, bookmarks}}, collections, prefs }
const shows = load('shows.json', {});              // show key -> { intro: {start, end}, credits: seconds before the end }
const fps = load('fingerprints.json', { byPath: {}, byId: {} }); // file fingerprints, to follow moved/renamed files
const tmdb = load('tmdb.json', { cache: {} });     // movie/show info from themoviedb.org
const signins = load('signins.json', {});          // user -> recent sign-ins and failed attempts (newest first)
const AVATARS = path.join(DATA, 'avatars');        // uploaded profile pictures
const STORES = { 'users.json': users, 'config.json': config, 'security.json': security, 'userdata.json': userdata, 'signins.json': signins };
for (const n of plainLoaded) save(n, STORES[n]); // files from older versions: encrypt them now
for (const n of ACCOUNT_FILES) if (vault.state === 'open' && accountCopy(n) && !fs.existsSync(accountCopy(n))) save(n, STORES[n]); // make the second copy
function configReplaced() { // the settings were swapped for others while running: what modules set up at start may be missing
  config.dirs ||= []; peers.configReplaced();
}
function reloadEncrypted() { // after the vault was unlocked with the recovery key
  for (const [n, target] of Object.entries(STORES)) {
    const fresh = load(n, null); if (!fresh) continue;
    for (const k of Object.keys(target)) delete target[k];
    Object.assign(target, fresh);
  }
  configReplaced(); security.accounts ||= {}; security.ips ||= {};
  for (const n of plainLoaded) save(n, STORES[n]); // plain files / the data folder's copy: write them encrypted, to both places
  plainLoaded.clear();
}
function ud(user) { const d = userdata[user] ||= {}; d.videos ||= {}; d.collections ||= []; d.prefs ||= {}; return d; }

// One-time upgrades of older data
(function migrate() {
  const names = Object.keys(users);
  if (names.length && !names.some(n => users[n].role)) { // before roles existed everyone could do everything
    for (const n of names) users[n].role = 'admin';
    save('users.json', users);
  }
  // Watch progress / favorites used to be shared; they now belong to a user (the first admin keeps the old ones)
  const owner = names.filter(n => users[n].role === 'admin').sort((a, b) => (users[a].created || 0) - (users[b].created || 0))[0];
  if (!owner) return;
  let moved = 0;
  for (const [id, m] of Object.entries(meta)) {
    if (m.position == null && m.watchedAt == null && m.favorite == null) continue;
    const u = ud(owner).videos[id] ||= {};
    if (m.position != null) u.position = m.position;
    if (m.watchedAt) u.watchedAt = m.watchedAt;
    if (m.favorite) u.favorite = true;
    delete m.position; delete m.watchedAt; delete m.favorite; moved++;
  }
  if (moved) { save('meta.json', meta); save('userdata.json', userdata); console.log(`[migrate] watch history of ${moved} videos now belongs to "${owner}"`); }
})();

// ---------- passwords & sessions ----------
// Passwords and PINs: HMAC-SHA256 with a secret pepper (kept in the vault, not in users.json), then scrypt with
// N=2^16, r=8, p=2 (64 MiB per hash). A stolen users.json alone can't be brute-forced, not even 4-digit PINs.
// Hashes from older versions (scrypt N=2^14, no pepper) still work and are upgraded on the next successful sign-in.
const KDF_ID = 'scrypt64m+pepper', KDF = { N: 1 << 16, r: 8, p: 2, maxmem: 256 * 1024 * 1024 }, LEGACY_KDF = { N: 16384, r: 8, p: 1 };
const scryptRaw = (pw, salt, o) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, o, (e, k) => e ? rej(e) : res(k)));
let kdfBusy = 0; const kdfWaiters = [];
async function kdfSlot(fn) { // at most 2 hashes at once, so a burst of sign-in attempts can't eat all the memory
  while (kdfBusy >= 2) await new Promise(r => kdfWaiters.push(r));
  kdfBusy++;
  try { return await fn(); } finally { kdfBusy--; kdfWaiters.shift()?.(); }
}
async function hashPassword(pw) {
  if (vault.state !== 'open') throw new Error('Account data is locked.');
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: (await kdfSlot(() => scryptRaw(vault.pepper(pw), salt, KDF))).toString('hex'), kdf: KDF_ID };
}
const DUMMY = { salt: crypto.randomBytes(16).toString('hex'), hash: '00'.repeat(64), kdf: KDF_ID };
async function verifyPassword(rec, pw) {
  const u = rec?.salt && rec?.hash ? rec : DUMMY; // always hash, so unknown usernames (and profiles without a password) take the same time
  const modern = u.kdf === KDF_ID;
  if (vault.state !== 'open') return false;
  const k = await kdfSlot(() => modern ? scryptRaw(vault.pepper(pw), u.salt, KDF) : scryptRaw(String(pw), u.salt, LEGACY_KDF));
  const ok = u !== DUMMY && crypto.timingSafeEqual(k, Buffer.from(u.hash, 'hex'));
  if (ok && !modern) { delete rec.kdf; Object.assign(rec, await hashPassword(pw)); save('users.json', users); } // upgrade
  return ok;
}
function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Password must be at least 8 characters.';
  if (pw.length > 200) return 'Password is too long.';
  return null;
}
function validateUsername(u) {
  return typeof u === 'string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(u) ? null : 'Username must be 3–32 letters, numbers, or . _ -';
}

const sessions = new Map(); // token -> { user, expires }
// iPhone web app pairings (/api/webapp/pair, /api/webapp/redeem): sha256 of the one-time secret -> { user, expires }
const webappPairs = new Map();
const dropWebappPairs = user => { for (const [k, v] of webappPairs) if (v.user === user) webappPairs.delete(k); }; // with its sign-outs
const webappKey = secret => (typeof secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(secret) ? crypto.createHash('sha256').update(secret).digest('hex') : null);
// The iPhone web app's new-episode notifications (Web Push, lib/webpush.js; docs/app/sw.js shows them). Each user's
// phones are in userdata[user].webPush = [{ endpoint, p256dh, auth, session (sha256 of the sign-in that added it),
// created }]; this PC's VAPID keys are in security.json (encrypted, in the data folder). Sent for the same new-episode
// notices as the Android app's /api/alerts, but only for shows matched online: home videos never leave this PC.
const PUSH_TEST_ORIGIN = process.env.SVV_TEST_PUSH_ORIGIN ? new URL(process.env.SVV_TEST_PUSH_ORIGIN).origin : null; // tests only: a local mock push service
const PUSH_SUBJECT = 'https://smiledaemon.github.io/smile-media-streamer/';
function vapidKeys() {
  if (!webpush.validVapid(security.webpush)) { security.webpush = webpush.generateVapidKeys(); save('security.json', security); }
  return security.webpush;
}
const tokenHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
function dropPush(user, keep) { // keep(sub) -> false removes it
  const d = userdata[user]; if (!d?.webPush?.length) return 0;
  const before = d.webPush.length; d.webPush = d.webPush.filter(keep);
  if (d.webPush.length !== before) save('userdata.json', userdata);
  return before - d.webPush.length;
}
const pushAlertsOff = user => userdata[user]?.prefs?.newEpisodeAlerts === false && dropPush(user, () => false);
// matched online (a TMDB, MyAnimeList or Adult-source id in the info cache), as lib/peers.js matchOf(): fail closed
function matchedOnline(v) {
  let c; try { c = extrasCtx.infoCached(v); } catch { return false; }
  if (!c || c.miss) return false;
  const id = c.source === 'mal' ? c.malId : c.source === 'porndb' ? c.pdbId : c.tmdbId;
  return id != null && String(id).trim() !== '' && String(id) !== '0';
}
// called with each 'newepisode' event (lib/library-extras.js checkNewEpisodes, through extrasCtx.sendTo below)
async function pushNewEpisode(pred, notice) {
  const v = getVideo(notice?.id);
  if (!v || meta[v.id]?.hidden || !matchedOnline(v)) return;
  const cut = (s, n) => String(s || '').slice(0, n);
  const code = cut(notice.code, 40), title = cut(notice.title, 160);
  const b = title && (!code || !title.includes(code)) ? [code, title].filter(Boolean).join(' · ') : ['New episode', code].filter(Boolean).join(' · '); // the file's own name already has the code in it
  const payload = { t: cut(notice.show, 120) || 'New episode', b, tag: cut(v.id, 80) };
  for (const user of Object.keys(users)) {
    const d = userdata[user];
    if (!d?.webPush?.length || !pred({ user })) continue;
    if (pushAlertsOff(user) || !extrasCtx.userCanSee(user, v)) continue; // Adult locked, kids' limits: as the Android app's /api/alerts
    const gone = new Set();
    for (const s of [...d.webPush]) {
      const r = await webpush.send(s, payload, vapidKeys(), { subject: PUSH_SUBJECT, testOrigin: PUSH_TEST_ORIGIN });
      if (r.status === 404 || r.status === 410) gone.add(s.endpoint); // unsubscribed, or the app was removed from the phone
      else if (!(r.status >= 200 && r.status < 300)) console.warn(`[webpush] ${new URL(s.endpoint).hostname} answered ${r.status || r.error}`);
    }
    if (gone.size) dropPush(user, s => !gone.has(s.endpoint));
  }
}
function createSession(user, req) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { user, expires: Date.now() + SESSION_MS, lastActive: Date.now(), adultUnlocked: false,
    created: Date.now(), ip: req ? deviceIp(req) : '', ua: req ? String(req.headers['user-agent'] || '').slice(0, 200) : '', via: req ? whereFrom(req) : '' });
  return token;
}
// Browsers share cookies across ports on the same host, so the name includes the port the request came in on:
// two instances (e.g. desktop app + browser mode) or two listeners would otherwise sign each other out.
const cookieNameFor = req => `vb_session_${req.socket.localPort}`;
function getSession(req, touch = true) {
  const m = new RegExp(`(?:^|;\\s*)${cookieNameFor(req)}=([a-f0-9]{64})`).exec(req.headers.cookie || '');
  if (!m) return null;
  const s = sessions.get(m[1]);
  const u = s && users[s.user];
  const idle = u && u.idleMinutes > 0 ? u.idleMinutes * 60000 : 0; // auto-lock after inactivity (per user)
  if (!s || s.expires < Date.now() || !u || (idle && Date.now() - s.lastActive > idle)) { sessions.delete(m[1]); return null; }
  if (touch) { s.expires = Date.now() + SESSION_MS; s.lastActive = Date.now(); } // sliding expiry
  return { token: m[1], user: s.user, s };
}
const cookie = (req, token, maxAge) =>
  `${cookieNameFor(req)}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;

// ---------- where a request comes from; sign-in history ----------
// "This PC" = a loopback connection that isn't Tailscale Serve (which also connects from 127.0.0.1) or another proxy.
function isThisPC(req) {
  const ip = clientIp(req).replace(/^::ffff:/, '');
  return (ip === '::1' || ip.startsWith('127.')) && !viaTailscale(req) && !req.headers['x-forwarded-for'];
}
// The device's own address: a local proxy (Tailscale Serve) passes it on in X-Forwarded-For.
function deviceIp(req) {
  const ip = clientIp(req).replace(/^::ffff:/, ''), fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (ip === '::1' || ip.startsWith('127.')) && fwd ? fwd.replace(/^::ffff:/, '') : ip;
}
function whereFrom(req) {
  if (isThisPC(req)) return 'this PC';
  if (viaTailscale(req)) return 'Tailscale';
  return isLocalNetwork(deviceIp(req)) ? 'home network' : 'other';
}
const SIGNIN_KEEP = 50;
function logSignin(user, req, ok, method, reason) {
  if (!users[user]) return; // unknown usernames aren't recorded (that would let anyone fill the file)
  const list = signins[user] ||= [];
  list.unshift({ at: Date.now(), ok, method, ...(reason ? { reason } : {}), ip: deviceIp(req),
    via: whereFrom(req), ua: String(req.headers['user-agent'] || '').slice(0, 200) });
  if (list.length > SIGNIN_KEEP) list.length = SIGNIN_KEEP;
  save('signins.json', signins);
}
// Two-step sign-in is asked for only when the account has it on and the sign-in isn't from this PC.
const needsTotp = (user, req) => !!users[user]?.totp?.enabled && !isThisPC(req);
const totpTickets = new Map(); // ticket -> { user, ip, expires }: password was right, waiting for the code
function newTotpTicket(user, ip) {
  const ticket = crypto.randomBytes(24).toString('hex');
  totpTickets.set(ticket, { user, ip, expires: Date.now() + 5 * 60000 });
  return ticket;
}
function finishSignin(req, res, user, method) {
  recordSuccess(user, clientIp(req));
  logSignin(user, req, true, method);
  return send(res, 200, { user }, { 'Set-Cookie': cookie(req, createSession(user, req), SESSION_MS / 1000) });
}

// ---------- roles & who may see what ----------
// admin: everything. standard: browse, play, edit tags/titles. restricted: only allowed sections/tags, personal data only.
const ROLES = new Set(['admin', 'standard', 'restricted', 'kid']);
const roleOf = u => users[u]?.role || 'standard';
const isAdmin = u => roleOf(u) === 'admin';
const canEditShared = u => !['restricted', 'kid'].includes(roleOf(u));
let autoDeleteHidden = () => false; // set once lib/autodelete.js is created (near the end of this file)
function visibility(session, v) { // 'ok' | 'locked' (Adult, PIN needed) | 'no'
  const u = users[session.user], m = meta[v.id] || {}, cat = effectiveCategory(v, m);
  if (cat === 'adult' && ageGate.adultBlocked(u)) return 'no'; // hard gate: under 18, no date of birth yet, or a kid (lib/agegate.js)
  if (autoDeleteHidden(session.user, v.id)) return 'no'; // delete after watching: gone from this account's library (lib/autodelete.js)
  if (u.role === 'restricted') {
    const al = u.allow || {};
    if (al.sections?.length && !al.sections.includes(cat)) return 'no';
    if (al.tags?.length && !(m.tags || []).some(t => al.tags.includes(t))) return 'no';
  }
  if (u.role === 'kid') { // kids: never Adult, and only videos rated at or under their limit
    if (cat === 'adult') return 'no';
    if (!ratingsLib.allowed(ratingOf(v), u.maxRating || 'PG', u.allowUnrated)) return 'no';
  }
  if (cat === 'adult') {
    if (u.hideAdult) return 'no';
    if (u.adultLock !== false && !session.s.adultUnlocked) return 'locked';
  }
  return 'ok';
}
const canSee = (session, v) => visibility(session, v) === 'ok';
// A video's age rating: set by hand (meta.ageRating, a ratingsLib.LEVELS label or 'unrated'), else from its movie/show info.
function ratingOf(v) {
  const set = meta[v.id]?.ageRating;
  if (set === 'unrated') return null;
  if (set) return ratingsLib.parse(set);
  const c = tmdb.cache[infoQuery(v).key];
  return c && !c.miss ? ratingsLib.parse(c.certification, c.source) : null;
}

// ---------- lockout ----------
function lockInfo(bucket, key) {
  const e = security[bucket][key];
  if (e && e.lockedUntil > Date.now()) return e.lockedUntil;
  return 0;
}
function recordFailure(username, ip) {
  const now = Date.now();
  const a = security.accounts[username] ||= { failures: 0, lockouts: 0, lockedUntil: 0 };
  if (a.lockedUntil && a.lockedUntil <= now) a.lockedUntil = 0;
  a.failures++; a.lastFailure = now;
  let lockedUntil = 0;
  if (a.failures >= MAX_ATTEMPTS) {
    const ms = Math.min(BASE_LOCK_MS * 2 ** a.lockouts, MAX_LOCK_MS);
    a.lockouts++; a.failures = 0; a.lockedUntil = lockedUntil = now + ms;
    console.warn(`[security] account "${username}" locked for ${Math.round(ms / 60000)} min after ${MAX_ATTEMPTS} failed attempts (from ${ip})`);
  }
  const i = security.ips[ip] ||= { failures: 0, lockedUntil: 0 };
  i.failures++;
  if (i.failures >= IP_MAX_ATTEMPTS) {
    i.failures = 0; i.lockedUntil = now + IP_LOCK_MS;
    console.warn(`[security] address ${ip} blocked for ${IP_LOCK_MS / 60000} min`);
  }
  save('security.json', security);
  return { lockedUntil, remaining: lockedUntil ? 0 : MAX_ATTEMPTS - a.failures };
}
function recordSuccess(username, ip) {
  delete security.accounts[username];
  if (security.ips[ip]) security.ips[ip].failures = 0;
  save('security.json', security);
}

// ---------- ffmpeg (optional) ----------
const jobs = new Map(); // videoId -> { progress, cancel }
let ffmpeg = null, ffmpegChecked = false;
function getFfmpeg(refresh) {
  if (!ffmpegChecked || refresh) { ffmpeg = ffmpegLib.detect(config.ffmpegPath); ffmpegChecked = true; if (ffmpeg) { console.log(`[ffmpeg] found ${ffmpeg.path}`); ffmpegLib.encoder(ffmpeg.path).catch(() => {}); } }
  return ffmpeg;
}
function freeOutputPath(input) {
  const base = input.replace(/\.[^.\/]+$/, '');
  for (let i = 0; ; i++) {
    const out = base + (i === 0 ? '' : i === 1 ? ' (converted)' : ` (converted ${i})`) + '.mp4';
    if (!fs.existsSync(out)) return out;
  }
}
// ---------- VLC (optional): converts unplayable files on the fly; the desktop app can also embed it ----------
let vlc = null, vlcChecked = false;
function getVlc(refresh) {
  if (!vlcChecked || refresh) { vlc = vlcLib.detect(config.vlcPath); vlcChecked = true; if (vlc) console.log(`[vlc] found ${vlc.path}`); }
  return vlc;
}
const transcodes = new Map(); // session token -> current VLC transcode job (one stream per signed-in window)
function stopTranscode(token) { const j = transcodes.get(token); if (j) { j.kill(); transcodes.delete(token); } }

let thumbBusy = 0; const thumbWaiters = [];
async function withThumbSlot(fn) { // at most 2 ffmpeg thumbnail jobs at once
  if (thumbBusy >= 2) await new Promise(r => thumbWaiters.push(r));
  thumbBusy++;
  try { return await fn(); } finally { thumbBusy--; thumbWaiters.shift()?.(); }
}

// ---------- library ----------
let library = new Map();   // id -> video (files inside library folders)
const externals = new Map(); // id -> video (files opened with "Open with Smile Media Streamer" from elsewhere)
let scanning = null;
let lastScan = 0;
const videoId = p => crypto.createHash('sha1').update(path.resolve(p).toLowerCase()).digest('hex').slice(0, 16);
const getVideo = id => library.get(id) || externals.get(id);

function makeVideo(full, root, st) {
  const name = path.basename(full), ext = path.extname(name).toLowerCase();
  const rel = path.relative(root, full);
  const parsed = parseTitle(name);
  if (!parsed.title) { // show name from folder: "Show Name/Season 2/S02E01.mkv"
    const parts = path.dirname(rel).split(path.sep).filter(x => x && x !== '.' && !/^(season|series|s)\s*\d+$|^specials$/i.test(x));
    const folderName = parts.length ? parts[parts.length - 1] : path.basename(root);
    parsed.title = parseTitle(folderName + '.mkv').title || folderName;
    parsed.display = formatDisplay(parsed);
  }
  return {
    id: videoId(full), path: full, root, ext, name,
    folder: path.dirname(rel) === '.' ? '' : path.dirname(rel),
    size: st.size, mtime: st.mtimeMs, playable: PLAYABLE.has(ext),
    parsed, autoCategory: autoCategory(root, rel, name),
  };
}
async function walk(root, dir, out, depth) {
  if (depth > 25) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name.toLowerCase())) await walk(root, full, out, depth + 1);
    } else if (e.isFile() && VIDEO_TYPES[path.extname(e.name).toLowerCase()]) {
      if (/\.converting\.mp4$/i.test(e.name)) continue; // ffmpeg output still being written
      let st; try { st = await fsp.stat(full); } catch { continue; }
      const v = makeVideo(full, root, st);
      out.set(v.id, v);
    }
  }
}
// Scans run one at a time; each call gets a scan that starts after any in-flight one (so it sees new folders).
async function doScan() {
  const t = Date.now(); const out = new Map();
  for (const d of config.dirs) await walk(d, d, out, 0);
  const changed = out.size !== library.size || [...out.keys()].some(k => !library.has(k));
  library = out; lastScan = Date.now();
  console.log(`[library] ${out.size} videos in ${config.dirs.length} folder(s), ${Date.now() - t} ms`);
  if (changed) broadcast('library', { count: out.size });
  await fingerprintPass(out);
  kickRatings();
}

// Fingerprint = size + first and last 64 KB. Lets tags, titles and progress follow a file that was
// moved or renamed outside the app (a new path with no data whose fingerprint matches a vanished file).
async function fingerprint(file, size) {
  const fd = await fsp.open(file, 'r');
  try {
    const n = 65536, h = crypto.createHash('sha1');
    h.update(String(size));
    const a = Buffer.alloc(Math.min(n, size)); await fd.read(a, 0, a.length, 0); h.update(a);
    if (size > n) { const b = Buffer.alloc(Math.min(n, size - n)); await fd.read(b, 0, b.length, size - b.length); h.update(b); }
    return h.digest('hex').slice(0, 24);
  } finally { await fd.close(); }
}
const hasData = id => (meta[id] && Object.keys(meta[id]).some(k => k !== 'duration' && k !== 'probe')) || Object.values(userdata).some(d => d.videos && d.videos[id]);
function migrateId(oldId, newId) { // move everything stored for one video id to another
  if (meta[oldId]) { meta[newId] = { ...meta[oldId], ...(meta[newId] || {}) }; delete meta[newId].probe; delete meta[oldId]; }
  for (const d of Object.values(userdata)) if (d.videos?.[oldId]) { d.videos[newId] = { ...d.videos[oldId], ...(d.videos[newId] || {}) }; delete d.videos[oldId]; }
  // delete-after-watching flags per user (lib/autodelete.js): "delete after I finish" and "removed from my library"
  for (const d of Object.values(userdata)) for (const k of ['deleteAfter', 'removed']) if (d[k] && oldId in d[k]) { d[k][newId] = d[k][oldId]; delete d[k][oldId]; }
  try { extrasCtx.autoDelete?.moved?.(oldId, newId); } catch {} // its pending deletions (follow the file to its new id and path)
  try { fs.renameSync(path.join(THUMBS, oldId + '.jpg'), path.join(THUMBS, newId + '.jpg')); } catch {}
  if (fps.byId[oldId]) { fps.byId[newId] = fps.byId[oldId]; delete fps.byId[oldId]; }
  save('meta.json', meta); save('userdata.json', userdata);
}
const MIN_FP_SIZE = 100 * 1024; // tiny files are too alike to be told apart safely
async function fingerprintPass(out) {
  let changed = false;
  for (const v of out.values()) {
    const c = fps.byPath[v.path];
    if (c && c.size === v.size && c.mtime === v.mtime) v.fp = c.fp;
    else { try { v.fp = await fingerprint(v.path, v.size); fps.byPath[v.path] = { size: v.size, mtime: v.mtime, fp: v.fp }; changed = true; } catch { continue; } }
    if (fps.byId[v.id] !== v.fp) { fps.byId[v.id] = v.fp; changed = true; }
  }
  if (library !== out) return; // a newer scan replaced this one
  // vanished files that had data, by fingerprint
  const orphans = new Map(), fresh = new Map();
  for (const [id, fp] of Object.entries(fps.byId)) if (!out.has(id) && !externals.has(id) && hasData(id)) (orphans.get(fp) || orphans.set(fp, []).get(fp)).push(id);
  for (const v of out.values()) if (v.fp && v.size >= MIN_FP_SIZE && !hasData(v.id)) (fresh.get(v.fp) || fresh.set(v.fp, []).get(v.fp)).push(v);
  let moved = 0;
  for (const [fp, olds] of orphans) {
    const news = fresh.get(fp);
    if (olds.length === 1 && news && news.length === 1) { migrateId(olds[0], news[0].id); moved++; console.log(`[library] followed moved file -> ${news[0].path}`); }
  }
  // forget fingerprints of paths that are gone, and of vanished ids with nothing to keep
  for (const pth of Object.keys(fps.byPath)) if (![...out.values()].some(v => v.path === pth)) { delete fps.byPath[pth]; changed = true; }
  for (const id of Object.keys(fps.byId)) if (!out.has(id) && !hasData(id)) { delete fps.byId[id]; changed = true; }
  if (changed || moved) save('fingerprints.json', fps);
  if (moved) broadcast('library', { count: out.size, moved });
}
function scan() {
  scanning = (scanning || Promise.resolve()).then(doScan, doScan);
  return scanning;
}

// Register a file opened from Explorer ("Open with"). Library files keep their tags/progress (same id).
async function registerExternal(filePath) {
  const full = path.resolve(filePath);
  if (!VIDEO_TYPES[path.extname(full).toLowerCase()]) throw new Error('Not a video file');
  const st = await fsp.stat(full);
  if (!st.isFile()) throw new Error('Not a file');
  const id = videoId(full);
  if (library.has(id)) return publicVideo(library.get(id));
  const v = makeVideo(full, path.dirname(full), st);
  v.external = true;
  externals.set(id, v);
  return publicVideo(v);
}

// ---------- watch library folders: new/removed files show up automatically ----------
const watchers = new Map(); let watchTimer;
function syncWatchers() {
  for (const [dir, w] of watchers) if (!config.dirs.includes(dir)) { w.close(); watchers.delete(dir); }
  for (const dir of config.dirs) {
    if (watchers.has(dir)) continue;
    try {
      const w = fs.watch(dir, { recursive: true }, (evt, file) => {
        // react to video files and to folders (no extension) being added/removed/renamed
        if (file && path.extname(file) && !VIDEO_TYPES[path.extname(file).toLowerCase()]) return;
        clearTimeout(watchTimer); watchTimer = setTimeout(scan, 2000);
      });
      w.on('error', () => { w.close(); watchers.delete(dir); });
      watchers.set(dir, w);
    } catch (e) { console.warn(`[watch] cannot watch ${dir}: ${e.message}`); }
  }
}

// ---------- live events to the app (Server-Sent Events) ----------
const eventClients = new Set();
const remote = remoteLib.createRemote(eventClients); // phone as a remote: which of a user's devices are connected
const broadcastListeners = new Map(); // type -> [fn]: server-side listeners (overnight queue waits for conversions)
function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of eventClients) res.write(msg);
  for (const fn of broadcastListeners.get(type) || []) { try { fn(data); } catch (e) { console.warn(`[events] ${type} listener: ${e.message}`); } }
}
const onBroadcast = (type, fn) => broadcastListeners.set(type, [...(broadcastListeners.get(type) || []), fn]);
// Connected windows that told us their device id (see lib/remote.js): { id, user, device (name), token, since }
const connectedClients = () => [...eventClients].filter(r => r.svvRemote?.device)
  .map(r => ({ id: r.svvRemote.device, user: r.svvRemote.user, device: r.svvRemote.name, token: r.svvToken, since: r.svvRemote.since, res: r }));
function sendTo(pred, type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of connectedClients()) if (pred(c)) { try { c.res.write(msg); } catch {} }
}
// Like broadcast, but only to windows whose sign-in can see video v: file names and titles stay with those who may
// see them (a kid's window must not hear "Converted: <an Adult file>"). Server-side listeners still all hear it.
function broadcastSeen(type, data, v) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of eventClients) {
    const s = sessions.get(res.svvToken);
    if (s && users[s.user] && canSee({ token: res.svvToken, user: s.user, s }, v)) { try { res.write(msg); } catch {} }
  }
  for (const fn of broadcastListeners.get(type) || []) { try { fn(data); } catch (e) { console.warn(`[events] ${type} listener: ${e.message}`); } }
}
setInterval(() => { for (const res of eventClients) res.write(': ping\n\n'); }, 25000).unref();

function publicVideo(v, user = null) {
  const m = meta[v.id] || {};
  const um = user ? (ud(user).videos[v.id] || {}) : {};
  return {
    id: v.id, name: v.name, ext: v.ext.slice(1), folder: v.folder, root: v.root, size: v.size, mtime: v.mtime,
    playable: v.playable, parsed: v.parsed, title: m.title || v.parsed.display,
    customTitle: !!m.title, tags: m.tags || [], duration: m.duration || null,
    position: um.position || 0, watchedAt: um.watchedAt || null, favorite: !!um.favorite,
    rating: um.rating || 0, note: um.note || '', bookmarks: um.bookmarks || [], hidden: !!m.hidden, fp: fps.byId[v.id] || null,
    hasThumb: !!m.thumb, series: m.series || null, marks: m.autoMarks || null,
    q: m.quality && !m.quality.none ? { w: m.quality.w, h: m.quality.h, codec: m.quality.codec, hdr: m.quality.hdr, label: m.quality.label, a: m.quality.a || null } : null, // a: sound (lib/library-extras.js)
    category: effectiveCategory(v, m), categoryManual: !!m.category,
    external: !!v.external, converting: jobs.get(v.id)?.progress ?? null,
  };
}
const normTag = t => String(t).toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);

// ---------- HTTP helpers ----------
function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  let out = isObj ? JSON.stringify(body) : body;
  const extra = {};
  // big JSON (a large library's video list) goes compressed: several times smaller, much faster over Tailscale
  if (isObj && out.length > 32768 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) {
    out = require('zlib').gzipSync(out, { level: 5 }); extra['Content-Encoding'] = 'gzip'; extra.Vary = 'Accept-Encoding';
  }
  res.writeHead(code, {
    'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8',
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', ...extra, ...headers,
  });
  res.end(out);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  // Requiring a JSON content type blocks simple cross-site form posts (CSRF) on top of SameSite cookies.
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw Object.assign(new Error('Expected JSON'), { status: 415 });
  try { return JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch (e) { throw e.status ? e : Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}
const clientIp = req => req.socket.remoteAddress || 'unknown';

function streamFile(req, res, file, type, extraHeaders = {}) {
  fs.stat(file, (err, st) => {
    if (err) return send(res, 404, 'Not found');
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', ...extraHeaders };
    if (range) {
      let start = range[1] === '' ? st.size - +range[2] : +range[1];
      let end = range[1] !== '' && range[2] !== '' ? +range[2] : st.size - 1;
      end = Math.min(end, st.size - 1);
      if (isNaN(start) || start < 0 || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end();
      }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
    } else {
      res.writeHead(200, { ...base, 'Content-Length': st.size });
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    }
  });
}

// ---------- Android companion app ----------
// apk/version.json is written by tools/build-android.js: { version, versionCode, file, size, built }
function androidApp() {
  try {
    const a = JSON.parse(fs.readFileSync(path.join(APK_DIR, 'version.json'), 'utf8'));
    const st = fs.statSync(path.join(APK_DIR, path.basename(a.file)));
    return { version: a.version, versionCode: a.versionCode, size: st.size, file: path.basename(a.file) };
  } catch { return null; }
}
// Did this request reach us over Tailscale? (`tailscale serve` adds Tailscale-User-Login; direct tailnet
// connections come from 100.64.0.0/10 or fd7a:115c:a1e0::/48; MagicDNS names end in .ts.net)
function viaTailscale(req) {
  if (req.headers['tailscale-user-login']) return true;
  if (/\.ts\.net(:\d+)?$/i.test(req.headers.host || '')) return true;
  const ip = clientIp(req).replace(/^::ffff:/, ''); let mm;
  if ((mm = /^100\.(\d+)\./.exec(ip)) && +mm[1] >= 64 && +mm[1] <= 127) return true;
  return /^fd7a:115c:a1e0:/i.test(ip);
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method;

  // Android companion app: landing page, the .apk, and its version (no sign-in needed; these listeners only
  // answer devices on the home network or tailnet, and the app holds no secrets)
  if (method === 'GET' && /^\/android(\/|\/index\.html)?$/.test(p)) {
    return fs.readFile(path.join(PUBLIC, 'android.html'), (err, buf) => err ? send(res, 404, 'Not found') : send(res, 200, buf, {
      'Content-Type': STATIC_TYPES['.html'], 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }));
  }
  if (method === 'GET' && p === '/android/version.json') {
    const a = androidApp();
    return a ? send(res, 200, { ...a, url: '/android/app.apk' }, { 'Cache-Control': 'no-store' }) : send(res, 404, { error: 'The Android app has not been built on this PC.' });
  }
  if ((method === 'GET' || method === 'HEAD') && p === '/android/app.apk') {
    const a = androidApp();
    if (!a) return send(res, 404, 'The Android app has not been built on this PC.');
    return streamFile(req, res, path.join(APK_DIR, a.file), 'application/vnd.android.package-archive', {
      'Content-Disposition': `attachment; filename="SmileMediaStreamer-${a.version}.apk"`, 'Cache-Control': 'no-store' });
  }

  // Static UI
  if (method === 'GET' && !/^\/(api|stream|transcode|thumb|subs|poster|download|cast|avatar|storyboard|guest|peer|peerstream|peerthumb|clusterstream|clusterthumb)\//.test(p)) {
    const rel = p === '/' ? 'index.html' : p.slice(1);
    const file = path.join(PUBLIC, path.normalize(rel));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
    return fs.readFile(file, (err, buf) => err ? send(res, 404, 'Not found') : send(res, 200, buf, {
      'Content-Type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data: https://image.tmdb.org https://cdn.myanimelist.net; media-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self' https://www.youtube-nocookie.com", // frame-src: trailers (library.js), EPUB chapters (books.js)
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    }));
  }

  // ---- encrypted account data locked (other PC / Windows account, or the key in %APPDATA% was lost) ----
  // Nothing works until the recovery key is entered, so nobody can create a fresh admin over the locked data.
  if (vault.state !== 'open') {
    if (p === '/api/vault/unlock' && method === 'POST') {
      const ip = clientIp(req), t = unlockTries.get(ip) || { n: 0, at: 0 };
      if (t.n >= 5 && Date.now() - t.at < 60000) return send(res, 429, { error: 'Too many tries. Wait a minute.' });
      const { key } = await readJson(req);
      if (!vault.unlock(String(key || ''))) { unlockTries.set(ip, { n: t.n + 1, at: Date.now() }); return send(res, 400, { error: 'That recovery key is not right.' }); }
      unlockTries.clear(); reloadEncrypted(); syncWatchers(); applyNetwork().catch(() => {}); scan();
      console.log('[vault] unlocked with the recovery key; the key is now protected for this Windows account');
      return send(res, 200, { ok: true });
    }
    if (p !== '/api/status') return send(res, 423, { error: 'Account data is locked. Enter the recovery key.', locked: true });
  }

  // ---- public auth endpoints ----
  if (p === '/api/status' && method === 'GET') {
    const s = getSession(req);
    const u = s && users[s.user];
    const app = androidApp();
    if (vault.state !== 'open') return send(res, 200, { locked: true, reason: vaultStart.reason, version: PKG_VERSION });
    return send(res, 200, { setupRequired: Object.keys(users).length === 0, user: s ? s.user : null, version: PKG_VERSION,
      recoveryKeyPending: !!(s && isAdmin(s.user) && vault.pendingRecoveryKey()),
      setupWizard: !!(s && config.setupWizard && isAdmin(s.user)),
      client: { tailscale: viaTailscale(req), androidApp: app ? { version: app.version, versionCode: app.versionCode, size: app.size } : null },
      account: u ? { role: u.role || 'standard', idleMinutes: u.idleMinutes || 0, lockOnSystemLock: u.lockOnSystemLock !== false,
        adultLock: u.adultLock !== false, hasPin: !!u.pin, hideAdult: !!u.hideAdult, adultUnlocked: !!s.s.adultUnlocked, allow: u.allow || null,
        avatar: u.avatar || null, maxRating: u.role === 'kid' ? (u.maxRating || 'PG') : null, has2fa: !!u.totp?.enabled, hasSwitchPin: !!u.switchPin,
        ...ageGate.publicAge(u) } : null });
  }
  if (p === '/api/setup' && method === 'POST') {
    if (Object.keys(users).length) return send(res, 403, { error: 'Setup already completed.' });
    const { username, password } = await readJson(req);
    const err = validateUsername(username) || validatePassword(password);
    if (err) return send(res, 400, { error: err });
    users[username.toLowerCase()] = { ...(await hashPassword(password)), created: Date.now(), role: 'admin' };
    save('users.json', users);
    config.setupWizard = true; save('config.json', config); // the first admin gets the setup wizard (cleared by /api/wizard/done)
    logSignin(username.toLowerCase(), req, true, 'password');
    return send(res, 200, { user: username.toLowerCase() }, { 'Set-Cookie': cookie(req, createSession(username.toLowerCase(), req), SESSION_MS / 1000) });
  }
  // Email or username + password, or Google, through the login server (lib/cloudlogin.js); the routes below are the
  // local way, used while no login server is set (and for PINs and two-step codes).
  if (await cloudLogin.handlePublic(req, res, { url, p, method })) return;
  if (p === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    const body = await readJson(req);
    const username = String(body.username || '').toLowerCase().slice(0, 64);
    const password = String(body.password || '');
    const ipLock = lockInfo('ips', ip);
    if (ipLock) return send(res, 429, { error: 'Too many failed attempts from this device. Try again later.', lockedUntil: ipLock });
    const acctLock = lockInfo('accounts', username);
    if (acctLock) return send(res, 423, { error: 'This account is temporarily locked after too many wrong attempts.', lockedUntil: acctLock });
    if (await verifyPassword(users[username], password)) {
      if (needsTotp(username, req)) { // right password from another device: now the authenticator code
        const ticket = crypto.randomBytes(24).toString('hex');
        totpTickets.set(ticket, { user: username, ip, expires: Date.now() + 5 * 60000 });
        return send(res, 200, { needsCode: true, ticket });
      }
      return finishSignin(req, res, username, 'password');
    }
    logSignin(username, req, false, 'password', 'wrong password');
    const f = recordFailure(username, ip);
    if (f.lockedUntil) return send(res, 423, { error: `Too many wrong attempts. Account locked.`, lockedUntil: f.lockedUntil });
    return send(res, 401, { error: 'Wrong username or password.', remaining: f.remaining });
  }
  // iPhone web app pairing (public/webapp.js, docs/app/): the phone arrives at this PC's page with the one-time secret
  // from the QR code in the address fragment and trades it for an ordinary sign-in of the account that made the QR.
  // One use, 10 minutes. Two-step sign-in is asked for as with a password (the same /api/login/2fa ticket).
  if (p === '/api/webapp/redeem' && method === 'POST') {
    const ip = clientIp(req), ipLock = lockInfo('ips', ip);
    if (ipLock) return send(res, 429, { error: 'Too many failed attempts from this device. Try again later.', lockedUntil: ipLock });
    const { secret } = await readJson(req).catch(() => ({}));
    const key = webappKey(secret), pr = key && webappPairs.get(key);
    if (key) webappPairs.delete(key); // one use, whatever happens next
    if (!pr || pr.expires < Date.now() || !users[pr.user]) return send(res, 401, { error: 'This pairing code has expired or was already used. Make a new one on the PC: Settings → Your account → Pair the iPhone web app.' });
    const acctLock = lockInfo('accounts', pr.user);
    if (acctLock) return send(res, 423, { error: 'This account is temporarily locked after too many wrong attempts.', lockedUntil: acctLock });
    if (needsTotp(pr.user, req)) return send(res, 200, { needsCode: true, ticket: newTotpTicket(pr.user, ip) });
    return finishSignin(req, res, pr.user, 'iPhone web app pairing');
  }
  if (p === '/api/logout' && method === 'POST') {
    const s = getSession(req); if (s) { sessions.delete(s.token); dropPush(s.user, x => x.session !== tokenHash(s.token)); } // that phone's notifications too
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, '', 0) });
  }
  // Second step of a sign-in from another device: the authenticator code, or one of the recovery codes.
  if (p === '/api/login/2fa' && method === 'POST') {
    const ip = clientIp(req), { ticket, code } = await readJson(req);
    const t = totpTickets.get(String(ticket || ''));
    if (!t || t.expires < Date.now() || t.ip !== ip) { totpTickets.delete(String(ticket || '')); return send(res, 401, { error: 'The sign-in took too long. Enter your password again.', restart: true }); }
    const ipLock = lockInfo('ips', ip), acctLock = lockInfo('accounts', t.user);
    if (ipLock || acctLock) { totpTickets.delete(ticket); return send(res, 423, { error: 'Too many wrong attempts. Try again later.', lockedUntil: ipLock || acctLock }); }
    const u = users[t.user], tp = u?.totp;
    if (!tp?.enabled) { totpTickets.delete(ticket); return finishSignin(req, res, t.user, 'password'); } // turned off meanwhile
    const step = totpLib.verify(tp.secret, code, tp.lastStep || 0);
    if (step) { tp.lastStep = step; save('users.json', users); totpTickets.delete(ticket); return finishSignin(req, res, t.user, 'authenticator'); }
    const left = /[a-z]/i.test(String(code || '')) ? totpLib.useRecoveryCode(tp.recovery, code) : null;
    if (left) { tp.recovery = left; save('users.json', users); totpTickets.delete(ticket); return finishSignin(req, res, t.user, 'recovery code'); }
    logSignin(t.user, req, false, 'authenticator', 'wrong code');
    const f = recordFailure(t.user, ip);
    if (f.lockedUntil) { totpTickets.delete(ticket); return send(res, 423, { error: 'Too many wrong attempts. Account locked.', lockedUntil: f.lockedUntil }); }
    return send(res, 401, { error: 'Wrong code.', remaining: f.remaining });
  }
  // Profile grid on the sign-in screen: only shown on this PC (other devices don't learn the usernames).
  if (p === '/api/profiles' && method === 'GET') {
    if (!isThisPC(req)) return send(res, 200, { profiles: [] });
    return send(res, 200, { profiles: Object.entries(users).map(([name, u]) => ({ name, avatar: u.avatar || null, hasPin: !!u.switchPin, kid: u.role === 'kid' })) });
  }
  // Quick switching on this PC with the profile's PIN (other devices always need the full password).
  if (p === '/api/login/pin' && method === 'POST') {
    if (!isThisPC(req)) return send(res, 403, { error: 'Sign in with your password on this device.' });
    const ip = clientIp(req), body = await readJson(req);
    const username = String(body.username || '').toLowerCase().slice(0, 64), u = users[username];
    if (!u?.switchPin) return send(res, 400, { error: 'This profile has no PIN. Use its password.' });
    const lock = lockInfo('accounts', username);
    if (lock) return send(res, 423, { error: 'This account is temporarily locked after too many wrong attempts.', lockedUntil: lock });
    if (await verifyPassword(u.switchPin, String(body.pin || ''))) return finishSignin(req, res, username, 'profile PIN');
    logSignin(username, req, false, 'profile PIN', 'wrong PIN');
    const f = recordFailure(username, ip);
    if (f.lockedUntil) return send(res, 423, { error: 'Too many wrong attempts. Account locked.', lockedUntil: f.lockedUntil });
    return send(res, 401, { error: 'Wrong PIN.', remaining: f.remaining });
  }
  // Guest passes: their own cookie and routes, no account (lib/family.js)
  if (await family.handlePublic(req, res, { url, p, method })) return;
  // Uploaded profile pictures: for the sign-in grid on this PC, or for anyone signed in.
  const avm = method === 'GET' && /^\/avatar\/([a-z0-9_.-]+)$/.exec(p);
  if (avm) {
    if (!isThisPC(req) && !getSession(req, false)) return send(res, 401, { error: 'Not logged in.' });
    const a = /^upload:(png|jpg):/.exec(users[avm[1]]?.avatar || '');
    if (!a) return send(res, 404, { error: 'No picture.' });
    return streamFile(req, res, path.join(AVATARS, `${avm[1]}.${a[1]}`), a[1] === 'png' ? 'image/png' : 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' });
  }

  // New-episode alerts for the Android app while it's closed (android/…/AlertJobService.java). It has no sign-in
  // then, so it asks with its own alerts-only token, which shows nothing but the new-episode list. Tokens are made in
  // the app's Settings (POST /api/alert-token, signed in) and stored hashed; turning alerts off revokes them.
  if (p === '/api/alerts' && method === 'GET') {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1]; // the app sends it in a header (kept out of URLs); ?token= still works
    const hash = crypto.createHash('sha256').update(String(bearer || url.searchParams.get('token') || '')).digest('hex');
    const user = Object.keys(userdata).find(u => users[u] && (userdata[u].alertTokens || []).some(t => t.hash === hash));
    if (!user) return send(res, 401, { error: 'Unknown token.' });
    const tok = userdata[user].alertTokens.find(t => t.hash === hash);
    if (Date.now() - (tok.used || 0) > 3600e3) { tok.used = Date.now(); save('userdata.json', userdata); }
    const pseudo = { user, s: {} }; // as if signed in, with the Adult section locked
    const notices = (userdata[user].notices || []).filter(n => { const v = getVideo(n.id); return v && canSee(pseudo, v) && !meta[v.id]?.hidden; })
      .slice(0, 30).map(n => ({ id: n.id, show: n.show, code: n.code, title: n.title, at: n.at }));
    let news = []; try { news = announcements.unreadFor(user); } catch {} // 📣 unread announcements, filtered per user (lib/announce.js)
    return send(res, 200, { notices, enabled: userdata[user].prefs?.newEpisodeAlerts !== false, announcements: news });
  }

  // Several PCs (lib/peers.js): another paired PC reads this library with its own key, not a sign-in.
  if (await peers.handlePublic(req, res, { url, p, method })) return;
  // ---- everything below requires login ----
  const session = getSession(req, p !== '/api/events'); // the live-event stream doesn't count as activity
  if (!session) return send(res, 401, { error: 'Not logged in.' });
  if (await cloudLogin.handle(req, res, { url, p, method, session })) return;
  // ---- recovery key (admins): shown once after it is made; a new one can be made with the password ----
  if (p.startsWith('/api/vault/')) {
    if (!isAdmin(session.user)) return send(res, 403, { error: 'Only admins can do this.' });
    if (p === '/api/vault/info' && method === 'GET') return send(res, 200, { protection: vault.protection, accountsDir: ACCOUNTS, dataDir: DATA, encrypted: [...ENCRYPTED], pending: !!vault.pendingRecoveryKey() });
    if (p === '/api/vault/recovery' && method === 'GET') return send(res, 200, { key: vault.pendingRecoveryKey() });
    if (p === '/api/vault/recovery/ack' && method === 'POST') { vault.ackRecoveryKey(); return send(res, 200, { ok: true }); }
    if (p === '/api/vault/recovery/new' && method === 'POST') {
      const { password } = await readJson(req);
      if (!(await cloudLogin.confirm(session, String(password || '')))) return send(res, 400, { error: 'Wrong password.' });
      return send(res, 200, { key: vault.rotateRecoveryKey() });
    }
    return send(res, 404, { error: 'Not found' });
  }
  const seeVideo = id => { const v = getVideo(id); return v && canSee(session, v) ? v : null; };
  const ADMIN_ONLY = [/^\/api\/dirs$/, /^\/api\/users(\/|$)/, /^\/api\/backup$/, /^\/api\/restore$/, /^\/api\/organize\//, /^\/api\/network/,
    /^\/api\/tailscale(\/|$)/, /^\/api\/update\/config$/, /^\/api\/duplicates\/(hide|delete)$/, /^\/api\/tmdb\/key$/, /^\/api\/mal\/key$/, /^\/api\/porndb$/, /^\/api\/wizard\/done$/, /^\/api\/ratings$/];
  if ((ADMIN_ONLY.some(r => r.test(p)) || (p === '/api/tools' && method === 'POST')) && !isAdmin(session.user))
    return send(res, 403, { error: 'Only an admin can do that.' });

  if (p === '/api/events' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    eventClients.add(res);
    remote.attach(res, req, session.user, url.searchParams.get('device'), url.searchParams.get('name'));
    res.svvToken = session.token; // ties the window to its sign-in (watch-together rooms, see lib/watching.js)
    if (res.svvRemote?.device) watching.onClientConnect(res.svvRemote.device); // delivers a handoff that waited for it
    req.on('close', () => {
      const dev = res.svvRemote?.device;
      eventClients.delete(res); remote.detach(res);
      if (dev && !connectedClients().some(c => c.id === dev)) watching.onClientGone(dev);
    });
    return;
  }
  // watching extras (lib/watching.js) and maintenance (lib/maintenance.js) answer their own routes
  if (await family.handle(req, res, { url, p, method, session })) return; // screen time (gates the media routes for kids), playlists, guest passes
  if (await watching.handle(req, res, { url, p, method, session })) return;
  if (await maintenance.handle(req, res, { url, p, method, session })) return;
  if (await libraryExtras.handle(req, res, { url, p, method, session })) { if (p === '/api/library/notices') pushAlertsOff(session.user); return; } // lib/library-extras.js; alerts off drops the iPhone's notifications
  if (await calendar.handle(req, res, { url, p, method, session })) return; // lib/calendar.js (upcoming episodes)
  if (await trakt.handle(req, res, { url, p, method, session })) return; // lib/trakt.js (Trakt, Letterboxd export)
  if (await peers.handle(req, res, { url, p, method, session })) return; // lib/peers.js (other PCs' libraries)
  if (await autoDelete.handle(req, res, { url, p, method, session })) return; // lib/autodelete.js (delete after watching)
  if (await discovery.handle(req, res, { url, p, method, session })) return;     // lib/discovery.js
  if (await announcements.handle(req, res, { url, p, method, session })) return; // lib/announce.js
  if (p === '/api/builtin-keys' && method === 'GET') return isAdmin(session.user) ? send(res, 200, require('./lib/builtin-keys').status(config)) : send(res, 403, { error: 'Only an admin can see that.' }); // names only
  // info lookups left today, this PC's and the linked PCs' (lib/peerlookups.js spreads them): numbers and PC names, never keys
  if (p === '/api/lookups/budget' && method === 'GET') { if (!isAdmin(session.user)) return send(res, 403, { error: 'Only an admin can see that.' }); const kl = require('./lib/builtin-keys'); return send(res, 200, { keys: kl.status(config), budget: kl.budget() }); }
  if (await books.handle(req, res, { url, p, method, session })) return; // lib/books.js
  if (await music.handle(req, res, { url, p, method, session })) return; // lib/music.js (after family.handle: kids' screen time gates its songs)
  if (await encoderExtras.handle(req, res, { url, p, method, session })) return; // lib/encoder-extras.js
  if (await importer.handle(req, res, { url, p, method, session })) return;      // lib/importer.js: import, inbox, hidden library
  if (await reader.handle(req, res, { url, p, method, session })) return;        // lib/suwayomi.js: the reader (/api/repos/reader/…)
  if (await repos.handle(req, res, { url, p, method, session })) return;         // lib/repos.js: repositories (/api/repos/…)
  // ---- remote control between a user's own devices (see lib/remote.js) ----
  if (p === '/api/remote/devices' && method === 'GET') return send(res, 200, { devices: remote.devices(session.user) });
  if (p === '/api/remote/state' && method === 'POST') {
    const { device, state: st } = await readJson(req);
    remote.setState(session.user, String(device || ''), st);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/remote/command' && method === 'POST') {
    const { from, target, cmd } = await readJson(req);
    const n = remote.command(session.user, String(from || ''), String(target || ''), cmd);
    if (n < 0) return send(res, 400, { error: 'Unknown command.' });
    return n ? send(res, 200, { ok: true }) : send(res, 404, { error: 'That device isn’t connected any more.' });
  }
  if (p === '/api/tools' && method === 'GET') {
    const f = getFfmpeg(url.searchParams.has('refresh')), vl = getVlc(url.searchParams.has('refresh'));
    if (f && url.searchParams.has('refresh')) await ffmpegLib.encoder(f.path, true).catch(() => {}); // re-test the graphics card
    return send(res, 200, { ffmpeg: f ? { path: f.path, version: f.version, encoder: ffmpegLib.encoderInfo(f.path) } : null, ffmpegPath: config.ffmpegPath || '',
      vlc: vl ? { path: vl.path, version: vl.version } : null, vlcPath: config.vlcPath || '', canSet: isThisPC(req) });
  }
  if (p === '/api/tools' && method === 'POST') {
    // The app runs whatever program is set here, so only someone at this PC may set it (a stolen admin sign-in on
    // another device must not be able to run a program on the PC), and never one on a network share.
    if (!isThisPC(req)) return send(res, 403, { error: 'Set the tool paths in the app on this PC.' });
    const body = await readJson(req);
    const shared = s => /^[\\/]{2}/.test(s) || /^[\\/]{2}/.test(path.resolve(s || '.'));
    if ([body.vlcPath, body.ffmpegPath].some(x => x && shared(String(x).trim().replace(/^"|"$/g, '')))) return send(res, 400, { error: 'Pick a program on this PC, not on a network share.' });
    if ('vlcPath' in body) {
      const v = String(body.vlcPath || '').trim().replace(/^"|"$/g, '');
      if (v) config.vlcPath = v; else delete config.vlcPath;
      save('config.json', config);
      const found = getVlc(true);
      if (v && !found) return send(res, 400, { error: 'VLC was not found at that path.' });
      return send(res, 200, { vlc: found ? { path: found.path, version: found.version } : null });
    }
    const val = String(body.ffmpegPath || '').trim().replace(/^"|"$/g, '');
    if (val) config.ffmpegPath = val; else delete config.ffmpegPath;
    save('config.json', config);
    const f = getFfmpeg(true);
    if (val && !f) return send(res, 400, { error: 'ffmpeg was not found at that path.' });
    return send(res, 200, { ffmpeg: f ? { path: f.path, version: f.version } : null });
  }
  if (p === '/api/videos' && method === 'GET') {
    if (!lastScan) await scan();
    const showHidden = url.searchParams.has('hidden') && isAdmin(session.user);
    let lockedAdult = 0, hiddenCount = 0; const list = [];
    for (const v of library.values()) {
      if (meta[v.id]?.hidden && !showHidden) { hiddenCount++; continue; }
      const vis = visibility(session, v);
      if (vis === 'locked') lockedAdult++;
      if (vis === 'ok') list.push(publicVideo(v, session.user));
    }
    return send(res, 200, { videos: list, scannedAt: lastScan, dirs: config.dirs, lockedAdult, hiddenCount });
  }
  if (p === '/api/rescan' && method === 'POST') { await scan(); return send(res, 200, { count: library.size }); }

  if (p === '/api/tags' && method === 'GET') {
    const counts = {};
    for (const v of library.values()) if (canSee(session, v)) for (const t of (meta[v.id]?.tags || [])) counts[t] = (counts[t] || 0) + 1; // only tags on videos this user can see
    return send(res, 200, { tags: Object.entries(counts).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)) });
  }

  // Bulk tagging: { ids:[], add:[], remove:[] }
  if (p === '/api/videos/bulk-tags' && method === 'POST') {
    if (!canEditShared(session.user)) return send(res, 403, { error: "Your account can't change shared details." });
    const { ids = [], add = [], remove = [], category, series, resetTitles, titleFind, titleReplace, ageRating } = await readJson(req);
    const addN = add.map(normTag).filter(Boolean), remN = new Set(remove.map(normTag));
    let changed = 0;
    for (const id of ids) {
      const v = seeVideo(id); if (!v) continue;
      const m = meta[id] ||= {};
      if (addN.length || remN.size) m.tags = [...new Set([...(m.tags || []).filter(t => !remN.has(t)), ...addN])].sort();
      if (category !== undefined) { if (CATEGORIES.has(category)) m.category = category; else delete m.category; }
      if (ageRating !== undefined) { if (ratingsLib.LEVELS.includes(ageRating) || ageRating === 'unrated') m.ageRating = ageRating; else delete m.ageRating; }
      if (series !== undefined) { const t = String(series || '').trim().slice(0, 120); if (t) m.series = t; else delete m.series; }
      if (resetTitles) delete m.title;
      if (titleFind) { // find & replace in titles (case-insensitive)
        const cur = m.title || v.parsed.display;
        const re = new RegExp(String(titleFind).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        const next = cur.replace(re, String(titleReplace || '')).replace(/\s+/g, ' ').trim().slice(0, 200);
        if (next && next !== cur) m.title = next;
      }
      changed++;
    }
    save('meta.json', meta);
    return send(res, 200, { ok: true, changed });
  }

  let m;
  if ((m = /^\/api\/videos\/([a-f0-9]{16})$/.exec(p)) && method === 'PATCH') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const body = await readJson(req);
    if (['tags', 'title', 'category', 'series'].some(k => k in body) && !canEditShared(session.user))
      return send(res, 403, { error: "Your account can't change shared details." });
    const rec = meta[v.id] ||= {};
    const um = ud(session.user).videos[v.id] ||= {}; // personal: progress, favorite, rating, note, bookmarks
    if (Array.isArray(body.tags)) rec.tags = [...new Set(body.tags.map(normTag).filter(Boolean))].sort().slice(0, 100);
    if ('title' in body) { const t = String(body.title || '').trim().slice(0, 200); if (t) rec.title = t; else delete rec.title; }
    if ('favorite' in body) um.favorite = !!body.favorite;
    if ('rating' in body) { const r = Math.round(+body.rating || 0); if (r >= 1 && r <= 5) um.rating = r; else delete um.rating; }
    if ('note' in body) { const t = String(body.note || '').slice(0, 2000); if (t.trim()) um.note = t; else delete um.note; }
    if (Array.isArray(body.bookmarks)) um.bookmarks = body.bookmarks.slice(0, 200)
      .map(b => ({ t: Math.max(0, +b.t || 0), label: String(b.label || '').trim().slice(0, 80) || 'Bookmark' })).sort((a, b) => a.t - b.t);
    if ('category' in body) { if (CATEGORIES.has(body.category)) rec.category = body.category; else delete rec.category; }
    if ('series' in body) { const t = String(body.series || '').trim().slice(0, 120); if (t) rec.series = t; else delete rec.series; }
    if (typeof body.position === 'number' && body.position >= 0) { um.position = body.position; um.watchedAt = Date.now(); discovery.onProgress(session.user, v, body.position); } // discovery: watch history
    if (typeof body.duration === 'number' && body.duration > 0) rec.duration = body.duration;
    // Trakt (lib/trakt.js): scrobble once finished, sync star ratings. In the background; never holds up the answer.
    if (typeof body.position === 'number') trakt.onProgress(session.user, v, body.position).catch(() => {});
    if ('rating' in body) trakt.onRating(session.user, v, um.rating || 0).catch(() => {});
    if (typeof body.position === 'number') autoDelete.onProgress(session.user, v, body.position).catch(e => console.warn(`[autodelete] ${e.message}`)); // delete after watching
    if (!Object.keys(um).length) delete ud(session.user).videos[v.id];
    save('meta.json', meta); save('userdata.json', userdata);
    return send(res, 200, publicVideo(v, session.user));
  }

  if ((m = /^\/stream\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, 'Not found');
    autoDelete.touch(v.id, session.user); // being watched: delete-after-watching waits (lib/autodelete.js)
    return streamFile(req, res, v.path, VIDEO_TYPES[v.ext], { 'Cache-Control': 'private, max-age=3600' });
  }

  // Live conversion through VLC for files the browser can't decode. ?t=start seconds, ?mode=full|audio.
  // Seeking restarts the stream at the new time; the page keeps track of the offset.
  if ((m = /^\/transcode\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, 'Not found');
    autoDelete.touch(v.id, session.user);
    const exe = getVlc(); if (!exe) return send(res, 400, 'VLC is not installed.');
    stopTranscode(session.token);
    const start = Math.max(0, +url.searchParams.get('t') || 0);
    let job;
    try {
      job = await vlcLib.transcode(exe.path, v.path, { start, mode: url.searchParams.get('mode') === 'audio' ? 'audio' : 'full' });
      job.videoId = v.id; transcodes.set(session.token, job);
      if (req.destroyed) { stopTranscode(session.token); return; }
      const stream = await vlcLib.openStream(job);
      res.writeHead(200, { 'Content-Type': job.type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      stream.pipe(res);
      stream.on('error', () => res.destroy());
    } catch (e) {
      if (job && transcodes.get(session.token) === job) stopTranscode(session.token);
      console.warn(`[vlc] transcode failed for ${v.path}: ${e.message}`);
      if (!res.headersSent) return send(res, 502, 'VLC could not convert this file.');
      return res.destroy();
    }
    req.on('close', () => { if (transcodes.get(session.token) === job) stopTranscode(session.token); });
    return;
  }
  // Length and tracks of the file being converted (VLC knows them even when the browser doesn't)
  if ((m = /^\/api\/transcode\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
    const job = transcodes.get(session.token);
    if (!job || job.videoId !== m[1]) return send(res, 404, { error: 'Not converting this video.' });
    try { return send(res, 200, vlcLib.summarize(await vlcLib.request(job.ctl))); }
    catch { return send(res, 502, { error: 'VLC did not answer.' }); }
  }

  // Convert to MP4 with ffmpeg; progress arrives over /api/events as "convert" events.
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/convert$/.exec(p)) && method === 'POST') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    if (!canEditShared(session.user)) return send(res, 403, { error: "Your account can't change shared details." }); // a new file in the shared library folder (the overnight queue checks the same)
    const f = getFfmpeg(); if (!f) return send(res, 400, { error: 'ffmpeg is not installed. See Settings → Tools.' });
    if (jobs.has(v.id)) return send(res, 409, { error: 'Already converting.' });
    const output = freeOutputPath(v.path);
    const job = ffmpegLib.convert(f.path, v.path, output, progress => {
      job.progress = progress;
      if (Date.now() - (job.sent || 0) > 700) { job.sent = Date.now(); broadcast('convert', { id: v.id, progress }); }
    });
    job.progress = 0; jobs.set(v.id, job);
    console.log(`[ffmpeg] converting ${v.path} -> ${output}`);
    broadcast('convert', { id: v.id, progress: 0 });
    job.promise.then(async () => {
      jobs.delete(v.id);
      const newId = videoId(output);
      // carry tags, title, grouping, section and favorite over to the new MP4 (not thumbnail/progress)
      const { thumb, position, watchedAt, probe, ...keep } = meta[v.id] || {};
      meta[newId] = keep;
      for (const d of Object.values(userdata)) if (d.videos?.[v.id]) { const { position: _p, watchedAt: _w, ...k } = d.videos[v.id]; d.videos[newId] = k; }
      save('meta.json', meta); save('userdata.json', userdata);
      const video = v.external ? await registerExternal(output) : (await scan(), null);
      broadcastSeen('convert', { id: v.id, done: true, newId, output: path.basename(output), video }, v);
    }).catch(err => {
      jobs.delete(v.id);
      console.warn(`[ffmpeg] conversion failed: ${err.message}`);
      broadcastSeen('convert', { id: v.id, error: err.message }, v);
    });
    return send(res, 202, { ok: true, output: path.basename(output) });
  }
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/convert$/.exec(p)) && method === 'DELETE') {
    if (!seeVideo(m[1]) || !canEditShared(session.user)) return send(res, 404, { error: 'Video not found.' }); // not a conversion of a video this account can't see, nor by kids or restricted accounts
    const job = jobs.get(m[1]); if (job) job.cancel();
    return send(res, 200, { ok: true });
  }
  // Thumbnail + duration via ffmpeg, for formats the player can't decode
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/ffthumb$/.exec(p)) && method === 'POST') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const f = getFfmpeg(); if (!f) return send(res, 400, { error: 'ffmpeg is not installed.' });
    const r = await withThumbSlot(() => ffmpegLib.thumbnail(f.path, v.path, path.join(THUMBS, v.id + '.jpg')));
    const rec = meta[v.id] ||= {};
    if (r.ok) rec.thumb = true;
    if (r.duration && !rec.duration) rec.duration = r.duration;
    save('meta.json', meta);
    return send(res, r.ok ? 200 : 422, r.ok ? publicVideo(v, session.user) : { error: 'Could not read this file.' });
  }

  // Thumbnails are captured in the browser (no ffmpeg needed) and uploaded here.
  if ((m = /^\/thumb\/([a-f0-9]{16})$/.exec(p))) {
    const file = path.join(THUMBS, m[1] + '.jpg');
    if (method === 'GET') { if (!seeVideo(m[1])) return send(res, 404, 'Not found'); return streamFile(req, res, file, 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' }); } // only for videos this account can see
    if (method === 'PUT') {
      if (!seeVideo(m[1])) return send(res, 404, { error: 'Video not found.' });
      if (meta[m[1]]?.thumb && !canEditShared(session.user)) return send(res, 403, { error: "Your account can't change shared details." }); // kids and restricted accounts may add a missing thumbnail (made in their browser), never replace one
      if (req.headers['content-type'] !== 'image/jpeg') return send(res, 415, { error: 'Expected JPEG' });
      const buf = await readBody(req, 1024 * 1024);
      if (buf[0] !== 0xff || buf[1] !== 0xd8) return send(res, 400, { error: 'Not a JPEG' });
      await fsp.writeFile(file, buf);
      (meta[m[1]] ||= {}).thumb = true; save('meta.json', meta);
      return send(res, 200, { ok: true });
    }
  }

  // ---- settings ----
  if (p === '/api/dirs' && method === 'POST') {
    const { dir } = await readJson(req);
    const full = path.resolve(String(dir || '').trim().replace(/^"|"$/g, ''));
    let st; try { st = await fsp.stat(full); } catch { return send(res, 400, { error: `Folder not found: ${full}` }); }
    if (!st.isDirectory()) return send(res, 400, { error: 'That path is not a folder.' });
    if (config.dirs.some(d => d.toLowerCase() === full.toLowerCase())) return send(res, 400, { error: 'Folder already added.' });
    config.dirs.push(full); save('config.json', config); syncWatchers(); await scan();
    return send(res, 200, { dirs: config.dirs });
  }
  if (p === '/api/dirs' && method === 'DELETE') {
    const { dir } = await readJson(req);
    config.dirs = config.dirs.filter(d => d !== dir); save('config.json', config); syncWatchers(); await scan();
    return send(res, 200, { dirs: config.dirs });
  }
  if (p === '/api/password' && method === 'POST') {
    const { current, next } = await readJson(req);
    if (!(await verifyPassword(users[session.user], String(current || '')))) return send(res, 400, { error: 'Current password is wrong.' });
    const err = validatePassword(next); if (err) return send(res, 400, { error: err });
    Object.assign(users[session.user], await hashPassword(next)); save('users.json', users);
    for (const [t, s] of sessions) if (s.user === session.user && t !== session.token) sessions.delete(t); // sign out other devices
    dropWebappPairs(session.user); // and iPhone web app pairings not used yet
    dropPush(session.user, x => x.session === tokenHash(session.token)); // and the other devices' new-episode notifications
    return send(res, 200, { ok: true });
  }
  if (p === '/api/users' && method === 'GET') {
    return send(res, 200, { users: Object.entries(users).map(([name, u]) => ({ name, created: u.created, locked: lockInfo('accounts', name) || null,
      role: u.role || 'standard', allow: u.allow || null, hideAdult: !!u.hideAdult,
      maxRating: u.role === 'kid' ? (u.maxRating || 'PG') : null, allowUnrated: !!u.allowUnrated, has2fa: !!u.totp?.enabled, avatar: u.avatar || null,
      ...ageGate.publicAge(u), ...cloudLogin.publicFields(u) })) });
  }
  if (p === '/api/users' && method === 'POST') {
    const body = await readJson(req), { username, password, role = 'standard', allow, hideAdult, maxRating, allowUnrated, birthDate } = body;
    let signin; try { signin = await cloudLogin.newProfileFields(body); } catch (e) { return send(res, e.status || 400, { error: e.message }); }
    const err = validateUsername(username) || (signin ? null : validatePassword(password)); if (err) return send(res, 400, { error: err });
    if (!ROLES.has(role)) return send(res, 400, { error: 'Unknown role.' });
    const name = username.toLowerCase();
    if (users[name]) return send(res, 400, { error: 'That user already exists.' });
    if (birthDate) { // optional: without one, the new account is asked for it when it first signs in
      const e = ageGate.checkBirthDate(birthDate) || ageGate.mayChange(session.user, users[session.user], name, {});
      if (e) return send(res, 400, { error: e });
    }
    users[name] = { ...(signin || await hashPassword(password)), created: Date.now(), role, ...(role === 'restricted' ? { allow: cleanAllow(allow) } : {}), ...(hideAdult ? { hideAdult: true } : {}),
      ...(role === 'kid' ? { maxRating: ratingsLib.LEVELS.includes(maxRating) ? maxRating : 'PG', ...(allowUnrated ? { allowUnrated: true } : {}) } : {}),
      ...(birthDate ? { birthDate } : {}) };
    save('users.json', users);
    if (role === 'kid') kickRatings();
    return send(res, 200, { ok: true });
  }
  if ((m = /^\/api\/users\/([a-z0-9_.-]+)$/.exec(p)) && method === 'PATCH') {
    const u = users[m[1]]; if (!u) return send(res, 404, { error: 'No such user.' });
    const body = await readJson(req);
    if (body.role !== undefined) {
      if (!ROLES.has(body.role)) return send(res, 400, { error: 'Unknown role.' });
      if (u.role === 'admin' && body.role !== 'admin' && Object.values(users).filter(x => x.role === 'admin').length < 2) return send(res, 400, { error: 'There must be at least one admin.' });
      u.role = body.role;
    }
    if (body.allow !== undefined) u.allow = cleanAllow(body.allow);
    if (u.role !== 'restricted') delete u.allow;
    if (body.hideAdult !== undefined) { if (body.hideAdult) u.hideAdult = true; else delete u.hideAdult; }
    if (body.maxRating !== undefined && ratingsLib.LEVELS.includes(body.maxRating)) u.maxRating = body.maxRating;
    if (body.allowUnrated !== undefined) { if (body.allowUnrated) u.allowUnrated = true; else delete u.allowUnrated; }
    if (u.role === 'kid') { u.maxRating ||= 'PG'; kickRatings(); } else { delete u.maxRating; delete u.allowUnrated; }
    if (body.birthDate !== undefined) {
      const e = ageGate.checkBirthDate(body.birthDate) || ageGate.mayChange(session.user, users[session.user], m[1], u);
      if (e) return send(res, 400, { error: e });
      u.birthDate = body.birthDate;
    }
    if (body.reset2fa) { delete u.totp; delete u.totpPending; } // admin: they lost their phone
    if (body.password && cloudLogin.on() && (u.cloud || u.invite)) return send(res, 400, { error: 'They sign in through the login server: Forgot password on the sign-in screen sets a new one.' });
    if (body.password) { const e = validatePassword(body.password); if (e) return send(res, 400, { error: e }); Object.assign(u, await hashPassword(body.password)); for (const [t, x] of sessions) if (x.user === m[1]) sessions.delete(t); dropWebappPairs(m[1]); dropPush(m[1], () => false); }
    save('users.json', users);
    return send(res, 200, { ok: true });
  }
  if ((m = /^\/api\/users\/([a-z0-9_.-]+)$/.exec(p)) && method === 'DELETE') {
    if (m[1] === session.user) return send(res, 400, { error: "You can't delete your own account." });
    delete userdata[m[1]]; save('userdata.json', userdata);
    delete users[m[1]]; save('users.json', users);
    delete signins[m[1]]; save('signins.json', signins); family.onUserDeleted(m[1]); music.onUserDeleted(m[1]);
    for (const ext of ['png', 'jpg']) fs.rm(path.join(AVATARS, `${m[1]}.${ext}`), { force: true }, () => {});
    for (const [t, s] of sessions) if (s.user === m[1]) sessions.delete(t);
    dropWebappPairs(m[1]);
    return send(res, 200, { ok: true });
  }
  if ((m = /^\/api\/users\/([a-z0-9_.-]+)\/unlock$/.exec(p)) && method === 'POST') {
    delete security.accounts[m[1]]; save('security.json', security);
    return send(res, 200, { ok: true });
  }


  // ===================== account & privacy =====================
  if (p === '/api/account' && method === 'POST') {
    const body = await readJson(req); const u = users[session.user];
    if (('pin' in body || body.adultLock === false) && !(await cloudLogin.confirm(session, String(body.currentPassword || ''))))
      return send(res, 400, { error: 'Enter your current password to change this.' });
    if ('pin' in body) {
      const pin = String(body.pin || '');
      if (!pin) delete u.pin;
      else { if (!/^\d{4,8}$/.test(pin)) return send(res, 400, { error: 'The PIN must be 4–8 digits.' }); u.pin = await hashPassword(pin); }
    }
    if ('adultLock' in body) { if (body.adultLock === false) u.adultLock = false; else delete u.adultLock; }
    if ('hideAdult' in body) { if (body.hideAdult) u.hideAdult = true; else delete u.hideAdult; }
    if ('idleMinutes' in body) { const n = Math.max(0, Math.min(720, Math.round(+body.idleMinutes || 0))); if (n) u.idleMinutes = n; else delete u.idleMinutes; }
    if ('lockOnSystemLock' in body) { if (body.lockOnSystemLock === false) u.lockOnSystemLock = false; else delete u.lockOnSystemLock; }
    save('users.json', users);
    return send(res, 200, { ok: true });
  }
  // Adult section: unlocked per sign-in with the user's PIN (or password if no PIN is set)
  if (p === '/api/adult/unlock' && method === 'POST') {
    const u = users[session.user], key = 'adult:' + session.user;
    if (ageGate.adultBlocked(u)) return send(res, 403, { error: 'The Adult section isn’t available for this account.' });
    const lock = lockInfo('accounts', key);
    if (lock) return send(res, 423, { error: 'Too many wrong attempts. Try again later.', lockedUntil: lock });
    const { secret } = await readJson(req);
    const ok = u.pin ? await verifyPassword(u.pin, String(secret || '')) : await verifyPassword(u, String(secret || ''));
    if (!ok) {
      const f = recordFailure(key, clientIp(req));
      return send(res, f.lockedUntil ? 423 : 403, { error: (u.pin ? 'Wrong PIN.' : 'Wrong password.') + (f.lockedUntil ? ' Locked for a while.' : ''), remaining: f.remaining, lockedUntil: f.lockedUntil || undefined });
    }
    delete security.accounts[key]; save('security.json', security);
    session.s.adultUnlocked = true;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/adult/lock' && method === 'POST') { session.s.adultUnlocked = false; return send(res, 200, { ok: true }); }
  // Your own date of birth (lib/agegate.js): set it when none is set, or change it while you're an adult.
  if (p === '/api/account/birthdate' && method === 'POST') {
    const u = users[session.user], { birthDate } = await readJson(req);
    const e = ageGate.checkBirthDate(birthDate) || ageGate.mayChange(session.user, u, session.user, u);
    if (e) return send(res, 400, { error: e });
    u.birthDate = birthDate;
    if (ageGate.adultBlocked(u)) session.s.adultUnlocked = false;
    save('users.json', users);
    return send(res, 200, ageGate.publicAge(u));
  }

  // ---- account security: sign-in history, devices, two-step sign-in, profile picture, quick-switch PIN ----
  if (p === '/api/account/security' && method === 'GET') {
    const u = users[session.user];
    const devices = [...sessions].filter(([, x]) => x.user === session.user && x.expires > Date.now())
      .map(([t, x]) => ({ current: t === session.token, created: x.created || null, lastActive: x.lastActive, ip: x.ip || '', via: x.via || '', ua: x.ua || '' }))
      .sort((a, b) => b.current - a.current || b.lastActive - a.lastActive);
    return send(res, 200, { signins: signins[session.user] || [], devices, thisPC: isThisPC(req),
      totp: { enabled: !!u.totp?.enabled, recoveryLeft: u.totp?.recovery?.length || 0 }, avatar: u.avatar || null, hasSwitchPin: !!u.switchPin });
  }
  // A one-time pairing for the iPhone web app (docs/app/), made by a signed-in grown-up for their own account. Only
  // a hash of the secret is kept; it lives 10 minutes in memory. Kids can't make one (a grown-up pairs their phone).
  if (p === '/api/webapp/pair' && method === 'POST') {
    if (roleOf(session.user) === 'kid' || session.user === 'guest' || !users[session.user]) return send(res, 403, { error: 'Ask a grown-up to pair this phone.' });
    const now = Date.now();
    for (const [k, v] of webappPairs) if (v.expires < now) webappPairs.delete(k);
    const net = await networkInfo();
    const addresses = net.urls.filter(u => /^https?:\/\//.test(u.url)).map(u => ({ label: u.label, url: new URL(u.url).origin }));
    if (process.env.SVV_TEST_WEBAPP_ADDRESS) addresses.push({ label: 'Test', url: new URL(process.env.SVV_TEST_WEBAPP_ADDRESS).origin }); // tests only: no network listener needed
    if (!addresses.length) return send(res, 400, { error: 'Other devices can’t reach this PC yet. An admin turns that on in Settings → Other devices.' });
    const secret = crypto.randomBytes(32).toString('base64url');
    dropWebappPairs(session.user); // every request gives a new QR code, and the earlier ones stop working: only the newest works
    webappPairs.set(webappKey(secret), { user: session.user, expires: now + 10 * 60000 });
    return send(res, 200, { secret, name: String(config.peer?.name || os.hostname()).slice(0, 60), addresses, expires: now + 10 * 60000 });
  }
  if (p === '/api/sessions/others' && method === 'POST') {
    let n = 0;
    for (const [t, x] of sessions) if (x.user === session.user && t !== session.token) { sessions.delete(t); n++; }
    dropWebappPairs(session.user); // iPhone web app pairings not used yet
    dropPush(session.user, x => x.session === tokenHash(session.token)); // and the other devices' notifications
    return send(res, 200, { signedOut: n });
  }
  // The iPhone web app's new-episode notifications (see pushNewEpisode above). The phone subscribes on the website's
  // web app (docs/app/, its own origin) and brings the subscription here in the address fragment (public/webapp.js).
  if (p === '/api/webapp/push' && method === 'GET') {
    pushAlertsOff(session.user);
    return send(res, 200, { publicKey: vapidKeys().publicKey, devices: (ud(session.user).webPush || []).length, enabled: ud(session.user).prefs.newEpisodeAlerts !== false });
  }
  if (p === '/api/webapp/push' && method === 'POST') {
    if (session.user === 'guest' || !users[session.user]) return send(res, 403, { error: 'Sign in to your own account first.' });
    const body = await readJson(req).catch(() => ({}));
    if (body.remove) return send(res, 200, { removed: dropPush(session.user, x => x.endpoint !== String(body.remove)) });
    const sub = webpush.cleanSubscription(body.subscription, PUSH_TEST_ORIGIN);
    if (!sub) return send(res, 400, { error: 'That isn’t a notification subscription from this phone’s browser.' });
    for (const u of Object.keys(userdata)) if (u !== session.user) dropPush(u, x => x.endpoint !== sub.endpoint); // the phone switched accounts
    const d = ud(session.user);
    d.webPush = [...(d.webPush || []).filter(x => x.endpoint !== sub.endpoint), { ...sub, session: tokenHash(session.token), created: Date.now() }].slice(-5);
    d.prefs.newEpisodeAlerts = true; // asking for them on the phone turns them on
    save('userdata.json', userdata);
    return send(res, 200, { ok: true, devices: d.webPush.length });
  }
  if ((p === '/api/2fa/setup' || p === '/api/2fa/disable' || p === '/api/2fa/recovery' || p === '/api/account/switch-pin') && method === 'POST') {
    const body = await readJson(req), u = users[session.user];
    if (!(await cloudLogin.confirm(session, String(body.currentPassword || '')))) return send(res, 400, { error: 'Enter your current password to change this.' });
    if (p === '/api/2fa/setup') {
      u.totpPending = { secret: totpLib.newSecret(), at: Date.now() }; save('users.json', users);
      return send(res, 200, { secret: u.totpPending.secret, uri: totpLib.uri(u.totpPending.secret, session.user) });
    }
    if (p === '/api/2fa/disable') { delete u.totp; delete u.totpPending; save('users.json', users); return send(res, 200, { ok: true }); }
    if (p === '/api/2fa/recovery') {
      if (!u.totp?.enabled) return send(res, 400, { error: 'Two-step sign-in is off.' });
      const r = totpLib.newRecoveryCodes(); u.totp.recovery = r.hashes; save('users.json', users);
      return send(res, 200, { codes: r.codes });
    }
    const pin = String(body.pin || ''); // quick-switch PIN
    if (!pin) delete u.switchPin;
    else { if (!/^\d{4,8}$/.test(pin)) return send(res, 400, { error: 'The PIN must be 4–8 digits.' }); u.switchPin = await hashPassword(pin); }
    save('users.json', users);
    return send(res, 200, { hasSwitchPin: !!u.switchPin });
  }
  if (p === '/api/2fa/enable' && method === 'POST') {
    const u = users[session.user], pend = u.totpPending, { code } = await readJson(req);
    if (!pend || Date.now() - pend.at > 15 * 60000) return send(res, 400, { error: 'Start the setup again.' });
    const step = totpLib.verify(pend.secret, code);
    if (!step) return send(res, 400, { error: 'That code isn’t right. Check the time on your phone and try the newest code.' });
    const r = totpLib.newRecoveryCodes();
    u.totp = { enabled: true, secret: pend.secret, lastStep: step, recovery: r.hashes, at: Date.now() };
    delete u.totpPending; save('users.json', users);
    return send(res, 200, { codes: r.codes });
  }
  if (p === '/api/account/avatar' && (method === 'POST' || method === 'DELETE')) {
    const u = users[session.user], name = session.user;
    const clear = () => { for (const ext of ['png', 'jpg']) fs.rmSync(path.join(AVATARS, `${name}.${ext}`), { force: true }); };
    if (method === 'DELETE') { clear(); delete u.avatar; save('users.json', users); return send(res, 200, { avatar: null }); }
    let body; try { body = JSON.parse((await readBody(req, 760 * 1024)).toString() || '{}'); } catch { return send(res, 400, { error: 'That picture is too big.' }); }
    if (body.emoji != null) {
      const n = Math.round(+body.emoji);
      if (!(n >= 0 && n < 64)) return send(res, 400, { error: 'Unknown picture.' });
      clear(); u.avatar = 'emoji:' + n;
    } else {
      const mm = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.image || ''));
      if (!mm) return send(res, 400, { error: 'Choose a PNG or JPEG picture.' });
      const buf = Buffer.from(mm[2], 'base64'), ext = mm[1] === 'png' ? 'png' : 'jpg';
      const okMagic = ext === 'png' ? buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) : buf[0] === 0xff && buf[1] === 0xd8;
      if (!okMagic || buf.length > 512 * 1024) return send(res, 400, { error: 'That picture can’t be used (PNG or JPEG, up to 512 KB).' });
      clear(); fs.mkdirSync(AVATARS, { recursive: true }); fs.writeFileSync(path.join(AVATARS, `${name}.${ext}`), buf);
      u.avatar = `upload:${ext}:${Date.now()}`;
    }
    save('users.json', users);
    return send(res, 200, { avatar: u.avatar });
  }
  // Age ratings for kids profiles (admin): status, and look up the missing ones now.
  if (p === '/api/ratings' && method === 'GET') return send(res, 200, { ...ratingsJob, kids: kidsExist(), hasKey: !!config.tmdbKey, viaLogin: !config.tmdbKey && mediadb.on() }); // viaLogin: no key, but the login server's shared info
  if (p === '/api/ratings' && method === 'POST') { fillRatings().catch(() => {}); return send(res, 200, { ...ratingsJob, running: true }); }

  // per-user preferences (subtitle size, previews, ...) and smart collections
  if (p === '/api/prefs' && method === 'GET') return send(res, 200, ud(session.user).prefs);
  if (p === '/api/prefs' && method === 'PUT') {
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || JSON.stringify(body).length > 8000) return send(res, 400, { error: 'Invalid preferences.' });
    ud(session.user).prefs = body; save('userdata.json', userdata);
    return send(res, 200, { ok: true });
  }
  // The desktop app's own on-screen preferences (kept in its window, not here), published so the phone app can adopt
  // them: { prefs: { view, sort, volume, blurAdult }, at }. No keys or other secrets travel this way.
  // Wake-on-LAN details of this PC, which the phone app keeps so it can wake the PC when it's asleep:
  // the network cards' MAC addresses and their networks' broadcast addresses (home network only; not Tailscale)
  if (p === '/api/wol' && method === 'GET') {
    const cards = [];
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      if (/vEthernet|VirtualBox|VMware|Loopback|Tailscale|WSL|Hyper-V|Bluetooth|ZeroTier|TAP|VPN/i.test(name)) continue;
      for (const a of addrs || []) {
        if (a.family !== 'IPv4' || a.internal || !a.mac || /^(00:){5}00$/.test(a.mac) || a.address.startsWith('169.254.') || a.address.startsWith('100.')) continue;
        const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
        cards.push({ name, mac: a.mac.toLowerCase(), ip: a.address, broadcast: ip.map((b, i) => (b | (~mask[i] & 255))).join('.') });
      }
    }
    return send(res, 200, { name: os.hostname(), cards });
  }
  // alerts-only token for the Android app's background new-episode check (see /api/alerts above)
  if (p === '/api/alert-token' && method === 'POST') {
    const { device, revoke } = await readJson(req);
    const d = ud(session.user); d.alertTokens ||= [];
    if (revoke) {
      const hash = crypto.createHash('sha256').update(String(revoke)).digest('hex');
      d.alertTokens = d.alertTokens.filter(t => t.hash !== hash);
      save('userdata.json', userdata);
      return send(res, 200, { ok: true });
    }
    const token = crypto.randomBytes(24).toString('hex');
    d.alertTokens = [...d.alertTokens.slice(-9), { hash: crypto.createHash('sha256').update(token).digest('hex'), device: String(device || 'Android app').slice(0, 60), created: Date.now() }];
    save('userdata.json', userdata);
    return send(res, 200, { token });
  }
  if (p === '/api/device-prefs' && method === 'GET') return send(res, 200, ud(session.user).desktopPrefs || { prefs: null, at: 0 });
  if (p === '/api/device-prefs' && method === 'PUT') {
    const { prefs } = await readJson(req);
    const ok = { view: v => typeof v === 'string' && v.length <= 80, sort: v => typeof v === 'string' && v.length <= 40,
      volume: v => typeof v === 'number' && v >= 0 && v <= 1, blurAdult: v => typeof v === 'boolean' };
    if (!prefs || typeof prefs !== 'object') return send(res, 400, { error: 'Invalid preferences.' });
    const clean = Object.fromEntries(Object.entries(prefs).filter(([k, v]) => ok[k]?.(v)));
    ud(session.user).desktopPrefs = { prefs: clean, at: Date.now() }; save('userdata.json', userdata);
    return send(res, 200, ud(session.user).desktopPrefs);
  }
  if (p === '/api/collections' && method === 'GET') return send(res, 200, { collections: ud(session.user).collections });
  if (p === '/api/collections' && method === 'PUT') {
    const { collections } = await readJson(req);
    if (!Array.isArray(collections)) return send(res, 400, { error: 'Expected a list.' });
    ud(session.user).collections = collections.slice(0, 50).map(c => ({
      id: String(c.id || crypto.randomBytes(4).toString('hex')).replace(/[^a-z0-9]/gi, '').slice(0, 16) || crypto.randomBytes(4).toString('hex'),
      name: String(c.name || '').trim().slice(0, 60) || 'Collection', query: String(c.query || '').slice(0, 300) }));
    save('userdata.json', userdata);
    return send(res, 200, { collections: ud(session.user).collections });
  }

  // ===================== shows: intro / credits markers =====================
  if (p === '/api/shows' && method === 'GET') {
    // Only shows this user has at least one video of (kids and restricted users don't learn other titles).
    // Keys match the browser's groups: 's:' + show name for episodes, 'c:' + series for hand-made collections.
    // Adult shows that are only PIN-locked stay in, so their intro markers work once unlocked.
    const keys = new Set();
    for (const v of library.values()) {
      if (visibility(session, v) === 'no') continue;
      const mm = meta[v.id] || {}, ep = v.parsed.season != null || v.parsed.episode != null;
      if (ep) keys.add('s:' + normKey(mm.series || v.parsed.title || 'Unknown show'));
      else if (mm.series) keys.add('c:' + normKey(mm.series));
    }
    return send(res, 200, Object.fromEntries(Object.entries(shows).filter(([k]) => keys.has(k))));
  }
  if ((m = /^\/api\/shows\/(.{3,400})$/.exec(p)) && method === 'PUT') {
    if (!canEditShared(session.user)) return send(res, 403, { error: "Your account can't change shared details." });
    const key = decodeURIComponent(m[1]);
    if (!/^[sc]:[\p{L}\p{N} ]{1,120}$/u.test(key)) return send(res, 400, { error: 'Bad show key.' });
    const body = await readJson(req); const rec = shows[key] ||= {};
    if ('intro' in body) { const i = body.intro; if (i && +i.end > +i.start) rec.intro = { start: Math.max(0, +i.start), end: +i.end }; else delete rec.intro; }
    if ('credits' in body) { const c = +body.credits; if (c > 0 && c < 1800) rec.credits = c; else delete rec.credits; }
    if (!Object.keys(rec).length) delete shows[key];
    save('shows.json', shows);
    return send(res, 200, shows[key] || {});
  }

  // ===================== subtitles & chapters =====================
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/extras$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const side = await mediaInfo.sidecarSubs(v.path);
    const f = getFfmpeg(), probePath = f && mediaInfo.ffprobePath(f.path);
    const rec = meta[v.id] ||= {};
    let pr = rec.probe && rec.probe.mtime === v.mtime ? rec.probe : null;
    if (!pr && probePath) {
      pr = await mediaInfo.probe(probePath, v.path);
      if (pr) { pr.mtime = v.mtime; rec.probe = pr; if (pr.duration && !rec.duration) rec.duration = pr.duration; save('meta.json', meta); }
    }
    const subs = [
      ...side.map((x, i) => ({ id: 'f' + i, label: x.label, lang: x.lang, source: 'file' })),
      ...(f && pr ? pr.subs.filter(x => x.text).map(x => ({ id: 'e' + x.n, label: x.label, lang: (x.lang || '').slice(0, 3), source: 'embedded' })) : []),
      ...(await watching.listDownloadedSubs(v.id)).map((x, i) => ({ id: 'd' + i, label: x.label, lang: x.lang, source: 'downloaded' })), // OpenSubtitles
    ];
    return send(res, 200, { subs, chapters: meta[v.id]?.chapters || pr?.chapters || [], chaptersEdited: !!meta[v.id]?.chapters, video: pr?.video || null, audio: pr?.audio || [], probed: !!pr }); // edited chapters: lib/encoder-extras.js
  }
  if ((m = /^\/subs\/([a-f0-9]{16})\/([fed])(\d{1,3})$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, 'Not found');
    let vtt;
    try {
      if (m[2] === 'd') { // downloaded from OpenSubtitles into <data>\subs\<id>
        const dl = (await watching.listDownloadedSubs(v.id))[+m[3]]; if (!dl) return send(res, 404, 'Not found');
        vtt = await mediaInfo.readSubAsVtt(dl.file);
      } else if (m[2] === 'f') {
        const side = (await mediaInfo.sidecarSubs(v.path))[+m[3]]; if (!side) return send(res, 404, 'Not found');
        vtt = await mediaInfo.readSubAsVtt(side.file);
      } else {
        const f = getFfmpeg(); if (!f) return send(res, 400, 'ffmpeg is needed for embedded subtitles.');
        const ck = `${v.id}:${v.mtime}:${m[3]}`;
        vtt = subCache.get(ck) || await mediaInfo.extractSub(f.path, v.path, +m[3]);
        subCache.set(ck, vtt); if (subCache.size > 30) subCache.delete(subCache.keys().next().value);
      }
    } catch (e) { return send(res, 422, 'Could not read these subtitles.'); }
    return send(res, 200, vtt, { 'Content-Type': 'text/vtt; charset=utf-8', 'Cache-Control': 'private, max-age=600' });
  }

  // ===================== movie & show info (TMDB; MyAnimeList for the anime section) =====================
  // First-run setup wizard (public/wizard.js): finishing or skipping it stops it opening again.
  if (p === '/api/wizard/done' && method === 'POST') { delete config.setupWizard; save('config.json', config); return send(res, 200, { ok: true }); }
  if (p === '/api/tmdb' && method === 'GET') return send(res, 200, { hasKey: !!require('./lib/builtin-keys').realKey(config, 'tmdbKey'), hasMalKey: !!require('./lib/builtin-keys').realKey(config, 'malClientId'),
    ...(ageGate.adultBlocked(users[session.user]) ? {} : { hasPdbKey: !!config.porndbToken, adultInfo: config.adultInfo !== false }) });
  // Info for the Adult section: ThePornDB token and the on/off switch. Admins whose age allows Adult content only.
  if (p === '/api/porndb' && method === 'POST') {
    if (ageGate.adultBlocked(users[session.user])) return send(res, 403, { error: 'Not available for this account.' });
    const b = await readJson(req);
    if ('adultInfo' in b) { if (b.adultInfo === false) config.adultInfo = false; else delete config.adultInfo; }
    if ('key' in b) {
      const k = String(b.key || '').trim();
      if (k) { try { await pdbLib.search(k, 'test', 'scene'); } catch (e) { return send(res, 400, { error: e.message }); } config.porndbToken = k; }
      else delete config.porndbToken;
    }
    save('config.json', config);
    return send(res, 200, { hasPdbKey: !!config.porndbToken, adultInfo: config.adultInfo !== false });
  }
  if (p === '/api/mal/key' && method === 'POST') {
    const k = String((await readJson(req)).key || '').trim();
    if (k) { try { await malLib.search(k, 'naruto'); } catch (e) { return send(res, 400, { error: e.message }); } config.malClientId = k; }
    else delete config.malClientId;
    save('config.json', config);
    return send(res, 200, { hasMalKey: !!config.malClientId });
  }
  if (p === '/api/tmdb/key' && method === 'POST') {
    const k = String((await readJson(req)).key || '').trim();
    if (k) { try { await tmdbLib.search(k, 'movie', 'alien'); } catch (e) { return send(res, 400, { error: e.message }); } config.tmdbKey = k; }
    else delete config.tmdbKey;
    save('config.json', config);
    if (config.tmdbKey) kickRatings();
    return send(res, 200, { hasKey: !!config.tmdbKey });
  }
  if ((m = /^\/api\/info\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const q = infoQuery(v), cached = tmdb.cache[q.key];
    const stale = !cached || (cached.miss && Date.now() - cached.fetchedAt > 7 * 864e5) || url.searchParams.has('refresh');
    if (!stale) return send(res, 200, { info: publicInfo(cached), query: q });
    if (q.source === 'none') return send(res, 200, { info: null, query: q });
    if (infoNeedsKey(q)) return send(res, 200, { info: null, needsKey: q.source, query: q });
    try {
      // A refresh keeps an entry that was picked by hand and just re-reads it.
      const keep = cached && !cached.miss && cached.manual;
      const info = keep ? await infoDetails(cached.source || 'tmdb', infoTypeOf(cached), infoIdOf(cached), q.adult) : await infoLookup(q);
      tmdb.cache[q.key] = info ? { ...(await storeInfo(info, q.adult)), ...(keep ? { manual: true } : {}) } : { miss: true, fetchedAt: Date.now() };
      save('tmdb.json', tmdb);
      return send(res, 200, { info: publicInfo(tmdb.cache[q.key]), query: q });
    } catch (e) { return send(res, 200, { info: publicInfo(cached), error: e.message, query: q }); }
  }
  if (p === '/api/info/search' && method === 'GET') {
    const type = url.searchParams.get('type') === 'tv' ? 'tv' : 'movie', q = url.searchParams.get('q') || '';
    const source = url.searchParams.get('source'), adult = url.searchParams.get('adult') === '1';
    if ((source === 'porndb' || adult) && ageGate.adultBlocked(users[session.user])) return send(res, 403, { error: 'Not available for this account.' });
    try {
      if (source === 'porndb') {
        if (!config.porndbToken) return send(res, 400, { error: 'No ThePornDB API token set.' });
        const kind = url.searchParams.get('kind') === 'movie' ? 'movie' : 'scene';
        return send(res, 200, { results: (await pdbLib.search(config.porndbToken, q, kind)).map(r => ({ ...r, id: r.pdbId, posterUrl: null })) });
      }
      if (source === 'mal')
        return send(res, 200, { results: (await malLib.search(config.malClientId, q, type, adult)).map(r => ({ ...r, id: r.malId, ...(adult ? { posterUrl: null } : {}) })) });
      if (!tmdbAvailable()) return send(res, 400, { error: 'No TMDB API key set.' });
      return send(res, 200, { results: (await tmdbLib.search(config.tmdbKey, type, q, url.searchParams.get('year') || '', { adult })).map(r => ({ ...r, id: r.tmdbId, source: 'tmdb', posterUrl: r.posterPath ? 'https://image.tmdb.org/t/p/w154' + r.posterPath : null })) });
    } catch (e) { return send(res, 502, { error: e.message }); }
  }
  if ((m = /^\/api\/info\/([a-f0-9]{16})\/match$/.exec(p)) && method === 'POST') {
    if (!canEditShared(session.user)) return send(res, 403, { error: "Your account can't change shared details." });
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const b = await readJson(req), q = infoQuery(v), id = b.id ?? b.tmdbId, source = ['mal', 'porndb'].includes(b.source) ? b.source : 'tmdb';
    if (!id) { tmdb.cache[q.key] = { miss: true, manual: true, fetchedAt: Date.now() }; save('tmdb.json', tmdb); return send(res, 200, { info: null }); }
    if (source === 'porndb' && !q.adult) return send(res, 400, { error: 'ThePornDB is only used for videos in the Adult section.' });
    try {
      const type = source === 'porndb' ? (b.kind === 'movie' ? 'movie' : 'scene') : b.type === 'tv' ? 'tv' : 'movie';
      tmdb.cache[q.key] = { ...(await storeInfo(await infoDetails(source, type, source === 'porndb' ? String(id) : +id, q.adult), q.adult)), manual: true };
      save('tmdb.json', tmdb);
      return send(res, 200, { info: publicInfo(tmdb.cache[q.key]) });
    } catch (e) { return send(res, 502, { error: e.message }); }
  }
  if ((m = /^\/poster\/([a-z]+-[a-z0-9]{1,40}\.(jpg|png|webp))$/.exec(p)) && method === 'GET') {
    // Posters of Adult videos ("adult…" files) are never served to accounts that are hard-gated from Adult content.
    if (m[1].startsWith('adult') && ageGate.adultBlocked(users[session.user])) return send(res, 404, 'Not found');
    return streamFile(req, res, path.join(POSTERS, m[1]), m[2] === 'jpg' ? 'image/jpeg' : 'image/' + m[2], { 'Cache-Control': 'private, max-age=604800' });
  }

  // ===================== duplicates =====================
  if (p === '/api/duplicates' && method === 'GET') {
    const groups = [], inFpGroup = new Set(), byFp = new Map(), byTitle = new Map();
    for (const v of library.values()) {
      if (!canSee(session, v)) continue;
      const f = fps.byId[v.id];
      if (f && v.size >= MIN_FP_SIZE) (byFp.get(f) || byFp.set(f, []).get(f)).push(v);
      const pp = v.parsed;
      const k = [normKey(meta[v.id]?.series || pp.title), pp.year || '', pp.season ?? '', pp.episode ?? '', pp.date || ''].join('|');
      (byTitle.get(k) || byTitle.set(k, []).get(k)).push(v);
    }
    for (const list of byFp.values()) if (list.length > 1) { groups.push({ reason: 'Identical files', videos: list.map(x => publicVideo(x, session.user)) }); list.forEach(x => inFpGroup.add(x.id)); }
    for (const list of byTitle.values()) if (list.length > 1 && !list.every(x => inFpGroup.has(x.id))) groups.push({ reason: 'Same title', videos: list.map(x => publicVideo(x, session.user)) });
    return send(res, 200, { groups });
  }
  if (p === '/api/duplicates/hide' && method === 'POST') {
    const { id, hidden } = await readJson(req);
    if (!getVideo(id)) return send(res, 404, { error: 'Video not found.' });
    const r = meta[id] ||= {}; if (hidden) r.hidden = true; else delete r.hidden;
    save('meta.json', meta);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/duplicates/delete' && method === 'POST') {
    const { id } = await readJson(req); const v = library.get(id);
    if (!v) return send(res, 404, { error: 'Video not found.' });
    try { await recycle(v.path); } catch (e) { return send(res, 500, { error: e.message }); }
    console.log(`[library] moved to Recycle Bin: ${v.path}`);
    await scan();
    return send(res, 200, { ok: true });
  }

  // ===================== organize episodes into Show/Season N folders =====================
  if ((p === '/api/organize/preview' || p === '/api/organize/apply') && method === 'POST') {
    const { ids = [] } = await readJson(req);
    const moves = [];
    const showOf = v => meta[v.id]?.series || v.parsed.title || 'Unknown show';
    // Reuse a folder already named after the show (e.g. "Shows\The Office"), from this file or its siblings
    const showFolder = (v) => {
      for (let d = path.dirname(v.path); d.length > v.root.length; d = path.dirname(d))
        if (normKey(path.basename(d)) === normKey(showOf(v))) return d;
      return null;
    };
    const known = new Map(); // show key + root -> existing show folder
    for (const id of ids) { const v = library.get(id); const f = v && showFolder(v); if (f) known.set(normKey(showOf(v)) + '|' + v.root, f); }
    for (const id of ids) {
      const v = library.get(id);
      if (!v || (v.parsed.season == null && v.parsed.episode == null)) continue;
      const base = known.get(normKey(showOf(v)) + '|' + v.root) || path.join(v.root, safeName(showOf(v)));
      const dir = path.join(base, v.parsed.season != null ? `Season ${v.parsed.season}` : '');
      const to = path.join(dir, v.name);
      if (path.resolve(to).toLowerCase() === path.resolve(v.path).toLowerCase()) continue;
      moves.push({ id, from: v.path, to, conflict: fs.existsSync(to) });
    }
    if (p.endsWith('preview')) return send(res, 200, { moves });
    let moved = 0; const errors = [];
    for (const mv of moves) {
      if (mv.conflict) { errors.push(`${path.basename(mv.to)}: a file with that name is already there`); continue; }
      try {
        const subs = await mediaInfo.sidecarSubs(mv.from); // keep subtitle files with their video
        await fsp.mkdir(path.dirname(mv.to), { recursive: true });
        await fsp.rename(mv.from, mv.to);
        for (const sb of subs) { const t = path.join(path.dirname(mv.to), path.basename(sb.file)); if (!fs.existsSync(t)) await fsp.rename(sb.file, t).catch(() => {}); }
        delete fps.byPath[mv.from];
        migrateId(mv.id, videoId(mv.to));
        moved++;
      } catch (e) { errors.push(`${path.basename(mv.from)}: ${e.message}`); }
    }
    save('fingerprints.json', fps);
    await scan();
    return send(res, 200, { moved, errors });
  }

  // ===================== other devices: home network & Tailscale =====================
  if (p === '/api/network' && method === 'GET') return send(res, 200, await networkInfo());
  if (p === '/api/network' && method === 'POST') {
    const body = await readJson(req), n = config.network ||= {};
    if ('lan' in body) n.lan = !!body.lan;
    if ('tailscaleDirect' in body) n.tailscaleDirect = !!body.tailscaleDirect;
    if ('port' in body) {
      const pt = Math.round(+body.port);
      if (!(pt >= 1024 && pt <= 65535) || pt === mainPort) return send(res, 400, { error: 'Pick a port between 1024 and 65535.' });
      n.port = pt;
    }
    save('config.json', config);
    try { await applyNetwork(); } catch (e) { return send(res, 400, { error: e.message, ...(await networkInfo()) }); }
    return send(res, 200, await networkInfo());
  }
  if (p === '/api/network/serve' && method === 'POST') {
    const { on } = await readJson(req);
    try { if (on) await tailscaleLib.serveOn(mainPort); else await tailscaleLib.serveOff(); return send(res, 200, await networkInfo()); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }

  // ===================== Tailscale, managed from inside the app (no tray app needed) =====================
  if (p === '/api/tailscale' && method === 'GET') return send(res, 200, await tailscaleInfo());
  if ((m = /^\/api\/tailscale\/(connect|disconnect|logout|cancel|unattended|hostname|service|install|tray|autoconnect)$/.exec(p)) && method === 'POST') {
    const body = await readJson(req);
    try {
      switch (m[1]) {
        case 'connect': {
          const r = await tailscaleLib.connect({ authKey: body.authKey || null, unattended: !!body.unattended, onDone: tailscaleConnected });
          if (r.error) return send(res, 400, { error: r.error, ...(await tailscaleInfo()) });
          return send(res, 200, { ...(await tailscaleInfo()), ...r });
        }
        case 'cancel': tailscaleLib.cancelLogin(); break;
        case 'disconnect': await tailscaleLib.disconnect(); break;
        case 'logout': await tailscaleLib.logout(); break;
        case 'unattended': await tailscaleLib.setUnattended(!!body.on); break;
        case 'hostname': await tailscaleLib.setHostname(body.name); break;
        case 'service': await tailscaleLib.startService(); break;
        case 'install': await tailscaleLib.install(); break;
        case 'tray':
          if ('autostart' in body) await tailscaleLib.setTrayAutostart(!!body.autostart);
          if (body.close) tailscaleLib.closeTray();
          break;
        case 'autoconnect': (config.tailscale ||= {}).autoConnect = !!body.on; save('config.json', config); break;
      }
    } catch (e) { return send(res, 400, { error: e.message, ...(await tailscaleInfo()) }); }
    return send(res, 200, await tailscaleInfo());
  }

  // ===================== DLNA media server: TVs browse the library themselves (admin) =====================
  if (p === '/api/dlna' && (method === 'GET' || method === 'POST')) {
    if (!isAdmin(session.user)) return send(res, 403, { error: 'Only an admin can do that.' });
    const d = dlnaConfig();
    if (method === 'POST') {
      const body = await readJson(req);
      if ('name' in body) { const n = String(body.name || '').trim().slice(0, 60); if (n) d.name = n; else delete d.name; }
      if (Array.isArray(body.sections)) d.sections = body.sections.filter(x => ['none', 'anime'].includes(x));
      if ('on' in body) d.on = !!body.on;
      save('config.json', config);
      try { if (d.on) await dlnaServer.start(d); else await dlnaServer.stop(); }
      catch (e) { d.on = false; save('config.json', config); return send(res, 500, { error: `Couldn't start the media server: ${e.message}` }); }
    }
    return send(res, 200, { ...dlnaServer.status(), settings: { on: !!d.on, name: d.name || '', sections: d.sections || ['none', 'anime'], defaultName: `Smile Media Streamer (${os.hostname()})` } });
  }

  // ===================== cast to a TV (DLNA / Chromecast) =====================
  // The PC does the casting, so this works the same from the desktop app, a browser or the Android app.
  // Files a TV can't play are converted live (lib/tvstream.js). Sessions are kept here, so any of the user's
  // devices can see and control what's casting.
  if (p === '/api/cast/devices' && method === 'GET') {
    try { return send(res, 200, { devices: await castLib.discover(), ffmpeg: !!getFfmpeg() }); } catch (e) { return send(res, 500, { error: e.message }); }
  }
  if (p === '/api/cast/play' && method === 'POST') {
    const { device, id, start = 0, mode = 'auto', sub = '', queue = [] } = await readJson(req);
    const v = seeVideo(id); if (!v) return send(res, 404, { error: 'Video not found.' });
    try { return send(res, 200, await castStart(session.user, device, v, { start: +start || 0, mode, sub: String(sub || ''), queue: (Array.isArray(queue) ? queue : []).filter(x => /^[a-f0-9]{16}$/.test(x) && seeVideo(x)).slice(0, 50) })); }
    catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (p === '/api/cast/control' && method === 'POST') {
    const { device, action, value } = await readJson(req);
    const cs = castSessions.get(device);
    if (!cs || cs.user !== session.user) return send(res, 404, { error: 'Nothing is casting to that TV.' });
    try {
      if (action === 'seek' && cs.how !== 'direct') { // a live conversion can't jump: start it again from there
        const v = getVideo(cs.videoId); if (!v) throw new Error('Video not found.');
        await castStart(session.user, device, v, { start: Math.max(0, +value || 0), mode: cs.mode, sub: cs.sub, queue: cs.queue });
      } else if (action === 'next') { if (!(await castAdvance(device, cs))) throw new Error('Nothing more in the queue.'); }
      else if (action === 'stop') { castSessions.delete(device); await castLib.stop(device); }
      else await castLib.control(device, action, action === 'subtitles' ? !!value : +value || 0);
      return send(res, 200, { ok: true });
    } catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (p === '/api/cast/status' && method === 'GET') {
    const list = [];
    for (const [device, cs] of castSessions) {
      if (cs.user !== session.user) continue;
      let st; try { st = await Promise.race([castLib.status(device), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]); }
      catch (e) { st = { state: 'unknown', error: e.message }; }
      if (st.state === 'stopped' && Date.now() - cs.started > 20000 && !cs.advancing && !(cs.queue?.length && cs.sawPlaying)) { castSessions.delete(device); continue; } // finished, or stopped on the TV (the queue watcher moves on to the next video)
      const nx = cs.queue?.[0] && getVideo(cs.queue[0]);
      list.push({ device, name: cs.name, type: cs.type, videoId: cs.videoId, title: cs.title, how: cs.how, sub: cs.sub, hasSub: !!cs.sub, ...st, duration: st.duration || cs.duration || null,
        next: nx ? { id: nx.id, title: meta[nx.id]?.title || nx.parsed.display } : null, queued: cs.queue?.length || 0 });
    }
    return send(res, 200, { sessions: list });
  }

  // ===================== offline copies (download, phone-sized copy, copy to a folder/USB) =====================
  if ((m = /^\/download\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, 'Not found');
    autoDelete.touch(v.id, session.user); // a download in progress keeps the file
    const phone = url.searchParams.get('variant') === 'phone';
    // Saved inside the app on a phone, a video can be played later with no sign-in and no PIN, so Adult videos aren't allowed there.
    if (url.searchParams.get('offline') === '1' && effectiveCategory(v, meta[v.id] || {}) === 'adult') return send(res, 403, 'Adult videos can’t be saved for offline viewing.');
    const file = phone ? phoneFile(v.id) : v.path;
    if (!fs.existsSync(file)) return send(res, 404, 'Not found');
    const name = phone ? v.name.replace(/\.[^.]+$/, '') + ' (phone).mp4' : v.name;
    return streamFile(req, res, file, phone ? 'video/mp4' : VIDEO_TYPES[v.ext],
      { 'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
  }
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/offline$/.exec(p))) {
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const out = phoneFile(v.id);
    if (method === 'GET') { const st = fs.existsSync(out) ? fs.statSync(out) : null; return send(res, 200, { ready: !!st, size: st?.size || 0, progress: offlineJobs.get(v.id)?.progress ?? null }); }
    if (method === 'DELETE') { const j = offlineJobs.get(v.id); if (j) j.cancel(); else await fsp.rm(out, { force: true }); return send(res, 200, { ok: true }); }
    if (method === 'POST') {
      const f = getFfmpeg(); if (!f) return send(res, 400, { error: 'ffmpeg is needed to make a phone-sized copy (Settings → Tools).' });
      if (offlineJobs.has(v.id)) return send(res, 409, { error: 'Already making it.' });
      const job = ffmpegLib.convert(f.path, v.path, out, progress => {
        job.progress = progress;
        if (Date.now() - (job.sent || 0) > 700) { job.sent = Date.now(); broadcast('offline', { id: v.id, progress }); }
      }, 'phone');
      job.progress = 0; offlineJobs.set(v.id, job);
      broadcast('offline', { id: v.id, progress: 0 });
      job.promise.then(() => { offlineJobs.delete(v.id); broadcast('offline', { id: v.id, done: true, size: fs.statSync(out).size }); })
        .catch(e => { offlineJobs.delete(v.id); broadcast('offline', { id: v.id, error: e.message }); });
      return send(res, 202, { ok: true });
    }
  }
  if ((m = /^\/api\/videos\/([a-f0-9]{16})\/copy$/.exec(p)) && method === 'POST') {
    if (!canEditShared(session.user)) return send(res, 403, { error: "Your account can't copy files." });
    // Any folder on the PC can be named here, so only an admin or someone at this PC may do it, and never a network
    // share (a \\host\share path makes the PC connect out and offer its Windows sign-in to that host).
    if (!isAdmin(session.user) && !isThisPC(req)) return send(res, 403, { error: 'Only an admin can copy files to a folder on the PC from another device.' });
    const v = seeVideo(m[1]); if (!v) return send(res, 404, { error: 'Video not found.' });
    const { dest, variant } = await readJson(req);
    const raw = String(dest || '').trim().replace(/^"|"$/g, '');
    if (!raw || /^[\\/]{2}/.test(raw) || !path.isAbsolute(raw)) return send(res, 400, { error: 'Pick a full folder path on this PC (like E:\\Videos), not a network share.' });
    const dir = path.resolve(raw);
    if (/^[\\/]{2}/.test(dir)) return send(res, 400, { error: 'Pick a folder on this PC, not a network share.' });
    let st; try { st = await fsp.stat(dir); } catch { return send(res, 400, { error: 'That folder was not found.' }); }
    if (!st.isDirectory()) return send(res, 400, { error: 'That is not a folder.' });
    const src = variant === 'phone' ? phoneFile(v.id) : v.path;
    if (!fs.existsSync(src)) return send(res, 400, { error: 'Make the phone-sized copy first.' });
    const base = variant === 'phone' ? v.name.replace(/\.[^.]+$/, '') + ' (phone).mp4' : v.name;
    let target = path.join(dir, base);
    for (let i = 2; fs.existsSync(target); i++) target = path.join(dir, base.replace(/(\.[^.]+)$/, ` (${i})$1`));
    copyWithProgress(src, target, v.id);
    return send(res, 202, { ok: true, target });
  }

  // ===================== maintenance: backup / restore, stats, updates =====================
  if (p === '/api/backup' && method === 'GET') {
    const body = extrasCtx.backupJson();
    return send(res, 200, body, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="smile-media-streamer-backup-${new Date().toISOString().slice(0, 10)}.json"` });
  }
  if (p === '/api/restore' && method === 'POST') {
    if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Expected JSON' });
    let j; try { j = JSON.parse((await readBody(req, 200 * 1024 * 1024)).toString('utf8')); } catch { return send(res, 400, { error: 'That is not a valid backup file.' }); }
    let foreignKey = null;
    try {
      const dec = vault.decryptBackup(j, req.headers['x-recovery-key']);
      if (dec) { foreignKey = dec.foreign; j = JSON.parse(dec.text); }
    } catch (e) { return send(res, 400, { error: e.message, needsRecoveryKey: !!e.needsRecoveryKey }); }
    const d = j && ['Smile Media Streamer', 'Smile Video Viewer', 'Video Browser'].includes(j.app) && j.data; // older backups use the older names
    if (!d || !d.users || typeof d.users !== 'object' || !Object.keys(d.users).length) return send(res, 400, { error: 'That is not a Smile Media Streamer backup.' });
    // A restore from another device keeps this PC's tool paths and update source: the app runs those programs (see POST /api/tools, /api/update/config).
    if (!isThisPC(req) && d.config && typeof d.config === 'object' && !Array.isArray(d.config)) {
      d.config = { ...d.config };
      for (const k of ['ffmpegPath', 'vlcPath', 'update']) { if (config[k]) d.config[k] = config[k]; else delete d.config[k]; }
    }
    const parts = [['users.json', users, d.users], ['config.json', config, d.config], ['meta.json', meta, d.meta], ['userdata.json', userdata, d.userdata],
      ['shows.json', shows, d.shows], ['tmdb.json', tmdb, d.tmdb], ['fingerprints.json', fps, d.fingerprints], ['security.json', security, d.security]];
    for (const [name, target, src] of parts) {
      if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
      for (const k of Object.keys(target)) delete target[k];
      Object.assign(target, src); save(name, target);
    }
    configReplaced(); fps.byPath ||= {}; fps.byId ||= {}; tmdb.cache ||= {}; security.accounts ||= {}; security.ips ||= {};
    if (foreignKey) { // its passwords are tied to the other installation's key: take that key over, re-encrypt everything
      vault.adopt(foreignKey); unreadable.clear();
      for (const [n, o] of Object.entries(STORES)) save(n, o);
    }
    for (const [t, x] of sessions) if (t !== session.token || users[x.user]?.role !== 'admin') sessions.delete(t);
    syncWatchers(); applyNetwork().catch(() => {}); await scan();
    console.log(`[backup] restored a backup from ${j.created || 'an unknown date'}`);
    return send(res, 200, { ok: true, signedOut: !sessions.has(session.token) });
  }
  if (p === '/api/stats' && method === 'GET') {
    const vids = [...library.values()].filter(v => canSee(session, v) && !meta[v.id]?.hidden), my = ud(session.user).videos;
    let totalSize = 0, totalDuration = 0, unknownDuration = 0, watched = 0, started = 0, savings = 0, convertible = 0;
    const bySection = {}, byExt = {};
    for (const v of vids) {
      const mm = meta[v.id] || {}, d = mm.duration || 0, cat = effectiveCategory(v, mm), pos = my[v.id]?.position || 0;
      totalSize += v.size; if (d) totalDuration += d; else unknownDuration++;
      if (d && pos >= d - Math.min(15, d * 0.1)) watched++; else if (pos > 10) started++;
      const sec = bySection[cat] ||= { count: 0, size: 0, duration: 0 }; sec.count++; sec.size += v.size; sec.duration += d;
      const e = byExt[v.ext.slice(1)] ||= { count: 0, size: 0 }; e.count++; e.size += v.size;
      if (v.ext !== '.mp4' && d) { const est = d * 5e6 / 8; if (v.size > est * 1.1) { savings += v.size - est; convertible++; } } // vs. ~5 Mbit/s H.264
    }
    const biggest = [...vids].sort((a, b) => b.size - a.size).slice(0, 10).map(v => ({ id: v.id, title: meta[v.id]?.title || v.parsed.display, size: v.size, ext: v.ext.slice(1) }));
    let thumbsSize = 0; try { for (const f of fs.readdirSync(THUMBS)) thumbsSize += fs.statSync(path.join(THUMBS, f)).size; } catch {}
    return send(res, 200, { count: vids.length, totalSize, totalDuration, unknownDuration, watched, started, unwatched: vids.length - watched - started,
      bySection, byExt, biggest, savings, convertible, thumbsSize, users: Object.keys(users).length, dirs: config.dirs.length });
  }
  if (p === '/api/update/check' && method === 'GET') {
    const admin = isAdmin(session.user);
    let r; try { r = await checkUpdate(admin && url.searchParams.get('force') === '1'); } catch (e) { r = { current: PKG_VERSION, configured: true, feed: config.update?.feed || '', error: e.message }; }
    // only admins install, so only they get the download locations and the update source
    if (!admin) r = { current: r.current, configured: r.configured, latest: r.latest, notes: r.notes, url: r.url, newer: r.newer, error: r.error };
    return send(res, 200, r);
  }
  if (p === '/api/whatsnew' && method === 'GET') return send(res, 200, await whatsNew());
  if (p === '/api/update/config' && method === 'POST') { // the desktop app downloads and runs what this source offers, so only someone at this PC may change it (as POST /api/tools)
    if (!isThisPC(req)) return send(res, 403, { error: 'Set the update source in the app on this PC.' });
    const feed = String((await readJson(req)).feed || '').trim().replace(/^"|"$/g, '');
    config.update = feed ? { feed } : {}; save('config.json', config);
    try { return send(res, 200, await checkUpdate(true)); } catch (e) { return send(res, 200, { current: PKG_VERSION, configured: !!feed, feed, error: e.message }); }
  }

  send(res, 404, { error: 'Not found' });
}

// ===================== helpers for the routes above =====================
const subCache = new Map(); // extracted embedded subtitles
const normKey = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const safeName = s => String(s).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim().slice(0, 100) || 'Unknown show';
function cleanAllow(a) {
  a = a || {};
  return {
    sections: (Array.isArray(a.sections) ? a.sections : []).filter(x => CATEGORIES.has(x)),
    tags: (Array.isArray(a.tags) ? a.tags : []).map(normTag).filter(Boolean).slice(0, 50),
  };
}
// Sign out everyone who asked to be signed out when Windows locks (desktop app calls this)
function lockAllSessions() {
  let n = 0;
  for (const [t, x] of sessions) if (users[x.user]?.lockOnSystemLock !== false) { sessions.delete(t); n++; }
  return n;
}
// Send a file to the Recycle Bin (Windows) instead of deleting it outright
function recycle(file) {
  if (process.platform !== 'win32') return fsp.unlink(file);
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:VB_RECYCLE, 'OnlyErrorDialogs', 'SendToRecycleBin')"],
      { windowsHide: true, env: { ...process.env, VB_RECYCLE: file } }); // path passed via env: no quoting/injection issues
    ps.on('error', reject);
    ps.on('close', code => (code === 0 && !fs.existsSync(file)) ? resolve() : reject(new Error('Could not move the file to the Recycle Bin.')));
  });
}

// ---- movie & show info ----
// Videos in the anime section are looked up on MyAnimeList, everything else on TMDB.
// MAL lists every season as its own entry, so anime seasons are cached separately.
// ---- age ratings for kids profiles: look up the movie/show info (with its US rating) for videos that don't have it ----
let ratingsJob = { running: false, done: 0, total: 0, found: 0, at: 0, error: '' };
const kidsExist = () => Object.values(users).some(u => u.role === 'kid');
function kickRatings() { if (kidsExist() && !ratingsJob.running) fillRatings().catch(() => {}); }
async function fillRatings() {
  if (ratingsJob.running) return;
  const todo = new Map();
  for (const v of library.values()) {
    const mm = meta[v.id] || {};
    if (mm.ageRating || effectiveCategory(v, mm) === 'adult') continue;
    const q = infoQuery(v);
    if (todo.has(q.key) || (q.source === 'tmdb' && !tmdbAvailable())) continue;
    const c = tmdb.cache[q.key];
    if (c && (c.miss ? Date.now() - c.fetchedAt < 7 * 864e5 : c.certification !== undefined)) continue; // known, or recently not found
    todo.set(q.key, q);
  }
  ratingsJob = { running: true, done: 0, total: todo.size, found: 0, at: Date.now(), error: '' };
  if (!todo.size) { ratingsJob.running = false; return; }
  let lastSave = Date.now();
  try {
    for (const q of todo.values()) {
      const c = tmdb.cache[q.key];
      try {
        const info = c && !c.miss ? await infoDetails(c.source || 'tmdb', infoTypeOf(c), infoIdOf(c), q.adult) : await infoLookup(q);
        tmdb.cache[q.key] = info ? { ...(await storeInfo(info, q.adult)), ...(c?.manual ? { manual: true } : {}) } : { miss: true, fetchedAt: Date.now() };
        if (info && ratingsLib.parse(info.certification, info.source)) ratingsJob.found++;
      } catch (e) { ratingsJob.error = e.message; if (/API key/i.test(e.message)) break; }
      ratingsJob.done++;
      if (Date.now() - lastSave > 5000) { save('tmdb.json', tmdb); lastSave = Date.now(); }
      await new Promise(r => setTimeout(r, q.source === 'mal' ? 700 : 300)); // stay well under the services' rate limits
    }
  } finally {
    ratingsJob.running = false; save('tmdb.json', tmdb);
    broadcast('library', { count: library.size, ratings: true });
  }
}
// Adult section: hentai (anime-style folder, file name or tag) → MyAnimeList with adult entries; everything else →
// ThePornDB. Adult videos are never visible to accounts under 18 (visibility()), so these lookups never run for them.
const ANIME_HINT = /(^|[^a-z])(anime|animes|hentai)([^a-z]|$)/;
const looksHentai = (v, mm) => /^\[[^\]]+\]/.test(v.name) || (mm.tags || []).some(t => t === 'anime' || t === 'hentai')
  || ANIME_HINT.test((path.basename(v.root || '') + '/' + (v.folder || '')).toLowerCase());
function infoQuery(v) {
  const mm = meta[v.id] || {}, cat = effectiveCategory(v, mm);
  if (cat === 'adult') {
    if (config.adultInfo === false) return { source: 'none', adult: true, key: 'none:' + v.id };
    if (!looksHentai(v, mm)) return { source: 'porndb', type: 'movie', adult: true, query: v.parsed.title, file: v.name, key: 'porndb:' + normKey(v.name) };
    const q = infoQueryFor(v, mm, true);
    return { ...q, adult: true, key: 'adult' + q.key };
  }
  return infoQueryFor(v, mm, cat === 'anime');
}
function infoQueryFor(v, mm, anime) {
  if (v.parsed.season != null || v.parsed.episode != null) {
    const show = mm.series || v.parsed.title;
    if (anime) {
      const season = v.parsed.season || 1;
      return { source: 'mal', type: 'tv', query: show, year: null, season, key: 'mal:tv:' + normKey(show) + (season > 1 ? ':s' + season : '') };
    }
    return { source: 'tmdb', type: 'tv', query: show, year: null, key: 'tv:' + normKey(show) };
  }
  if (anime) return { source: 'mal', type: 'movie', query: v.parsed.title, year: v.parsed.year, season: null, key: 'mal:movie:' + normKey(v.parsed.title) + ':' + (v.parsed.year || '') };
  return { source: 'tmdb', type: 'movie', query: v.parsed.title, year: v.parsed.year, key: 'movie:' + normKey(v.parsed.title) + ':' + (v.parsed.year || '') };
}
// adult: posters of Adult videos are saved as "adult…" files, which /poster/ refuses to accounts gated from Adult content.
async function storeInfo(info, adult) {
  const rec = { ...info, fetchedAt: Date.now(), ...(adult ? { adult: true } : {}) };
  if (info.source === 'porndb') {
    if (info.posterUrl) {
      const base = 'adultpdb-' + crypto.createHash('sha1').update(info.pdbId).digest('hex').slice(0, 20);
      try {
        const have = ['jpg', 'png', 'webp'].find(x => fs.existsSync(path.join(POSTERS, `${base}.${x}`)));
        rec.poster = `${base}.${have || await pdbLib.downloadPoster(info.posterUrl, path.join(POSTERS, base))}`;
      } catch {}
    }
    return rec;
  }
  const mal = info.source === 'mal';
  if (mal ? info.posterUrl : info.posterPath) {
    const file = mal ? `${adult ? 'adultmal' : 'mal'}-${info.malId}.jpg` : `${info.type}-${info.tmdbId}.jpg`, dest = path.join(POSTERS, file);
    try {
      if (!fs.existsSync(dest)) await (mal ? malLib.downloadPoster(info.posterUrl, dest) : tmdbLib.downloadPoster(info.posterPath, dest));
      rec.poster = file;
    } catch {}
  }
  return rec;
}
// adult: a video in the Adult section, never asked of the login server's shared info (lib/mediadb.js)
const infoDetails = (source, type, id, adult = false) => source === 'porndb' ? pdbLib.details(config.porndbToken, type, id)
  : source === 'mal' ? malLib.details(config.malClientId, id, { adult: !!adult }) : tmdbLib.details(config.tmdbKey, type, id, { adult: !!adult });
const infoIdOf = c => c.source === 'mal' ? c.malId : c.source === 'porndb' ? c.pdbId : c.tmdbId;
const infoTypeOf = c => c.source === 'porndb' ? c.kind : c.type;
// TMDB without a key of this PC's own: through the login server, when it's on (lib/mediadb.js)
const tmdbAvailable = () => !!config.tmdbKey || mediadb.on();
const infoNeedsKey = q => (q.source === 'tmdb' && !tmdbAvailable()) || (q.source === 'porndb' && !config.porndbToken);
// One place that looks a video up on the right service (the details screen, the age-ratings job and extrasCtx.infoFor).
const infoLookup = q => q.source === 'none' ? null
  : q.source === 'porndb' ? pdbLib.lookup(config.porndbToken, q.query, q.file)
  : q.source === 'mal' ? malLib.lookup(config.malClientId, q.type, q.query, q.year, q.season, !!q.adult)
  : tmdbLib.lookup(config.tmdbKey, q.type, q.query, q.year);
const publicInfo = c => c && !c.miss ? {
  source: c.source || 'tmdb', type: c.type, tmdbId: c.tmdbId, malId: c.malId, pdbId: c.pdbId, kind: c.kind, studio: c.studio || '', adult: !!c.adult, title: c.title, originalTitle: c.originalTitle || '', episodes: c.episodes || null, year: c.year, overview: c.overview, rating: c.rating, genres: c.genres || [],
  cast: c.cast || [], runtime: c.runtime, seasons: c.seasons, poster: c.poster ? `/poster/${c.poster}` : null, manual: !!c.manual,
  ageRating: ratingsLib.parse(c.certification, c.source)?.label || null,
} : null;

// ---- home network / Tailscale listeners ----
let mainPort = 0;
const extraServers = [];
function isLocalNetwork(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  if (ip === '::1' || ip.startsWith('127.')) return true;
  if (/^(10\.|192\.168\.|169\.254\.)/.test(ip)) return true;
  let mm;
  if ((mm = /^172\.(\d+)\./.exec(ip)) && +mm[1] >= 16 && +mm[1] <= 31) return true;
  if ((mm = /^100\.(\d+)\./.exec(ip)) && +mm[1] >= 64 && +mm[1] <= 127) return true; // Tailscale (CGNAT range)
  return /^f[cde][0-9a-f]{2}:/i.test(ip);
}
async function applyNetwork() {
  for (const srv of extraServers.splice(0)) srv.close();
  const n = config.network || {};
  if (!n.lan && !n.tailscaleDirect) return;
  const port = n.port || 8420;
  let host = '0.0.0.0';
  if (!n.lan) { // Tailscale only: listen on the tailnet address alone
    const ts = await tailscaleLib.status();
    if (!ts.running || !ts.ip) throw new Error('Tailscale is not connected on this PC.');
    host = ts.ip;
  }
  const srv = http.createServer((req, res) => {
    if (!isLocalNetwork(clientIp(req))) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Only devices on your home network or tailnet can connect.'); }
    onRequest(req, res);
  });
  await new Promise((resolve, reject) => {
    srv.once('error', e => reject(new Error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another one.` : e.message)));
    srv.listen(port, host, resolve);
  });
  extraServers.push(srv);
  console.log(`[network] also listening on http://${host}:${port}`);
}
async function networkInfo() {
  const n = config.network || {}, port = n.port || 8420, on = extraServers.length > 0;
  const ts = await tailscaleInfo();
  const urls = [];
  if (ts.serve?.on) urls.push({ label: 'Tailscale (HTTPS)', url: ts.serve.url });
  if (on && ts.dnsName) urls.push({ label: 'Tailscale', url: `http://${ts.dnsName}:${port}/` });
  if (on && ts.ip) urls.push({ label: 'Tailscale IP', url: `http://${ts.ip}:${port}/` });
  if (on && n.lan) for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|Loopback|Tailscale|WSL|Hyper-V/i.test(name)) continue;
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && isLocalNetwork(a.address) && !a.address.startsWith('100.') && !a.address.startsWith('169.254.'))
      urls.push({ label: `Home network (${name})`, url: `http://${a.address}:${port}/` });
  }
  return { lan: !!n.lan, tailscaleDirect: !!n.tailscaleDirect, port, listening: on, urls, tailscale: ts, mainPort };
}

async function tailscaleInfo() {
  const ts = await tailscaleLib.status().catch(e => ({ installed: false, error: e.message }));
  return { ...ts, autoConnect: !!config.tailscale?.autoConnect, trayAutostart: tailscaleLib.trayAutostart(), platform: process.platform, mainPort };
}
// Called when a `tailscale up` started from the app finishes (after the sign-in, if one was needed).
function tailscaleConnected(r) {
  if (r.ok && config.network?.tailscaleDirect) applyNetwork().catch(e => console.warn(`[network] ${e.message}`));
  broadcast('tailscale', r);
}
// "Connect when the app starts": the Tailscale service is often left waiting for the tray app to tell it to connect.
async function tailscaleAutoConnect() {
  if (!config.tailscale?.autoConnect) return;
  const ts = await tailscaleLib.status().catch(() => null);
  if (!ts?.installed || ts.running || ts.needsLogin || ts.service === 'stopped' || ts.service === 'missing') return;
  const r = await tailscaleLib.connect({ onDone: tailscaleConnected });
  console.log(`[tailscale] auto-connect: ${r.ok ? 'connected' : r.authUrl ? 'needs sign-in' : r.error || 'waiting'}`);
}

// ---- casting: tiny server the TV pulls the video from (one video per random token, no login) ----
// /cast/<token>/video.<ext>   the file itself (byte ranges)          /cast/<token>/stream.<ts|mp4>  live conversion
// /cast/<token>/subs.vtt|srt  the chosen subtitles (Chromecast wants WebVTT, DLNA TVs SubRip)
const castTokens = new Map(); let castServer = null, castPort = 0;
const castSessions = new Map(); // TV id -> { user, name, type, videoId, title, how, mode, sub, token, duration, started }
function ensureCastServer() {
  if (castServer) return Promise.resolve(castPort);
  return new Promise((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      const mm = /^\/cast\/([a-f0-9]{36})\/(video\.[a-z0-9]+|stream\.(ts|mp4)|subs\.(vtt|srt))$/.exec(new URL(req.url, 'http://x').pathname);
      const t = mm && castTokens.get(mm[1]);
      const v = t && t.expires > Date.now() && getVideo(t.id);
      if (!isLocalNetwork(clientIp(req)) || !v) { res.writeHead(404); return res.end(); }
      const cors = { 'Access-Control-Allow-Origin': '*' }; // Chromecast fetches subtitles cross-origin
      if (mm[4]) { // subtitles
        if (!t.vtt) { res.writeHead(404); return res.end(); }
        const vtt = tvLib.shiftVtt(t.vtt, t.start); // a converted stream that starts part-way starts at 0
        const body = mm[4] === 'vtt' ? vtt : tvLib.vttToSrt(vtt);
        res.writeHead(200, { ...cors, 'Content-Type': mm[4] === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8' });
        return res.end(body);
      }
      const durMs = Math.round((meta[v.id]?.duration || 0) * 1000);
      const dlnaHeaders = { ...cors, 'transferMode.dlna.org': 'Streaming',
        ...(durMs && req.headers['getmediainfo.sec'] ? { 'MediaInfo.sec': `SEC_Duration=${durMs};` } : {}),
        ...(mm[3] ? { 'realTimeInfo.dlna.org': 'DLNA.ORG_TLAG=*' } : {}),
        ...(t.vtt && req.headers['getcaptioninfo.sec'] ? { 'CaptionInfo.sec': `http://${t.host}:${castPort}/cast/${mm[1]}/subs.srt` } : {}) };
      if (mm[3]) { // live conversion
        const f = getFfmpeg(); if (!f) { res.writeHead(503); return res.end(); }
        const enc = t.how === 'full' ? await ffmpegLib.encoder(f.path) : null;
        return tvLib.stream(req, res, { ffmpeg: f.path, encoder: enc, input: v.path, start: t.start, how: t.how, format: mm[3],
          extraHeaders: { ...dlnaHeaders, ...(mm[3] === 'ts' ? { 'Content-Type': 'video/mpeg' } : {}), 'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=0d500000000000000000000000000000' } });
      }
      streamFile(req, res, v.path, VIDEO_TYPES[v.ext], { ...dlnaHeaders,
        'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000' });
    });
    srv.once('error', reject);
    srv.listen(0, '0.0.0.0', () => { castServer = srv; castPort = srv.address().port; resolve(castPort); });
  });
}
// Play queue on the TV: when a video ends there, the next one in the queue (the rest of the season, or Up next)
// starts on the TV by itself. Also keeps the user's watch progress up to date while casting.
async function castAdvance(deviceId, cs) {
  const nextId = cs.queue?.[0];
  const v = nextId && getVideo(nextId);
  if (!v) { castSessions.delete(deviceId); await castLib.stop(deviceId).catch(() => {}); return false; }
  await castStart(cs.user, deviceId, v, { start: 0, mode: cs.mode, sub: cs.sub, queue: cs.queue.slice(1) });
  return true;
}
function castSaveProgress(cs, t, done) {
  const v = getVideo(cs.videoId); if (!v) return;
  const rec = ud(cs.user).videos[v.id] ||= {};
  rec.position = done ? (cs.duration || t) : t; rec.watchedAt = Date.now();
  save('userdata.json', userdata);
}
setInterval(async () => {
  for (const [deviceId, cs] of castSessions) {
    if (cs.checking) continue;
    cs.checking = true;
    try {
      const st = await Promise.race([castLib.status(deviceId), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]);
      if (st.state === 'playing') { cs.sawPlaying = true; cs.lastTime = st.time; }
      if (st.state === 'playing' && Date.now() - (cs.savedAt || 0) > 30000 && st.time > 5) { cs.savedAt = Date.now(); castSaveProgress(cs, st.time, false); }
      const dur = st.duration || cs.duration;
      const finished = st.idleReason === 'FINISHED' || (st.state === 'stopped' && cs.sawPlaying && dur && (cs.lastTime || 0) >= dur - 25);
      if (finished && !cs.advancing) {
        cs.advancing = true;
        castSaveProgress(cs, dur || cs.lastTime || 0, true);
        if (cs.queue?.length) await castAdvance(deviceId, cs).catch(e => { console.warn(`[cast] next video: ${e.message}`); castSessions.delete(deviceId); });
        else castSessions.delete(deviceId);
      }
    } catch {} finally { cs.checking = false; }
  }
}, 5000).unref();

// The cached ffprobe result for a video (codecs, subtitle tracks), probing it now if needed.
async function probeVideo(v) {
  const rec = meta[v.id] ||= {};
  if (rec.probe && rec.probe.mtime === v.mtime) return rec.probe;
  const f = getFfmpeg(), probePath = f && mediaInfo.ffprobePath(f.path);
  if (!probePath) return null;
  const pr = await mediaInfo.probe(probePath, v.path);
  if (pr) { pr.mtime = v.mtime; rec.probe = pr; if (pr.duration && !rec.duration) rec.duration = pr.duration; save('meta.json', meta); }
  return pr;
}
// A subtitle as WebVTT: 'f<n>' file next to the video, 'e<n>' embedded track, 'd<n>' downloaded (same ids as /api/videos/:id/extras).
async function subtitleVtt(v, sub) {
  const m = /^([fed])(\d{1,3})$/.exec(sub || ''); if (!m) return null;
  if (m[1] === 'f') { const s = (await mediaInfo.sidecarSubs(v.path))[+m[2]]; return s ? mediaInfo.readSubAsVtt(s.file) : null; }
  if (m[1] === 'd') { const d = (await watching.listDownloadedSubs(v.id))[+m[2]]; return d ? mediaInfo.readSubAsVtt(d.file) : null; }
  const f = getFfmpeg(); return f ? mediaInfo.extractSub(f.path, v.path, +m[2]) : null;
}
// Start (or restart, e.g. after a jump in a converted stream) casting video v to a TV.
async function castStart(user, deviceId, v, { start = 0, mode = 'auto', sub = '', queue = [] }) {
  const dev = castLib.device(deviceId); if (!dev) throw new Error('That TV is no longer available. Search again.');
  autoDelete.touch(v.id, user);
  const port = await ensureCastServer();
  const host = castLib.deviceVia(deviceId) || castLib.localIPv4s().find(isLocalNetwork);
  if (!host) throw new Error('This PC has no home-network address the TV could reach.');
  const kind = dev.type === 'chromecast' ? 'chromecast' : 'dlna';
  const probe = await probeVideo(v).catch(() => null);
  let how = mode === 'direct' ? 'direct' : mode === 'convert' ? 'full' : tvLib.plan(kind, v.ext, probe);
  if (how !== 'direct' && !getFfmpeg()) {
    if (mode === 'convert') throw new Error('Converting for the TV needs ffmpeg (Settings → Tools).');
    how = 'direct'; // no ffmpeg: try the file as it is
  }
  const vtt = sub ? await subtitleVtt(v, sub).catch(() => null) : null;
  for (const [tk, x] of castTokens) if (x.expires < Date.now()) castTokens.delete(tk);
  const old = castSessions.get(deviceId); if (old) castTokens.delete(old.token);
  const token = crypto.randomBytes(18).toString('hex');
  castTokens.set(token, { id: v.id, expires: Date.now() + 12 * 3600e3, how, start: how === 'direct' ? 0 : start, vtt, host });
  const format = kind === 'chromecast' ? 'mp4' : 'ts';
  const base = `http://${host}:${port}/cast/${token}`;
  const duration = probe?.duration || meta[v.id]?.duration || null;
  const title = meta[v.id]?.title || v.parsed.display;
  try {
    await castLib.play(deviceId, {
      url: how === 'direct' ? `${base}/video${v.ext}` : `${base}/stream.${format}`, title, start,
      contentType: how === 'direct' ? VIDEO_TYPES[v.ext] : kind === 'dlna' ? tvLib.FORMATS[format].dlnaMime : tvLib.FORMATS[format].mime,
      converted: how !== 'direct', offset: how === 'direct' ? 0 : start, duration,
      subtitleVtt: vtt ? `${base}/subs.vtt` : null, subtitleSrt: vtt ? `${base}/subs.srt` : null, subtitleLang: '',
    });
  } catch (e) { castTokens.delete(token); throw e; }
  castSessions.set(deviceId, { user, name: dev.name, type: dev.type, videoId: v.id, title, how, mode, sub, token, duration, queue, started: Date.now() });
  return { ok: true, how, name: dev.name };
}

// ---- offline copies ----
const offlineJobs = new Map();
const phoneFile = id => path.join(OFFLINE, id + '-phone.mp4');
function copyWithProgress(src, target, id) {
  const total = fs.statSync(src).size; let done = 0, sent = 0;
  const tmp = target + '.part';
  const rs = fs.createReadStream(src), ws = fs.createWriteStream(tmp);
  rs.on('data', c => { done += c.length; if (Date.now() - sent > 700) { sent = Date.now(); broadcast('copy', { id, progress: done / total, target }); } });
  const fail = e => { rs.destroy(); ws.destroy(); fs.rm(tmp, { force: true }, () => {}); broadcast('copy', { id, error: e.message, target }); };
  rs.on('error', fail); ws.on('error', fail);
  ws.on('finish', () => { try { fs.renameSync(tmp, target); broadcast('copy', { id, done: true, target }); } catch (e) { fail(e); } });
  rs.pipe(ws);
}

// ---- updates: a feed is a folder or web address holding latest.json { version, setup, portable, notes } ----
const isNewer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
// With no feed set in Settings → Updates, the default source is the project's GitHub releases. Every version before
// 1.0 is a pre-release, which GitHub's releases/latest skips, so this reads the list and takes the newest non-draft
// release (by publish date) that has its installer uploaded: the same rule as the website (docs/assets/site.js).
// VB_UPDATE_RELEASES_URL points it elsewhere (the tests use a local mock; nothing in a loop calls GitHub).
// UPDATE_REPO is the one place that names the GitHub repository releases come from ("owner/name"): if the source
// repository goes private and releases move to a separate public one, change it here only.
const UPDATE_REPO = 'SmileDaemon/smile-media-streamer';
const RELEASES_URL = process.env.VB_UPDATE_RELEASES_URL || `https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=10`;
const UPDATE_EVERY = 3 * 3600e3, UPDATE_RETRY = 20 * 60e3; // ask GitHub at most every 3 hours; after a failure (offline), wait 20 minutes
const GH_DOWNLOAD = new RegExp(`^https://github\\.com/${UPDATE_REPO.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/releases/download/`, 'i');
// A download address must still be in this repository's releases once it is parsed: "/../" or "%2e%2e" would
// otherwise climb out of it (new URL() resolves those, so the address must come back from it unchanged).
const ghDownload = u => { try { const x = new URL(String(u)); return x.href === u && !x.username && !x.password && GH_DOWNLOAD.test(x.href); } catch { return false; } };
const relVersion = r => String(r?.tag_name || '').replace(/^v/i, '');
const relNotes = r => String(r?.body || '').replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').trim().slice(0, 6000);
let ghCache = null; // { at, ok, list | error }
async function githubReleases(force) {
  const wait = ghCache && (ghCache.ok ? UPDATE_EVERY : UPDATE_RETRY);
  if (!force && ghCache && Date.now() - ghCache.at < wait) { if (ghCache.ok) return ghCache.list; throw new Error(ghCache.error); }
  try {
    const r = await fetch(RELEASES_URL, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'SmileMediaStreamer' }, signal: AbortSignal.timeout(10000) });
    // 404: the repository is private, renamed or gone. That's quiet, like "no releases": no error for anyone to see.
    const list = r.status === 404 ? [] : r.ok ? await r.json() : null;
    if (!list) throw new Error(`GitHub answered ${r.status}.`);
    if (!Array.isArray(list)) throw new Error('GitHub sent no release list.');
    ghCache = { at: Date.now(), ok: true, list };
    rememberWhatsNew(list);
    return list;
  } catch (e) {
    const error = /fetch failed|timeout|abort|ENOTFOUND|ECONN/i.test(e.message) ? 'No connection to GitHub right now.' : e.message;
    ghCache = { at: Date.now(), ok: false, error };
    throw new Error(error);
  }
}
const assetOf = (rel, kind) => (rel.assets || []).find(x => new RegExp('-' + kind + '\\.exe$', 'i').test(x?.name || '') && ghDownload(x.browser_download_url)) || null;
const asset = (rel, kind) => assetOf(rel, kind)?.browser_download_url || null;
// GitHub's own SHA-256 of the file ("sha256:<hex>"): electron/main.js checks the download against it before saving or running it
const assetSha = (rel, kind) => ((String(assetOf(rel, kind)?.digest || '').match(/^sha256:([0-9a-f]{64})$/i) || [])[1] || '').toLowerCase() || null;
function pickRelease(list) {
  return (Array.isArray(list) ? list : [])
    .filter(r => r && !r.draft && r.tag_name && r.published_at && asset(r, 'setup'))
    .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)))[0] || null;
}
// "What's new" for the version this PC runs: kept in the data folder, so it shows after an update even offline.
function rememberWhatsNew(list) {
  const rel = (list || []).find(r => r && !r.draft && relVersion(r) === PKG_VERSION);
  if (!rel) return;
  const url = /^https:\/\/github\.com\//.test(rel.html_url || '') ? rel.html_url : '';
  const next = { version: PKG_VERSION, notes: relNotes(rel), url };
  const cur = whatsNewSaved();
  if (cur.version !== next.version || cur.notes !== next.notes || cur.url !== next.url) { whatsNewData = next; save('whatsnew.json', next); }
}
let whatsNewData = null; // save() is debounced, so the copy in memory is the current one
const whatsNewSaved = () => (whatsNewData ||= load('whatsnew.json', {}));
async function whatsNew() {
  if (whatsNewSaved().version !== PKG_VERSION && !config.update?.feed) { try { await githubReleases(); } catch {} }
  const w = whatsNewSaved();
  return w.version === PKG_VERSION && w.notes ? { version: PKG_VERSION, notes: w.notes, url: w.url || '' } : { version: PKG_VERSION, notes: '' };
}
async function checkUpdate(force) {
  const feed = config.update?.feed;
  if (!feed) {
    const rel = pickRelease(await githubReleases(force));
    if (!rel) return { current: PKG_VERSION, configured: true, source: 'github', feed: '', latest: PKG_VERSION, notes: '', newer: false, setup: null, portable: null };
    const latest = relVersion(rel);
    return { current: PKG_VERSION, configured: true, source: 'github', feed: '', latest, notes: relNotes(rel), url: /^https:\/\/github\.com\//.test(rel.html_url || '') ? rel.html_url : '',
      newer: isNewer(latest, PKG_VERSION), setup: asset(rel, 'setup'), portable: asset(rel, 'portable'),
      setupSha256: assetSha(rel, 'setup'), portableSha256: assetSha(rel, 'portable') }; // admins only: see /api/update/check
  }
  let latest, base;
  if (/^https?:\/\//i.test(feed)) {
    base = /\.json$/i.test(feed) ? feed : feed.replace(/\/?$/, '/latest.json');
    const r = await fetch(base, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`The update feed answered ${r.status}.`);
    latest = await r.json();
  } else {
    base = /\.json$/i.test(feed) ? feed : path.join(feed, 'latest.json');
    latest = JSON.parse(await fsp.readFile(base, 'utf8'));
  }
  if (!latest || !latest.version) throw new Error('latest.json has no version.');
  const loc = f => !f ? null : /^https?:/i.test(base) ? new URL(f, base).href : path.resolve(path.dirname(base), f);
  return { current: PKG_VERSION, configured: true, feed, latest: latest.version, notes: latest.notes || '', newer: isNewer(latest.version, PKG_VERSION), setup: loc(latest.setup), portable: loc(latest.portable) };
}

// ---- watching extras and maintenance (lib/watching.js, lib/maintenance.js): they get what they need from here ----
// A request made by the server to itself as `user` (the overnight queue starts conversions with its queuer's rights).
function selfRequest(user, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    if (!users[user] || !mainPort) return reject(new Error(users[user] ? 'Server not ready.' : 'That account no longer exists.'));
    const token = createSession(user);
    const data = body ? JSON.stringify(body) : '';
    const rq = http.request({ host: '127.0.0.1', port: mainPort, method, path: urlPath,
      headers: { Cookie: `vb_session_${mainPort}=${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, rs => {
      let out = ''; rs.on('data', d => { out += d; });
      rs.on('end', () => { sessions.delete(token); let j = null; try { j = JSON.parse(out); } catch {} resolve({ status: rs.statusCode, body: j }); });
    });
    rq.on('error', e => { sessions.delete(token); reject(e); });
    rq.end(data);
  });
}
const extrasCtx = {
  send, readJson, getVideo, canSee, clients: connectedClients,
  sendTo: (pred, type, data) => { sendTo(pred, type, data); if (type === 'newepisode') pushNewEpisode(pred, data).catch(e => console.warn('[webpush]', e.message)); }, meta, save, ud, userdata, config, getFfmpeg, DATA, mediaInfo,
  canEditShared, isAdmin, broadcast, broadcastSeen, onBroadcast, selfRequest, allVideos: () => [...library.values()], dirs: () => config.dirs || [],
  canSeeId: (session, id) => { const v = getVideo(id); return !!(v && canSee(session, v)); },
  titleOf: v => meta[v.id]?.title || v.parsed?.display || v.name,
  users, tmdbLib, normTag,
  // used by lib/encoder-extras.js and lib/maintenance.js (renaming, repairs, chapters, HLS) and library-extras (MAL genres)
  malLib, streamFile, rescan: () => scan(), videoIdOf: p => videoId(p), migrateId: (a, b) => migrateId(a, b),
  forgetPath: p => { delete fps.byPath[p]; save('fingerprints.json', fps); }, encoder: p => ffmpegLib.encoder(p),
  // lib/importer.js: swap one library folder for another (or add one), and who is asking from where
  setLibraryDir: (oldDir, newDir) => {
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    config.dirs = (config.dirs || []).filter(d => !(oldDir && same(d, oldDir)));
    if (newDir && !config.dirs.some(d => same(d, newDir))) config.dirs.push(newDir);
    save('config.json', config); syncWatchers(); scan();
  },
  isThisPC: req => isThisPC(req), roleOf: u => roleOf(u),
  adultAccess: session => visibility(session, { id: '\u0000adult', autoCategory: 'adult', parsed: {}, name: '', root: '', folder: '' }), // may they see Adult things right now: 'ok' | 'locked' | 'no'
  categoryOf: v => effectiveCategory(v, meta[v.id] || {}),
  userCanSee: (user, v) => canSee({ user, token: '', s: { adultUnlocked: false } }, v),
  // movie & show info for a video: the cached entry, or looked up (and cached) like the details screen does
  infoCached: v => { const c = tmdb.cache[infoQuery(v).key]; return c && !c.miss ? c : null; },
  infoFor: async v => {
    const q = infoQuery(v), c = tmdb.cache[q.key];
    if (c && (!c.miss || Date.now() - c.fetchedAt < 7 * 864e5)) return c.miss ? null : c;
    if (q.source === 'none' || infoNeedsKey(q)) return null;
    const info = await infoLookup(q);
    tmdb.cache[q.key] = info ? await storeInfo(info, q.adult) : { miss: true, fetchedAt: Date.now() };
    save('tmdb.json', tmdb);
    return info ? tmdb.cache[q.key] : null;
  },
  backupJson: () => vault.encryptBackup(JSON.stringify({ app: 'Smile Media Streamer', version: PKG_VERSION, created: new Date().toISOString(),
    data: { users, config, meta, userdata, shows, tmdb, fingerprints: fps, security } })),
};
// Announcements to everyone sharing the library (lib/announce.js). Created first so every module below (including the
// copies of extrasCtx that some take) can post with extrasCtx.announce(kind, data) and relay with onAnnounce/ingestRemote.
const announcements = require('./lib/announce').createAnnouncements({ ...extrasCtx, roleOf });
Object.assign(extrasCtx, { announce: announcements.announce, onAnnounce: announcements.onAnnounce, ingestRemote: announcements.ingestRemote, announceText: announcements.textOf });
const watching = require('./lib/watching').createWatching(extrasCtx);
const maintenance = require('./lib/maintenance').createMaintenance(extrasCtx);
const libraryExtras = require('./lib/library-extras').createLibraryExtras(extrasCtx);
const calendar = require('./lib/calendar').createCalendar(extrasCtx);
const trakt = require('./lib/trakt').createTrakt(extrasCtx);
// Books, comics and manga (lib/books.js). Adult ones follow the Adult rules (age gate, PIN, hide Adult) through visibility().
const books = require('./lib/books').createBooks({ ...extrasCtx, streamFile, roleOf,
  bookVisible: (session, category) => visibility(session, { id: '\u0000book', autoCategory: category, parsed: {}, name: '', root: '', folder: '' }) });
extrasCtx.books = books; // lib/importer.js asks which books are Adult
// 🎵 Music (lib/music.js): folders an admin picks. Restricted accounts follow their limits through visibility() (the
// general section); kids see it unless an admin hid an album or artist; guests only through a music-playlist pass.
const music = require('./lib/music').createMusic({ ...extrasCtx, streamFile, roleOf, load,
  musicVisible: session => visibility(session, { id: '\u0000music', autoCategory: 'none', parsed: {}, name: '', root: '', folder: '' }) });
const peers = require('./lib/peers').createPeers({ ...extrasCtx, streamFile, THUMBS, VIDEO_TYPES, networkInfo, isLocalNetwork, clientIp, roleOf, videoId, books,
  // Videos shared by another PC follow this PC's own rules (age gate, Adult lock / PIN, hide Adult), through visibility().
  peerVisibility: (session, category) => visibility(session, { id: '\u0000peer', autoCategory: category, parsed: {}, name: '', root: '', folder: '' }),
  adultBlocked: u => ageGate.adultBlocked(users[u]),
  // delete after watching: a linked PC streaming counts as someone watching; linked PCs see what's leaving and when
  onPeerStream: (id, who) => autoDelete.touch(id, who), leavingOf: id => autoDelete.leavingOf(id) });
extrasCtx.networkUrls = async () => (await networkInfo()).urls; // addresses other devices can open (watch-together invites)
const discovery = require('./lib/discovery').createDiscovery(extrasCtx);
// intro detection by itself, subtitle search, captures, phone streaming (HLS), renaming, chapters (lib/encoder-extras.js)
const encoderExtras = require('./lib/encoder-extras').createEncoderExtras(extrasCtx);
// import videos, the watched inbox and the hidden, self-organizing library folder (lib/importer.js)
const importer = require('./lib/importer').createImporter(extrasCtx);
// Repositories people publish online (Mihon/Tachiyomi, Aniyomi, F-Droid, GitHub releases; lib/repos.js), and the reader
// that reads what Mihon extensions offer through a local Suwayomi-Server an admin sets up (lib/suwayomi.js)
const repos = require('./lib/repos').createRepos(extrasCtx);
const reader = require('./lib/suwayomi').createReader({ ...extrasCtx, repos });
// Screen time for kids, shared playlists, guest passes (lib/family.js)
// Sign-in with an email or username and a password, or Google, through the login server (lib/cloudlogin.js)
const cloudLogin = require('./lib/cloudlogin').createCloudLogin({ users, config, save, send, readJson, isThisPC, deviceIp, viaTailscale, clientIp,
  hashPassword, verifyPassword, kdfSlot, finishSignin, needsTotp, newTotpTicket, logSignin, recordFailure, lockInfo, isAdmin,
  validateUsername, validatePassword, sessions, getSession });
// Movie & show info by online ID (and title searches for a PC without keys) through the login server, so each title
// is looked up once for everyone. Only IDs, or a parsed title, year and kind go up; never file names or paths, never
// for the Adult section. Admins turn it off in Settings → Signing in (config.sharedMediaInfo = false).
mediadb.use({ call: (p, b) => cloudLogin.call(p, b), on: () => cloudLogin.on() && config.sharedMediaInfo !== false });
const family = require('./lib/family').createFamily({ ...extrasCtx, load, verifyPassword, recordFailure, lockInfo, clientIp, ratingOf, ratingsLib,
  streamFile, VIDEO_TYPES, THUMBS, music }); // music: guest passes for a music playlist
// Delete after watching (lib/autodelete.js): hides at once, deletes (Recycle Bin) once nobody else needs the file.
const autoDelete = require('./lib/autodelete').createAutoDelete({ ...extrasCtx, roleOf, recycle, jobs, transcodes,
  playlistUsersWith: id => family.playlistUsersWith(id) });
autoDeleteHidden = (user, id) => autoDelete.hiddenFor(user, id);
extrasCtx.autoDelete = autoDelete; // modules that move/rewrite library files mark them busy (importer, renames, chapters, repairs)
// DLNA media server for TVs (lib/dlna-server.js): off until an admin turns it on in Settings → Other devices
const dlnaServer = require('./lib/dlna-server').createDlnaServer({
  allVideos: () => [...library.values()], meta, titleOf: extrasCtx.titleOf, category: v => effectiveCategory(v, meta[v.id] || {}),
  VIDEO_TYPES, THUMBS, ICON: path.join(PUBLIC, 'icon-192.png'), isLocalNetwork, getFfmpeg,
  streamFile: (req, res, file, ...a) => { autoDelete.touchPath(file, 'dlna'); return streamFile(req, res, file, ...a); }, // a TV watching keeps the file
  encoder: p => ffmpegLib.encoder(p), sidecarSubs: mediaInfo.sidecarSubs, readSubAsVtt: mediaInfo.readSubAsVtt,
  onLibraryChange: fn => onBroadcast('library', fn), version: PKG_VERSION,
});
function dlnaConfig() {
  const d = config.dlna ||= {};
  if (!d.uuid) { d.uuid = crypto.randomUUID(); save('config.json', config); }
  return d;
}

function onRequest(req, res) {
  handle(req, res).catch(err => {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
  });
}
const server = http.createServer(onRequest);
// Starts listening; resolves with the actual port. With fallback, a busy port falls back to a random free one.
function start(port = PORT, host = HOST, fallback = false) {
  return new Promise((resolve, reject) => {
    const onError = err => {
      if (fallback && err.code === 'EADDRINUSE' && port !== 0) { port = 0; server.listen(0, host); }
      else reject(err);
    };
    server.on('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const actual = server.address().port;
      mainPort = actual;
      console.log(`Smile Media Streamer running at http://${host === '0.0.0.0' ? 'localhost' : host}:${actual}`);
      if (!Object.keys(users).length) console.log('First run: open the page to create your account.');
      scan(); syncWatchers();
      tailscaleAutoConnect().catch(e => console.warn(`[tailscale] ${e.message}`)).finally(() => applyNetwork().catch(e => console.warn(`[network] ${e.message}`)));
      if (config.dlna?.on) dlnaServer.start(dlnaConfig()).catch(e => console.warn(`[dlna] ${e.message}`));
      resolve(actual);
    });
  });
}
// Write any pending (debounced) saves immediately — called when the desktop app quits.
function flush() {
  for (const token of [...transcodes.keys()]) stopTranscode(token);
  castLib.stopAll();
  dlnaServer.stop().catch(() => {});
  reader.stop().catch(() => {}); // the reader's Suwayomi process
  for (const [name, t] of pending) { clearTimeout(t); pending.delete(name); writeNow(name); }
}

// For the desktop app's embedded VLC player: file path by id, and the VLC install.
const videoPath = id => getVideo(id)?.path || null;
module.exports = { start, flush, registerExternal, videoPath, getVlc, lockAllSessions, checkUpdate, version: PKG_VERSION };
if (require.main === module) start();
