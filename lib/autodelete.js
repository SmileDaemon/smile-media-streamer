'use strict';
// Delete after watching (the user's request): each person can choose to have videos removed once they finish them.
//  - Setting per person (userdata[user].prefs.deleteAfter): 'off' (default) | 'chosen' (the videos they mark with
//    "Delete after I finish", userdata[user].deleteAfter = { id: true }) | 'all' (every video they finish).
//    "Finished" = watched past the credits (meta.autoMarks.credits) or, without those, to 92% of the length.
//  - Who may actually delete files: config.autoDelete.whoDeletes = 'everyone' (default: every account except kids
//    profiles, the user's decision) | 'admins'. Kids profiles never get the option (here and in lib/family.js's gate). For anyone who may not delete, finishing a marked video removes it from their own
//    library only (userdata[user].removed = { id: time }); the file stays for everyone else.
//  - An actual delete: the video leaves the owner's library at once (the "illusion of removal"), but the file is
//    kept while anyone else (another account here, a linked PC, a TV through DLNA or casting) is watching it or
//    has watched it in the last 24 hours, or has it in their Up next or a playlist; it goes to the Recycle Bin 24
//    hours after the last time anyone else watched it. Everyone else gets an announcement ("leaving on …",
//    offering to save a copy) through extrasCtx.announce('media-removed'); lib/announce.js hides it from accounts
//    that can't see the video. Linked PCs see the deadline in the shared library ("leaving").
//  - Never: a file outside the library folders, an external file, or a file that's open (streaming, converting,
//    VLC transcoding, copying to a linked PC, or marked busy by another module with markBusy(path)). "In use" is
//    checked again right before deleting.
//  - Pending deletions are kept in <data>\pending-deletes.json, so a restart neither loses nor rushes one.
const fs = require('fs');
const path = require('path');

// The SVV_TEST_* variables exist only for the automated tests (shorter waits, and test files deleted outright
// instead of filling the real Recycle Bin). Normal use never sets them.
const GRACE_MS = +process.env.SVV_TEST_AUTODELETE_GRACE_MS || 24 * 3600e3;
const ACTIVE_MS = +process.env.SVV_TEST_AUTODELETE_ACTIVE_MS || 3 * 60e3; // a stream or progress report this recent counts as "watching right now"
const SWEEP_MS = +process.env.SVV_TEST_AUTODELETE_SWEEP_MS || 5 * 60e3;
const FINISHED = 0.92;

