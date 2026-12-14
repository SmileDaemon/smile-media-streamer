'use strict';
// Server side of the "watching" features:
//  - Watch together: rooms with a short code; play/pause/seek/next stay in sync on every device in the room
//  - Continue on another device: send what's playing (and where) to another device signed in to the same account
//  - Automatic intro / credits detection for a show's episodes (lib/introdetect.js)
//  - Seek-bar preview frames (lib/storyboard.js)
//  - Subtitles from OpenSubtitles (lib/opensubs.js)
//  - Black-bar detection for zoom/crop
//  - "Up next": a play queue each user builds themselves
// server.js passes in what it owns (storage, sessions, live events) as ctx; handle() returns true when it answered.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const introDetect = require('./introdetect');
const storyboard = require('./storyboard');
const opensubs = require('./opensubs');

function createWatching(ctx) {
  const { send, readJson, getVideo, canSee, sendTo, clients, meta, save, ud, config, getFfmpeg, DATA, canEditShared, isAdmin, broadcast } = ctx;
  const SB_DIR = path.join(DATA, 'storyboards'), SUBS_DIR = path.join(DATA, 'subs');

  // ---------------- watch together ----------------
  const parties = new Map(); // code -> { code, owner, videoId, state: {playing, t, rate, at}, members: Map(clientId -> {user, device}) }
  const newCode = () => { let c; do { c = Array.from(crypto.randomBytes(5), b => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join(''); } while (parties.has(c)); return c; };
  const REACTIONS = new Set(['😂', '😮', '😍', '👏', '😢', '😱', '🔥', '👍']);
  const reactAt = new Map(); // deviceId -> last reaction time (at most one every 0.6 s)
  const partyView = (pt, extra = {}) => ({ code: pt.code, videoId: pt.videoId, owner: pt.owner, host: pt.host, hostOnly: !!pt.hostOnly, chat: pt.chat || [],
    state: { ...pt.state, age: Date.now() - pt.state.at }, members: [...pt.members.entries()].map(([id, m]) => ({ clientId: id, user: m.user, device: m.device })), ...extra });
  function tellParty(pt, type, data, exceptClient) {
    const ids = new Set(pt.members.keys());
    sendTo(c => ids.has(c.id) && c.id !== exceptClient, type, data);
  }
  function leave(pt, clientId, why) {
    const m = pt.members.get(clientId); if (!m) return;
    pt.members.delete(clientId);
    if (!pt.members.size) { parties.delete(pt.code); return; }
    tellParty(pt, 'party', partyView(pt, { event: 'left', who: m.device || m.user, why }));
  }
  // a device that closes the app leaves its room, and is remembered for a while: phones drop their connection when
  // the app goes to the background, so "continue on another device" can still be sent to them (delivered on return)
  const recent = new Map();   // deviceId -> { user, device, seen }
  const pending = new Map();  // deviceId -> { data, at }  (one handoff waiting per device)
  const RECENT_MS = 6 * 3600e3, PENDING_MS = 30 * 60e3;
  function onClientGone(clientId) {
    for (const pt of parties.values()) if (pt.members.has(clientId)) leave(pt, clientId, 'disconnected');
    const c = lastInfo.get(clientId); if (c) recent.set(clientId, { user: c.user, device: c.device, seen: Date.now() });
  }
  const lastInfo = new Map(); // deviceId -> { user, device } while connected
  function onClientConnect(clientId) {
    const c = [...clients()].find(x => x.id === clientId); if (!c) return;
    lastInfo.set(clientId, { user: c.user, device: c.device }); recent.delete(clientId);
    const p = pending.get(clientId);
    if (p) { pending.delete(clientId); if (Date.now() - p.at < PENDING_MS) setTimeout(() => sendTo(x => x.id === clientId, 'handoff', { ...p.data, waited: true }), 1500); }
  }
  setInterval(() => { const now = Date.now(); for (const [k, r] of recent) if (now - r.seen > RECENT_MS) recent.delete(k); for (const [k, p] of pending) if (now - p.at > PENDING_MS) pending.delete(k); }, 10 * 60e3).unref();
  const clientOf = (session, clientId) => [...clients()].find(c => c.id === clientId && c.token === session.token);

  // ---------------- intro detection jobs ----------------
  let introJob = null; // { ids, progress, cancel }

  // ---------------- storyboards ----------------
  const sbBuilding = new Map(); // id -> promise
  function ensureStoryboard(v) {
    const dir = path.join(SB_DIR, v.id);
    const info = storyboard.read(dir);
    if (info && info.mtime === v.mtime) return Promise.resolve(info);
    if (sbBuilding.has(v.id)) return sbBuilding.get(v.id);
    const f = getFfmpeg();
    if (!f) return Promise.resolve(null);
    const p = (async () => {
      let dur = meta[v.id]?.duration;
      if (!dur) { // never played here yet: measure it
        const pp = ctx.mediaInfo.ffprobePath(f.path), pr = pp && await ctx.mediaInfo.probe(pp, v.path);
        dur = pr?.duration; if (!dur) return null;
        (meta[v.id] ||= {}).duration = dur; save('meta.json', meta);
      }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      const i = await storyboard.build(f.path, v.path, dir, dur);
      i.mtime = v.mtime; fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify(i));
      return i;
    })().catch(e => { console.warn(`[storyboard] ${v.name}: ${e.message}`); return null; }).finally(() => sbBuilding.delete(v.id));
    sbBuilding.set(v.id, p);
    return p;
  }

  // ---------------- black bars ----------------
  function cropDetect(ffmpeg, file, duration) {
    const points = [0.2, 0.45, 0.7].map(x => Math.max(1, Math.round((duration || 120) * x)));
    return Promise.all(points.map(t => new Promise(resolve => {
      const p = spawn(ffmpeg, ['-hide_banner', '-ss', String(t), '-i', file, '-t', '2', '-an', '-sn', '-vf', 'cropdetect=24:2:0', '-f', 'null', '-'], { windowsHide: true });
      let err = '';
      const tm = setTimeout(() => p.kill(), 30000);
      p.stderr.on('data', d => { err += d; });
      p.on('error', () => { clearTimeout(tm); resolve(null); });
      p.on('close', () => {
        clearTimeout(tm);
        const all = [...err.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].map(m => m.slice(1).map(Number));
        const size = /Stream .*Video:.*?(\d{2,5})x(\d{2,5})/.exec(err);
        resolve(all.length ? { crop: all[all.length - 1], w: size ? +size[1] : null, h: size ? +size[2] : null } : null);
      });
    }))).then(rs => {
      rs = rs.filter(Boolean); if (!rs.length) return null;
      // the largest picture area seen (a dark scene can look like it has bigger bars)
      const best = rs.reduce((a, b) => (b.crop[0] * b.crop[1] > a.crop[0] * a.crop[1] ? b : a));
      const [cw, ch, cx, cy] = best.crop;
      return { width: best.w, height: best.h, crop: { w: cw, h: ch, x: cx, y: cy } };
    });
  }

  async function handle(req, res, { url, p, method, session }) {
    let m;
    const seeVideo = id => { const v = getVideo(id); return v && canSee(session, v) ? v : null; };

    // ---- watch together ----
    if (p === '/api/party' && method === 'POST') {
      const { videoId, clientId, t = 0, playing = false } = await readJson(req);
      const v = seeVideo(videoId); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      const c = clientOf(session, clientId); if (!c) { send(res, 400, { error: 'Reconnect the app and try again.' }); return true; }
      for (const pt of parties.values()) if (pt.members.has(clientId)) leave(pt, clientId, 'left');
      const pt = { code: newCode(), owner: session.user, host: clientId, hostOnly: false, chat: [], videoId: v.id, state: { playing: !!playing, t: +t || 0, rate: 1, at: Date.now() }, members: new Map() };
      pt.members.set(clientId, { user: session.user, device: c.device });
      parties.set(pt.code, pt);
      console.log(`[party] ${session.user} started room ${pt.code}`);
      send(res, 200, partyView(pt)); return true;
    }
    // addresses another device can open, for the invite QR code (Tailscale HTTPS first, then home network)
    if (p === '/api/party/invite' && method === 'GET') {
      let urls = []; try { urls = await ctx.networkUrls(); } catch {}
      send(res, 200, { urls: urls.map(u => ({ label: u.label, url: u.url })) }); return true;
    }
    if ((m = /^\/api\/party\/([A-Z0-9]{5})\/(join|state|leave|settings|react|chat)$/.exec(p)) && method === 'POST') {
      const pt = parties.get(m[1]); const body = await readJson(req);
      if (!pt) { send(res, 404, { error: 'No room with that code. It ends when everyone has left.' }); return true; }
      const c = clientOf(session, body.clientId); if (!c) { send(res, 400, { error: 'Reconnect the app and try again.' }); return true; }
      if (m[2] === 'join') {
        const v = seeVideo(pt.videoId); if (!v) { send(res, 403, { error: "Your account can't watch the video playing in that room." }); return true; }
        if (pt.members.size >= 12) { send(res, 409, { error: 'That room is full.' }); return true; }
        pt.members.set(c.id, { user: session.user, device: c.device });
        tellParty(pt, 'party', partyView(pt, { event: 'joined', who: c.device || session.user }), c.id);
        send(res, 200, partyView(pt)); return true;
      }
      if (!pt.members.has(c.id)) { send(res, 403, { error: 'You are not in that room.' }); return true; }
      if (m[2] === 'leave') {
        leave(pt, c.id, 'left');
        if (pt.host === c.id && pt.members.size) { pt.host = pt.members.keys().next().value; tellParty(pt, 'party', partyView(pt, { event: 'host', who: pt.members.get(pt.host).device })); } // someone else hosts now
        send(res, 200, { ok: true }); return true;
      }
      if (m[2] === 'settings') { // host only: only the host controls playback
        if (pt.host !== c.id) { send(res, 403, { error: 'Only the host can change that.' }); return true; }
        if ('hostOnly' in body) pt.hostOnly = !!body.hostOnly;
        tellParty(pt, 'party', partyView(pt, { event: 'settings' }));
        send(res, 200, partyView(pt)); return true;
      }
      if (m[2] === 'react') {
        if (!REACTIONS.has(body.emoji)) { send(res, 400, { error: 'Unknown reaction.' }); return true; }
        const now = Date.now(); if (now - (reactAt.get(c.id) || 0) < 600) { send(res, 429, { error: 'Slow down.' }); return true; } reactAt.set(c.id, now);
        tellParty(pt, 'party-react', { emoji: body.emoji, who: c.device || session.user }, null);
        send(res, 200, { ok: true }); return true;
      }
      if (m[2] === 'chat') {
        const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!text) { send(res, 400, { error: 'Empty message.' }); return true; }
        const msg = { who: c.device || session.user, user: session.user, text, at: Date.now() };
        pt.chat = [...(pt.chat || []), msg].slice(-40);
        tellParty(pt, 'party-chat', msg, null);
        send(res, 200, { ok: true }); return true;
      }
      if (pt.hostOnly && pt.host !== c.id) { send(res, 403, { error: 'Only the host controls playback in this room.', hostOnly: true }); return true; }
      // state: what this device just did
      if (body.videoId && body.videoId !== pt.videoId) {
        if (!seeVideo(body.videoId)) { send(res, 404, { error: 'Video not found.' }); return true; }
        pt.videoId = body.videoId;
      }
      pt.state = { playing: !!body.playing, t: Math.max(0, +body.t || 0), rate: Math.min(4, Math.max(0.25, +body.rate || 1)), at: Date.now() };
      tellParty(pt, 'party', partyView(pt, { event: 'state', by: c.device || session.user }), c.id);
      send(res, 200, { ok: true }); return true;
    }

    // ---- continue on another device ----
    if (p === '/api/devices' && method === 'GET') {
      const me = url.searchParams.get('clientId');
      const seen = new Map();
      for (const c of clients()) if (c.user === session.user && c.id !== me) seen.set(c.id, { clientId: c.id, device: c.device, since: c.since, here: c.token === session.token, online: true });
      for (const [id, r] of recent) if (r.user === session.user && id !== me && !seen.has(id)) seen.set(id, { clientId: id, device: r.device, since: r.seen, online: false, seen: r.seen });
      send(res, 200, { devices: [...seen.values()].sort((a, b) => (b.online - a.online) || (b.since - a.since)) }); return true;
    }
    if (p === '/api/handoff' && method === 'POST') {
      const { to, videoId, t = 0, from } = await readJson(req);
      const v = seeVideo(videoId); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      const data = { videoId: v.id, t: Math.max(0, +t || 0), from: String(from || '').slice(0, 60) || 'another device', title: meta[v.id]?.title || v.parsed?.display || v.name };
      const target = [...clients()].find(c => c.id === to && c.user === session.user);
      if (target) { sendTo(c => c.id === to, 'handoff', data); send(res, 200, { ok: true, device: target.device }); return true; }
      const r = recent.get(to);
      if (!r || r.user !== session.user) { send(res, 404, { error: 'That device is no longer connected.' }); return true; }
      pending.set(to, { data, at: Date.now() }); // shown when it comes back (within 30 minutes)
      send(res, 200, { ok: true, device: r.device, queued: true }); return true;
    }

    // ---- automatic intro / credits detection ----
    if (p === '/api/introdetect' && method === 'GET') { send(res, 200, introJob ? { running: true, ids: introJob.ids, progress: introJob.progress } : { running: false }); return true; }
    if (p === '/api/introdetect' && method === 'POST') {
      if (!canEditShared(session.user)) { send(res, 403, { error: "Your account can't change shared details." }); return true; }
      const f = getFfmpeg(); if (!f) { send(res, 400, { error: 'ffmpeg is needed for this (Settings → Tools).' }); return true; }
      if (introJob) { send(res, 409, { error: 'Already looking for intros in another show. Try again when it finishes.' }); return true; }
      const { ids = [] } = await readJson(req);
      const eps = ids.slice(0, 60).map(seeVideo).filter(Boolean).map(v => ({ id: v.id, file: v.path, duration: meta[v.id]?.duration || meta[v.id]?.probe?.duration || 0 }));
      if (eps.length < 2) { send(res, 400, { error: 'Needs at least two episodes of the same show.' }); return true; }
      // the length decides where the credits are looked for: measure episodes that were never played
      const probePath = ctx.mediaInfo.ffprobePath(f.path);
      for (const e of eps) if (!e.duration && probePath) {
        const pr = await ctx.mediaInfo.probe(probePath, e.file);
        if (pr?.duration) { e.duration = pr.duration; (meta[e.id] ||= {}).duration = pr.duration; }
      }
      save('meta.json', meta);
      introJob = { ids: eps.map(e => e.id), progress: 0 };
      broadcast('introdetect', { progress: 0, ids: introJob.ids });
      let last = 0;
      introDetect.detect(f.path, eps, pr => { introJob.progress = pr; if (Date.now() - last > 800) { last = Date.now(); broadcast('introdetect', { progress: pr }); } })
        .then(r => {
          let found = 0;
          for (const [id, x] of Object.entries(r)) {
            const rec = meta[id] ||= {};
            if (rec.autoMarks?.nudged) { found++; continue; } // adjusted by hand (lib/encoder-extras.js): keep it
            if (x.intro || x.credits) { rec.autoMarks ={ ...(x.intro ? { intro: x.intro } : {}), ...(x.credits ? { credits: x.credits } : {}), at: Date.now() }; found++; }
            else delete rec.autoMarks;
          }
          save('meta.json', meta);
          console.log(`[intro] checked ${eps.length} episodes, found markers in ${found}`);
          broadcast('introdetect', { done: true, found, total: eps.length, marks: Object.fromEntries(eps.map(e => [e.id, meta[e.id]?.autoMarks || null])) });
        })
        .catch(e => { console.warn(`[intro] detection failed: ${e.message}`); broadcast('introdetect', { error: e.message }); })
        .finally(() => { introJob = null; });
      send(res, 202, { ok: true, count: eps.length }); return true;
    }
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/marks$/.exec(p)) && method === 'DELETE') {
      if (!canEditShared(session.user)) { send(res, 403, { error: "Your account can't change shared details." }); return true; }
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (meta[v.id]) { delete meta[v.id].autoMarks; save('meta.json', meta); }
      send(res, 200, { ok: true }); return true;
    }

    // ---- seek-bar previews ----
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/storyboard$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      const wait = url.searchParams.has('wait');
      const pr = ensureStoryboard(v);
      const info = wait ? await pr : storyboard.read(path.join(SB_DIR, v.id));
      send(res, 200, info && info.mtime === v.mtime ? info : { building: sbBuilding.has(v.id), available: !!getFfmpeg() }); return true;
    }
    if ((m = /^\/storyboard\/([a-f0-9]{16})\/sheet-(\d{1,3})\.jpg$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, 'Not found'); return true; }
      const file = path.join(SB_DIR, v.id, `sheet-${+m[2]}.jpg`);
      fs.readFile(file, (err, buf) => err ? send(res, 404, 'Not found') : send(res, 200, buf, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' }));
      return true;
    }

    // ---- subtitles from OpenSubtitles ----
    if (p === '/api/opensubs' && method === 'GET') { send(res, 200, { hasKey: !!config.opensubsKey, langs: config.opensubsLangs || 'en' }); return true; }
    if (p === '/api/opensubs/key' && method === 'POST') {
      if (!isAdmin(session.user)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      const { key, langs } = await readJson(req);
      if (typeof langs === 'string') config.opensubsLangs = langs.toLowerCase().replace(/[^a-z,-]/g, '').slice(0, 40) || 'en';
      if (key !== undefined) {
        const k = String(key || '').trim();
        if (k) { try { await opensubs.search(k, { title: 'big buck bunny', langs: 'en' }); } catch (e) { send(res, 400, { error: e.message }); return true; } config.opensubsKey = k; }
        else delete config.opensubsKey;
      }
      save('config.json', config);
      send(res, 200, { hasKey: !!config.opensubsKey, langs: config.opensubsLangs || 'en' }); return true;
    }
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/opensubs$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (!config.opensubsKey) { send(res, 400, { error: 'No OpenSubtitles key yet. An admin can add one in Settings → Movie & show info.', needsKey: true }); return true; }
      const pr = v.parsed || {};
      try {
        const results = await opensubs.search(config.opensubsKey, { file: v.path, title: url.searchParams.get('q') || pr.show || pr.title || meta[v.id]?.title,
          year: pr.year, season: pr.season, episode: pr.episode, langs: url.searchParams.get('langs') || config.opensubsLangs || 'en' });
        send(res, 200, { results });
      } catch (e) { send(res, 502, { error: e.message }); }
      return true;
    }
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/opensubs$/.exec(p)) && method === 'POST') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (!canEditShared(session.user)) { send(res, 403, { error: "Your account can't change shared details." }); return true; } // the shared subtitles folder and OpenSubtitles quota
      if (!config.opensubsKey) { send(res, 400, { error: 'No OpenSubtitles key yet. An admin can add one in Settings → Movie & show info.' }); return true; }
      const { fileId, lang } = await readJson(req);
      if (!/^\d{1,12}$/.test(String(fileId))) { send(res, 400, { error: 'Bad subtitle id.' }); return true; }
      try {
        const r = await opensubs.download(config.opensubsKey, +fileId, path.join(SUBS_DIR, v.id), lang);
        console.log(`[subs] downloaded ${path.basename(r.file)} for ${v.name}`);
        send(res, 200, { ok: true, remaining: r.remaining });
      } catch (e) { send(res, 502, { error: e.message }); }
      return true;
    }
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/opensubs\/(\d{1,3})$/.exec(p)) && method === 'DELETE') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (!canEditShared(session.user)) { send(res, 403, { error: "Your account can't change shared details." }); return true; }
      const list = await opensubs.listDownloaded(path.join(SUBS_DIR, v.id));
      const x = list[+m[2]]; if (x) fs.rmSync(x.file, { force: true });
      send(res, 200, { ok: true }); return true;
    }

    // ---- black bars (for zoom / crop) ----
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/crop$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      const rec = meta[v.id] ||= {};
      if (rec.crop && rec.crop.mtime === v.mtime) { send(res, 200, rec.crop); return true; }
      const f = getFfmpeg(); if (!f) { send(res, 400, { error: 'ffmpeg is needed to find black bars.' }); return true; }
      const r = await cropDetect(f.path, v.path, rec.duration);
      if (!r) { send(res, 422, { error: 'Could not measure this video.' }); return true; }
      rec.crop = { ...r, mtime: v.mtime }; save('meta.json', meta);
      send(res, 200, rec.crop); return true;
    }

    // ---- per-video viewing choices of a user: subtitle timing (follows them to their other devices) ----
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/viewprefs$/.exec(p))) {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      const rec = ud(session.user).videos[v.id] ||= {};
      if (method === 'PUT') {
        const b = await readJson(req);
        if ('subOffset' in b) { const o = Math.round(Math.max(-60, Math.min(60, +b.subOffset || 0)) * 100) / 100; if (o) rec.subOffset = o; else delete rec.subOffset; }
        save('userdata.json', ctx.userdata);
      }
      send(res, 200, { subOffset: rec.subOffset || 0 }); return true;
    }

    // ---- up next (personal play queue) ----
    if (p === '/api/upnext' && method === 'GET') { send(res, 200, { ids: (ud(session.user).upnext || []).filter(id => seeVideo(id)) }); return true; }
    if (p === '/api/upnext' && method === 'PUT') {
      const { ids } = await readJson(req);
      if (!Array.isArray(ids)) { send(res, 400, { error: 'Expected a list.' }); return true; }
      const d = ud(session.user);
      d.upnext = [...new Set(ids.filter(id => /^[a-f0-9]{16}$/.test(id)))].slice(0, 500);
      save('userdata.json', ctx.userdata);
      sendTo(c => c.user === session.user && c.token !== session.token, 'upnext', { ids: d.upnext });
      send(res, 200, { ids: d.upnext }); return true;
    }
    return false;
  }

  return { handle, onClientGone, onClientConnect, listDownloadedSubs: id => opensubs.listDownloaded(path.join(SUBS_DIR, id)) };
}

module.exports = { createWatching };
