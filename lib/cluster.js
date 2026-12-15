'use strict';
// Clusters of PCs (built on the pairwise links of lib/peers.js).
//
// Membership
//  - An admin starts a cluster (or one starts by itself when they make the first join code). A PC joins ONCE, with a
//    one-time code made by any member's admin (10 minutes, grants chosen up front like a pairing code), or by asking
//    and having a member's admin approve (the share-request flow of lib/peers.js, with cluster: true).
//  - Joining links the newcomer with every member, both ways: the member that let it in (the sponsor) introduces it to
//    each other member (POST /peer/cluster/introduce → that member makes a key for it), and hands it that key
//    (POST /peer/cluster/link); the newcomer then gives each member a key of its own (POST /peer/cluster/welcome).
//    Every link is an ordinary linked PC (config.peers / config.peerClients, tagged with the cluster id), so the
//    per-PC grants (copies; Adult and hidden off by default; info lookups) and "Stop sharing" keep working.
//    Members that were off during a join are linked later by a sync pass (every 10 minutes).
//  - The sponsor sees the keys other members make for the newcomer while passing them on: members trust each other.
//  - A member can leave (it tells every member), and any member's admin can remove a member (every member drops it).
//
// Finding PCs: an admin's "Find PCs" asks GET /peer/hello on the PCs of the tailnet (tailscale status) and on the home
// network (the /24 of each of this PC's home-network addresses), on this PC's "Other devices" port and 8420. It only
// sends HTTP requests (no listening socket, no firewall change). Being found grants nothing: joining needs a code or
// an approval.
// /peer/hello answers only { app, instance } (a random id, new at every start): no name, cluster or addresses.
//
// Addresses: a PC never tells another where it is. Each PC records the address a member's request came from (with the
// port it says it listens on), and checks it with an authenticated request (the member's key) before using it. The one
// address passed on — another member's, by the sponsor — must be a home-network / tailnet IP and is checked the same
// way. No /peer/* endpoint takes a path from the other side. Codes and keys are compared in constant time; the new
// /peer/* endpoints are rate-limited per key (600 a minute; hashes 30), /peer/hello per address (60 a minute).
//
// One library: GET /api/cluster/library merges every member's shared videos (and each linked cluster's) into one list.
// The same title on several PCs shows once (online id + season/episode; name + size as a fallback) and plays from
// the PC that answered fastest, falling back to the next one with the same file size. Watch progress of these is
// kept here per account and per title, whichever PC served it. Each member applies its own sharing rules (home
// videos never leave: lib/peers.js sharedWith), and this PC's own rules (Adult lock / age gate) apply to what its
// accounts see.
//
// Copies from several PCs at once: a title on more than one PC (same size) is copied in 8 MB pieces taken from all of
// them in parallel, into "<name>.svvpart" (with a ".svvpart.json" list of finished pieces, so it resumes). Before the
// file is kept its size and SHA-256 are checked against what the PCs that have it report (GET /peer/hash); if the
// sources disagree, it is copied again from the ones that agree. Which PCs a copy came from is always shown.
//
// Cluster-to-cluster links: one member of each cluster pairs with a one-time link code (made by an admin); the link
// goes both ways (each side gets a key to the other's gateway). A gateway answers /peer/xlink/* with its cluster's
// combined library (its own videos and what its members share with it), limited by that link's grants (copies on;
// Adult and hidden off by default; the code's maker chooses, the other side starts from its defaults). Links are
// copied to every member, so each can browse. Either side can cut it, which ends both directions. A member can keep
// its videos out of linked clusters (config.peerShare.xlink = false). Info lookups across a cluster link aren't
// offered (lib/peerlookups.js works per linked PC).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const CODE_MS = 10 * 60e3, PIECE = 8 * 1024 * 1024, SYNC_MS = 10 * 60e3;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
const cleanId = s => String(s || '').replace(/[^a-f0-9]/g, '').slice(0, 32);
const isId = s => /^[a-f0-9]{1,32}$/.test(String(s || ''));
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => { let c = ''; for (const b of crypto.randomBytes(8)) c += ALPHA[b % ALPHA.length]; return c; };
const cleanUrl = u => { const x = new URL(/^https?:\/\//i.test(u) ? u : `http://${u}`); if (!/^https?:$/.test(x.protocol)) throw new Error('bad url'); return `${x.protocol}//${x.host}`; };

function createCluster(ctx, h) {
  const { send, readJson, config, save, isAdmin, roleOf, sendTo } = ctx;
  const { rules, newClient, peerFetch, peerById, library, visOf, mayBrowse, lockedOut, strike, sharedWith, matchOf, publicVideo,
    copyDir, safeName, uniquePath, freeBytes, copyable, streamFile, getVideo, listCache } = h;
  const log = (...a) => console.log('[cluster]', ...a);
  const saveConfig = () => save('config.json', config);
  const self = () => config.peer; // { id, name }
  const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  function setDefaults() {
    if (config.cluster && (!isObj(config.cluster) || !isId(config.cluster.id))) config.cluster = null;
    if (config.cluster && !isObj(config.cluster.members)) config.cluster.members = {};
    if (!Array.isArray(config.clusterLinks)) config.clusterLinks = []; // other clusters this one sees (key held here)
    if (!isObj(config.clusterLinkClients)) config.clusterLinkClients = {}; // other clusters that see this one through this PC
  }
  setDefaults();
  const invites = new Map(); // code -> { expires, grants }
  const linkInvites = new Map(); // code -> { expires, grants }
  const cl = () => config.cluster;
  const members = () => Object.entries(cl()?.members || {}).map(([id, m]) => ({ id, ...m }));
  const memberPeers = () => cl() ? config.peers.filter(p => p.cluster === cl().id && cl().members[p.id]) : [];
  const isMember = c => !!(c && cl() && c.cluster === cl().id && cl().members[c.id]);
  // A PC linked here on its own (Settings → Other PCs, not through the cluster) and not a member: a join must not
  // quietly replace that link's keys and grants. It is unlinked here first, then joins (user's choice, SEC-20261215-04).
  const separateMsg = (a, b) => `${clip(a, 60)} already has its own link with ${clip(b, 60) || 'that PC'} (Settings → Other PCs). Unlink them there first; then it can join.`;
  // Asked on every way in: introduce, link, join with a code, approving "Ask to join" (lib/peers.js).
  // Being listed as a member doesn't count: the list comes from the sponsor, and a member's own links are tagged with
  // the cluster anyway, so only an untagged (separate) link makes this true.
  const separateLink = id => config.peers.some(x => x.id === id && (!cl() || x.cluster !== cl().id)) || !!(config.peerClients[id] && (!cl() || config.peerClients[id].cluster !== cl().id));
  const json = (r) => r.json().catch(() => ({}));
  const post = (peer, p, body, ms = 15000) => peerFetch(peer, p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(ms) });
  // This PC's addresses for other PCs ("Other devices" listener). SVV_CLUSTER_SELF_URL is for tests on one machine.
  async function myUrls() {
    const out = [];
    if (process.env.SVV_CLUSTER_SELF_URL) out.push(process.env.SVV_CLUSTER_SELF_URL);
    try { for (const u of (await ctx.networkInfo()).urls || []) if (/^http:/.test(u.url)) out.push(u.url.replace(/\/$/, '')); } catch {}
    return [...new Set(out)].slice(0, 6);
  }
  // The port of this PC's "Other devices" listener: the only part of its address it tells other PCs. They use the
  // address the request came from, never an address one PC claims for itself.
  async function myPort() {
    if (process.env.SVV_CLUSTER_SELF_URL) { try { return +new URL(process.env.SVV_CLUSTER_SELF_URL).port || 80; } catch {} }
    try { return +(await ctx.networkInfo()).port || 8420; } catch { return 8420; }
  }
  const okPort = n => Number.isInteger(n) && n >= 1 && n <= 65535;
  function observedUrl(req, port) {
    const ip = String(ctx.clientIp(req) || '').replace(/^::ffff:/, '');
    if (!okPort(+port) || !ctx.isLocalNetwork(ip)) return null;
    return `http://${ip.includes(':') ? `[${ip}]` : ip}:${+port}`;
  }
  // An address a member passed on (another member's, which that member saw a request come from): only a home-network
  // or tailnet IP address with a port, no path, and used only after that PC proves it holds the key.
  function memberUrl(u) {
    let x; try { x = new URL(String(u)); } catch { return null; }
    const host = x.hostname.replace(/^\[|\]$/g, '');
    if (x.protocol !== 'http:' || x.pathname !== '/' || x.search || x.username || !/^[\d.]+$|:/.test(host) || !ctx.isLocalNetwork(host)) return null;
    return `${x.protocol}//${x.host}`;
  }
  // Does the PC at this address hold this key, as the member with this id? (an authenticated request, not /peer/hello)
  async function proves(url, key, id) {
    try {
      const r = await fetch(url + '/peer/cluster/members', { redirect: 'error', headers: { 'x-svv-peer-key': key }, signal: AbortSignal.timeout(8000) });
      const j = await json(r); return r.ok && j.id === id;
    } catch { return false; }
  }
  async function hello(url, ms = 2500) {
    try {
      const r = await fetch(url + '/peer/hello', { redirect: 'error', signal: AbortSignal.timeout(ms) });
      if (!r.ok) return null;
      const j = await r.json();
      return j && j.app === 'smile-media-streamer' && /^[a-f0-9]{16}$/.test(String(j.instance)) ? j : null;
    } catch { return null; }
  }
  // Requests per minute from one key or address (a token bucket): more answers 429.
  const buckets = new Map();
  function limited(who, perMin) {
    const now = Date.now(), b = buckets.get(who) || { t: perMin, at: now };
    b.t = Math.min(perMin, b.t + (now - b.at) / 60e3 * perMin); b.at = now;
    if (buckets.size > 5000) buckets.clear();
    buckets.set(who, b);
    if (b.t < 1) return true;
    b.t -= 1; return false;
  }
  // One-time codes, compared in constant time.
  function takeCode(map, code) {
    let hit = null;
    const want = Buffer.from(sha(code), 'hex');
    for (const [k, v] of map) if (crypto.timingSafeEqual(want, Buffer.from(sha(k), 'hex')) && v.expires >= Date.now()) hit = [k, v];
    if (hit) map.delete(hit[0]);
    return hit ? hit[1] : null;
  }
  // A random id for /peer/hello (finding PCs), new at every start: tells nothing about this PC.
  const instance = crypto.randomBytes(8).toString('hex');
  function tagClient(id, extra = {}) { const c = config.peerClients[id]; if (c) Object.assign(c, { cluster: cl().id }, extra); }
  function storePeer(id, name, url, key) {
    config.peers = [...config.peers.filter(x => x.id !== id), { id, name: clip(name, 60) || 'Another PC', url, key, added: Date.now(), cluster: cl().id }];
    listCache.delete(id);
  }
  function addMember(id, name, url, extra = {}) {
    cl().members[id] = { ...(cl().members[id] || {}), name: clip(name, 60) || 'Another PC', ...(url ? { url } : {}), joined: cl().members[id]?.joined || Date.now(), ...extra };
  }
  function dropMember(id) {
    if (!cl()) return;
    delete cl().members[id];
    config.peers = config.peers.filter(x => !(x.id === id && x.cluster === cl().id));
    if (config.peerClients[id]?.cluster === cl().id) delete config.peerClients[id];
    listCache.delete(id);
  }
  function leaveLocally() {
    if (!cl()) return;
    const id = cl().id;
    config.peers = config.peers.filter(x => x.cluster !== id);
    for (const [k, c] of Object.entries(config.peerClients)) if (c.cluster === id) delete config.peerClients[k];
    config.cluster = null; config.clusterLinks = []; // links to other clusters belonged to the cluster
    listCache.clear(); saveConfig();
  }
  function startCluster(name) {
    if (cl()) return cl();
    config.cluster = { id: crypto.randomBytes(8).toString('hex'), name: clip(name, 60) || `${self().name}’s cluster`, created: Date.now(), members: {} };
    saveConfig(); log(`started cluster "${config.cluster.name}"`);
    return config.cluster;
  }
  const publicCluster = () => cl() ? { id: cl().id, name: cl().name, members: members().map(m => ({ id: m.id, name: m.name })) } : null;

  // ---------- joining ----------
  // The sponsor links a newcomer (x) with another member (n): n makes a key for x, x gets it and gives n one back.
  async function connectPair(x, n) {
    const px = peerById(x.id), pn = peerById(n.id);
    if (!px || !pn) return false;
    try {
      const r = await post(pn, '/peer/cluster/introduce', { id: x.id, name: x.name });
      const j = await json(r);
      if (r.status === 409 && j.separate) return refused(x.id, n, j.error);
      if (!r.ok || !j.key) return false;
      const r2 = await post(px, '/peer/cluster/link', { id: n.id, name: n.name, url: pn.url, key: j.key });
      if (r2.status === 409) { const j2 = await json(r2); if (j2.separate) return refused(x.id, n, j2.error); }
      if (r2.ok && cl()?.members[x.id]?.refused?.[n.id]) { delete cl().members[x.id].refused[n.id]; saveConfig(); }
      return r2.ok;
    } catch { return false; }
  }
  // A member refused to link with x (separately linked there): shown with x in Settings → Cluster until it links.
  function refused(xid, n, why) {
    const m = cl()?.members[xid];
    if (m) { m.refused = { ...(isObj(m.refused) ? m.refused : {}), [n.id]: clip(String(why || separateMsg(n.name, m.name)), 240) }; saveConfig(); }
    log(`${n.name} would not link with ${cl()?.members[xid]?.name || xid}: it has a separate link there`);
    return false;
  }
  async function connectAll(newId) {
    const x = cl()?.members[newId] && { id: newId, ...cl().members[newId] };
    if (!x) return;
    for (const n of members()) if (n.id !== newId) { const ok = await connectPair(x, n); log(`${ok ? 'linked' : 'could not link yet'}: ${x.name} ↔ ${n.name}`); }
  }
  // Members that missed a join (they were off) get linked here. One member does it: the lowest id that answers.
  async function sync() {
    if (!cl() || !memberPeers().length) return;
    await shareLinks().catch(() => {}); // newer members get this PC's cluster links too
    const lists = new Map(); // memberId -> Set of its members (or null if unreachable)
    for (const p of memberPeers()) {
      try { const r = await peerFetch(p, '/peer/cluster/members', { signal: AbortSignal.timeout(8000) }); const j = await json(r); lists.set(p.id, r.ok && j.cluster?.id === cl().id ? new Set([...(j.members || []).map(m => m.id), p.id]) : null); }
      catch { lists.set(p.id, null); }
    }
    // The fixer: the lowest id among the PCs linked with every member any of them is linked with (a member that is
    // missing links itself, e.g. one that had to unlink a separate link first, can't fix them).
    const sets = new Map([[self().id, new Set([self().id, ...memberPeers().map(p => p.id)])], ...[...lists].filter(([, s]) => s)]);
    const union = new Set([...sets.values()].flatMap(s => [...s]));
    const most = Math.max(...[...sets.values()].map(s => [...union].filter(id => s.has(id)).length)); // nobody has all: the most-linked
    const fixers = [...sets].filter(([, s]) => [...union].filter(id => s.has(id)).length === most).map(([id]) => id).sort();
    if (fixers[0] !== self().id) return; // another member is the fixer
    for (const [nid, set] of lists) {
      if (!set) continue;
      for (const [xid, xs] of lists) if (xid !== nid && xs && !set.has(xid)) await connectPair({ id: xid, ...cl().members[xid] }, { id: nid, ...cl().members[nid] });
    }
  }
  setInterval(() => { sync().catch(() => {}); }, +process.env.SVV_TEST_CLUSTER_SYNC_MS || SYNC_MS).unref?.();
  // The newcomer's side of a join: store the sponsor, give it a key, and get linked with the rest.
  async function completeJoin(sponsor, clusterInfo) {
    if (!isId(clusterInfo?.id) || !isId(sponsor.id)) throw new Error('The other PC answered with something this app doesn’t understand.');
    if (cl() && cl().id !== clusterInfo.id) leaveLocally();
    config.cluster ||= { id: clusterInfo.id, name: clip(clusterInfo.name, 60) || 'Cluster', created: Date.now(), members: {} };
    cl().name = clip(clusterInfo.name, 60) || cl().name;
    addMember(sponsor.id, sponsor.name, sponsor.url);
    storePeer(sponsor.id, sponsor.name, sponsor.url, sponsor.key);
    for (const m of Array.isArray(clusterInfo.members) ? clusterInfo.members.slice(0, 64) : []) if (isId(m.id) && m.id !== self().id && !cl().members[m.id]) addMember(m.id, m.name, null, { pending: true });
    const key = newClient(sponsor.id, sponsor.name, {}); tagClient(sponsor.id);
    saveConfig();
    const r = await post(peerById(sponsor.id), '/peer/cluster/welcome', { key, port: await myPort(), sponsored: true });
    if (!r.ok) throw new Error(`${sponsor.name} didn’t accept this PC (${r.status}).`);
    log(`joined cluster "${cl().name}" through ${sponsor.name}`);
  }
  // A code was used, or a request approved: make the key for the newcomer and remember it as a member.
  function admit(id, name, grants) {
    startCluster();
    const key = newClient(id, name, grants); tagClient(id);
    addMember(id, name, null, { sponsoredBy: self().id });
    saveConfig();
    return { key, cluster: { id: cl().id, name: cl().name, members: members().filter(m => m.id !== id).map(m => ({ id: m.id, name: m.name })) } };
  }

  // ---------- /peer/* (other PCs) ----------
  // Before the peer key check: hello (finding PCs), join with a code, pair a cluster link with a code.
  async function handleOpen(req, res, { p, method, ip }) {
    if (p === '/peer/hello' && method === 'GET') {
      if (limited('hello:' + ip, 60)) { send(res, 429, { error: 'Too many requests.' }); return true; }
      send(res, 200, { app: 'smile-media-streamer', instance }); return true; // nothing else: no name, no cluster, no addresses
    }
    if ((p === '/peer/cluster/join' || p === '/peer/xlink/pair') && method === 'POST') {
      if (lockedOut(ip)) { send(res, 429, { error: 'Too many attempts. Try again in a few minutes.' }); return true; }
      const b = await readJson(req), code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const id = cleanId(b.id);
      if (!id || id === self().id) { send(res, 400, { error: 'Bad request.' }); return true; }
      const inv = code.length === 8 ? takeCode(p === '/peer/cluster/join' ? invites : linkInvites, code) : null; // one-time
      if (!inv) { strike(ip); send(res, 403, { error: 'That code is wrong or has expired.' }); return true; }
      if (p === '/peer/cluster/join') {
        if (separateLink(id)) { send(res, 409, { error: separateMsg(self().name, b.name), separate: true }); return true; } // after the code: no probing
        if (cl()?.members[id]) dropMember(id); // joining again replaces the old links
        const r = admit(id, b.name, inv.grants);
        log(`${clip(b.name, 60)} joined with a code (${ip})`);
        send(res, 200, { id: self().id, name: self().name, key: r.key, cluster: r.cluster }); return true;
      }
      // A cluster link: the other cluster's member gets a key to this PC as its cluster's gateway.
      const key = crypto.randomBytes(32).toString('hex'), lid = cleanId(b.clusterId) || id;
      config.clusterLinkClients[lid] = { name: clip(b.clusterName, 60) || clip(b.name, 60) || 'Another cluster', via: clip(b.name, 60), hash: sha(key), created: Date.now(), ...inv.grants };
      // Links go both ways: the other side sent a key to its own cluster (its default grants: Adult and hidden off).
      const back = isObj(b.back) && typeof b.back.key === 'string' && b.back.key.length >= 32 && b.back.key.length <= 128 ? b.back : null;
      const backUrl0 = back ? observedUrl(req, back.port) : null;
      const backUrl = backUrl0 && await xlinkProves(backUrl0, back.key, cleanId(b.clusterId) || id) ? backUrl0 : null;
      if (backUrl) config.clusterLinks = [...config.clusterLinks.filter(x => x.id !== lid), { id: lid, name: config.clusterLinkClients[lid].name, url: backUrl, key: back.key, gateway: clip(b.name, 60), added: Date.now() }];
      saveConfig(); log(`linked with the cluster "${config.clusterLinkClients[lid].name}" (${ip})${backUrl ? ', both ways' : ''}`);
      shareLinkClients().catch(() => {});
      send(res, 200, { id: self().id, name: self().name, cluster: { id: cl()?.id || self().id, name: cl()?.name || self().name }, key }); return true;
    }
    return false;
  }
  // Another cluster's gateway key (x-svv-xlink-key) → its record here.
  function linkClientFor(req) {
    const key = String(req.headers['x-svv-xlink-key'] || ''); if (key.length < 32) return null;
    const hh = Buffer.from(sha(key), 'hex');
    let e = null;
    for (const x of Object.entries(config.clusterLinkClients)) if (!x[1].relayed && typeof x[1].hash === 'string' && x[1].hash.length === 64 && crypto.timingSafeEqual(hh, Buffer.from(x[1].hash, 'hex'))) e = x;
    return e ? { id: e[0], ...e[1] } : null;
  }
  async function xlinkProves(url, key, clusterId) {
    try { const r = await fetch(url + '/peer/xlink/ping', { redirect: 'error', headers: { 'x-svv-xlink-key': key }, signal: AbortSignal.timeout(8000) }); const j = await json(r); return r.ok && j.cluster === clusterId; }
    catch { return false; }
  }
  async function handleXlink(req, res, { p, method }) {
    if (!p.startsWith('/peer/xlink/')) return false;
    const lc = linkClientFor(req);
    if (!lc) { send(res, 401, { error: 'This cluster link was cut, or never made.' }); return true; }
    if (limited('x:' + lc.id, 600) || (/\/hash\//.test(p) && limited('xh:' + lc.id, 30))) { send(res, 429, { error: 'Too many requests.' }); return true; }
    if (p === '/peer/xlink/ping' && method === 'GET') { send(res, 200, { cluster: cl()?.id || self().id }); return true; }
    const g = { copies: lc.copies !== false, adult: lc.adult === true, hidden: lc.hidden === true };
    const allowed = v => v && (g.adult || v.category !== 'adult') && (g.hidden || !v.hidden);
    let m;
    if (p === '/peer/xlink/library' && method === 'GET') {
      const out = [];
      if (config.peerShare.xlink !== false) out.push({ id: self().id, name: self().name, copies: g.copies, videos: ownShared().filter(allowed) });
      for (const peer of memberPeers()) {
        try {
          const d = await library(peer, false, true);
          out.push({ id: peer.id, name: peer.name, copies: g.copies && !!d.copies, videos: (d.videos || []).filter(allowed) });
        } catch { /* that member is off */ }
      }
      send(res, 200, { cluster: { id: cl()?.id || self().id, name: cl()?.name || self().name }, members: out }); return true;
    }
    if (p === '/peer/xlink/cut' && method === 'POST') { // the other cluster cut the link: both directions end
      delete config.clusterLinkClients[lc.id];
      config.clusterLinks = config.clusterLinks.filter(x => !(x.id === lc.id && (!x.from || x.from === self().id))); listCache.delete('link:' + lc.id);
      saveConfig(); shareLinks().catch(() => {}); log(`the cluster "${lc.name}" cut the link`);
      send(res, 200, { ok: true }); return true;
    }
    if ((m = /^\/peer\/xlink\/(stream|file|thumb|hash)\/([a-f0-9]{1,32})\/([a-f0-9]{16})$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
      const [, kind, mid, vid] = m;
      if ((kind === 'file' || kind === 'hash') && !g.copies) { send(res, 403, { error: 'Copies are turned off for this link.' }); return true; }
      if (mid === self().id) {
        if (config.peerShare.xlink === false) { send(res, 404, 'Not found'); return true; }
        const v = getVideo(vid), pv = v && sharedWith(LINK_CLIENT, v) ? publicVideo(v) : null;
        if (!pv || !allowed(pv)) { send(res, 404, 'Not found'); return true; }
        return serveOwn(req, res, kind, v);
      }
      const peer = memberPeers().find(x => x.id === mid);
      if (!peer) { send(res, 404, 'Not found'); return true; }
      let d; try { d = await library(peer, false, true); } catch { send(res, 502, 'Not reachable'); return true; }
      if (!allowed((d.videos || []).find(x => x.id === vid))) { send(res, 404, 'Not found'); return true; }
      await relay(req, res, peer, `/peer/${kind}/${vid}?relay=1`); return true;
    }
    send(res, 404, { error: 'Not found' }); return true;
  }
  // What this PC hands another cluster itself: like a linked PC with Adult and hidden off (the link's grants narrow it).
  const LINK_CLIENT = { copies: true, adult: true, hidden: true, lookups: false }; // widest; handleXlink filters by the link
  const ownShared = () => ctx.allVideos().filter(v => sharedWith(LINK_CLIENT, v)).map(publicVideo);
  // Streams/thumbnails/files/hashes of this PC's own videos (also used by /peer/hash for members).
  const hashCache = new Map(); // path -> { size, mtime, hash }
  let hashing = Promise.resolve();
  function fileHash(file) {
    let st; try { st = fs.statSync(file); } catch { return Promise.reject(new Error('gone')); }
    const c = hashCache.get(file);
    if (c && c.size === st.size && c.mtime === st.mtimeMs) return Promise.resolve(c.hash);
    const run = hashing.then(() => new Promise((resolve, reject) => { // one file at a time, so asking can't pile up work
      const hh = crypto.createHash('sha256');
      fs.createReadStream(file).on('data', b => hh.update(b)).on('error', reject).on('end', () => { const hash = hh.digest('hex'); hashCache.set(file, { size: st.size, mtime: st.mtimeMs, hash }); resolve(hash); });
    }));
    hashing = run.catch(() => {});
    return run;
  }
  async function serveOwn(req, res, kind, v) {
    if (kind === 'hash') { try { send(res, 200, { size: v.size, sha256: await fileHash(v.path) }); } catch { send(res, 404, 'Not found'); } return true; }
    if (kind === 'thumb') { streamFile(req, res, path.join(h.THUMBS, v.id + '.jpg'), 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' }); return true; }
    ctx.onPeerStream?.(v.id, 'linked cluster');
    streamFile(req, res, v.path, h.VIDEO_TYPES[v.ext] || 'application/octet-stream', { 'Cache-Control': 'private, max-age=3600' }); return true;
  }
  async function relay(req, res, peer, pathname, keyHeader) {
    const ac = new AbortController(); req.on('close', () => ac.abort());
    let r;
    try { r = await fetch(peer.url + pathname, { redirect: 'error', headers: { ...(keyHeader || { 'x-svv-peer-key': peer.key }), ...(req.headers.range ? { range: req.headers.range } : {}) }, signal: ac.signal }); }
    catch { if (!res.headersSent) send(res, 502, 'Not reachable'); return false; }
    if (!(r.ok || r.status === 416)) { r.body?.cancel().catch(() => {}); if (!res.headersSent) send(res, r.status === 404 ? 404 : r.status === 403 ? 403 : 502, 'Not found'); return false; }
    const hh = { 'Content-Type': r.headers.get('content-type') && /json/.test(r.headers.get('content-type')) ? 'application/json' : 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=3600' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(k); if (v) hh[k] = v; }
    res.writeHead(r.status, hh);
    if (!r.body || req.method === 'HEAD') { res.end(); return true; }
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
    return true;
  }

  // Key-checked /peer/cluster/* from members, and /peer/hash for copies.
  async function handlePeer(req, res, { p, method, c }) {
    let m;
    if (!p.startsWith('/peer/cluster/') && !p.startsWith('/peer/hash/')) return false;
    if (limited('c:' + c.id, 600) || (p.startsWith('/peer/hash/') && limited('ch:' + c.id, 30))) { send(res, 429, { error: 'Too many requests.' }); return true; }
    if ((m = /^\/peer\/hash\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
      const v = getVideo(m[1]);
      if (!sharedWith(c, v)) { send(res, 404, 'Not found'); return true; }
      if (!rules(c).copies) { send(res, 403, { error: 'Copies are turned off for this PC.' }); return true; }
      return serveOwn(req, res, 'hash', v);
    }
    if (!p.startsWith('/peer/cluster/')) return false;
    if (p === '/peer/cluster/members' && method === 'GET') {
      send(res, 200, isMember(c) ? { id: self().id, cluster: { id: cl().id, name: cl().name }, members: members().filter(x => peerById(x.id)).map(x => ({ id: x.id, name: x.name })) } : { cluster: null, members: [] }); return true;
    }
    // A member's sponsor (or the newcomer itself, after a code or approval) gives this PC a key for it.
    if (p === '/peer/cluster/welcome' && method === 'POST') {
      if (!cl() || c.cluster !== cl().id || !cl().members[c.id]) { send(res, 403, { error: 'Not a member of this cluster.' }); return true; }
      const b = await readJson(req);
      if (typeof b.key !== 'string' || b.key.length < 32 || b.key.length > 128) { send(res, 400, { error: 'Bad request.' }); return true; }
      const url = observedUrl(req, +b.port); // where its request came from, with the port it says it listens on
      if (!url || !await proves(url, b.key, c.id)) { send(res, 400, { error: 'This PC can’t reach yours. Is “Other devices” turned on there?' }); return true; }
      addMember(c.id, c.name, url, { pending: false });
      storePeer(c.id, cl().members[c.id].name, url, b.key); saveConfig();
      send(res, 200, { ok: true });
      if (b.sponsored && cl().members[c.id].sponsoredBy === self().id) setTimeout(() => connectAll(c.id).then(shareLinks).catch(() => {}), 50); // link it with everyone else
      return true;
    }
    if (!isMember(c)) { send(res, 403, { error: 'Not a member of this cluster.' }); return true; }
    const b = await readJson(req);
    if (p === '/peer/cluster/introduce' && method === 'POST') { // a member brings a newcomer: make it a key
      const id = cleanId(b.id);
      if (!id || id === self().id) { send(res, 400, { error: 'Bad request.' }); return true; }
      if (separateLink(id)) { send(res, 409, { error: separateMsg(self().name, b.name), separate: true }); return true; }
      const key = newClient(id, b.name, {}); tagClient(id);
      addMember(id, b.name, null, { pending: true, introducedBy: c.id }); saveConfig(); // its address: from its own welcome
      log(`${c.name} introduced ${clip(b.name, 60)}`);
      send(res, 200, { key }); return true;
    }
    if (p === '/peer/cluster/link' && method === 'POST') { // the sponsor hands this PC another member's key for it
      const id = cleanId(b.id), url = memberUrl(b.url);
      if (!id || id === self().id || !url || typeof b.key !== 'string' || b.key.length < 32 || b.key.length > 128) { send(res, 400, { error: 'Bad request.' }); return true; }
      if (separateLink(id)) { send(res, 409, { error: separateMsg(self().name, b.name), separate: true }); return true; }
      if (!await proves(url, b.key, id)) { send(res, 400, { error: 'That PC can’t be reached.' }); return true; }
      addMember(id, b.name, url, { pending: false }); storePeer(id, b.name, url, b.key);
      const mine = newClient(id, b.name, {}); tagClient(id); saveConfig();
      const r = await post(peerById(id), '/peer/cluster/welcome', { key: mine, port: await myPort() }).catch(() => null);
      send(res, r?.ok ? 200 : 502, { ok: !!r?.ok }); return true;
    }
    if (p === '/peer/cluster/leave' && method === 'POST') { dropMember(c.id); saveConfig(); log(`${c.name} left the cluster`); send(res, 200, { ok: true }); return true; }
    if (p === '/peer/cluster/remove' && method === 'POST') {
      const id = cleanId(b.id);
      if (id === self().id) { log(`removed from the cluster by ${c.name}`); send(res, 200, { ok: true }); leaveLocally(); return true; }
      if (id && id !== c.id) { dropMember(id); saveConfig(); log(`${c.name} removed ${id} from the cluster`); }
      send(res, 200, { ok: true }); return true;
    }
    if (p === '/peer/cluster/xlinks' && method === 'POST') { // a member shares the cluster links it made (and the ones made with it)
      if (Array.isArray(b.links)) {
        const mine = config.clusterLinks.filter(x => !x.from || x.from === self().id);
        const theirs = b.links.slice(0, 32).filter(x => isObj(x) && isId(x.id) && typeof x.key === 'string' && x.key.length >= 32).map(x => {
          let url = null; try { url = cleanUrl(String(x.url)); } catch {} return url ? { id: x.id, name: clip(x.name, 60), url, key: x.key, gateway: clip(x.gateway, 60), from: c.id } : null; }).filter(Boolean);
        config.clusterLinks = [...mine, ...config.clusterLinks.filter(x => x.from && x.from !== self().id && x.from !== c.id), ...theirs.filter(t => !mine.some(x => x.id === t.id))];
      }
      if (Array.isArray(b.clients)) { // other clusters that see this one through that member (shown here; cutting goes through it)
        for (const [k, x] of Object.entries(config.clusterLinkClients)) if (x.relayed && x.via === c.id) delete config.clusterLinkClients[k];
        for (const x of b.clients.slice(0, 32)) if (isObj(x) && isId(x.id) && !config.clusterLinkClients[x.id]) config.clusterLinkClients[x.id] = { name: clip(x.name, 60), via: c.id, viaName: c.name, relayed: true, created: +x.created || Date.now() };
      }
      saveConfig(); send(res, 200, { ok: true }); return true;
    }
    if (p === '/peer/cluster/xlink-drop' && method === 'POST') { // another member's admin cut a link this PC made
      await cutBoth(cleanId(b.id)); send(res, 200, { ok: true }); return true;
    }
    if (p === '/peer/cluster/xlink-cut' && method === 'POST') { // another member asks this PC (the gateway) to cut a link
      const id = cleanId(b.id); if (config.clusterLinkClients[id] && !config.clusterLinkClients[id].relayed) await cutBoth(id);
      send(res, 200, { ok: true }); return true;
    }
    send(res, 404, { error: 'Not found' }); return true;
  }
  // Cut a link to another cluster made through this PC, both ways: its key to us, and ours to it.
  async function cutBoth(id) {
    const l = config.clusterLinks.find(x => x.id === id && (!x.from || x.from === self().id));
    if (l) await fetch(l.url + '/peer/xlink/cut', { method: 'POST', redirect: 'error', headers: { 'x-svv-xlink-key': l.key }, signal: AbortSignal.timeout(8000) }).catch(() => {});
    config.clusterLinks = config.clusterLinks.filter(x => x !== l); listCache.delete('link:' + id);
    if (config.clusterLinkClients[id] && !config.clusterLinkClients[id].relayed) delete config.clusterLinkClients[id];
    saveConfig(); await shareLinks().catch(() => {});
  }
  // Tell every member about this PC's cluster links (made here) and which other clusters see this one through it.
  async function shareLinks() {
    const links = config.clusterLinks.filter(x => !x.from || x.from === self().id).map(x => ({ id: x.id, name: x.name, url: x.url, key: x.key, gateway: x.gateway }));
    const clients = Object.entries(config.clusterLinkClients).filter(([, x]) => !x.relayed).map(([id, x]) => ({ id, name: x.name, created: x.created }));
    for (const p of memberPeers()) await post(p, '/peer/cluster/xlinks', { links, clients }, 8000).catch(() => {});
  }
  const shareLinkClients = shareLinks;

  // ---------- one library ----------
  const rtt = new Map(); // peerId or link:<id> -> ms (last answer)
  const progressOf = user => (ctx.ud(user).clusterProgress ||= {});
  const keyOf = v => v.match ? `${v.match}:${v.parsed?.season ?? ''}:${v.parsed?.episode ?? ''}` : `f:${String(v.name || '').toLowerCase()}:${v.size}`;
  const built = new Map(); // user -> { at, groups: Map }
  async function timed(id, fn) { const t = Date.now(); try { return await fn(); } finally { rtt.set(id, Date.now() - t); } }
  async function linkLibrary(link, fresh) {
    const k = 'link:' + link.id, c = listCache.get(k);
    if (c && !fresh && Date.now() - c.at < 60e3) return c.data;
    const r = await timed(k, () => fetch(link.url + '/peer/xlink/library', { redirect: 'error', headers: { 'x-svv-xlink-key': link.key }, signal: AbortSignal.timeout(20000) }));
    if (r.status === 401) { link.cut = true; throw new Error(`The link to ${link.name} was cut.`); }
    if (!r.ok) throw new Error(`${link.name} answered with an error (${r.status}).`);
    const data = await r.json(); link.cut = false;
    listCache.set(k, { at: Date.now(), data }); return data;
  }
  async function buildLibrary(session, fresh) {
    const user = session.user, groups = new Map(), errors = [];
    let lockedAdult = 0;
    const add = (v, src) => {
      if (!v || v.hidden || !copyable(v)) return;
      const s = visOf(session, v); if (s === 'locked') { lockedAdult++; return; } if (s !== 'ok') return;
      const k = keyOf(v);
      let g = groups.get(k);
      if (!g) groups.set(k, g = { key: k, title: v.title, series: v.series || null, parsed: v.parsed || {}, category: v.category, duration: v.duration || null, sources: [] });
      g.sources.push({ ...src, vid: v.id, name: v.name, size: v.size, ext: v.ext, playable: !!v.playable, hasThumb: !!v.hasThumb });
    };
    await Promise.all([
      ...memberPeers().map(async peer => {
        try { const d = await timed(peer.id, () => library(peer, fresh)); for (const v of d.videos || []) add(v, { kind: 'm', peer: peer.id, from: peer.name, copies: !!d.copies }); }
        catch (e) { errors.push(`${peer.name}: ${e.message}`); }
      }),
      ...config.clusterLinks.map(async link => {
        try { const d = await linkLibrary(link, fresh); for (const mm of d.members || []) if (isId(mm.id)) for (const v of mm.videos || []) add(v, { kind: 'x', link: link.id, member: mm.id, from: `${clip(mm.name, 60)} (${link.name})`, copies: !!mm.copies }); }
        catch (e) { errors.push(`${link.name}: ${e.message}`); }
      })]);
    // Titles that are on this PC too (and this account may see) open from here.
    const local = new Map();
    for (const v of ctx.allVideos()) { const mt = matchOf(v); if (mt && ctx.userCanSee(user, v)) local.set(keyOf({ match: mt, parsed: v.parsed }), v.id); }
    for (const g of groups.values()) {
      g.sources.sort((a, b) => (rtt.get(a.kind === 'm' ? a.peer : 'link:' + a.link) ?? 9e9) - (rtt.get(b.kind === 'm' ? b.peer : 'link:' + b.link) ?? 9e9));
      g.local = local.get(g.key) || null;
    }
    built.set(user, { at: Date.now(), groups });
    return { groups, errors, lockedAdult };
  }
  async function groupFor(session, key) {
    let b = built.get(session.user);
    if (!b || Date.now() - b.at > 5 * 60e3 || !b.groups.has(key)) b = await buildLibrary(session, false);
    return b.groups.get(key) || null;
  }
  const srcPath = (s, kind) => s.kind === 'm' ? { peer: peerById(s.peer), path: `/peer/${kind}/${s.vid}` }
    : (() => { const l = config.clusterLinks.find(x => x.id === s.link); return l ? { peer: { url: l.url, name: l.name }, key: { 'x-svv-xlink-key': l.key }, path: `/peer/xlink/${kind}/${s.member}/${s.vid}` } : {}; })();
  const sticky = new Map(); // user|key -> index of the source playing it
  async function playFrom(req, res, session, key, kind) {
    const g = await groupFor(session, key);
    if (!g) { send(res, 404, 'Not found'); return; }
    const sk = session.user + '|' + key, first = sticky.get(sk) ?? 0, size = g.sources[first]?.size;
    // Try the chosen source, then the others with the same file (a different file can't continue the same stream).
    const order = [first, ...g.sources.map((_, i) => i).filter(i => i !== first && (kind === 'thumb' || g.sources[i].size === size))];
    for (const i of order) {
      const s = g.sources[i]; if (!s || (kind === 'thumb' && !s.hasThumb)) continue;
      const { peer, path: pp, key: kh } = srcPath(s, kind); if (!peer) continue;
      if (kind === 'stream') {
        const ok = await relayTyped(req, res, peer, pp, kh, (Object.hasOwn(h.VIDEO_TYPES, s.ext) && h.VIDEO_TYPES[s.ext]) || 'application/octet-stream');
        if (ok) { sticky.set(sk, i); return; }
      } else if (await relayTyped(req, res, peer, pp, kh, 'image/jpeg')) return;
      if (res.headersSent) return;
    }
    if (!res.headersSent) send(res, 502, 'None of the PCs that have it can be reached right now.');
  }
  async function relayTyped(req, res, peer, pathname, keyHeader, type) {
    const ac = new AbortController(); req.on('close', () => ac.abort());
    let r;
    try { r = await fetch(peer.url + pathname, { redirect: 'error', headers: { ...(keyHeader || { 'x-svv-peer-key': peer.key }), ...(req.headers.range ? { range: req.headers.range } : {}) }, signal: ac.signal }); }
    catch { return false; }
    if (!(r.ok || r.status === 416)) { r.body?.cancel().catch(() => {}); return false; }
    const hh = { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=3600' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) { const v = r.headers.get(k); if (v) hh[k] = v; }
    res.writeHead(r.status, hh);
    if (!r.body || req.method === 'HEAD') { res.end(); return true; }
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
    return true;
  }

  // ---------- copies from several PCs ----------
  const jobs = new Map();
  let running = false;
  const publicJob = j => ({ id: j.id, key: j.key, title: j.title, size: j.size, done: j.done, status: j.status, error: j.error || '', output: j.output ? path.basename(j.output) : '',
    user: j.user, from: j.sources.map(s => s.from), active: j.active || [] });
  async function sourceHash(s) {
    const { peer, path: pp, key: kh } = srcPath(s, 'hash'); if (!peer) return null;
    try { const r = await fetch(peer.url + pp, { redirect: 'error', headers: kh || { 'x-svv-peer-key': peer.key }, signal: AbortSignal.timeout(6 * 3600e3) }); if (!r.ok) return null; const j = await r.json(); return /^[a-f0-9]{64}$/.test(j.sha256) && j.size === s.size ? j.sha256 : null; }
    catch { return null; }
  }
  function localHash(file) { return new Promise((resolve, reject) => { const hh = crypto.createHash('sha256'); fs.createReadStream(file).on('data', b => hh.update(b)).on('error', reject).on('end', () => resolve(hh.digest('hex'))); }); }
  async function copyJob(j) {
    const dir = copyDir();
    if (!dir) throw Object.assign(new Error('Choose a library folder for copies first (Settings → Other PCs).'), { permanent: true });
    if (!copyable({ id: j.sources[0].vid, name: j.name, size: j.size })) throw Object.assign(new Error('That video can’t be copied.'), { permanent: true });
    j.partial ||= path.join(dir, `${safeName(j.name)}.${sha(j.key).slice(0, 12)}.svvpart`);
    if (!(j.size > 0 && j.size <= 2 ** 42)) throw Object.assign(new Error('That file is too big to copy.'), { permanent: true }); // 4 TB: sizes come from the other PCs
    const listFile = j.partial + '.json', pieces = Math.ceil(j.size / PIECE);
    let have = new Set(); try { const x = JSON.parse(fs.readFileSync(listFile, 'utf8')); if (x.size === j.size) have = new Set(x.done.filter(n => Number.isInteger(n))); } catch {}
    if (!fs.existsSync(j.partial)) have.clear();
    const missing = pieces - have.size, freeNeeded = (missing * PIECE) + 200e6;
    if (await freeBytes(dir) < Math.min(freeNeeded, j.size + 200e6)) throw Object.assign(new Error('Not enough free space on that drive.'), { permanent: true });
    const fd = fs.openSync(j.partial, fs.existsSync(j.partial) ? 'r+' : 'w+');
    const hashes = j.sources.map(s => sourceHash(s)); // the PCs work these out while the copy runs
    j.ac = new AbortController();
    const todo = [...Array(pieces).keys()].filter(n => !have.has(n));
    const pieceSize = n => Math.min(j.size, (n + 1) * PIECE) - n * PIECE;
    j.done = [...have].reduce((t, n) => t + pieceSize(n), 0);
    const saveList = () => { try { fs.writeFileSync(listFile, JSON.stringify({ size: j.size, done: [...have] })); } catch {} };
    let lastSave = Date.now();
    const bad = new Set(); j.active = [];
    async function worker(si) {
      const s = j.sources[si], { peer, path: pp, key: kh } = srcPath(s, 'file');
      if (!peer) return;
      j.active.push(s.from);
      try {
        for (let n; (n = todo.shift()) !== undefined;) {
          if (j.ac.signal.aborted) return;
          const start = n * PIECE, end = Math.min(j.size, start + PIECE) - 1;
          let buf;
          try {
            const r = await fetch(peer.url + pp, { redirect: 'error', headers: { ...(kh || { 'x-svv-peer-key': peer.key }), range: `bytes=${start}-${end}` }, signal: AbortSignal.any([j.ac.signal, AbortSignal.timeout(120e3)]) });
            if (r.status !== 206) { r.body?.cancel().catch(() => {}); throw new Error(`${s.from} answered ${r.status}`); }
            buf = Buffer.from(await r.arrayBuffer());
            if (buf.length !== end - start + 1) throw new Error(`${s.from} sent a piece of the wrong size`);
          } catch (e) { todo.unshift(n); bad.add(si); throw e; } // another source takes the piece
          fs.writeSync(fd, buf, 0, buf.length, start);
          have.add(n); j.done += buf.length;
          if (Date.now() - lastSave > 2000) { saveList(); lastSave = Date.now(); }
        }
      } finally { j.active = j.active.filter(x => x !== s.from); }
    }
    try {
      const results = await Promise.allSettled(j.sources.map((_, i) => worker(i)));
      if (todo.length && !j.ac.signal.aborted) { // every source failed at some point: try the ones left, one by one
        for (let i = 0; i < j.sources.length && todo.length; i++) await worker(i).catch(() => {});
      }
      saveList();
      if (j.ac.signal.aborted) throw new Error('Stopped.');
      if (have.size !== pieces) throw new Error(results.find(r => r.status === 'rejected')?.reason?.message || 'The copy was cut short. Try again to resume it.');
      fs.ftruncateSync(fd, j.size);
    } finally { fs.closeSync(fd); }
    if (fs.statSync(j.partial).size !== j.size) throw new Error('The copy has the wrong size. Try again.');
    j.status = 'checking';
    const [mine, theirs] = await Promise.all([localHash(j.partial), Promise.all(hashes)]);
    const known = theirs.filter(Boolean);
    if (!known.length) throw Object.assign(new Error('None of the PCs could confirm the file (hash), so it wasn’t kept.'), { permanent: true });
    if (!known.includes(mine)) {
      // The PCs' files differ: copy again from the ones that agree with the most others.
      const count = new Map(); for (const x of known) count.set(x, (count.get(x) || 0) + 1);
      const best = [...count].sort((a, b) => b[1] - a[1])[0][0];
      const keep = j.sources.filter((_, i) => theirs[i] === best);
      fs.rmSync(j.partial, { force: true }); fs.rmSync(listFile, { force: true });
      if (j.retried || keep.length === j.sources.length) throw Object.assign(new Error('The copy didn’t match the original, so it wasn’t kept.'), { permanent: true });
      j.retried = true; j.sources = keep; j.partial = null; j.done = 0;
      return copyJob(j);
    }
    let fileName = safeName(j.name).replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(fileName)) fileName = '_' + fileName;
    const final = uniquePath(dir, fileName);
    fs.renameSync(j.partial, final); fs.rmSync(listFile, { force: true });
    j.output = final;
    const id = ctx.videoId(final), mm = ctx.meta[id] ||= {};
    if (j.category === 'adult' || j.category === 'anime') mm.category = j.category;
    if (j.series) mm.series = j.series;
    save('meta.json', ctx.meta);
    log(`copied ${j.name} from ${j.sources.map(s => s.from).join(' + ')} → ${final} (for ${j.user}, sha256 checked)`);
  }
  async function runJobs() {
    if (running) return; running = true;
    try {
      for (let j; (j = [...jobs.values()].find(x => x.status === 'queued'));) {
        j.status = 'copying'; j.error = '';
        try { await copyJob(j); j.status = 'done'; }
        catch (e) {
          if (j.status === 'cancelled') { if (j.partial) { fs.rmSync(j.partial, { force: true }); fs.rmSync(j.partial + '.json', { force: true }); } continue; }
          j.error = e.message;
          if (e.permanent) { j.status = 'failed'; if (j.partial) { fs.rmSync(j.partial, { force: true }); fs.rmSync(j.partial + '.json', { force: true }); } }
          else j.status = 'paused'; // pieces done so far stay; Resume continues
        }
      }
    } finally { running = false; }
  }

  // ---------- this PC's API ----------
  async function handle(req, res, { p, method, session, url }) {
    const user = session.user;
    let m;
    if ((m = /^\/cluster(stream|thumb)\/([^/]{1,300})$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
      if (!mayBrowse(user)) { send(res, 404, 'Not found'); return true; }
      let key; try { key = decodeURIComponent(m[2]); } catch { send(res, 404, 'Not found'); return true; }
      await playFrom(req, res, session, key, m[1]); return true;
    }
    if (!p.startsWith('/api/cluster')) return false;
    const admin = isAdmin(user);
    if (p === '/api/cluster' && method === 'GET') {
      send(res, 200, { me: { id: self().id, name: self().name }, canBrowse: mayBrowse(user), copyDir: !!copyDir(),
        cluster: mayBrowse(user) ? publicCluster() : null,
        links: mayBrowse(user) ? config.clusterLinks.map(l => ({ id: l.id, name: l.name, gateway: l.gateway, cut: !!l.cut, mine: !l.from || l.from === self().id })) : [],
        copies: mayBrowse(user) ? [...jobs.values()].filter(j => admin || j.user === user).map(publicJob) : [],
        ...(admin ? {
          members: members().map(x => ({ id: x.id, name: x.name, url: x.url || null, pending: !!x.pending || !peerById(x.id), joined: x.joined, refused: isObj(x.refused) ? Object.values(x.refused).slice(0, 8) : [] })),
          linkClients: Object.entries(config.clusterLinkClients).map(([id, x]) => ({ id, name: x.name, via: x.relayed ? x.viaName : self().name, created: x.created, copies: x.copies !== false, adult: !!x.adult, hidden: !!x.hidden })),
          xlinkShare: config.peerShare.xlink !== false,
        } : {}) });
      return true;
    }
    if (p === '/api/cluster/library' && method === 'GET') {
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      const { groups, errors, lockedAdult } = await buildLibrary(session, url.searchParams.has('refresh'));
      const prog = progressOf(user);
      send(res, 200, { lockedAdult, errors, videos: [...groups.values()].map(g => ({ key: g.key, title: g.title, series: g.series, parsed: g.parsed, category: g.category, duration: g.duration,
        local: g.local, size: g.sources[0].size, ext: g.sources[0].ext, playable: g.sources.some(s => s.playable), hasThumb: g.sources.some(s => s.hasThumb), pos: prog[g.key]?.t || 0,
        sources: g.sources.map(s => ({ from: s.from, size: s.size, copies: s.copies })) })) });
      return true;
    }
    if (p === '/api/cluster/progress' && method === 'GET') { // one title's spot, read again on play (the phone's own player saves it too)
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      const x = progressOf(user)[String(url.searchParams.get('key') || '').slice(0, 300)];
      send(res, 200, { t: x?.t || 0, d: x?.d || 0 }); return true;
    }
    if (p === '/api/cluster/progress' && method === 'POST') {
      if (!mayBrowse(user)) { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      const b = await readJson(req), key = String(b.key || '').slice(0, 300), t = Math.max(0, +b.t || 0), d = Math.max(0, +b.d || 0);
      if (!key) { send(res, 400, { error: 'Bad request.' }); return true; }
      const prog = progressOf(user);
      if (d && t > d * 0.95) delete prog[key]; else prog[key] = { t, d, at: Date.now() };
      const keys = Object.keys(prog); if (keys.length > 2000) for (const k of keys.sort((a, b) => prog[a].at - prog[b].at).slice(0, keys.length - 2000)) delete prog[k];
      save('userdata.json', ctx.userdata); send(res, 200, { ok: true }); return true;
    }
    if (p === '/api/cluster/copy' && method === 'POST') {
      if (!mayBrowse(user) || roleOf(user) === 'kid') { send(res, 403, { error: 'Your account can’t do that.' }); return true; }
      if (!copyDir()) { send(res, 400, { error: admin ? 'Choose a library folder for copies first (Settings → Other PCs).' : 'An admin needs to choose a folder for copies first.' }); return true; }
      const keys = [...new Set((await readJson(req)).keys || [])].slice(0, 300);
      let added = 0;
      for (const key of keys) {
        const g = await groupFor(session, String(key)); if (!g) continue;
        const size = g.sources[0].size, srcs = g.sources.filter(s => s.copies && s.size === size);
        if (!srcs.length) continue;
        if ([...jobs.values()].some(j => j.key === g.key && ['queued', 'copying', 'checking'].includes(j.status))) continue;
        const old = [...jobs.values()].find(j => j.key === g.key && j.status === 'paused');
        if (old) { old.status = 'queued'; added++; continue; }
        const id = crypto.randomBytes(6).toString('hex'), first = srcs[0];
        jobs.set(id, { id, key: g.key, title: g.title, name: first.name, size, category: g.category, series: g.series, user, done: 0, status: 'queued', sources: srcs.map(s => ({ ...s })) });
        added++;
      }
      runJobs();
      send(res, 200, { added, copies: [...jobs.values()].filter(j => admin || j.user === user).map(publicJob) }); return true;
    }
    if ((m = /^\/api\/cluster\/copies\/([a-f0-9]{12})\/(cancel|resume|clear)$/.exec(p)) && method === 'POST') {
      const j = jobs.get(m[1]);
      if (!j || (j.user !== user && !admin)) { send(res, 404, { error: 'Not found.' }); return true; }
      if (m[2] === 'cancel') { const was = j.status; j.status = 'cancelled'; j.ac?.abort(); if (was !== 'copying' && j.partial) { fs.rmSync(j.partial, { force: true }); fs.rmSync(j.partial + '.json', { force: true }); } }
      if (m[2] === 'resume' && ['paused', 'failed'].includes(j.status)) { j.status = 'queued'; runJobs(); }
      if (m[2] === 'clear' && !['queued', 'copying', 'checking'].includes(j.status)) jobs.delete(j.id);
      send(res, 200, { ok: true }); return true;
    }

    // ---- admin only from here ----
    if (!admin) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
    const b = method === 'POST' ? await readJson(req) : {};
    const grantsOf = o => { const d = rules({}); return { copies: typeof o.copies === 'boolean' ? o.copies : d.copies, adult: o.adult === true, hidden: o.hidden === true, lookups: typeof o.lookups === 'boolean' ? o.lookups : d.lookups }; };
    if (p === '/api/cluster/start' && method === 'POST') { startCluster(b.name); send(res, 200, { cluster: publicCluster() }); return true; }
    if (p === '/api/cluster/name' && method === 'POST') { if (cl() && clip(b.name, 60)) { cl().name = clip(b.name, 60); saveConfig(); } send(res, 200, { cluster: publicCluster() }); return true; }
    if (p === '/api/cluster/invite' && method === 'POST') {
      if (b.adult === true && h.adultBlocked(user)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      startCluster();
      for (const [c, x] of invites) if (x.expires < Date.now()) invites.delete(c);
      const code = newCode(), grants = grantsOf(b); invites.set(code, { expires: Date.now() + CODE_MS, grants });
      send(res, 200, { code, expires: Date.now() + CODE_MS, cluster: publicCluster(), addresses: (await myUrls()), grants }); return true;
    }
    if (p === '/api/cluster/join' && method === 'POST') {
      let base; try { base = cleanUrl(String(b.url || '').trim()); } catch { send(res, 400, { error: 'Enter the other PC’s address, e.g. http://my-pc.tail1234.ts.net:8420' }); return true; }
      let r; try { r = await fetch(base + '/peer/cluster/join', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000), body: JSON.stringify({ code: b.code, id: self().id, name: self().name }) }); }
      catch { send(res, 502, { error: 'That address can’t be reached. Check it, and that “Other devices” is turned on there.' }); return true; }
      const j = await json(r);
      if (!r.ok || !j.key || !isId(j.id) || j.id === self().id) { send(res, r.status === 429 ? 429 : 400, { error: j.error || `The other PC answered with an error (${r.status}).` }); return true; }
      try { await completeJoin({ id: j.id, name: j.name, url: base, key: j.key }, j.cluster); }
      catch (e) { send(res, 502, { error: e.message }); return true; }
      send(res, 200, { ok: true, cluster: publicCluster() }); return true;
    }
    if (p === '/api/cluster/ask' && method === 'POST') { // ask to join; a member's admin approves (Settings → Other PCs → requests)
      const r = await h.askToShare(user, b.url, b.message, true);
      send(res, r.status, r.body); return true;
    }
    if (p === '/api/cluster/find' && method === 'POST') { send(res, 200, { found: await find() }); return true; }
    if (p === '/api/cluster/leave' && method === 'POST') {
      if (!cl()) { send(res, 200, { ok: true }); return true; }
      await Promise.all(memberPeers().map(pp => post(pp, '/peer/cluster/leave', {}, 8000).catch(() => {})));
      log(`left the cluster "${cl().name}"`); leaveLocally(); send(res, 200, { ok: true }); return true;
    }
    if ((m = /^\/api\/cluster\/members\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') {
      if (!cl()?.members[m[1]]) { send(res, 404, { error: 'Not found.' }); return true; }
      await Promise.all(memberPeers().map(pp => post(pp, '/peer/cluster/remove', { id: m[1] }, 8000).catch(() => {})));
      dropMember(m[1]); saveConfig(); send(res, 200, { ok: true }); return true;
    }
    if (p === '/api/cluster/sync' && method === 'POST') { await sync().catch(() => {}); send(res, 200, { ok: true }); return true; }
    if (p === '/api/cluster/xlink-share' && method === 'POST') { config.peerShare.xlink = b.on !== false; saveConfig(); send(res, 200, { xlinkShare: config.peerShare.xlink }); return true; }
    // Links to other clusters.
    if (p === '/api/cluster/link-invite' && method === 'POST') {
      if (b.adult === true && h.adultBlocked(user)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      for (const [c, x] of linkInvites) if (x.expires < Date.now()) linkInvites.delete(c);
      const code = newCode(), grants = grantsOf(b); delete grants.lookups; linkInvites.set(code, { expires: Date.now() + CODE_MS, grants });
      send(res, 200, { code, expires: Date.now() + CODE_MS, addresses: await myUrls(), grants }); return true;
    }
    if (p === '/api/cluster/link' && method === 'POST') {
      let base; try { base = cleanUrl(String(b.url || '').trim()); } catch { send(res, 400, { error: 'Enter the other PC’s address.' }); return true; }
      const backKey = crypto.randomBytes(32).toString('hex'); // the other cluster's key to this one (links go both ways)
      const tmp = 'f' + crypto.randomBytes(7).toString('hex'), d0 = rules({}); // stored first: the other side checks it before answering
      config.clusterLinkClients[tmp] = { name: 'Another cluster', via: '', hash: sha(backKey), created: Date.now(), copies: d0.copies, adult: false, hidden: false };
      let r; try { r = await fetch(base + '/peer/xlink/pair', { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000), body: JSON.stringify({ code: b.code, id: self().id, name: self().name, clusterId: cl()?.id || self().id, clusterName: cl()?.name || self().name, back: { key: backKey, port: await myPort() } }) }); }
      catch { delete config.clusterLinkClients[tmp]; send(res, 502, { error: 'That address can’t be reached.' }); return true; }
      const j = await json(r);
      delete config.clusterLinkClients[tmp];
      if (!r.ok || typeof j.key !== 'string' || !isId(j.cluster?.id)) { send(res, 400, { error: j.error || `The other PC answered with an error (${r.status}).` }); return true; }
      if (cl() && j.cluster.id === cl().id) { send(res, 400, { error: 'That PC is in this cluster.' }); return true; }
      config.clusterLinks = [...config.clusterLinks.filter(x => x.id !== j.cluster.id), { id: j.cluster.id, name: clip(j.cluster.name, 60) || 'Another cluster', url: base, key: j.key, gateway: clip(j.name, 60), added: Date.now() }];
      const d = rules({}); // what the other cluster sees of this one: this PC's defaults, with Adult and hidden off
      config.clusterLinkClients[j.cluster.id] = { name: clip(j.cluster.name, 60) || 'Another cluster', via: clip(j.name, 60), hash: sha(backKey), created: Date.now(), copies: d.copies, adult: false, hidden: false };
      saveConfig(); shareLinks().catch(() => {});
      send(res, 200, { ok: true, name: j.cluster.name }); return true;
    }
    if ((m = /^\/api\/cluster\/links\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') { // cut a link this cluster made
      const l = config.clusterLinks.find(x => x.id === m[1]);
      if (l && l.from && l.from !== self().id) { const via = peerById(l.from); if (via) await post(via, '/peer/cluster/xlink-drop', { id: m[1] }, 8000).catch(() => {}); } // the member that holds it cuts it for everyone
      else await cutBoth(m[1]);
      send(res, 200, { ok: true }); return true;
    }
    if ((m = /^\/api\/cluster\/link-clients\/([a-f0-9]{1,32})$/.exec(p)) && method === 'DELETE') { // cut a cluster that sees this one
      const x = config.clusterLinkClients[m[1]];
      if (x?.relayed) { const via = peerById(x.via); if (via) await post(via, '/peer/cluster/xlink-cut', { id: m[1] }, 8000).catch(() => {}); delete config.clusterLinkClients[m[1]]; saveConfig(); }
      else if (x) await cutBoth(m[1]);
      send(res, 200, { ok: true }); return true;
    }
    if ((m = /^\/api\/cluster\/link-clients\/([a-f0-9]{1,32})$/.exec(p)) && method === 'POST') { // change what a linked cluster gets
      const x = config.clusterLinkClients[m[1]];
      if (!x || x.relayed) { send(res, 404, { error: 'Change it on the member it linked through.' }); return true; }
      if (b.adult === true && h.adultBlocked(user)) { send(res, 403, { error: 'Not available for this account.' }); return true; }
      for (const k of ['copies', 'adult', 'hidden']) if (typeof b[k] === 'boolean') x[k] = b[k];
      saveConfig(); send(res, 200, { ok: true }); return true;
    }
    return false;
  }

  // ---------- finding PCs ----------
  async function find() {
    const ni = await ctx.networkInfo().catch(() => ({}));
    const ports = [...new Set([ni.port || 8420, 8420])];
    const hosts = new Set();
    for (const pr of ni.tailscale?.peers || []) if (pr.online && pr.ip) hosts.add(pr.ip);
    for (const [name, addrs] of Object.entries(require('os').networkInterfaces())) {
      if (/vEthernet|VirtualBox|VMware|Loopback|Tailscale|WSL|Hyper-V/i.test(name)) continue;
      for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) {
        const pre = a.address.split('.').slice(0, 3).join('.');
        for (let i = 1; i < 255; i++) if (`${pre}.${i}` !== a.address) hosts.add(`${pre}.${i}`);
      }
    }
    if (process.env.SVV_TEST_CLUSTER_FIND) for (const x of process.env.SVV_TEST_CLUSTER_FIND.split(',')) hosts.add(x);
    const targets = [...hosts].slice(0, 1200).flatMap(hh => ports.map(pt => hh.includes(':') ? `http://${hh}` : `http://${hh}:${pt}`));
    const found = new Map();
    let i = 0;
    await Promise.all(Array.from({ length: 48 }, async () => {
      for (let t; (t = targets[i++]);) {
        const hi = await hello(t, 1200);
        if (hi && hi.instance !== instance && !found.has(hi.instance)) found.set(hi.instance, { url: t, member: members().some(m => m.url === t) || config.peers.some(x => x.url === t) });
      }
    }));
    return [...found.values()].sort((a, b) => a.url.localeCompare(b.url, undefined, { numeric: true }));
  }

  function clear() { setDefaults(); invites.clear(); linkInvites.clear(); built.clear(); sticky.clear(); }
  return { handle, handleOpen, handlePeer, handleXlink, completeJoin, admit, isMember, clear, members, memberPeers, separateLink, separateMsg };
}

module.exports = { createCluster };
