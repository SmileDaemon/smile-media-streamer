'use strict';
// 34. Several PCs: show the library of another PC running Smile Media Streamer (over Tailscale or the home network).
//
// Linking (two ways; both end with the same long random key):
//  - Code: on the PC that shares (A), an admin makes a one-time code (10 minutes), choosing up front what it grants
//    (copies on, Adult and hidden off by default). On the PC that shows it (B), anyone who can see other PCs enters
//    A's address and the code. No approval step: making the code was the approval. The grants are stored with the
//    code and copied to the PC's record when it's used, so a code can't be reused or upgraded afterwards.
//  - Share request: a user on B enters A's address and asks. A's admin sees "says they're <account> on <PC>"
//    (self-claimed) and approves (choosing what to share) or declines. B checks back and links itself once
//    approved. Requests expire after 7 days; they're limited per address and wrong answers count toward lockout.
//  A keeps only the key's hash (config.peerClients) and can revoke it ("Stop sharing"); B keeps the key in
//  config.peers and never shows it to the browser.
//
// What A shares (config.peerShare = defaults; each linked PC can override them):
//  - copies: B may save copies of the files (default ON). Off → /peer/file answers 403 and B hides the button.
//  - adult / hidden: Adult and hidden videos (both default OFF). Only an admin allowed Adult content can switch
//    Adult sharing on.
//  Never shared: videos opened from outside the library, and home videos (no TMDB / MyAnimeList / Adult-source match).
//  Clusters of PCs, one library, multi-source copies and links between clusters: lib/cluster.js.
//
// On B: linked PCs are for admin and standard accounts (not restricted or kids profiles). Shared Adult videos go
// through B's own visibility() (age gate, Adult lock / PIN, "hide Adult"), for the list, streams, thumbnails and
// copies alike. Hidden videos are listed apart ("Hidden" in the PC's view). Copies go into a library folder an
// admin picks, as "<name>.svvpart" while downloading (resumable; removed on cancel or a permanent error), never
// overwrite a file, check free space first, and keep their Adult / hidden status in this PC's library.
//
// A answers /peer/* only from home-network / Tailscale addresses (its "Other devices" listener).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { createPeerBooks } = require('./peerbooks');
const { createPeerLookups } = require('./peerlookups');
const { createCluster } = require('./cluster');

const CODE_MS = 10 * 60e3, REQUEST_MS = 7 * 864e5, MAX_PENDING_PER_IP = 3, MAX_PENDING = 30;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

