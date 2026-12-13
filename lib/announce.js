'use strict';
// Announcements: system messages to everyone who shares this library (the accounts on this PC, and, relayed by
// lib/peers.js, the people on linked PCs).
//  - user-joined    a new account was made (never for kids profiles)
//  - media-added    new videos in the library, grouped (never Adult or hidden; each person only sees the ones
//                   their account may watch)
//  - media-removed  a video is leaving the library, with the deadline and an offer to save a copy
//                   (posted by the delete-after-watching feature)
//  - message        written by an admin
//  - remote         an announcement relayed from a linked PC
// Other modules post with extrasCtx.announce(kind, data). lib/peers.js can forward them with
// extrasCtx.onAnnounce(fn) and bring announcements from linked PCs in with extrasCtx.ingestRemote(peerName, item).
// Stored in <data>/announcements.json (newest 300); per-user read state in userdata[user].ann.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KINDS = new Set(['user-joined', 'media-added', 'media-removed', 'message', 'remote']);
const MAX = 300;

function createAnnouncements(ctx) {
  const { send, readJson, getVideo, canSee, meta, ud, allVideos, isAdmin, sendTo, users, roleOf, categoryOf, titleOf, DATA } = ctx;
  const FILE = path.join(DATA, 'announcements.json');
  let items = []; try { items = JSON.parse(fs.readFileSync(FILE, 'utf8')).items || []; } catch {}
  let saveT = null;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(FILE + '.tmp', JSON.stringify({ items })); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.warn(`[announce] could not save: ${e.message}`); } }, 300); };
  const listeners = new Set();
  const sessionOf = user => ({ user, token: '', s: { adultUnlocked: false } });
  const shareable = v => v && !v.external && categoryOf(v) !== 'adult' && !meta[v.id]?.hidden;

  // What one user may see of an announcement (null = nothing): media lists are cut to what their account may watch.
  function viewFor(user, it) {
    const role = roleOf(user);
    if (role === 'guest') return null;
    const muted = ud(user).prefs?.annMute || [];
    if (muted.includes(it.kind)) return null;
    if (it.kind === 'media-added') {
      const vids = (it.data.ids || []).map(getVideo).filter(v => shareable(v) && canSee(sessionOf(user), v));
      if (!vids.length) return null;
      return { ...it, data: { ...it.data, ids: vids.map(v => v.id), titles: vids.slice(0, 12).map(titleOf), count: vids.length } };
    }
    if (it.kind === 'media-removed' && it.data.id) {
      const v = getVideo(it.data.id);
      // Once the file is gone there's nothing left to save, and nobody can check any more who may see its title (an Adult
      // one must not reach a kid), so the notice ends there. Hidden videos aren't announced, as with media-added.
      if (!v || meta[v.id]?.hidden || !canSee(sessionOf(user), v)) return null;
      if (it.data.owner === user) return null; // the owner chose to remove it; they don't need the notice
    }
    if (it.kind === 'user-joined' && it.data.user === user) return null;
    return it;
  }
  function push(it) {
    for (const c of ctx.clients()) {
      const view = viewFor(c.user, it);
      if (view) { try { c.res.write(`event: announcement\ndata: ${JSON.stringify(view)}\n\n`); } catch {} }
    }
  }
  function add(kind, data = {}, extra = {}) {
    if (!KINDS.has(kind)) throw new Error('Unknown announcement kind: ' + kind);
    const it = { id: crypto.randomBytes(6).toString('hex'), kind, at: Date.now(), data, ...extra };
    items.unshift(it); if (items.length > MAX) items.length = MAX;
    persist(); push(it);
    for (const fn of listeners) { try { fn(it); } catch (e) { console.warn(`[announce] listener: ${e.message}`); } }
    console.log(`[announce] ${kind}${data.user ? ' ' + data.user : ''}${data.ids ? ` (${data.ids.length} video${data.ids.length > 1 ? 's' : ''})` : ''}${data.title ? ': ' + data.title : ''}`);
    return it;
  }

  // ---- automatic: new accounts and new videos (compared with what was seen before; the first look only remembers) ----
  let knownUsers = null, knownVideos = null, pendingMedia = new Set(), mediaT = null;
  const announced = new Set(); // video ids already announced (another module may also post them)
  for (const it of items) if (it.kind === 'media-added') for (const id of it.data.ids || []) announced.add(id);
  function checkUsers() {
    const names = Object.keys(users);
    if (!knownUsers) { knownUsers = new Set(names); return; }
    for (const n of names) if (!knownUsers.has(n)) {
      knownUsers.add(n);
      const role = roleOf(n);
      if (role !== 'kid' && role !== 'guest') add('user-joined', { user: n, display: users[n]?.displayName || n });
    }
    for (const n of [...knownUsers]) if (!users[n]) knownUsers.delete(n);
  }
  function queueMedia(ids) {
    for (const id of ids) if (!announced.has(id)) pendingMedia.add(id);
    clearTimeout(mediaT);
    mediaT = setTimeout(flushMedia, 90e3); // gather a batch (a folder being copied in) into one announcement
  }
  function flushMedia() {
    const ids = [...pendingMedia].filter(id => shareable(getVideo(id)));
    pendingMedia = new Set();
    if (!ids.length) return;
    ids.forEach(id => announced.add(id));
    add('media-added', { ids });
  }
  function checkVideos() {
    const vids = allVideos();
    if (!knownVideos) { knownVideos = new Set(vids.map(v => v.id)); return; }
    const fresh = vids.filter(v => !knownVideos.has(v.id)).map(v => v.id);
    for (const v of vids) knownVideos.add(v.id);
    if (fresh.length) queueMedia(fresh);
  }
  setTimeout(() => { checkUsers(); checkVideos(); }, 15e3).unref();
  setInterval(() => { checkUsers(); checkVideos(); }, 30e3).unref();
  ctx.onBroadcast('library', () => setTimeout(checkVideos, 3000));

  // ---- hooks for other modules ----
  function announce(kind, data = {}) {
    if (kind === 'media-added') { queueMedia(data.ids || []); return null; } // batched and de-duplicated
    return add(kind, data);
  }
  const onAnnounce = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  // Buttons on an announcement from another PC may only open this app's linked-PC pages: a path starting with
  // /api/peers/, with no "\" (browsers read it as "/"), no "//", no control characters or spaces. Anything else is dropped.
  const SAFE_HREF = /^\/api\/peers\/[A-Za-z0-9._~\-\/?=&%]{0,300}$/;
  function safeActions(actions) {
    if (!Array.isArray(actions)) return [];
    return actions.slice(0, 3).filter(a => a && typeof a.href === 'string' && SAFE_HREF.test(a.href) && !a.href.includes('//') && typeof a.label === 'string' && a.label.trim())
      .map(a => ({ href: a.href, label: a.label.replace(/[\x00-\x1f]/g, '').trim().slice(0, 40) }));
  }
  // An announcement from a linked PC (lib/peers.js): shown as "remote", with the PC's name
  function ingestRemote(peerName, item) {
    if (!item || !KINDS.has(item.kind) || item.kind === 'remote') return null;
    const text = String(item.text || '').slice(0, 400);
    if (!text) return null;
    return add('remote', { peer: String(peerName || 'Another PC').slice(0, 60), originalKind: item.kind, text, actions: safeActions(item.actions) });
  }
  // A plain-text line for relaying an announcement to linked PCs (no ids that only mean something here)
  function textOf(it) {
    const d = it.data || {};
    if (it.kind === 'user-joined') return `${d.display || d.user} joined.`;
    if (it.kind === 'media-added') { const vids = (d.ids || []).map(getVideo).filter(shareable); return vids.length ? `New: ${vids.slice(0, 5).map(titleOf).join(', ')}${vids.length > 5 ? ` and ${vids.length - 5} more` : ''}.` : ''; }
    if (it.kind === 'media-removed') return `“${d.title}” is leaving the library${d.until ? ` on ${new Date(d.until).toLocaleString()}` : ''}. Save a copy before then if you want to keep it.`;
    if (it.kind === 'message') return `${d.title ? d.title + ': ' : ''}${d.body || ''}`;
    return d.text || '';
  }

  async function handle(req, res, { url, p, method, session }) {
    let m;
    if (!p.startsWith('/api/announcements')) return false;
    const me = session.user, a = ud(me).ann ||= { seenAt: 0, dismissed: [] };
    if (p === '/api/announcements' && method === 'GET') {
      const list = items.filter(it => !a.dismissed.includes(it.id)).map(it => viewFor(me, it)).filter(Boolean).slice(0, 100);
      send(res, 200, { items: list, unread: list.filter(it => it.at > (a.seenAt || 0)).length, seenAt: a.seenAt || 0, mute: ud(me).prefs?.annMute || [] });
      return true;
    }
    if (p === '/api/announcements/seen' && method === 'POST') { a.seenAt = Date.now(); ctx.save('userdata.json', ctx.userdata); send(res, 200, { ok: true }); return true; }
    if (p === '/api/announcements/dismiss' && method === 'POST') {
      const { id, all } = await readJson(req);
      if (all) a.dismissed = items.map(it => it.id).slice(0, MAX);
      else if (typeof id === 'string') a.dismissed = [id, ...a.dismissed.filter(x => x !== id)].slice(0, MAX);
      ctx.save('userdata.json', ctx.userdata); send(res, 200, { ok: true }); return true;
    }
    if (p === '/api/announcements/mute' && method === 'POST') {
      const { kinds } = await readJson(req);
      const d = ud(me); d.prefs.annMute = (Array.isArray(kinds) ? kinds : []).filter(k => KINDS.has(k) && k !== 'message'); // admin messages always arrive
      ctx.save('userdata.json', ctx.userdata); send(res, 200, { mute: d.prefs.annMute }); return true;
    }
    if (p === '/api/announcements' && method === 'POST') { // an admin writes one
      if (!isAdmin(me)) { send(res, 403, { error: 'Only an admin can send announcements.' }); return true; }
      const b = await readJson(req);
      const title = String(b.title || '').trim().slice(0, 100), body = String(b.body || '').trim().slice(0, 1000);
      if (!title && !body) { send(res, 400, { error: 'Write something first.' }); return true; }
      send(res, 200, add('message', { title, body, from: me })); return true;
    }
    if ((m = /^\/api\/announcements\/([a-f0-9]{12})$/.exec(p)) && method === 'DELETE') { // admin removes one for everyone
      if (!isAdmin(me)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      items = items.filter(it => it.id !== m[1]); persist();
      send(res, 200, { ok: true }); return true;
    }
    send(res, 404, { error: 'Not found.' }); return true;
  }

  // The person's unread announcements as plain text, for the Android app's background check (/api/alerts, which has
  // only an alerts-only token): the same per-user filtering as the Announcements page (viewFor), nothing dismissed.
  function unreadFor(user, limit = 20) {
    const a = ud(user).ann || { seenAt: 0, dismissed: [] };
    return items.filter(it => !(a.dismissed || []).includes(it.id) && it.at > (a.seenAt || 0))
      .map(it => viewFor(user, it)).filter(Boolean).slice(0, limit)
      .map(it => ({ id: it.id, kind: it.kind, at: it.at, text: textOf(it), ...(it.kind === 'media-removed' && it.data?.id ? { videoId: it.data.id } : {}) })).filter(x => x.text);
  }
  return { handle, announce, onAnnounce, ingestRemote, textOf, viewFor, unreadFor };
}

module.exports = { createAnnouncements };
