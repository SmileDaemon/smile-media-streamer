'use strict';
// Server side of the maintenance features (admin only):
//  - Scheduled backups: daily or weekly, to <data>\backups by default (or a folder the admin picks), keeping the last N
//  - Library health check: damaged or unplayable files (ffprobe, optionally a short decode test) and nearly-full drives
//  - Overnight conversions: phone copies / MP4 conversions queued to run inside a time window (default 01:00–07:00)
//  - Log viewer: recent server messages (lib/logbuffer.js)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');
const logbuffer = require('./logbuffer');

const BACKUP_RE = /^smile-(?:media-streamer|video-viewer)-backup-\d{4}-\d{2}-\d{2}-\d{4}\.json$/;
// newest first, by the date in the name: the app was renamed, so names start with either prefix
const newestFirst = names => names.filter(n => BACKUP_RE.test(n)).sort((a, b) => b.split('-backup-')[1].localeCompare(a.split('-backup-')[1]) || b.localeCompare(a));

function createMaintenance(ctx) {
  const { send, readJson, config, save, DATA, allVideos, getVideo, getFfmpeg, mediaInfo, broadcast, onBroadcast, selfRequest, isAdmin, dirs } = ctx;
  // The overnight list holds titles (Adult ones too), so every window just hears that it changed (kids' windows too),
  // and asks GET /api/maint/night, which answers with the jobs that person can see.
  const tellQueue = () => broadcast('nightqueue', { changed: true });
  const queueFor = (session, admin) => { const ok = q => admin || ctx.canSeeId(session, q.id); return { queue: queue.filter(ok), running: running && ok(running) ? running : null }; };
  const seen = ctx.broadcastSeen || broadcast; // file names only to windows that can see the video
  const meta = ctx.meta;
  const defaultBackupDir = path.join(DATA, 'backups');
  const loadJson = (name, fb) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8')); } catch { return fb; } };
  const writeJson = (name, obj) => { const f = path.join(DATA, name); fs.writeFileSync(f + '.tmp', JSON.stringify(obj, null, 2)); fs.renameSync(f + '.tmp', f); };

  // ---------------- scheduled backups ----------------
  const bk = () => (config.backup ||= { enabled: false, every: 'daily', keep: 7, folder: '' });
  const backupDir = () => bk().folder || defaultBackupDir;
  async function runBackup(reason = 'scheduled') {
    const dir = backupDir();
    await fsp.mkdir(dir, { recursive: true });
    const d = new Date(), pad = n => String(n).padStart(2, '0');
    const name = `smile-media-streamer-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    const file = path.join(dir, name);
    await fsp.writeFile(file + '.tmp', ctx.backupJson());
    await fsp.rename(file + '.tmp', file);
    // optional: thumbnails and posters, copied into a folder next to the backup file ("<name>-images")
    if (bk().images) {
      const imgDir = file.replace(/\.json$/, '-images');
      for (const sub of ['thumbs', 'posters']) {
        try { await fsp.cp(path.join(DATA, sub), path.join(imgDir, sub), { recursive: true, force: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    }
    bk().last = Date.now(); bk().lastFile = file; delete bk().lastError; save('config.json', config);
    // keep only the newest N of OUR backup files in that folder (and their image folders)
    const keep = Math.max(1, Math.min(365, +bk().keep || 7));
    const mine = newestFirst(await fsp.readdir(dir));
    for (const old of mine.slice(keep)) {
      await fsp.rm(path.join(dir, old), { force: true });
      await fsp.rm(path.join(dir, old.replace(/\.json$/, '-images')), { recursive: true, force: true });
    }
    console.log(`[backup] ${reason} backup saved: ${file}`);
    return file;
  }
  async function listBackups() {
    try {
      const dir = backupDir();
      const names = newestFirst(await fsp.readdir(dir));
      return Promise.all(names.map(async n => { const st = await fsp.stat(path.join(dir, n)); return { name: n, size: st.size, time: st.mtimeMs, images: fs.existsSync(path.join(dir, n.replace(/\.json$/, '-images'))) }; }));
    } catch { return []; }
  }
  function backupDue() {
    const b = bk(); if (!b.enabled) return false;
    const every = b.every === 'weekly' ? 7 * 86400e3 : 86400e3;
    return !b.last || Date.now() - b.last >= every - 5 * 60e3;
  }

  // ---------------- drives & health ----------------
  async function disks() {
    const roots = new Map();
    for (const d of dirs()) {
      const root = path.parse(path.resolve(d)).root || d; // one entry per drive
      if (roots.has(root)) continue;
      try {
        const s = await fsp.statfs(d);
        const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
        roots.set(root, { drive: root, total, free, low: free < 20e9 || free / total < 0.1 });
      } catch { roots.set(root, { drive: root, error: 'Not reachable' }); }
    }
    try { const s = await fsp.statfs(DATA); const total = s.blocks * s.bsize, free = s.bavail * s.bsize; const root = path.parse(DATA).root;
      if (!roots.has(root)) roots.set(root, { drive: root, total, free, low: free < 5e9 || free / total < 0.05, appData: true }); else roots.get(root).appData = true; } catch {}
    return [...roots.values()];
  }
  let health = loadJson('health.json', null), healthJob = null;
  function decodeTest(ffmpeg, file, at) {
    return new Promise(resolve => {
      const p = spawn(ffmpeg, ['-hide_banner', '-v', 'error', '-ss', String(at), '-i', file, '-t', '4', '-f', 'null', '-'], { windowsHide: true });
      let err = '';
      const t = setTimeout(() => p.kill(), 60000);
      p.stderr.on('data', d => { if (err.length < 2000) err += d; });
      p.on('error', () => { clearTimeout(t); resolve(null); });
      p.on('close', code => { clearTimeout(t); resolve(code !== 0 ? (err.trim().split('\n')[0] || 'could not be decoded') : (err.trim() ? err.trim().split('\n')[0] : null)); });
    });
  }
  async function runHealth(deep) {
    const f = getFfmpeg(), probePath = f && mediaInfo.ffprobePath(f.path);
    const vids = allVideos();
    const problems = []; let checked = 0, last = 0;
    healthJob = { progress: 0, total: vids.length, cancelled: false };
    broadcast('health', { progress: 0, total: vids.length });
    for (const v of vids) {
      if (healthJob.cancelled) break;
      // kind says which one-click repair fits: 'container' → copy the streams into a fresh file (remux), 'decode' → convert
      let issue = null, kind = null;
      try {
        const st = await fsp.stat(v.path);
        if (st.size < 1024) { issue = 'The file is empty or almost empty.'; kind = 'empty'; }
        else if (probePath) {
          const pr = await mediaInfo.probe(probePath, v.path);
          if (!pr) { issue = "Can't be read: the file may be damaged or not a video."; kind = 'container'; }
          else if (!pr.video && !pr.audio.length) { issue = 'Has no video or audio streams.'; kind = 'container'; }
          else if (!pr.video) { issue = 'Has sound but no picture.'; kind = 'other'; }
          else if (!pr.duration) { issue = "Its length can't be determined (often an unfinished download)."; kind = 'container'; }
          else if (deep) {
            const e = await decodeTest(f.path, v.path, Math.max(0, Math.round(pr.duration * 0.5)));
            if (e) { issue = `Errors while decoding: ${e.slice(0, 200)}`; kind = 'decode'; }
          }
        }
      } catch (e) { issue = e.code === 'ENOENT' ? 'The file is missing.' : `Can't be opened: ${e.message}`; kind = 'missing'; }
      if (issue) problems.push({ id: v.id, name: v.name, folder: path.dirname(v.path), issue, kind });
      checked++;
      healthJob.progress = checked / vids.length;
      if (Date.now() - last > 800) { last = Date.now(); broadcast('health', { progress: healthJob.progress, total: vids.length, checked }); }
    }
    health = { at: Date.now(), deep: !!deep, checked, total: vids.length, problems, ffprobe: !!probePath, cancelled: healthJob.cancelled, scheduled: !!healthJob.scheduled };
    writeJson('health.json', health);
    hc().last = Date.now(); save('config.json', config);
    console.log(`[health] checked ${checked} files${deep ? ' (with decode test)' : ''}: ${problems.length} problem(s)`);
    healthJob = null;
    broadcast('health', { done: true, problems: problems.length, checked });
  }
  // 14. scheduled checks (weekly by default; "thorough" adds the decode test) and one-click repairs
  const hc = () => (config.healthCheck ||= { every: 'weekly', deep: false });
  function healthDue() {
    const h = hc(); if (h.every === 'off' || healthJob) return false;
    const every = h.every === 'daily' ? 864e5 : h.every === 'monthly' ? 30 * 864e5 : 7 * 864e5;
    const last = h.last || health?.at || 0;
    return Date.now() - last >= every - 5 * 60e3;
  }
  function startHealth(deep, scheduled) {
    runHealth(!!deep).catch(e => { healthJob = null; console.warn(`[health] ${e.message}`); broadcast('health', { error: e.message }); });
    if (healthJob) healthJob.scheduled = !!scheduled;
  }
  const repairs = new Map(); // videoId -> { how, progress }
  // copy every stream into a new container without re-encoding; fixes broken indexes, missing lengths, bad headers
  function remux(ffmpeg, input, output) {
    return new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, ['-hide_banner', '-v', 'error', '-y', '-err_detect', 'ignore_err', '-fflags', '+genpts+discardcorrupt', '-i', input,
        '-map', '0', '-c', 'copy', '-ignore_unknown', ...(/\.mp4$/i.test(output) ? ['-movflags', '+faststart'] : []), output], { windowsHide: true });
      let err = ''; p.stderr.on('data', d => { if (err.length < 4000) err += d; });
      const t = setTimeout(() => p.kill(), 3 * 3600e3);
      p.on('error', e => { clearTimeout(t); reject(e); });
      p.on('close', code => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(err.trim().split('\n').pop() || `ffmpeg exited with ${code}`)); });
    });
  }
  function freeName(file) {
    for (let i = 1; ; i++) { const f = file.replace(/(\.[^.]+)$/, `${i === 1 ? ' (repaired)' : ` (repaired ${i})`}$1`); if (!fs.existsSync(f)) return f; }
  }
  async function repair(v, user) { // the source is read the whole time: delete after watching waits (lib/autodelete.js)
    const ad = ctx.autoDelete; ad?.markBusy(v.path);
    try { return await repairNow(v, user); } finally { ad?.unmarkBusy(v.path); }
  }
  async function repairNow(v, user) {
    const f = getFfmpeg(); if (!f) throw new Error('ffmpeg is needed (Settings → Tools).');
    // MP4-family files stay MP4; everything else goes into MKV, which accepts any codec
    const out = freeName(v.path.replace(/\.[^.]+$/, /\.(mp4|m4v|mov)$/i.test(v.path) ? '.mp4' : '.mkv'));
    const tmp = out.replace(/(\.[^.]+)$/, '.repairing$1');
    repairs.set(v.id, { how: 'remux' }); broadcast('repair', { id: v.id, running: true });
    try {
      await remux(f.path, v.path, tmp);
      await fsp.rename(tmp, out);
      // tags, title, grouping and section carry over to the repaired copy (the original is kept)
      const { thumb, quality, ...keep } = meta[v.id] || {};
      const newId = ctx.videoIdOf?.(out); if (newId) { meta[newId] = { ...keep }; save('meta.json', meta); }
      console.log(`[health] repaired ${v.name} → ${path.basename(out)} (by ${user})`);
      if (health) { health.problems = health.problems.filter(p => p.id !== v.id); writeJson('health.json', health); }
      seen('repair', { id: v.id, done: true, output: path.basename(out) }, v);
      ctx.rescan?.();
    } catch (e) {
      fs.rm(tmp, { force: true }, () => {});
      seen('repair', { id: v.id, error: e.message }, v);
      throw e;
    } finally { repairs.delete(v.id); }
  }

  // warn admins about nearly-full drives (checked at start and every 6 hours)
  let lastDiskWarn = '';
  async function checkDisks() {
    const low = (await disks()).filter(d => d.low);
    const key = low.map(d => d.drive).join(',');
    if (low.length && key !== lastDiskWarn) console.warn(`[disk] nearly full: ${low.map(d => `${d.drive} (${Math.round(d.free / 1e9)} GB free)`).join(', ')}`);
    lastDiskWarn = key;
    if (low.length) broadcast('diskwarn', { drives: low });
  }

  // ---------------- overnight conversions ----------------
  const night = () => (config.night ||= { start: '01:00', end: '07:00' });
  let queue = loadJson('nightqueue.json', []); // [{ id, kind: 'convert'|'phone', user, added, title }]
  const saveQueue = () => writeJson('nightqueue.json', queue);
  let running = null; // { id, kind }
  const minutes = s => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
  function inWindow(now = new Date()) {
    const a = minutes(night().start), b = minutes(night().end); if (a == null || b == null) return false;
    const t = now.getHours() * 60 + now.getMinutes();
    return a <= b ? t >= a && t < b : t >= a || t < b; // window can cross midnight
  }
  // 16. job kinds: convert / phone (finish through their broadcasts), and storyboard / intro / quality (finish when
  // their request does). The queue can be paused and reordered; the PC is kept awake while a job runs.
  const KINDS = { convert: 'convert to MP4', phone: 'phone copy', storyboard: 'seek previews', intro: 'find intros & credits', quality: 'quality check' };
  const waiters = new Map(); // broadcast type -> [fn]
  const waitFor = (type, pred, ms) => new Promise(resolve => {
    const list = waiters.get(type) || []; waiters.set(type, list);
    const fn = d => { if (pred(d)) { clearTimeout(t); list.splice(list.indexOf(fn), 1); resolve(d); } };
    const t = setTimeout(() => { list.splice(list.indexOf(fn), 1); resolve({ error: 'timed out' }); }, ms);
    list.push(fn);
  });
  onBroadcast('introdetect', d => { for (const fn of [...(waiters.get('introdetect') || [])]) fn(d); });
  async function runSyncJob(job) { // resolves { error? }
    if (job.kind === 'storyboard') { const r = await selfRequest(job.user, 'GET', `/api/videos/${job.id}/storyboard?wait=1`); return r.status === 200 ? {} : { error: r.body?.error || `status ${r.status}` }; }
    if (job.kind === 'quality') { const r = await selfRequest(job.user, 'POST', '/api/library/quality/recheck', { ids: [job.id] }); return r.status === 200 ? {} : { error: r.body?.error || `status ${r.status}` }; }
    if (job.kind === 'intro') {
      for (let tries = 0; tries < 30; tries++) { // another show may be being checked: wait for it
        const done = waitFor('introdetect', d => d.done || d.error, 3 * 3600e3);
        const r = await selfRequest(job.user, 'POST', '/api/introdetect', { ids: job.ids || [job.id] });
        if (r.status === 202) { const d = await done; return d.error ? { error: d.error } : {}; }
        if (r.status !== 409) return { error: r.body?.error || `status ${r.status}` };
        await new Promise(res => setTimeout(res, 60e3));
      }
      return { error: 'intro detection stayed busy' };
    }
    return { error: 'Unknown job.' };
  }
  let forced = false; // "Start now anyway": keep going through the whole list, not just one job
  async function pumpNight(force) {
    if (force) forced = true;
    if (!queue.length || night().paused) forced = false;
    force = force || forced;
    if (running || !queue.length || night().paused || !(force || inWindow())) { if (!running) keepAwake(false); return; }
    const job = queue[0];
    const v = getVideo(job.id);
    if (!v) { queue.shift(); saveQueue(); return pumpNight(force); }
    running = { id: job.id, kind: job.kind, started: Date.now() };
    keepAwake(true);
    tellQueue();
    if (!['convert', 'phone'].includes(job.kind)) {
      console.log(`[night] started ${KINDS[job.kind] || job.kind}: ${job.title || v.name}`);
      const r = await runSyncJob(job).catch(e => ({ error: e.message }));
      if (r.error) console.warn(`[night] ${KINDS[job.kind] || job.kind} failed for ${job.title || v.name}: ${r.error}`);
      return jobFinished(job.id, job.kind, r.error);
    }
    const url = job.kind === 'phone' ? `/api/videos/${job.id}/offline` : `/api/videos/${job.id}/convert`;
    const r = await selfRequest(job.user, 'POST', url, {}).catch(e => ({ status: 0, body: { error: e.message } }));
    if (r.status !== 202 && r.status !== 409) { // 409: already running (started by hand) — wait for it like ours
      console.warn(`[night] could not start ${job.kind} for ${v.name}: ${r.body?.error || r.status}`);
      queue.shift(); saveQueue(); running = null;
      tellQueue();
      return pumpNight(force);
    }
    console.log(`[night] started ${job.kind === 'phone' ? 'phone copy' : 'conversion'}: ${v.name}`);
  }
  function jobFinished(id, kind, error) {
    if (!running || running.id !== id || running.kind !== kind) return;
    queue = queue.filter(q => !(q.id === id && q.kind === kind)); saveQueue();
    running = null;
    tellQueue();
    setTimeout(() => pumpNight(false), 3000);
  }
  // keep the PC from sleeping while a job runs: Electron's power-save blocker in the desktop app, otherwise
  // a small PowerShell helper that holds SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) until it is stopped
  let awake = null;
  function keepAwake(on) {
    if (!!on === !!awake) return;
    if (!on) {
      try { if (awake.electron != null) require('electron').powerSaveBlocker.stop(awake.electron); else awake.proc?.kill(); } catch {}
      awake = null; console.log('[night] the PC may sleep again'); return;
    }
    try {
      if (process.versions.electron) { awake = { electron: require('electron').powerSaveBlocker.start('prevent-app-suspension') }; }
      else if (process.platform === 'win32') {
        const ps = 'Add-Type -Namespace SVV -Name P -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);\';' +
          ' [SVV.P]::SetThreadExecutionState([uint32]"0x80000001") | Out-Null; while ($true) { Start-Sleep -Seconds 60 }';
        awake = { proc: spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, stdio: 'ignore' }) };
        awake.proc.on('error', () => {}); awake.proc.unref?.();
      } else awake = {};
      console.log('[night] keeping the PC awake while jobs run');
    } catch (e) { awake = null; console.warn(`[night] can't keep the PC awake: ${e.message}`); }
  }
  process.on('exit', () => { try { awake?.proc?.kill(); } catch {} });
  onBroadcast('convert', d => { if (d.done || d.error) jobFinished(d.id, 'convert'); });
  onBroadcast('offline', d => { if (d.done || d.error) jobFinished(d.id, 'phone'); });

  // ---------------- timers ----------------
  const tick = () => {
    if (backupDue()) runBackup().catch(e => { bk().lastError = e.message; save('config.json', config); console.warn(`[backup] scheduled backup failed: ${e.message}`); });
    pumpNight(false);
    if (healthDue()) { console.log('[health] scheduled library check'); startHealth(hc().deep, true); }
  };
  setTimeout(tick, 60e3).unref(); setInterval(tick, 5 * 60e3).unref();
  setTimeout(() => checkDisks().catch(() => {}), 30e3).unref(); setInterval(() => checkDisks().catch(() => {}), 6 * 3600e3).unref();

  async function handle(req, res, { url, p, method, session }) {
    if (!p.startsWith('/api/maint/')) return false;
    const admin = isAdmin(session.user);
    // queueing your own overnight conversions is allowed for editors; everything else is admin-only
    if (p === '/api/maint/night' && method === 'GET') { send(res, 200, { ...night(), inWindow: inWindow(), ...queueFor(session, admin), kinds: KINDS }); return true; }
    if (p === '/api/maint/night/add' && method === 'POST') {
      const { id, kind, ids } = await readJson(req);
      const v = getVideo(id); if (!v || !ctx.canSeeId(session, id)) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (!KINDS[kind]) { send(res, 400, { error: 'Unknown job.' }); return true; }
      if (['convert', 'intro'].includes(kind) && !ctx.canEditShared(session.user)) { send(res, 403, { error: "Your account can't do that." }); return true; }
      if (!getFfmpeg()) { send(res, 400, { error: 'ffmpeg is needed (Settings → Tools).' }); return true; }
      const showIds = kind === 'intro' && Array.isArray(ids) ? ids.filter(x => ctx.canSeeId(session, x)).slice(0, 60) : null;
      if (kind === 'intro' && (!showIds || showIds.length < 2)) { send(res, 400, { error: 'Needs at least two episodes of the same show.' }); return true; }
      const ep = kind === 'intro' ? getVideo(showIds[0]) || v : v;
      const title = kind === 'intro' ? `${meta[ep.id]?.series || ep.parsed?.title || ctx.titleOf(ep)} (${showIds.length} episodes)` : ctx.titleOf(v);
      if (!queue.some(q => q.id === id && q.kind === kind)) queue.push({ id, kind, user: session.user, added: Date.now(), title, ...(showIds ? { ids: showIds } : {}) });
      saveQueue(); tellQueue();
      send(res, 200, { ...queueFor(session, admin), inWindow: inWindow(), ...night() }); return true;
    }
    if (p === '/api/maint/night/remove' && method === 'POST') {
      const { id, kind } = await readJson(req);
      const mineOrAdmin = q => admin || q.user === session.user;
      queue = queue.filter(q => !(q.id === id && q.kind === kind && mineOrAdmin(q) && !(running && running.id === id && running.kind === kind)));
      saveQueue(); tellQueue();
      send(res, 200, { queue: queueFor(session, admin).queue }); return true;
    }
    if (!admin) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
    // reorder: move a waiting job up or down (the running one stays first)
    if (p === '/api/maint/night/move' && method === 'POST') {
      const { id, kind, dir } = await readJson(req);
      const i = queue.findIndex(q => q.id === id && q.kind === kind), j = i + (dir < 0 ? -1 : 1);
      const locked = q => running && q && q.id === running.id && q.kind === running.kind;
      if (i >= 0 && j >= 0 && j < queue.length && !locked(queue[i]) && !locked(queue[j])) { [queue[i], queue[j]] = [queue[j], queue[i]]; saveQueue(); tellQueue(); }
      send(res, 200, { queue, running }); return true;
    }
    if (p === '/api/maint/night' && method === 'POST') {
      const { start, end, runNow, paused } = await readJson(req);
      if (paused !== undefined) { night().paused = !!paused; save('config.json', config); if (!paused) setTimeout(() => pumpNight(false), 500); }
      if (start !== undefined || end !== undefined) {
        if (minutes(start) == null || minutes(end) == null) { send(res, 400, { error: 'Use times like 01:00 and 07:00.' }); return true; }
        night().start = start; night().end = end; save('config.json', config);
      }
      if (runNow) pumpNight(true);
      send(res, 200, { ...night(), inWindow: inWindow(), queue, running }); return true;
    }
    // backups
    if (p === '/api/maint/backup' && method === 'GET') { send(res, 200, { ...bk(), folder: bk().folder || '', defaultFolder: defaultBackupDir, backups: await listBackups() }); return true; }
    if (p === '/api/maint/backup' && method === 'POST') {
      const b = await readJson(req), cur = bk();
      if ('enabled' in b) cur.enabled = !!b.enabled;
      if ('every' in b) cur.every = b.every === 'weekly' ? 'weekly' : 'daily';
      if ('keep' in b) cur.keep = Math.max(1, Math.min(365, Math.round(+b.keep) || 7));
      if ('images' in b) cur.images = !!b.images;
      if ('folder' in b) {
        const f = String(b.folder || '').trim();
        if (f && !path.isAbsolute(f)) { send(res, 400, { error: 'Pick a full folder path (like D:\\Backups).' }); return true; }
        if (f) { try { await fsp.mkdir(f, { recursive: true }); await fsp.access(f, fs.constants.W_OK); } catch { send(res, 400, { error: "Can't write to that folder." }); return true; } }
        cur.folder = f;
      }
      save('config.json', config);
      send(res, 200, { ...cur, defaultFolder: defaultBackupDir, backups: await listBackups() }); return true;
    }
    if (p === '/api/maint/backup/run' && method === 'POST') {
      try { const file = await runBackup('manual'); send(res, 200, { ok: true, file, backups: await listBackups(), last: bk().last }); }
      catch (e) { send(res, 500, { error: e.message }); }
      return true;
    }
    // one of the listed backups: its file (the page sends it to /api/restore, the same path as "Restore from file")
    if (p === '/api/maint/backup/file' && method === 'GET') {
      const name = url.searchParams.get('name') || '';
      if (!BACKUP_RE.test(name)) { send(res, 400, { error: 'Bad backup name.' }); return true; }
      try { send(res, 200, await fsp.readFile(path.join(backupDir(), name)), { 'Content-Type': 'application/json' }); } catch { send(res, 404, { error: 'That backup is gone.' }); }
      return true;
    }
    // put a backup's thumbnails and posters back (files that are already there are kept)
    if (p === '/api/maint/backup/images' && method === 'POST') {
      const { name } = await readJson(req);
      if (!BACKUP_RE.test(name || '')) { send(res, 400, { error: 'Bad backup name.' }); return true; }
      const imgDir = path.join(backupDir(), name.replace(/\.json$/, '-images'));
      if (!fs.existsSync(imgDir)) { send(res, 404, { error: 'That backup has no images.' }); return true; }
      for (const sub of ['thumbs', 'posters']) { try { await fsp.cp(path.join(imgDir, sub), path.join(DATA, sub), { recursive: true, force: false, errorOnExist: false }); } catch {} }
      broadcast('library', { reason: 'images' });
      send(res, 200, { ok: true }); return true;
    }
    // health
    if (p === '/api/maint/health' && method === 'GET') { send(res, 200, { last: health, running: healthJob ? { progress: healthJob.progress, total: healthJob.total } : null, disks: await disks(), schedule: hc(), repairing: [...repairs.keys()] }); return true; }
    if (p === '/api/maint/health' && method === 'POST') {
      const { deep, cancel, schedule } = await readJson(req);
      if (schedule) {
        if (['off', 'daily', 'weekly', 'monthly'].includes(schedule.every)) hc().every = schedule.every;
        if ('deep' in schedule) hc().deep = !!schedule.deep;
        save('config.json', config); send(res, 200, { schedule: hc() }); return true;
      }
      if (cancel) { if (healthJob) healthJob.cancelled = true; send(res, 200, { ok: true }); return true; }
      if (healthJob) { send(res, 409, { error: 'A check is already running.' }); return true; }
      startHealth(deep, false);
      send(res, 202, { ok: true }); return true;
    }
    // one-click repair: 'remux' copies the streams into a fresh file now; 'convert' converts to MP4 now or tonight
    if (p === '/api/maint/health/repair' && method === 'POST') {
      const { id, how, tonight } = await readJson(req);
      const v = getVideo(id); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (how === 'convert') {
        if (tonight) { if (!queue.some(q => q.id === id && q.kind === 'convert')) queue.push({ id, kind: 'convert', user: session.user, added: Date.now(), title: ctx.titleOf(v) }); saveQueue(); tellQueue(); send(res, 200, { queued: true }); return true; }
        const r = await selfRequest(session.user, 'POST', `/api/videos/${id}/convert`, {}).catch(e => ({ status: 500, body: { error: e.message } }));
        send(res, r.status === 202 ? 202 : r.status || 500, r.body || {}); return true;
      }
      if (how !== 'remux') { send(res, 400, { error: 'Unknown repair.' }); return true; }
      if (repairs.has(id)) { send(res, 409, { error: 'Already repairing this file.' }); return true; }
      repair(v, session.user).catch(e => console.warn(`[health] repair failed for ${v.name}: ${e.message}`));
      send(res, 202, { ok: true }); return true;
    }
    // logs
    if (p === '/api/maint/logs' && method === 'GET') {
      send(res, 200, logbuffer.get({ level: url.searchParams.get('level') || 'all', q: url.searchParams.get('q') || '', after: +url.searchParams.get('after') || 0, area: url.searchParams.get('area') || '' }));
      return true;
    }
    if (p === '/api/maint/logs/file' && method === 'GET') { // the whole log file, as a download
      const f = logbuffer.get({ limit: 0 }).file;
      let buf; try { buf = await fsp.readFile(f); } catch { buf = Buffer.from(logbuffer.get({ limit: 2000 }).lines.map(l => `${new Date(l.t).toISOString()} ${l.level.toUpperCase().padEnd(5)} ${l.text}`).join('\n')); }
      send(res, 200, buf, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="smile-media-streamer-log-${new Date().toISOString().slice(0, 10)}.txt"` });
      return true;
    }
    send(res, 404, { error: 'Not found.' }); return true;
  }

  return { handle };
}

module.exports = { createMaintenance };