function createPeers(ctx) {
  const { send, readJson, config, save, meta, allVideos, getVideo, categoryOf, titleOf, isAdmin, streamFile, THUMBS, VIDEO_TYPES,
    networkInfo, isLocalNetwork, clientIp, roleOf, peerVisibility, adultBlocked, videoId, sendTo } = ctx;
  // Also run by server.js (configReplaced) when the settings were swapped for others: a restored backup, or the vault
  // unlocked. Those may be from before linked PCs existed, or damaged. This PC keeps its identity if they bring none.
  const self = { id: crypto.randomBytes(8).toString('hex'), name: os.hostname() };
  const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  function setDefaults() {
    if (!isObj(config.peer) || !config.peer.id) config.peer = { ...self };
    Object.assign(self, config.peer);
    for (const k of ['peers', 'peerRequests']) if (!Array.isArray(config[k])) config[k] = [];
    for (const k of ['peerClients', 'peerIncoming', 'peerShare', 'peerBookKids']) if (!isObj(config[k])) config[k] = {};
  }
  setDefaults();
  const invites = new Map(); // code -> { expires, grants: { copies, adult, hidden } } (one-time; grants copied to the PC's record when used)
  const failures = new Map(); // ip -> { n, until }
  const listCache = new Map(); // peerId -> { at, data }
  const log = (...a) => console.log('[peers]', ...a);
  const saveConfig = () => save('config.json', config);

  // Wrong codes / secrets / too many requests from one address: 5 strikes → 10 minutes locked out.
  // Overall too: more than 30 wrong codes or secrets from all addresses in 10 minutes locks code entry for 10 minutes.
  let globalFails = [], globalUntil = 0;
  const lockedOut = ip => { const f = failures.get(ip); return globalUntil > Date.now() || !!(f && f.until > Date.now()); };
  function strike(ip) {
    const now = Date.now(); globalFails = globalFails.filter(t => now - t < 10 * 60e3); globalFails.push(now);
    if (globalFails.length > 30) { globalUntil = now + 10 * 60e3; globalFails = []; log('too many wrong codes from several addresses: code entry paused for 10 minutes'); }
    const f = failures.get(ip), n = (f && f.until && f.until <= Date.now() ? 0 : f?.n || 0) + 1;
    failures.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60e3 : 0 });
  }

  // ---------------- A: the PC that shares ----------------
  const defaults = () => ({ copies: config.peerShare.copies !== false, adult: config.peerShare.adult === true, hidden: config.peerShare.hidden === true, lookups: config.peerShare.lookups !== false });
  // What one linked PC gets: its own choices, or the defaults.
  function rules(c) {
    const d = defaults();
    return { copies: c.copies ?? d.copies, adult: c.adult ?? d.adult, hidden: c.hidden ?? d.hidden, lookups: c.lookups ?? d.lookups };
  }
  // Home videos never leave this PC: a video is shared only once it has info from an online source (a TMDB, MyAnimeList
  // or Adult-source id in the info cache). No match, no lookup yet or a failed one all count as a home video (fail
  // closed). Checked here on the sharing PC for every list, stream, thumbnail and copy; a later "Wrong match?" fix
  // makes it shareable. Guest passes, Watch together and DLNA don't come through here.
  // matchOf: "tmdb:27205" style (also how lib/cluster.js tells the same title on several PCs apart), or null.
  function matchOf(v) {
    let c; try { c = ctx.infoCached?.(v); } catch { return null; }
    if (!c || c.miss) return null;
    const src = c.source === 'mal' ? 'mal' : c.source === 'porndb' ? 'porndb' : 'tmdb';
    const id = src === 'mal' ? c.malId : src === 'porndb' ? c.pdbId : c.tmdbId;
    if (id == null || String(id).trim() === '' || String(id) === '0') return null;
    return src === 'tmdb' ? `tmdb:${c.type === 'tv' ? 'tv' : 'movie'}:${id}` : `${src}:${id}`;
  }
  const onlineMatch = v => !!matchOf(v);
  const publicVideo = v => ({
    id: v.id, title: titleOf(v), name: v.name, ext: v.ext, size: v.size, playable: v.playable, category: categoryOf(v),
    hidden: !!meta[v.id]?.hidden, leaving: ctx.leavingOf?.(v.id) || null, duration: meta[v.id]?.duration || null, series: meta[v.id]?.series || null, mtime: v.mtime,
    parsed: { title: v.parsed?.title, season: v.parsed?.season ?? null, episode: v.parsed?.episode ?? null, year: v.parsed?.year ?? null },
    match: matchOf(v), hasThumb: fs.existsSync(path.join(THUMBS, v.id + '.jpg')) });
  function sharedWith(c, v) {
    if (!v || v.external) return false;
    if (!onlineMatch(v)) return false;
    const r = rules(c);
    if (categoryOf(v) === 'adult' && !r.adult) return false;
    if (meta[v.id]?.hidden && !r.hidden) return false;
    return true;
  }
  function clientFor(req) {
    const key = String(req.headers['x-svv-peer-key'] || '');
    if (key.length < 32) return null;
    const h = Buffer.from(sha(key), 'hex');
    let id, c; // constant-time compare of the key's hash with every stored one
    for (const [k, x] of Object.entries(config.peerClients)) if (typeof x.hash === 'string' && x.hash.length === 64 && crypto.timingSafeEqual(h, Buffer.from(x.hash, 'hex'))) { id = k; c = x; }
    if (!c) return null;
    if (Date.now() - (c.lastSeen || 0) > 3600e3) { c.lastSeen = Date.now(); saveConfig(); }
    return { ...c, id };
  }
  // Announcements made here (lib/announce.js), kept briefly for linked PCs that ask (GET /peer/announcements).
  // Never relayed: new accounts (names), relayed ones (loops), and anything about Adult or hidden videos, even to a
  // PC granted those: a relayed notice reaches every account there and can't be filtered by age.
  const recentAnn = [];
  ctx.onAnnounce?.(it => { if (it.kind === 'remote' || it.kind === 'user-joined') return; recentAnn.unshift(it); if (recentAnn.length > 100) recentAnn.length = 100; });
  const plainVideo = (c, v) => sharedWith(c, v) && categoryOf(v) !== 'adult' && !meta[v.id]?.hidden;
  function relayText(c, it) {
    if (it.kind === 'message') return ctx.announceText?.(it) || null;
    if (it.kind === 'media-removed') { const v = getVideo(it.data?.id); return v && plainVideo(c, v) ? ctx.announceText?.(it) || null : null; }
    if (it.kind === 'media-added') {
      const vids = (it.data?.ids || []).map(getVideo).filter(v => v && plainVideo(c, v));
      if (!vids.length) return null;
      return `${vids.length} new video${vids.length > 1 ? 's' : ''}: ${vids.slice(0, 8).map(titleOf).join(', ')}${vids.length > 8 ? ', …' : ''}`;
    }
    return null;
  }
  function newClient(id, name, opts = {}) {
    const key = crypto.randomBytes(32).toString('hex');
    config.peerClients[id] = { name: clip(name, 60) || 'Another PC', hash: sha(key), created: Date.now(), lastSeen: Date.now(),
      ...['copies', 'adult', 'hidden', 'lookups'].reduce((o, k) => (typeof opts[k] === 'boolean' ? { ...o, [k]: opts[k] } : o), {}) };
    return key;
  }
  const cleanId = s => String(s || '').replace(/[^a-f0-9]/g, '').slice(0, 32);
  function pruneIncoming() {
    let changed = false;
    for (const [rid, r] of Object.entries(config.peerIncoming)) if (r.expires < Date.now()) { delete config.peerIncoming[rid]; changed = true; }
    if (changed) saveConfig();
  }

  async function handlePublic(req, res, { p, method }) {
    if (!p.startsWith('/peer/')) return false;
    const ip = clientIp(req);
    if (!isLocalNetwork(ip)) { send(res, 403, { error: 'Only PCs on your home network or tailnet can connect.' }); return true; }
    const locked = () => { send(res, 429, { error: 'Too many attempts. Try again in a few minutes.' }); return true; };
    if (await cluster.handleOpen(req, res, { p, method, ip })) return true; // hello, join a cluster, link clusters (lib/cluster.js)
    if (await cluster.handleXlink(req, res, { p, method })) return true; // another cluster's gateway key

    if (p === '/peer/pair' && method === 'POST') {
      if (lockedOut(ip)) return locked();
      const b = await readJson(req), code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      let inv = null; const want = Buffer.from(sha(code), 'hex'); // constant-time compare
      for (const [k, x] of invites) if (crypto.timingSafeEqual(want, Buffer.from(sha(k), 'hex')) && x.expires >= Date.now()) { inv = x; invites.delete(k); } // one-time
      if (!inv) { strike(ip); send(res, 403, { error: 'That pairing code is wrong or has expired.' }); return true; }
      const id = cleanId(b.id) || crypto.randomBytes(8).toString('hex');
      const key = newClient(id, b.name, inv.grants); // making the code was the approval; its grants become this PC's own settings
      saveConfig(); log(`paired with ${config.peerClients[id].name} (${ip})`);
      send(res, 200, { id: config.peer.id, name: config.peer.name, key }); return true;
    }
    // A share request from someone on another PC (not signed in here). Nothing is shared until an admin approves.
    if (p === '/peer/request' && method === 'POST') {
      if (lockedOut(ip)) return locked();
      pruneIncoming();
      const b = await readJson(req), fromId = cleanId(b.id);
      if (!fromId) { send(res, 400, { error: 'Bad request.' }); return true; }
      if (fromId === config.peer.id) { send(res, 400, { error: 'That’s this PC.' }); return true; }
      const pending = Object.values(config.peerIncoming).filter(r => r.status === 'pending');
      if (pending.filter(r => r.ip === ip).length >= MAX_PENDING_PER_IP || pending.length >= MAX_PENDING) { strike(ip); send(res, 429, { error: 'This PC already has too many requests waiting. Try again later.' }); return true; }
      for (const [rid, r] of Object.entries(config.peerIncoming)) if (r.fromId === fromId && r.status === 'pending') delete config.peerIncoming[rid]; // a new ask replaces the old one
      const rid = crypto.randomBytes(8).toString('hex'), secret = crypto.randomBytes(24).toString('hex');
      config.peerIncoming[rid] = { secretHash: sha(secret), fromId, fromName: clip(b.name, 60) || 'Another PC', user: clip(b.user, 40) || 'someone',
        message: clip(b.message, 200), ip, created: Date.now(), expires: Date.now() + REQUEST_MS, status: 'pending', ...(b.cluster === true ? { cluster: true } : {}) };
      saveConfig(); log(`share request from "${config.peerIncoming[rid].user}" on ${config.peerIncoming[rid].fromName} (${ip})`);
      sendTo?.(c => isAdmin(c.user), 'peerrequest', { rid, fromName: config.peerIncoming[rid].fromName, user: config.peerIncoming[rid].user });
      send(res, 200, { rid, secret, name: config.peer.name, expires: config.peerIncoming[rid].expires }); return true;
    }
    // The asking PC checks back: still waiting, declined, or approved (then it gets its key, once).
    if (p === '/peer/request/status' && method === 'POST') {
      if (lockedOut(ip)) return locked();
      const b = await readJson(req), r = config.peerIncoming[cleanId(b.rid)];
      if (!r || r.secretHash !== sha(String(b.secret || ''))) { strike(ip); send(res, 404, { status: 'unknown' }); return true; }
      if (r.status === 'approved' && r.key) {
        const key = r.key, clusterInfo = r.clusterInfo; delete config.peerIncoming[cleanId(b.rid)]; saveConfig();
        send(res, 200, { status: 'approved', id: config.peer.id, name: config.peer.name, key, ...(clusterInfo ? { cluster: clusterInfo } : {}) }); return true;
      }
      if (r.status !== 'pending') { delete config.peerIncoming[cleanId(b.rid)]; saveConfig(); }
      send(res, 200, { status: r.expires < Date.now() ? 'expired' : r.status }); return true;
    }

    const c = clientFor(req);
    if (!c) { send(res, 401, { error: 'This PC isn’t paired, or its access was removed.' }); return true; }
    let m;
    if (p === '/peer/announcements' && method === 'GET') {
      const since = +new URL(req.url, 'http://x').searchParams.get('since') || 0;
      const items = recentAnn.filter(it => it.at > since).slice(0, 20).map(it => ({ at: it.at, kind: it.kind, text: relayText(c, it) })).filter(x => x.text);
      send(res, 200, { items }); return true;
    }
    // relay=1: a cluster member asks on behalf of a linked cluster (lib/cluster.js). This PC may keep out of those
    // (config.peerShare.xlink = false), and its Adult and hidden videos never go that way: this PC's admin let the
    // member see them, not the clusters the member links with.
    const relay = /[?&]relay=1(&|$)/.test(req.url || ''), relayOff = relay && config.peerShare.xlink === false;
    const relayOk = v => !relay || (!!v && categoryOf(v) !== 'adult' && !meta[v.id]?.hidden);
    if (p === '/peer/library' && method === 'GET') {
      const r = rules(c);
      const videos = relayOff ? [] : allVideos().filter(v => sharedWith(c, v) && relayOk(v)).map(publicVideo);
      send(res, 200, { id: config.peer.id, name: config.peer.name, copies: r.copies, videos }); return true;
    }
    if (relay && /^\/peer\/(stream|file|thumb|hash)\//.test(p)) { // streams, files, thumbnails and hashes (lib/cluster.js) alike
      const rm = /^\/peer\/(?:stream|file|thumb|hash)\/([a-f0-9]{16})$/.exec(p);
      if (relayOff || !rm || !relayOk(getVideo(rm[1]))) { send(res, 404, 'Not found'); return true; }
    }
    if ((m = /^\/peer\/(stream|file|thumb)\/([a-f0-9]{16})$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
      const v = getVideo(m[2]);
      if (!sharedWith(c, v)) { send(res, 404, 'Not found'); return true; }
      if (m[1] === 'thumb') { streamFile(req, res, path.join(THUMBS, v.id + '.jpg'), 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' }); return true; }
      if (m[1] === 'file' && !rules(c).copies) { send(res, 403, { error: 'Copies are turned off for this PC.' }); return true; }
      ctx.onPeerStream?.(v.id, `peer:${c.name}`); // delete after watching waits while a linked PC watches or copies it
      streamFile(req, res, v.path, VIDEO_TYPES[v.ext] || 'application/octet-stream', { 'Cache-Control': 'private, max-age=3600' }); return true;
    }
    if (await cluster.handlePeer(req, res, { p, method, c })) return true; // cluster members, hashes for copies (lib/cluster.js)
    if (await peerBooks.handlePeer(req, res, { p, method, c })) return true; // books (lib/peerbooks.js)
    if (await peerLookups.handlePeer(req, res, { p, method, c })) return true; // info lookups with this PC's keys (lib/peerlookups.js)
    send(res, 404, { error: 'Not found' }); return true;
  }

  // ---------------- B: the PC that shows other libraries ----------------
  const mayBrowse = user => !['restricted', 'kid'].includes(roleOf(user));
  const peerById = id => config.peers.find(x => x.id === id);
  const cleanUrl = u => { const x = new URL(/^https?:\/\//i.test(u) ? u : `http://${u}`); return `${x.protocol}//${x.host}`; };
  async function peerFetch(peer, pathname, opts = {}) {
    return fetch(peer.url + pathname, { redirect: 'error', ...opts, headers: { ...(opts.headers || {}), 'x-svv-peer-key': peer.key }, signal: opts.signal || AbortSignal.timeout(15000) });
  }
  const peerBooks = createPeerBooks(ctx, { rules, peerFetch, peerById, mayBrowse });
  const peerLookups = createPeerLookups(ctx, { rules, peerFetch });
  // Clusters (lib/cluster.js): built on these links. Hoisted helpers below (askToShare, copy helpers) are functions/consts used lazily.
  const cluster = createCluster(ctx, { rules, newClient: (...a) => newClient(...a), peerFetch, peerById, library: (...a) => library(...a), visOf: (...a) => visOf(...a), mayBrowse,
    lockedOut, strike, sharedWith, matchOf, publicVideo, listCache, streamFile, getVideo, THUMBS, VIDEO_TYPES, adultBlocked,
    askToShare: (...a) => askToShare(...a), copyDir: () => copyDir(), safeName: n => safeName(n), uniquePath: (d, n) => uniquePath(d, n), freeBytes: d => freeBytes(d), copyable: v => copyable(v) });
  const unreachable = (name, e) => e.name === 'TimeoutError' || /fetch failed|ECONNREFUSED/.test(e.message) ? `${name} can’t be reached right now. Is it on, with “Other devices” turned on?` : e.message;
  async function library(peer, fresh, relay) {
    const ck = relay ? 'relay:' + peer.id : peer.id, c = listCache.get(ck);
    if (c && !fresh && Date.now() - c.at < 60e3) return c.data;
    const r = await peerFetch(peer, relay ? '/peer/library?relay=1' : '/peer/library');
    if (r.status === 401) throw new Error(`${peer.name} no longer shares its library with this PC. Pair them again.`);
    if (!r.ok) throw new Error(`${peer.name} answered with an error (${r.status}).`);
    const data = await r.json();
    if (data.name && data.name !== peer.name) { peer.name = data.name; saveConfig(); }
    listCache.set(ck, { at: Date.now(), data });
    return data;
  }

  // ---- announcements from linked PCs (lib/announce.js) ----
  // B fetches each linked PC's recent announcements every few minutes and shows them as "remote" ones. A only hands
  // out what that PC may see (see relayable below); B relays only plain text, no links.
  async function pollAnnouncements() {
    for (const peer of config.peers) {
      peer.annSince ||= Date.now(); // a newly linked PC starts from now (no flood of old news)
      try {
        const r = await peerFetch(peer, `/peer/announcements?since=${peer.annSince}`);
        if (!r.ok) continue;
        const j = await r.json();
        for (const it of (j.items || []).slice(0, 20)) {
          if (!it || typeof it.text !== 'string' || it.kind === 'remote') continue;
          ctx.ingestRemote?.(peer.name, { kind: it.kind, text: it.text.slice(0, 400) });
          peer.annSince = Math.max(peer.annSince, +it.at || 0);
        }
        saveConfig();
      } catch { /* that PC is off: next time */ }
    }
  }
  setInterval(() => { if (config.peers.length) pollAnnouncements().catch(() => {}); }, +process.env.SVV_TEST_PEER_ANN_MS || 5 * 60e3).unref?.();
  // Can this signed-in person see this shared video, by this PC's own rules? 'ok' | 'locked' | 'no'
  const visOf = (session, v) => v.category === 'adult' ? peerVisibility(session, 'adult') : 'ok';
  async function remoteVideo(session, peer, id) {
    let data; try { data = await library(peer); } catch { return null; }
    const v = data.videos.find(x => x.id === id);
    return v && visOf(session, v) === 'ok' ? v : null;
  }
  // Streams a file (or thumbnail) from the other PC through this one, passing Range requests along.
  // The content type is this PC's own choice, never the other PC's: it could call a web page a video.
  async function proxy(req, res, peer, pathname, type) {
    const ac = new AbortController();
    req.on('close', () => ac.abort());
    let r;
    try { r = await peerFetch(peer, pathname, { headers: req.headers.range ? { range: req.headers.range } : {}, signal: ac.signal }); }
    catch { if (!res.headersSent) send(res, 502, `${peer.name} can’t be reached right now.`); return; }
    const fine = r.ok || r.status === 416;
    if (!fine) { r.body?.cancel().catch(() => {}); send(res, r.status === 404 ? 404 : 502, 'Not found'); return; }
    const h = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=3600' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(k); if (v) h[k] = v; }
    res.writeHead(r.status, h);
    if (!r.body || req.method === 'HEAD') return res.end();
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  }

  // ---- share requests this PC sent ----
  let lastPoll = 0;
  async function pollRequests() {
    lastPoll = Date.now();
    let changed = false;
    for (const q of config.peerRequests) {
      if (q.status !== 'pending') continue;
      if (q.expires < Date.now()) { q.status = 'expired'; changed = true; continue; }
      try {
        const r = await fetch(q.url + '/peer/request/status', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000), body: JSON.stringify({ rid: q.rid, secret: q.secret }) });
        const j = await r.json().catch(() => ({}));
        if (j.status === 'approved' && j.key && /^[a-f0-9]{1,32}$/.test(String(j.id)) && q.cluster && j.cluster) { // approved to join a cluster
          try { await cluster.completeJoin({ id: j.id, name: j.name || q.name, url: q.url, key: j.key }, j.cluster); q.status = 'approved'; q.name = j.name || q.name; changed = true; }
          catch (e) { log(`joining the cluster failed: ${e.message}`); }
        } else if (j.status === 'approved' && j.key && /^[a-f0-9]{1,32}$/.test(String(j.id))) { // the id goes into routes and file names
          config.peers = [...config.peers.filter(x => x.id !== j.id), { id: j.id, name: j.name || q.name, url: q.url, key: j.key, added: Date.now() }];
          q.status = 'approved'; q.name = j.name || q.name; changed = true; log(`share request approved by ${q.name}`);
        } else if (['declined', 'expired', 'unknown'].includes(j.status)) { q.status = j.status === 'unknown' ? 'expired' : j.status; changed = true; }
      } catch { /* the other PC is off: try again later */ }
    }
    // Forget finished requests after a week.
    const before = config.peerRequests.length;
    config.peerRequests = config.peerRequests.filter(q => q.status === 'pending' || Date.now() - q.created < REQUEST_MS);
    if (changed || before !== config.peerRequests.length) saveConfig();
  }
  setInterval(() => { if (config.peerRequests.some(q => q.status === 'pending')) pollRequests().catch(() => {}); }, 60e3).unref?.();

  // Ask another PC to share (or, with cluster, to let this PC join its cluster): its admin approves.
  async function askToShare(user, url, message, joinCluster) {
    let base; try { base = cleanUrl(String(url || '').trim()); } catch { return { status: 400, body: { error: 'Enter the other PC’s address, e.g. http://my-pc.tail1234.ts.net:8420' } }; }
    if (config.peerRequests.filter(q => q.status === 'pending').length >= 10) return { status: 429, body: { error: 'Too many requests are waiting already.' } };
    let r;
    try { r = await fetch(base + '/peer/request', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ id: config.peer.id, name: config.peer.name, user, message: clip(message, 200), ...(joinCluster ? { cluster: true } : {}) }) }); }
    catch { return { status: 502, body: { error: 'That address can’t be reached. Check it, and that “Other devices” is turned on there.' } }; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.rid) return { status: 400, body: { error: j.error || `The other PC answered with an error (${r.status}).` } };
    config.peerRequests = [...config.peerRequests.filter(q => !(q.url === base && q.status === 'pending')),
      { rid: j.rid, secret: j.secret, url: base, name: j.name || base, user, created: Date.now(), expires: j.expires || Date.now() + REQUEST_MS, status: 'pending', ...(joinCluster ? { cluster: true } : {}) }];
    saveConfig();
    return { status: 200, body: { ok: true, name: j.name } };
  }

  // ---- copies of shared videos into a library folder ----
  const jobs = new Map(); // jobId -> job
  let copying = false;
  const copyDir = () => { const d = config.peerCopyDir; return d && (config.dirs || []).includes(d) && fs.existsSync(d) ? d : null; };
  const safeName = n => String(n).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 180) || 'video';
  // What another PC sends is only trusted this far: a video id (16 hex), and a name ending in a video type, so a copy
  // can never land as a program or shortcut (.exe, .lnk, .url, .bat…) in a library folder.
  const COPY_EXT = /\.(mp4|m4v|webm|mkv|mov|ogv|avi|wmv|flv|mpg|mpeg|ts|m2ts|3gp)$/i;
  const copyable = v => !!v && /^[a-f0-9]{16}$/.test(String(v.id)) && typeof v.name === 'string' && COPY_EXT.test(safeName(v.name).replace(/[. ]+$/, '')) && Number.isSafeInteger(v.size) && v.size > 0;
  function uniquePath(dir, name) {
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    for (let i = 1; ; i++) { const f = path.join(dir, i === 1 ? name : `${base} (${i})${ext}`); if (!fs.existsSync(f)) return f; }
  }
  const publicJob = j => ({ id: j.id, peerId: j.peerId, vid: j.vid, title: j.title, size: j.size, done: j.done, status: j.status, error: j.error || '', output: j.output ? path.basename(j.output) : '', user: j.user });
  async function freeBytes(dir) { try { const s = await fs.promises.statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; } }
  async function copyOne(j) {
    const peer = peerById(j.peerId), dir = copyDir();
    if (!peer) throw Object.assign(new Error('That PC isn’t linked any more.'), { permanent: true });
    if (!dir) throw Object.assign(new Error('Choose a library folder for copies first (Settings → Other PCs).'), { permanent: true });
    if (!/^[a-f0-9]{1,32}$/.test(String(j.peerId)) || !copyable({ id: j.vid, name: j.name, size: j.size })) throw Object.assign(new Error('That video can’t be copied.'), { permanent: true });
    j.partial ||= path.join(dir, `${safeName(j.name)}.${j.peerId}-${j.vid}.svvpart`);
    let start = 0; try { start = fs.statSync(j.partial).size; } catch {}
    if (start > j.size) { fs.rmSync(j.partial, { force: true }); start = 0; }
    if (await freeBytes(dir) < (j.size - start) + 200e6) throw Object.assign(new Error('Not enough free space on that drive.'), { permanent: true });
    j.ac = new AbortController();
    const r = await peerFetch(peer, `/peer/file/${j.vid}`, { headers: start ? { range: `bytes=${start}-` } : {}, signal: j.ac.signal });
    if (r.status === 403) throw Object.assign(new Error(`${peer.name} doesn’t allow copies.`), { permanent: true });
    if (r.status === 404 || r.status === 401) throw Object.assign(new Error(`${peer.name} no longer shares this video.`), { permanent: true });
    if (r.status !== 200 && r.status !== 206) throw new Error(`${peer.name} answered with an error (${r.status}).`);
    if (r.status === 200) start = 0; // the other PC sent it all again
    j.done = start;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(j.partial, { flags: start ? 'a' : 'w' });
      const src = Readable.fromWeb(r.body);
      src.on('data', b => { j.done += b.length; if (j.done > j.size) src.destroy(Object.assign(new Error('The other PC sent more than the file’s size.'), { permanent: true })); }); // never fill the drive
      src.on('error', e => { out.destroy(); reject(e); }); out.on('error', reject); out.on('finish', resolve); // the file is closed, so it can be removed
      src.pipe(out);
    });
    if (j.done !== j.size) throw new Error('The copy was cut short. Try again to resume it.');
    let fileName = safeName(j.name).replace(/[. ]+$/, ''); // the name copyable() checked: Windows drops trailing dots and spaces
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(fileName)) fileName = '_' + fileName; // names Windows keeps for itself
    const final = uniquePath(dir, fileName);
    fs.renameSync(j.partial, final);
    j.output = final;
    // Keep what the other PC knew: Adult / hidden status (whatever folder it lands in), section and show name.
    const id = videoId(final), m = meta[id] ||= {};
    if (j.category === 'adult' || j.category === 'anime') m.category = j.category;
    if (j.hidden) m.hidden = true;
    if (j.series) m.series = j.series;
    save('meta.json', meta);
    log(`copied ${j.name} from ${peer.name} → ${final} (for ${j.user})`);
  }
  async function runCopies() {
    if (copying) return; copying = true;
    try {
      for (let j; (j = [...jobs.values()].find(x => x.status === 'queued'));) {
        j.status = 'copying'; j.error = '';
        try { await copyOne(j); j.status = 'done'; }
        catch (e) {
          if (j.status === 'cancelled') { if (j.partial) fs.rmSync(j.partial, { force: true }); continue; }
          j.error = e.message;
          if (e.permanent) { j.status = 'failed'; if (j.partial) fs.rmSync(j.partial, { force: true }); }
          else j.status = 'paused'; // network trouble: the partial file stays, so "Resume" continues where it stopped
        }
      }
    } finally { copying = false; }
  }

  async function handle(req, res, { p, method, session, url }) {
    const user = session.user;
    let m;
    if ((m = /^\/peer(stream|thumb)\/([a-f0-9]{1,32})\/([a-f0-9]{16})$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
      const peer = peerById(m[2]);
      const v = peer && mayBrowse(user) ? await remoteVideo(session, peer, m[3]) : null;
      if (!v) { send(res, 404, 'Not found'); return true; }
      await proxy(req, res, peer, `/peer/${m[1]}/${m[3]}`, m[1] === 'thumb' ? 'image/jpeg' : (Object.hasOwn(VIDEO_TYPES, v.ext) && VIDEO_TYPES[v.ext]) || 'application/octet-stream'); return true;
    }
    if (await peerBooks.handle(req, res, { url, p, method, session })) return true; // books on linked PCs (lib/peerbooks.js)
    if (await cluster.handle(req, res, { url, p, method, session })) return true; // the cluster (lib/cluster.js)
    if (!p.startsWith('/api/peers')) return false;
    if (p === '/api/peers' && method === 'GET') {
      if (Date.now() - lastPoll > 15e3 && config.peerRequests.some(q => q.status === 'pending')) await pollRequests().catch(() => {});
      const admin = isAdmin(user);
      send(res, 200, { me: config.peer, canBrowse: mayBrowse(user), copyDir: copyDir(),
        peers: mayBrowse(user) ? config.peers.map(x => ({ id: x.id, name: x.name, ...(admin ? { url: x.url } : {}) })) : [],
        requests: config.peerRequests.filter(q => admin || q.user === user).map(q => ({ rid: q.rid, url: q.url, name: q.name, user: q.user, status: q.status, created: q.created, cluster: !!q.cluster })),
        copies: mayBrowse(user) ? [...jobs.values()].filter(j => admin || j.user === user).map(publicJob) : [],
        ...(admin ? {
          share: defaults(), adultSettings: !adultBlocked(user), lookupsVia: peerLookups.usingLinked(),
          clients: Object.entries(config.peerClients).map(([id, c]) => ({ id, name: c.name, created: c.created, lastSeen: c.lastSeen, ...rules(c) })),
          incoming: (pruneIncoming(), Object.entries(config.peerIncoming).filter(([, r]) => r.status === 'pending').map(([rid, r]) => ({ rid, fromName: r.fromName, user: r.user, message: r.message, ip: r.ip, created: r.created, expires: r.expires, cluster: !!r.cluster }))),
        } : {}) });
      return true;
    }
    if ((m = /^\/api\/peers\/([a-f0-9]{1,32})\/library$/.exec(p)) && method === 'GET') {
      const peer = peerById(m[1]);
      if (!peer || !mayBrowse(user)) { send(res, 404, { error: 'Not found.' }); return true; }
      try {
        const data = await library(peer, url.searchParams.has('refresh'));
        let lockedAdult = 0;
        const videos = data.videos.filter(v => { const s = visOf(session, v); if (s === 'locked') lockedAdult++; return s === 'ok'; });
        send(res, 200, { ...data, videos, lockedAdult });
      } catch (e) { send(res, 502, { error: unreachable(peer.name, e) }); }
      return true;
    }
    // Ask another PC to share its library with this one (any account that can see other PCs).
    if (p === '/api/peers/ask' && method === 'POST') {
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      const b = await readJson(req), r = await askToShare(user, b.url, b.message, false);
      send(res, r.status, r.body); return true;
    }
    if (p === '/api/peers/ask/check' && method === 'POST') { // "Check now": ask the other PCs about waiting requests
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      await pollRequests().catch(() => {});
      send(res, 200, { requests: config.peerRequests.filter(q => isAdmin(user) || q.user === user).map(q => ({ rid: q.rid, name: q.name, status: q.status })) }); return true;
    }
    if ((m = /^\/api\/peers\/ask\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') {
      const q = config.peerRequests.find(x => x.rid === m[1]);
      if (!q || (q.user !== user && !isAdmin(user))) { send(res, 404, { error: 'Not found.' }); return true; }
      config.peerRequests = config.peerRequests.filter(x => x !== q); saveConfig();
      send(res, 200, { ok: true }); return true;
    }
    // Copies (any account that can see other PCs; never kids: they can't see other PCs at all).
    if ((m = /^\/api\/peers\/([a-f0-9]{1,32})\/copy$/.exec(p)) && method === 'POST') {
      const peer = peerById(m[1]);
      if (!peer || !mayBrowse(user) || roleOf(user) === 'kid') { send(res, 404, { error: 'Not found.' }); return true; }
      if (!copyDir()) { send(res, 400, { error: isAdmin(user) ? 'Choose a library folder for copies first (Settings → Other PCs).' : 'An admin needs to choose a folder for copies first.' }); return true; }
      let data; try { data = await library(peer); } catch (e) { send(res, 502, { error: unreachable(peer.name, e) }); return true; }
      if (!data.copies) { send(res, 403, { error: `${peer.name} doesn’t allow copies.` }); return true; }
      if (!Array.isArray(data.videos)) { send(res, 502, { error: `${peer.name} answered with something this app doesn’t understand.` }); return true; }
      const ids = [...new Set((await readJson(req)).ids || [])].slice(0, 500);
      let added = 0;
      for (const vid of ids) {
        const v = data.videos.find(x => x.id === vid);
        if (!copyable(v) || visOf(session, v) !== 'ok') continue;
        if ([...jobs.values()].some(j => j.peerId === peer.id && j.vid === vid && ['queued', 'copying'].includes(j.status))) continue;
        const old = [...jobs.values()].find(j => j.peerId === peer.id && j.vid === vid && j.status === 'paused');
        if (old) { old.status = 'queued'; added++; continue; } // resume
        const id = crypto.randomBytes(6).toString('hex');
        jobs.set(id, { id, peerId: peer.id, vid, name: v.name, title: v.title, size: v.size, category: v.category, hidden: v.hidden, series: v.series, user, done: 0, status: 'queued' });
        added++;
      }
      runCopies();
      send(res, 200, { added, copies: [...jobs.values()].filter(j => isAdmin(user) || j.user === user).map(publicJob) }); return true;
    }
    if ((m = /^\/api\/peers\/copies\/([a-f0-9]{12})\/(cancel|resume|clear)$/.exec(p)) && method === 'POST') {
      const j = jobs.get(m[1]);
      if (!j || (j.user !== user && !isAdmin(user))) { send(res, 404, { error: 'Not found.' }); return true; }
      if (m[2] === 'cancel') { const was = j.status; j.status = 'cancelled'; j.ac?.abort(); if (was !== 'copying' && j.partial) fs.rmSync(j.partial, { force: true }); }
      if (m[2] === 'resume' && ['paused', 'failed'].includes(j.status)) { j.status = 'queued'; runCopies(); }
      if (m[2] === 'clear' && !['queued', 'copying'].includes(j.status)) jobs.delete(j.id);
      send(res, 200, { ok: true }); return true;
    }

    // Enter a code from the other PC (any account that can see other PCs): making the code was the approval there.
    if (p === '/api/peers/add' && method === 'POST') {
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      const b = await readJson(req);
      let base; try { base = cleanUrl(String(b.url || '').trim()); } catch { send(res, 400, { error: 'Enter the other PC’s address, e.g. http://my-pc.tail1234.ts.net:8420' }); return true; }
      let r;
      try { r = await fetch(base + '/peer/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ code: b.code, id: config.peer.id, name: config.peer.name }) }); }
      catch { send(res, 502, { error: 'That address can’t be reached. Check it, and that “Other devices” is turned on there.' }); return true; }
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.key) { send(res, r.status === 429 ? 429 : 400, { error: j.error || `The other PC answered with an error (${r.status}).` }); return true; }
      if (!/^[a-f0-9]{1,32}$/.test(String(j.id))) { send(res, 400, { error: 'The other PC answered with something this app doesn’t understand.' }); return true; } // the id goes into routes and file names
      if (j.id === config.peer.id) { send(res, 400, { error: 'That’s this PC.' }); return true; }
      config.peers = [...config.peers.filter(x => x.id !== j.id), { id: j.id, name: j.name || 'Other PC', url: base, key: j.key, added: Date.now() }];
      saveConfig(); log(`now showing the library of ${j.name} (${base}), code entered by ${user}`);
      send(res, 200, { ok: true, id: j.id, name: j.name }); return true;
    }

    // ---- admin only from here ----
    if (!isAdmin(user)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
    const shareBody = async () => { const b = await readJson(req), o = {}; for (const k of ['copies', 'adult', 'hidden', 'lookups']) if (typeof b[k] === 'boolean') o[k] = b[k]; return o; };
    const adultRefused = o => o.adult === true && adultBlocked(user);
    if (p === '/api/peers/name' && method === 'POST') {
      const n = clip((await readJson(req)).name, 60);
      if (n) { config.peer.name = n; saveConfig(); }
      send(res, 200, { me: config.peer }); return true;
    }
    if (p === '/api/peers/copydir' && method === 'POST') {
      const d = String((await readJson(req)).dir || '');
      if (d && !(config.dirs || []).includes(d)) { send(res, 400, { error: 'Pick one of your library folders.' }); return true; }
      if (d) config.peerCopyDir = d; else delete config.peerCopyDir;
      saveConfig(); send(res, 200, { copyDir: copyDir() }); return true;
    }
    if (p === '/api/peers/share' && method === 'POST') { // defaults for every linked PC
      const o = await shareBody();
      if (adultRefused(o)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      Object.assign(config.peerShare, o); saveConfig();
      send(res, 200, { share: defaults() }); return true;
    }
    if ((m = /^\/api\/peers\/clients\/([a-f0-9]{1,32})$/.exec(p)) && method === 'POST') { // one linked PC's own choices
      const c = config.peerClients[m[1]]; if (!c) { send(res, 404, { error: 'Not found.' }); return true; }
      const o = await shareBody();
      if (adultRefused(o)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      Object.assign(c, o); saveConfig();
      send(res, 200, { ok: true, ...rules(c) }); return true;
    }
    if ((m = /^\/api\/peers\/requests\/([a-f0-9]{1,32})\/(approve|decline)$/.exec(p)) && method === 'POST') {
      const r = config.peerIncoming[m[1]];
      if (!r || r.status !== 'pending' || r.expires < Date.now()) { send(res, 404, { error: 'That request isn’t waiting any more.' }); return true; }
      if (m[2] === 'decline') { r.status = 'declined'; saveConfig(); log(`declined the request from ${r.fromName}`); send(res, 200, { ok: true }); return true; }
      const raw = await readJson(req), o = {}; // copies as chosen (default on); Adult / hidden only if ticked
      for (const k of ['copies', 'adult', 'hidden', 'lookups']) if (typeof raw[k] === 'boolean') o[k] = raw[k];
      // a request to JOIN the cluster links that PC with every member: only approved as that, never as a plain share
      if (r.cluster && raw.cluster !== true) { send(res, 409, { error: `${r.fromName} asks to join this PC’s cluster. Approve it as a cluster member (Settings → Other PCs).` }); return true; }
      if (adultRefused(o)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      if (r.cluster && cluster.separateLink(r.fromId)) { send(res, 409, { error: cluster.separateMsg(config.peer.name, r.fromName) }); return true; } // unlink it first (SEC-20261215-04)
      const g = { lookups: o.lookups ?? defaults().lookups, copies: o.copies ?? defaults().copies, adult: o.adult === true, hidden: o.hidden === true };
      if (r.cluster) { const a = cluster.admit(r.fromId, r.fromName, g); r.key = a.key; r.clusterInfo = a.cluster; } // joins this PC's cluster
      else r.key = newClient(r.fromId, r.fromName, g);
      r.status = 'approved'; saveConfig(); log(`approved the request from ${r.fromName} ("${r.user}")`);
      send(res, 200, { ok: true }); return true;
    }
    if (p === '/api/peers/invite' && method === 'POST') { // a one-time code, with what it grants chosen up front
      const o = await shareBody();
      if (adultRefused(o)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      const grants = { copies: o.copies ?? defaults().copies, adult: o.adult === true, hidden: o.hidden === true, lookups: o.lookups ?? defaults().lookups };
      const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code = ''; for (const b of crypto.randomBytes(8)) code += A[b % A.length];
      for (const [c, x] of invites) if (x.expires < Date.now()) invites.delete(c);
      invites.set(code, { expires: Date.now() + CODE_MS, grants });
      let addresses = [];
      try { addresses = ((await networkInfo()).urls || []).filter(u => /^http:/.test(u.url)).map(u => ({ label: u.label, url: u.url.replace(/\/$/, '') })); } catch {}
      send(res, 200, { code, expires: Date.now() + CODE_MS, name: config.peer.name, addresses, grants }); return true;
    }
    if ((m = /^\/api\/peers\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') {
      config.peers = config.peers.filter(x => x.id !== m[1]); listCache.delete(m[1]); peerBooks.forget(m[1]); peerLookups.forget(m[1]); saveConfig();
      send(res, 200, { ok: true }); return true;
    }
    if ((m = /^\/api\/peers\/clients\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') {
      delete config.peerClients[m[1]]; saveConfig();
      send(res, 200, { ok: true }); return true;
    }
    return false;
  }
  // What was cached or handed out under the old settings no longer counts.
  function configReplaced() { setDefaults(); invites.clear(); listCache.clear(); peerBooks.clear(); peerLookups.clear(); cluster.clear(); }
  return { handle, handlePublic, configReplaced };
}

module.exports = { createPeers };