function createAutoDelete(ctx) {
  const { send, readJson, getVideo, meta, ud, users, userdata, save, config, isAdmin, roleOf, titleOf, categoryOf, recycle,
    jobs, transcodes, playlistUsersWith, announce, sendTo, DATA, allVideos } = ctx;
  const FILE = path.join(DATA, 'pending-deletes.json');
  let state = { items: {}, activity: {} }; // items: id -> record; activity: id -> { who: time } (streams by anyone, not only accounts)
  try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); state = { items: j.items || {}, activity: j.activity || {} }; } catch {}
  const busyPaths = new Set();
  let saveT = null;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => {
    try { fs.writeFileSync(FILE + '.tmp', JSON.stringify(state)); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.warn(`[autodelete] could not save: ${e.message}`); }
  }, 200); };
  const log = (...a) => console.log('[autodelete]', ...a);
  const saveUd = () => save('userdata.json', userdata);
  const whoDeletes = () => config.autoDelete?.whoDeletes === 'admins' ? 'admins' : 'everyone';
  const isKid = u => roleOf(u) === 'kid';
  const mayDelete = u => !isKid(u) && (whoDeletes() === 'everyone' || isAdmin(u));
  const prefOf = u => { const p = ud(u).prefs?.deleteAfter; return ['chosen', 'all'].includes(p) ? p : 'off'; };
  const inLibrary = file => (config.dirs || []).some(d => { const r = path.relative(d, file); return r && !r.startsWith('..') && !path.isAbsolute(r); });

  // ---- activity: who watched what, when ----
  function touch(id, who) {
    if (!id || !who) return;
    const a = state.activity[id] ||= {};
    const was = a[who] || 0;
    a[who] = Date.now();
    if (state.items[id] || Date.now() - was > 60e3) persist(); // keep it across restarts (at most once a minute per viewer)
  }
  function touchPath(file, who) { const v = allVideos().find(x => x.path === file); if (v) touch(v.id, who); }
  // Forget activity older than the grace period (it can't matter any more).
  function prune() {
    const cut = Date.now() - GRACE_MS;
    for (const [id, a] of Object.entries(state.activity)) {
      for (const [w, t] of Object.entries(a)) if (t < cut) delete a[w];
      if (!Object.keys(a).length) delete state.activity[id];
    }
  }

  // The last time anyone other than the owner watched it (accounts here, linked PCs, TVs).
  function lastOthers(id, owner) {
    let t = 0;
    for (const u of Object.keys(users)) if (u !== owner) t = Math.max(t, ud(u).videos?.[id]?.watchedAt || 0);
    for (const [w, at] of Object.entries(state.activity[id] || {})) if (w !== owner) t = Math.max(t, at);
    return t;
  }
  // Someone else plans to watch it: in their Up next or in a playlist they have.
  function wantedByOthers(id, owner) {
    const who = [];
    for (const u of Object.keys(users)) if (u !== owner && (ud(u).upnext || []).includes(id)) who.push(u);
    for (const u of playlistUsersWith?.(id) || []) if (u !== owner && users[u]) who.push(u);
    return [...new Set(who)];
  }
  function deadlineOf(rec) {
    const last = lastOthers(rec.id, rec.owner);
    const base = Math.max(last, wantedByOthers(rec.id, rec.owner).length ? rec.hiddenAt : 0);
    return base ? base + GRACE_MS : rec.hiddenAt;
  }
  // Open right now: streaming, converting, transcoding, copying to a linked PC, or marked busy by another module.
  function busy(id) {
    const v = getVideo(id);
    if (v && busyPaths.has(v.path)) return 'busy';
    if (jobs?.has(id)) return 'converting';
    for (const j of transcodes?.values?.() || []) if (j.videoId === id) return 'transcoding';
    const recent = Object.values(state.activity[id] || {}).some(t => Date.now() - t < ACTIVE_MS);
    if (recent) return 'streaming';
    for (const u of Object.keys(users)) { const w = ud(u).videos?.[id]?.watchedAt; if (w && Date.now() - w < ACTIVE_MS) return 'streaming'; }
    return null;
  }

  // ---- what each account sees ----
  function hiddenFor(user, id) {
    if (!user) return false;
    if (state.items[id]?.owner === user) return true;
    return !!ud(user).removed?.[id];
  }

  // ---- finishing a video ----
  function finished(v, position) {
    const m = meta[v.id] || {}, dur = m.duration || 0;
    if (!dur || !(position > 0)) return false;
    const credits = m.autoMarks?.credits;
    if (credits && credits > dur * 0.5 && position >= credits) return true;
    return position / dur >= FINISHED;
  }
  async function onProgress(user, v, position) {
    if (!v || v.external) return;
    touch(v.id, user);
    if (isKid(user) || !finished(v, position)) return;
    const pref = prefOf(user), flagged = !!ud(user).deleteAfter?.[v.id];
    if (pref === 'off' || (pref === 'chosen' && !flagged)) return;
    if (hiddenFor(user, v.id)) return;
    await remove(user, v);
  }
  async function remove(user, v) {
    const d = ud(user);
    if (d.deleteAfter) delete d.deleteAfter[v.id];
    if (!mayDelete(user) || !inLibrary(v.path)) { // only from their own library
      (d.removed ||= {})[v.id] = Date.now(); saveUd();
      sendTo?.(c => c.user === user, 'autodelete', { id: v.id, removed: true });
      log(`${user}: removed ${v.name} from their library (the file stays)`);
      return { removed: true };
    }
    saveUd();
    const rec = state.items[v.id] = { id: v.id, path: v.path, owner: user, title: titleOf(v), category: categoryOf(v), hiddenAt: Date.now(), lastStreamEnd: lastOthers(v.id, user) || null, deadline: 0, announced: false };
    rec.deadline = deadlineOf(rec);
    persist();
    sendTo?.(c => c.user === user, 'autodelete', { id: v.id, pending: true, deadline: rec.deadline });
    if (rec.deadline > Date.now()) { // others are involved: tell them, with time to save a copy
      announce?.('media-removed', { id: v.id, title: rec.title, until: rec.deadline, owner: user });
      rec.announced = true; persist();
      log(`${user}: ${v.name} leaves their library now; the file goes ${new Date(rec.deadline).toLocaleString()} (others watched it or want to)`);
    } else log(`${user}: ${v.name} leaves their library; nobody else needs it, so the file goes now`);
    sweep().catch(() => {});
    return { pending: true, deadline: rec.deadline };
  }

  // ---- the actual deleting (to the Recycle Bin) ----
  let sweeping = false;
  async function sweep() {
    if (sweeping) return; sweeping = true;
    try {
      prune();
      for (const rec of Object.values(state.items)) {
        const v = getVideo(rec.id);
        if (!rec.path) { // moved (see moved()): take the new path once the rescan knows it, and delete nothing this pass
          if (v) { rec.path = v.path; delete rec.movedAt; persist(); }
          else if (Date.now() - (rec.movedAt || 0) > 864e5) { delete state.items[rec.id]; persist(); } // never came back: drop it, delete nothing
          continue;
        }
        if (!v || v.path !== rec.path || !fs.existsSync(rec.path)) { delete state.items[rec.id]; persist(); continue; } // moved away without notice, or already gone
        const dl = deadlineOf(rec);
        if (dl !== rec.deadline) { rec.deadline = dl; rec.lastStreamEnd = lastOthers(rec.id, rec.owner) || null; persist(); }
        if (Date.now() < rec.deadline) continue;
        const b = busy(rec.id); if (b) { rec.waiting = b; persist(); continue; } // open right now: try again later
        if (!inLibrary(rec.path) || v.external) { log(`not deleting ${rec.path}: it isn't in a library folder`); delete state.items[rec.id]; persist(); continue; }
        if (!users[rec.owner] || !mayDelete(rec.owner)) { delete state.items[rec.id]; persist(); continue; } // owner gone or no longer allowed
        if (Date.now() < deadlineOf(rec) || busy(rec.id)) continue; // checked once more right before deleting
        try {
          await (process.env.SVV_TEST_DELETE === 'unlink' ? fs.promises.unlink(rec.path) : recycle(rec.path));
          log(`moved to the Recycle Bin after watching: ${rec.path} (asked by ${rec.owner})`);
          delete state.items[rec.id]; delete state.activity[rec.id]; persist();
        } catch (e) { rec.error = e.message; persist(); log(`could not delete ${rec.path}: ${e.message}`); }
      }
    } finally { sweeping = false; }
  }
  setInterval(() => sweep().catch(() => {}), SWEEP_MS).unref?.();
  setTimeout(() => sweep().catch(() => {}), Math.min(60e3, SWEEP_MS)).unref?.();

  // For lib/peers.js: videos leaving this library, with their deadline (shown to linked PCs).
  const leavingOf = id => state.items[id] ? state.items[id].deadline : null;

  const publicRec = rec => ({ id: rec.id, title: rec.title, owner: rec.owner, deadline: rec.deadline, waiting: rec.waiting || null, error: rec.error || null });
  async function handle(req, res, { p, method, session }) {
    if (!p.startsWith('/api/autodelete')) return false;
    const user = session.user, d = ud(user);
    if (p === '/api/autodelete' && method === 'GET') {
      const removed = Object.entries(d.removed || {}).map(([id, at]) => { const v = getVideo(id); return v ? { id, title: titleOf(v), at } : null; }).filter(Boolean);
      // Videos leaving the library that this account can still see (so its details screen can say so).
      const leaving = {};
      for (const rec of Object.values(state.items)) if (rec.owner !== user && ctx.userCanSee(user, getVideo(rec.id) || {})) leaving[rec.id] = rec.deadline;
      send(res, 200, { available: !isKid(user), mode: prefOf(user), deletes: mayDelete(user), whoDeletes: whoDeletes(),
        flagged: Object.keys(d.deleteAfter || {}), removed, leaving,
        pending: Object.values(state.items).filter(r => isAdmin(user) || r.owner === user).map(publicRec) });
      return true;
    }
    if (isKid(user)) { send(res, 403, { error: 'Not available for kids profiles.' }); return true; }
    if (p === '/api/autodelete/pref' && method === 'POST') {
      const mode = (await readJson(req)).mode;
      if (!['off', 'chosen', 'all'].includes(mode)) { send(res, 400, { error: 'Unknown choice.' }); return true; }
      (d.prefs ||= {}).deleteAfter = mode; saveUd();
      send(res, 200, { mode }); return true;
    }
    if (p === '/api/autodelete/flag' && method === 'POST') {
      const b = await readJson(req), v = getVideo(String(b.id || ''));
      if (!v || !ctx.userCanSee(user, v)) { send(res, 404, { error: 'Video not found.' }); return true; }
      d.deleteAfter ||= {};
      if (b.on) d.deleteAfter[v.id] = true; else delete d.deleteAfter[v.id];
      if (b.on && prefOf(user) === 'off') (d.prefs ||= {}).deleteAfter = 'chosen'; // marking one turns the feature on for marked videos
      saveUd();
      send(res, 200, { on: !!d.deleteAfter[v.id], mode: prefOf(user) }); return true;
    }
    // Put it back: a personal removal, or (owner or admin) a deletion that hasn't happened yet.
    if (p === '/api/autodelete/restore' && method === 'POST') {
      const id = String((await readJson(req)).id || '');
      let did = false;
      if (d.removed?.[id]) { delete d.removed[id]; saveUd(); did = true; }
      const rec = state.items[id];
      if (rec && (rec.owner === user || isAdmin(user))) { delete state.items[id]; persist(); did = true; log(`${user} kept ${rec.path}`); }
      send(res, did ? 200 : 404, did ? { ok: true } : { error: 'Nothing to put back.' }); return true;
    }
    if (p === '/api/autodelete/config' && method === 'POST') {
      if (!isAdmin(user)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      const w = (await readJson(req)).whoDeletes;
      if (!['admins', 'everyone'].includes(w)) { send(res, 400, { error: 'Unknown choice.' }); return true; }
      (config.autoDelete ||= {}).whoDeletes = w; save('config.json', config); // not set up front: a restored backup replaces the settings
      send(res, 200, { whoDeletes: w }); return true;
    }
    return false;
  }

  // A file was renamed or moved (server.js migrateId, before the rescan): keep its pending deletion and its viewing
  // history under the new id, so the deadline (24 h after anyone else last watched) carries over unchanged. The new
  // path is filled in by the next sweep, which deletes nothing in that pass; the usual checks (inLibrary, busy,
  // deadline) run again after that.
  function moved(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    let changed = false;
    if (state.activity[oldId]) { state.activity[newId] = { ...(state.activity[newId] || {}), ...state.activity[oldId] }; delete state.activity[oldId]; changed = true; }
    const rec = state.items[oldId];
    if (rec) { delete state.items[oldId]; state.items[newId] = { ...rec, id: newId, path: null, movedAt: Date.now() }; changed = true; }
    if (changed) persist();
  }

  return { handle, onProgress, touch, touchPath, hiddenFor, leavingOf, sweep, moved,
    markBusy: file => busyPaths.add(file), unmarkBusy: file => busyPaths.delete(file) };
}

module.exports = { createAutoDelete };
