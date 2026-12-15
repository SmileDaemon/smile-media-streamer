'use strict';
// Family features (server side):
//  - Screen time for kids profiles: a daily allowance and a bedtime, counted while they watch or listen to music and
//    enforced on the media routes (/stream, /transcode, /download, casting, offline copies, 🎵 /api/music/<id>/stream|
//    convert|file). One counter for both. A parent can allow more time with an admin's password or quick-switch PIN.
//  - Shared playlists: lists of videos an account owns and can share with other accounts (view-only or editable).
//  - Guest passes: an expiring link / QR code that lets someone watch without an account, never Adult, optionally
//    limited to one video, one playlist or one 🎵 music playlist (lib/music.js). Guests get their own cookie and their own few routes (/api/guest/*,
//    /guest/*), so they never reach anything a real account can.
// server.js passes in what it owns as ctx; handle() / handlePublic() return true when they answered.
const crypto = require('crypto');

function createFamily(ctx) {
  const { send, readJson, load, save, users, ud, userdata, getVideo, canSee, meta, isAdmin, sendTo, verifyPassword,
    recordFailure, lockInfo, clientIp, ratingOf, ratingsLib, categoryOf, streamFile, VIDEO_TYPES, THUMBS, titleOf } = ctx;
  const path = require('path');

  // ======================= screen time =======================
  const pad = n => String(n).padStart(2, '0');
  const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const toMin = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const lastSeen = new Map(); // user -> ms of the last sign of watching (shared by all their devices, so two at once count once)

  function usage(user) {
    const d = ud(user), s = d.screen ||= { day: today(), seconds: 0 };
    if (s.day !== today()) { s.day = today(); s.seconds = 0; }
    return s;
  }
  function status(user) {
    const u = users[user], st = u?.role === 'kid' ? u.screenTime || {} : {};
    const s = usage(user), now = Date.now(), d = new Date();
    const daily = +st.daily || 0, used = Math.round(s.seconds || 0);
    const bed = toMin(st.bedtime), wake = toMin(st.wake);
    let inBedtime = false, bedtimeInSec = null;
    if (bed != null && wake != null && bed !== wake) {
      const nowMin = d.getHours() * 60 + d.getMinutes();
      inBedtime = bed < wake ? nowMin >= bed && nowMin < wake : nowMin >= bed || nowMin < wake;
      if (!inBedtime) bedtimeInSec = (((bed - nowMin + 1440) % 1440) * 60) - d.getSeconds();
    }
    const allowedUntil = s.allowedUntil > now ? s.allowedUntil : 0;
    const leftSec = daily ? Math.max(0, daily * 60 - used) : null;
    const reason = allowedUntil ? null : inBedtime ? 'bedtime' : leftSec === 0 ? 'time' : null;
    return { limited: !!(daily || (bed != null && wake != null)), daily, usedSec: used, leftSec, bedtime: st.bedtime || '', wake: st.wake || '',
      inBedtime, bedtimeInSec, allowedUntil, blocked: !!reason, reason };
  }
  function count(user) {
    const now = Date.now(), last = lastSeen.get(user);
    lastSeen.set(user, now);
    if (!last || now - last > 90000) return; // first sign after a break: start counting from here
    const s = usage(user);
    s.seconds = (s.seconds || 0) + Math.min(now - last, 40000) / 1000;
    save('userdata.json', userdata);
  }
  const isKid = user => users[user]?.role === 'kid';
  // /api/hls is the phones' adaptive stream (lib/encoder-extras.js): the same playing as /stream, so the same limits
  // captures (lib/encoder-extras.js) too: a 60-second clip is a piece of the video, and its file is a download
  // 🎵 music (lib/music.js) too: a song's stream, its converted copy and its download (which music.js refuses kids anyway)
  const MEDIA = /^\/(stream|transcode|download)\/|^\/api\/(cast|offline|hls)(\/|$)|^\/api\/videos\/[a-f0-9]{16}\/capture$|^\/api\/captures\/|^\/api\/music\/[a-f0-9]{16}\/(stream|convert|file)$/;
  // Called for every signed-in request before the media routes: a kid out of time or past bedtime gets a 403.
  function gate(req, res, p, session) {
    // importing / uploading videos (lib/importer.js) is never for kids
    if (isKid(session.user) && /^\/api\/import(\/|$)/.test(p)) { send(res, 403, { error: 'Kids profiles can’t import videos.' }); return true; }
    // delete after watching (lib/autodelete.js) is never for kids: it can remove files everyone shares
    if (isKid(session.user) && /^\/api\/autodelete\//.test(p)) { send(res, 403, { error: 'Not available for kids profiles.' }); return true; }
    if (!isKid(session.user) || !MEDIA.test(p)) return false;
    if (/^\/download\/|^\/api\/offline(\/|$)|^\/api\/captures\//.test(p)) { // a downloaded or saved copy would play with no screen time or bedtime
      send(res, 403, { error: 'Kids profiles can’t download or save videos on a device. Watch them here instead.' }); return true;
    }
    const st = status(session.user);
    if (st.blocked) { send(res, 403, { error: st.reason === 'bedtime' ? 'It’s bedtime. Videos and music can be played again in the morning.' : 'Screen time is used up for today.', screenTime: st }); return true; }
    if (/^\/(stream|transcode)\/|^\/api\/hls\/.*\.ts$|^\/api\/music\/[a-f0-9]{16}\/(stream|convert)$/.test(p)) count(session.user);
    return false;
  }
  // A parent's okay: any admin's password, or an admin's quick-switch PIN.
  async function parentOk(secret) {
    secret = String(secret || '');
    if (!secret) return false;
    for (const [, u] of Object.entries(users)) {
      if (u.role !== 'admin') continue;
      if (u.switchPin && /^\d{4,8}$/.test(secret) && await verifyPassword(u.switchPin, secret)) return true;
      if (await verifyPassword(u, secret)) return true;
    }
    return false;
  }

  // ======================= shared playlists =======================
  const store = load('playlists.json', { lists: {} });
  const access = (pl, user) => pl.owner === user ? 'owner' : pl.share?.[user] || null;
  function view(pl, session) {
    const seen = pl.items.filter(id => { const v = getVideo(id); return v && canSee(session, v); });
    return { id: pl.id, name: pl.name, owner: pl.owner, access: access(pl, session.user), items: seen, hidden: pl.items.length - seen.length,
      share: pl.owner === session.user ? pl.share || {} : undefined, created: pl.created, updated: pl.updated };
  }
  const membersOf = pl => new Set([pl.owner, ...Object.keys(pl.share || {})]);
  const tell = pl => { const who = membersOf(pl); sendTo(c => who.has(c.user), 'playlists', { id: pl.id }); };
  const cleanIds = (ids, session) => [...new Set((Array.isArray(ids) ? ids : []).filter(id => /^[a-f0-9]{16}$/.test(id)))]
    .filter(id => { const v = getVideo(id); return v && canSee(session, v); });
  function playlistsFor(user) { return Object.values(store.lists).filter(pl => users[pl.owner] && access(pl, user)); }

  // ======================= guest passes =======================
  const guests = load('guests.json', { passes: {} });
  const guestSessions = new Map(); // token -> { passId, expires }
  const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
  const guestCookie = req => `vb_guest_${req.socket.localPort}`;
  function passView(pp) {
    const scope = pp.scope || { type: 'all' };
    let what = 'Everything except Adult' + (scope.maxRating ? ` (up to ${scope.maxRating})` : '');
    if (scope.type === 'video') { const v = getVideo(scope.id); what = v ? titleOf(v) : 'A video that is gone'; }
    if (scope.type === 'playlist') what = 'Playlist: ' + (store.lists[scope.id]?.name || 'deleted');
    if (scope.type === 'music') what = 'Music: ' + (ctx.music?.playlistName(scope.id) || 'deleted'); // a 🎵 music playlist (lib/music.js)
    return { id: pp.id, label: pp.label, created: pp.created, expires: pp.expires, createdBy: pp.createdBy, scope, what, uses: pp.uses || 0,
      lastUsed: pp.lastUsed || null, active: !pp.revoked && pp.expires > Date.now(), revoked: !!pp.revoked };
  }
  function guestSees(pp, v) {
    if (!v || !v.playable || v.external || meta[v.id]?.hidden || categoryOf(v) === 'adult') return false;
    const sc = pp.scope || { type: 'all' };
    if (sc.type === 'video') return v.id === sc.id;
    if (sc.type === 'playlist') return !!store.lists[sc.id]?.items.includes(v.id);
    if (sc.type === 'music') return false; // songs only
    return sc.maxRating ? ratingsLib.allowed(ratingOf(v), sc.maxRating, false) : true;
  }
  function guestSession(req) {
    const m = new RegExp(`(?:^|;\\s*)${guestCookie(req)}=([A-Za-z0-9_-]{32,64})`).exec(req.headers.cookie || '');
    const g = m && guestSessions.get(m[1]);
    const pp = g && guests.passes[g.passId];
    if (!g || g.expires < Date.now() || !pp || pp.revoked || pp.expires < Date.now()) { if (m) guestSessions.delete(m[1]); return null; }
    return { token: m[1], pass: pp };
  }
  const guestVideo = v => ({ id: v.id, title: titleOf(v), duration: meta[v.id]?.duration || null, hasThumb: !!meta[v.id]?.thumb, ext: v.ext.slice(1) });

  // ---------- routes that work without an account (guest pages) ----------
  async function handlePublic(req, res, { p, method }) {
    if (p === '/api/guest/redeem' && method === 'POST') {
      const ip = clientIp(req), ipKey = 'guest:' + ip;
      const lock = lockInfo('ips', ip) || lockInfo('accounts', ipKey);
      if (lock) { send(res, 429, { error: 'Too many wrong links from this device. Try again later.', lockedUntil: lock }); return true; }
      const { token } = await readJson(req), h = hashToken(token || '');
      const pp = Object.values(guests.passes).find(x => x.tokenHash.length === h.length && crypto.timingSafeEqual(Buffer.from(x.tokenHash), Buffer.from(h)));
      if (!pp || pp.revoked || pp.expires < Date.now()) {
        if (!pp) recordFailure(ipKey, ip);
        send(res, pp ? 410 : 404, { error: pp ? 'This guest pass has expired.' : 'This guest link isn’t valid.' }); return true;
      }
      pp.uses = (pp.uses || 0) + 1; pp.lastUsed = Date.now(); save('guests.json', guests);
      const t = crypto.randomBytes(32).toString('base64url');
      guestSessions.set(t, { passId: pp.id, expires: Math.min(pp.expires, Date.now() + 12 * 3600e3) });
      send(res, 200, { ok: true }, { 'Set-Cookie': `${guestCookie(req)}=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.round((pp.expires - Date.now()) / 1000)}` });
      return true;
    }
    if (!/^\/api\/guest\/(me|leave)$|^\/guest\/(stream|thumb|song|songcover)\//.test(p)) return false;
    const g = guestSession(req);
    if (p === '/api/guest/leave' && method === 'POST') {
      if (g) guestSessions.delete(g.token);
      send(res, 200, { ok: true }, { 'Set-Cookie': `${guestCookie(req)}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` }); return true;
    }
    if (!g) { send(res, 401, { error: 'Open your guest link again.' }); return true; }
    if (p === '/api/guest/me' && method === 'GET') {
      const sc = g.pass.scope || { type: 'all' };
      const ids = sc.type === 'playlist' ? store.lists[sc.id]?.items || [] : sc.type === 'video' ? [sc.id] : ctx.allVideos().map(v => v.id);
      const vids = ids.map(getVideo).filter(v => guestSees(g.pass, v)).map(guestVideo);
      if (sc.type === 'all') vids.sort((a, b) => a.title.localeCompare(b.title));
      const songs = sc.type === 'music' && ctx.music ? ctx.music.guestList(sc) : []; // 🎵 a music playlist (lib/music.js)
      send(res, 200, { label: g.pass.label, expires: g.pass.expires, what: passView(g.pass).what, videos: vids, songs }); return true;
    }
    const sm = /^\/guest\/(song|songcover)\/([a-f0-9]{16})$/.exec(p);
    if (sm) { if (method !== 'GET' || !ctx.music || !(await ctx.music.guestServe(req, res, sm[1], sm[2], g.pass.scope))) send(res, 404, 'Not found'); return true; }
    const m = /^\/guest\/(stream|thumb)\/([a-f0-9]{16})$/.exec(p), v = m && getVideo(m[2]);
    if (!m || method !== 'GET' || !guestSees(g.pass, v)) { send(res, 404, 'Not found'); return true; }
    if (m[1] === 'thumb') streamFile(req, res, path.join(THUMBS, v.id + '.jpg'), 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' });
    else streamFile(req, res, v.path, VIDEO_TYPES[v.ext], { 'Cache-Control': 'private, max-age=3600' });
    return true;
  }

  // ---------- signed-in routes ----------
  async function handle(req, res, { url, p, method, session }) {
    if (gate(req, res, p, session)) return true;
    const me = session.user, admin = isAdmin(me);
    let m;

    // ---- screen time ----
    if (p === '/api/screentime' && method === 'GET') {
      const who = admin && url.searchParams.get('user') || me;
      if (!users[who]) { send(res, 404, { error: 'No such user.' }); return true; }
      send(res, 200, status(who)); return true;
    }
    if (p === '/api/screentime/tick' && method === 'POST') { if (isKid(me) && !status(me).blocked) count(me); send(res, 200, status(me)); return true; }
    if (p === '/api/screentime/settings' && method === 'PUT') {
      if (!admin) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      const b = await readJson(req), u = users[b.user];
      if (!u || u.role !== 'kid') { send(res, 400, { error: 'Screen time is for kids profiles.' }); return true; }
      const daily = Math.max(0, Math.min(720, Math.round(+b.daily || 0)));
      const t = x => (toMin(x) != null && toMin(x) < 1440 ? x.padStart(5, '0') : '');
      const st = { ...(daily ? { daily } : {}), ...(t(b.bedtime) && t(b.wake) ? { bedtime: t(b.bedtime), wake: t(b.wake) } : {}) };
      if (Object.keys(st).length) u.screenTime = st; else delete u.screenTime;
      save('users.json', users);
      sendTo(c => c.user === b.user, 'screentime', status(b.user));
      send(res, 200, status(b.user)); return true;
    }
    if (p === '/api/screentime/override' && method === 'POST') {
      const b = await readJson(req), who = admin && b.user ? b.user : me;
      if (!isKid(who)) { send(res, 400, { error: 'Screen time is for kids profiles.' }); return true; }
      const minutes = Math.max(5, Math.min(240, Math.round(+b.minutes || 30)));
      if (!admin) {
        const key = 'override:' + who, ip = clientIp(req), lock = lockInfo('accounts', key);
        if (lock) { send(res, 423, { error: 'Too many wrong tries. Try again later.', lockedUntil: lock }); return true; }
        if (!(await parentOk(b.secret))) { const f = recordFailure(key, ip); send(res, 403, { error: 'That isn’t a parent’s password or PIN.', remaining: f.remaining }); return true; }
      }
      const s = usage(who); s.allowedUntil = Math.max(s.allowedUntil || 0, Date.now()) + minutes * 60000; save('userdata.json', userdata);
      sendTo(c => c.user === who, 'screentime', status(who));
      send(res, 200, status(who)); return true;
    }

    // ---- shared playlists ----
    if (p === '/api/playlists' && method === 'GET') { send(res, 200, { playlists: playlistsFor(me).map(pl => view(pl, session)), users: Object.keys(users).filter(n => n !== me) }); return true; }
    if (p === '/api/playlists' && method === 'POST') {
      const b = await readJson(req), name = String(b.name || '').trim().slice(0, 80);
      if (!name) { send(res, 400, { error: 'Give the playlist a name.' }); return true; }
      if (playlistsFor(me).filter(pl => pl.owner === me).length >= 200) { send(res, 400, { error: 'That’s a lot of playlists. Delete some first.' }); return true; }
      const id = crypto.randomBytes(6).toString('hex');
      const pl = store.lists[id] = { id, name, owner: me, items: cleanIds(b.items, session).slice(0, 1000), share: {}, created: Date.now(), updated: Date.now() };
      save('playlists.json', store); tell(pl);
      send(res, 200, view(pl, session)); return true;
    }
    if ((m = /^\/api\/playlists\/([a-f0-9]{12})$/.exec(p))) {
      const pl = store.lists[m[1]], acc = pl && users[pl.owner] && access(pl, me);
      if (!acc) { send(res, 404, { error: 'Playlist not found.' }); return true; }
      if (method === 'DELETE') {
        if (acc === 'owner') delete store.lists[pl.id]; else delete pl.share[me]; // someone else's list: leave it
        save('playlists.json', store); tell(pl); if (acc !== 'owner') sendTo(c => c.user === me, 'playlists', {});
        send(res, 200, { ok: true }); return true;
      }
      if (method !== 'PATCH') return false;
      const b = await readJson(req);
      if ((b.name !== undefined || b.items !== undefined || b.add !== undefined || b.remove !== undefined) && acc === 'view') { send(res, 403, { error: 'You can only watch this playlist.' }); return true; }
      if (b.share !== undefined && acc !== 'owner') { send(res, 403, { error: 'Only the owner can share it.' }); return true; }
      const before = membersOf(pl);
      if (b.name !== undefined) { const n = String(b.name).trim().slice(0, 80); if (n) pl.name = n; }
      if (b.items !== undefined) { // a new order from someone who may not see every item: keep the ones they can't see
        const mine = cleanIds(b.items, session), hiddenFromMe = pl.items.filter(id => { const v = getVideo(id); return !(v && canSee(session, v)); });
        pl.items = [...mine, ...hiddenFromMe].slice(0, 1000);
      }
      if (b.add !== undefined) pl.items = [...new Set([...pl.items, ...cleanIds(b.add, session)])].slice(0, 1000);
      if (b.remove !== undefined) { const r = new Set(Array.isArray(b.remove) ? b.remove : []); pl.items = pl.items.filter(id => !r.has(id)); }
      if (b.share !== undefined) {
        const sh = {};
        for (const [u, a] of Object.entries(b.share || {})) if (users[u] && u !== pl.owner && (a === 'view' || a === 'edit')) sh[u] = a;
        pl.share = sh;
      }
      pl.updated = Date.now(); save('playlists.json', store);
      const who = new Set([...before, ...membersOf(pl)]); sendTo(c => who.has(c.user), 'playlists', { id: pl.id });
      send(res, 200, view(pl, session)); return true;
    }

    // ---- guest passes (admin) ----
    if (/^\/api\/guest\/passes(\/|$)/.test(p) && !admin) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
    if (p === '/api/guest/passes' && method === 'GET') {
      const list = Object.values(guests.passes).sort((a, b) => b.created - a.created).map(passView);
      send(res, 200, { passes: list }); return true;
    }
    if (p === '/api/guest/passes' && method === 'POST') {
      const b = await readJson(req);
      const hours = Math.max(1, Math.min(24 * 30, Math.round(+b.hours || 24)));
      const sc = b.scope || {}, type = ['video', 'playlist', 'music'].includes(sc.type) ? sc.type : 'all';
      if (type === 'video' && !(getVideo(sc.id) && categoryOf(getVideo(sc.id)) !== 'adult')) { send(res, 400, { error: 'That video can’t be shared with a guest.' }); return true; }
      if (type === 'playlist' && !store.lists[sc.id]) { send(res, 400, { error: 'Playlist not found.' }); return true; }
      if (type === 'music' && !(typeof sc.id === 'string' && ctx.music?.playlistName(sc.id))) { send(res, 400, { error: 'Music playlist not found.' }); return true; }
      const scope = { type, ...(type !== 'all' ? { id: sc.id } : {}), ...(type === 'all' && ratingsLib.LEVELS.includes(sc.maxRating) ? { maxRating: sc.maxRating } : {}) };
      const token = crypto.randomBytes(24).toString('base64url'), id = crypto.randomBytes(6).toString('hex');
      // drop passes that ended more than a week ago
      for (const [k, x] of Object.entries(guests.passes)) if (x.expires < Date.now() - 7 * 864e5) delete guests.passes[k];
      guests.passes[id] = { id, tokenHash: hashToken(token), label: String(b.label || '').trim().slice(0, 60) || 'Guest', created: Date.now(),
        expires: Date.now() + hours * 3600e3, createdBy: me, scope, uses: 0 };
      save('guests.json', guests);
      send(res, 200, { pass: passView(guests.passes[id]), token }); return true;
    }
    if ((m = /^\/api\/guest\/passes\/([a-f0-9]{12})$/.exec(p)) && method === 'DELETE') {
      const pp = guests.passes[m[1]]; if (!pp) { send(res, 404, { error: 'No such pass.' }); return true; }
      pp.revoked = true; save('guests.json', guests);
      for (const [t, g] of guestSessions) if (g.passId === pp.id) guestSessions.delete(t);
      send(res, 200, { ok: true }); return true;
    }
    return false;
  }

  function onUserDeleted(name) {
    let changed = false;
    for (const pl of Object.values(store.lists)) {
      if (pl.owner === name) { delete store.lists[pl.id]; changed = true; }
      else if (pl.share?.[name]) { delete pl.share[name]; changed = true; }
    }
    if (changed) save('playlists.json', store);
  }

  // Accounts that have this video in a playlist (owners and the people it's shared with). Used by lib/autodelete.js.
  function playlistUsersWith(id) {
    const who = new Set();
    for (const pl of Object.values(store.lists)) if (pl.items?.includes(id)) { who.add(pl.owner); for (const u of Object.keys(pl.share || {})) who.add(u); }
    return who;
  }

  return { handle, handlePublic, status, onUserDeleted, playlistUsersWith };
}

module.exports = { createFamily };
