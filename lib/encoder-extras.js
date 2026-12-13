'use strict';
// More library and player tools (server side; the page side is public/encoder-extras.js):
//  1  intro detection runs by itself when new episodes of a show arrive; one episode's markers can be nudged
// 21  search inside subtitles ("find the line"): sidecar, downloaded and (optionally) embedded subtitles are indexed
// 22  screenshots, clips and GIFs of a moment, saved to <data>\captures or a folder the admin picks
// 23  adaptive streaming for phones (HLS: up to 3 qualities, each 6-second piece converted when it's asked for)
// 32  rename files to a standard pattern ("Show - S01E02 - Title.mkv", "Movie (Year).mkv"), preview first
// 33  chapter editor: chapters stored per video, optionally written into the file
// Everything it writes stays in the data folder, except captures when the admin picks another folder.
// server.js passes in what it owns as ctx; handle() returns true when it answered.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

const SUB_EXT = /\.(srt|vtt|ass|ssa)$/i;

function run(exe, args, { timeout = 10 * 60e3, stdout = false } = {}) {
  return new Promise(resolve => {
    const p = spawn(exe, args, { windowsHide: true });
    let err = ''; const out = [];
    p.stderr.on('data', d => { if (err.length < 4000) err += d; });
    if (stdout) p.stdout.on('data', d => out.push(d));
    const t = setTimeout(() => p.kill(), timeout);
    p.on('error', e => { clearTimeout(t); resolve({ code: -1, err: e.message }); });
    p.on('close', code => { clearTimeout(t); resolve({ code, err: err.trim(), out: stdout ? Buffer.concat(out) : null }); });
  });
}
const lastLine = s => String(s || '').split('\n').pop() || 'failed';
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
const safeName = s => String(s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 150);
const pad = n => String(n).padStart(2, '0');

function createEncoderExtras(ctx) {
  const { send, readJson, getVideo, canSee, meta, save, config, getFfmpeg, mediaInfo, DATA, allVideos, isAdmin, canEditShared,
    broadcast, onBroadcast, selfRequest, users } = ctx;
  const showKey = v => v.parsed && (v.parsed.season != null || v.parsed.episode != null)
    ? String(meta[v.id]?.series || v.parsed.title || '').toLowerCase().replace(/^the\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : null;
  const epOrder = (a, b) => (a.parsed.season ?? 0) - (b.parsed.season ?? 0) || (a.parsed.episode ?? 0) - (b.parsed.episode ?? 0);
  const settings = () => { const s = config.encoderExtras ||= {}; s.autoIntro ??= true; s.subEmbedded ??= false; s.capturesDir ??= ''; return s; };

  // ======================= 1. intro detection by itself, and nudging =======================
  let known = null, introQueue = [], introBusy = false, introT = null;
  function newEpisodesArrived() {
    const vids = allVideos();
    if (!known) { known = new Set(vids.map(v => v.id)); return; } // first look: remember, don't start anything
    const fresh = vids.filter(v => !known.has(v.id)); for (const v of vids) known.add(v.id);
    if (!settings().autoIntro || !getFfmpeg()) return;
    const shows = new Set(fresh.map(showKey).filter(Boolean));
    for (const key of shows) {
      const eps = vids.filter(v => showKey(v) === key).sort(epOrder);
      if (eps.length < 2) continue;
      // the new episodes and their neighbours (matching compares each episode with the ones next to it)
      const near = new Set();
      eps.forEach((v, i) => { if (!meta[v.id]?.autoMarks) for (let k = i - 2; k <= i + 2; k++) if (eps[k]) near.add(eps[k].id); });
      const ids = eps.map(v => v.id).filter(id => near.has(id)).slice(0, 60);
      if (ids.length >= 2 && !introQueue.some(q => q.key === key)) introQueue.push({ key, ids });
    }
    pumpIntro();
  }
  const editorUser = () => Object.keys(users).find(u => isAdmin(u));
  async function pumpIntro() {
    if (introBusy || !introQueue.length) return;
    const user = editorUser(); if (!user) return;
    introBusy = true;
    const job = introQueue[0];
    let finished;
    const done = new Promise(r => { finished = r; });
    const off = d => { if (d.done || d.error) finished(d); };
    introListeners.add(off);
    const r = await selfRequest(user, 'POST', '/api/introdetect', { ids: job.ids }).catch(e => ({ status: 0, body: { error: e.message } }));
    if (r.status === 202) { await Promise.race([done, new Promise(res => setTimeout(res, 3 * 3600e3))]); introQueue.shift(); console.log(`[intro] checked new episodes of "${job.key}" by itself`); }
    else if (r.status === 409) { introListeners.delete(off); introBusy = false; clearTimeout(introT); introT = setTimeout(pumpIntro, 120e3); return; } // busy: later
    else { introQueue.shift(); console.warn(`[intro] couldn't check new episodes of "${job.key}": ${r.body?.error || r.status}`); }
    introListeners.delete(off); introBusy = false;
    clearTimeout(introT); introT = setTimeout(pumpIntro, 5000);
  }
  const introListeners = new Set();
  onBroadcast('introdetect', d => { for (const fn of introListeners) fn(d); });
  let arriveT = null;
  onBroadcast('library', () => { clearTimeout(arriveT); arriveT = setTimeout(newEpisodesArrived, 30e3); }); // let a copy finish first
  setTimeout(newEpisodesArrived, 25e3).unref();

  // ======================= 21. subtitle search =======================
  const SUBIDX = path.join(DATA, 'subindex'), SUBS_DL = path.join(DATA, 'subs');
  fs.mkdirSync(SUBIDX, { recursive: true });
  const idxCache = new Map(); // id -> { mtime, cues }
  function parseVtt(text) { // -> [[seconds, text]]
    const cues = [];
    for (const block of String(text).replace(/\r/g, '').split(/\n\n+/)) {
      const m = /(\d+):(\d{2}):(\d{2})[.,](\d{3})\s*-->|(\d{2}):(\d{2})[.,](\d{3})\s*-->/.exec(block);
      if (!m) continue;
      const t = m[1] != null ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : +m[5] * 60 + +m[6] + +m[7] / 1000;
      const lines = block.split('\n'); const i = lines.findIndex(l => l.includes('-->'));
      const txt = lines.slice(i + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
      if (txt) cues.push([+t.toFixed(1), txt]);
    }
    return cues;
  }
  function assToCues(text) { // .ass/.ssa: Dialogue: 0,0:00:01.23,0:00:03.00,Style,,0,0,0,,Text
    const cues = [];
    for (const l of String(text).split(/\r?\n/)) {
      const m = /^Dialogue:\s*[^,]*,(\d+):(\d{2}):(\d{2})\.(\d{2}),[^,]*,(?:[^,]*,){6}(.*)$/.exec(l);
      if (m) { const txt = m[5].replace(/\{[^}]*\}/g, '').replace(/\\N/gi, ' ').replace(/\s+/g, ' ').trim(); if (txt) cues.push([+(+m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 100).toFixed(1), txt]); }
    }
    return cues;
  }
  async function readCues(file) {
    if (/\.(ass|ssa)$/i.test(file)) return assToCues(await fsp.readFile(file, 'utf8'));
    return parseVtt(await mediaInfo.readSubAsVtt(file));
  }
  async function indexOne(v) {
    const sources = [];
    for (const s of await mediaInfo.sidecarSubs(v.path)) if (SUB_EXT.test(s.file)) sources.push({ label: s.label, read: () => readCues(s.file) });
    try { for (const n of await fsp.readdir(path.join(SUBS_DL, v.id))) if (SUB_EXT.test(n)) sources.push({ label: n, read: () => readCues(path.join(SUBS_DL, v.id, n)) }); } catch {}
    const f = getFfmpeg();
    if (settings().subEmbedded && f) {
      const probePath = mediaInfo.ffprobePath(f.path);
      const pr = probePath ? await mediaInfo.probe(probePath, v.path) : null;
      for (const s of (pr?.subs || []).filter(s => s.text).slice(0, 2)) sources.push({ label: s.lang || `track ${s.n + 1}`, read: async () => parseVtt(await mediaInfo.extractSub(f.path, v.path, s.n)) });
    }
    const cues = [];
    for (const src of sources) { try { for (const c of await src.read()) cues.push(c); } catch {} }
    cues.sort((a, b) => a[0] - b[0]);
    const rec = { mtime: v.mtime, v: 1, embedded: settings().subEmbedded, sources: sources.length, cues };
    await fsp.writeFile(path.join(SUBIDX, v.id + '.json'), JSON.stringify(rec));
    idxCache.set(v.id, rec);
    return rec;
  }
  function readIndex(id) {
    if (idxCache.has(id)) return idxCache.get(id);
    try { const r = JSON.parse(fs.readFileSync(path.join(SUBIDX, id + '.json'), 'utf8')); idxCache.set(id, r); return r; } catch { return null; }
  }
  let subJob = null;
  async function subIndexPass() {
    if (subJob) return;
    subJob = { done: 0, total: 0, indexed: 0 };
    try {
      const vids = allVideos();
      subJob.total = vids.length;
      for (const v of vids) {
        const r = readIndex(v.id);
        // re-read when the file changed, when embedded indexing was switched on, or new subtitles may have arrived (daily)
        const stale = !r || r.mtime !== v.mtime || (settings().subEmbedded && !r.embedded) || Date.now() - (fs.statSync(path.join(SUBIDX, v.id + '.json'), { throwIfNoEntry: false })?.mtimeMs || 0) > 864e5;
        if (stale) { try { await indexOne(v); subJob.indexed++; } catch {} await new Promise(res => setTimeout(res, settings().subEmbedded ? 1500 : 30)); }
        subJob.done++;
      }
      // drop indexes of files that are gone
      const ids = new Set(vids.map(v => v.id));
      for (const n of await fsp.readdir(SUBIDX)) { const id = n.replace(/\.json$/, ''); if (!ids.has(id)) { fs.rm(path.join(SUBIDX, n), { force: true }, () => {}); idxCache.delete(id); } }
      if (subJob.indexed) console.log(`[subsearch] indexed the subtitles of ${subJob.indexed} video(s)`);
    } finally { subJob = null; }
  }
  setTimeout(() => subIndexPass().catch(() => {}), 60e3).unref();
  setInterval(() => subIndexPass().catch(() => {}), 30 * 60e3).unref();
  function searchSubs(session, q, limit = 300) {
    const want = norm(q); if (want.length < 2) return [];
    const out = [];
    for (const v of allVideos()) {
      if (!canSee(session, v)) continue;
      const r = readIndex(v.id); if (!r?.cues?.length) continue;
      let n = 0;
      for (const [t, text] of r.cues) {
        if (!norm(text).includes(want)) continue;
        out.push({ id: v.id, t, text });
        if (++n >= 20 || out.length >= limit) break;
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  // ======================= 22. screenshots, clips, GIFs =======================
  const capturesDir = () => settings().capturesDir || path.join(DATA, 'captures');
  let capturing = 0; // captures being made right now: each runs ffmpeg for up to 5 minutes (SEC-20261212-10)
  // the video a capture was made from (meta[id].captures), so its file only goes to people who can see that video
  const captureOf = name => allVideos().find(x => meta[x.id]?.captures?.includes(name));
  async function capture(v, { at, kind, len }) {
    const f = getFfmpeg(); if (!f) throw new Error('ffmpeg is needed (Settings → Tools).');
    const dir = capturesDir(); await fsp.mkdir(dir, { recursive: true });
    const t = Math.max(0, +at || 0), L = Math.max(1, Math.min(kind === 'gif' ? 15 : 60, +len || (kind === 'gif' ? 5 : 10)));
    const stamp = `${pad(Math.floor(t / 3600))}-${pad(Math.floor(t % 3600 / 60))}-${pad(Math.floor(t % 60))}`;
    const ext = kind === 'clip' ? '.mp4' : kind === 'gif' ? '.gif' : '.png';
    let name = `${safeName(ctx.titleOf(v)) || 'video'} ${stamp}${ext}`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${safeName(ctx.titleOf(v)) || 'video'} ${stamp} (${i})${ext}`;
    const out = path.join(dir, name);
    const args = kind === 'clip'
      ? ['-hide_banner', '-v', 'error', '-ss', String(t), '-i', v.path, '-t', String(L), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out]
      : kind === 'gif'
        ? ['-hide_banner', '-v', 'error', '-ss', String(t), '-t', String(L), '-i', v.path, '-vf', 'fps=12,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4', '-loop', '0', out]
        : ['-hide_banner', '-v', 'error', '-ss', String(t), '-i', v.path, '-frames:v', '1', out];
    const r = await run(f.path, args, { timeout: 5 * 60e3 });
    if (r.code !== 0 || !fs.existsSync(out)) { fs.rm(out, { force: true }, () => {}); throw new Error(lastLine(r.err)); }
    const rec = meta[v.id] ||= {}; rec.captures = [...(rec.captures || []).filter(n => n !== name), name].slice(-200); save('meta.json', meta);
    return { name, file: out, folder: dir };
  }

  // ======================= 23. adaptive streaming (HLS) =======================
  const HLS_DIR = path.join(DATA, 'hls'), SEG = 6;
  const RENDITIONS = [{ h: 1080, vb: 5000, ab: 160 }, { h: 720, vb: 2800, ab: 128 }, { h: 480, vb: 1100, ab: 96 }, { h: 360, vb: 600, ab: 64 }];
  async function sourceInfo(v) {
    const m = meta[v.id] || {};
    let h = m.quality?.h || 0, d = m.duration || 0;
    if (!h || !d) { const f = getFfmpeg(), pp = f && mediaInfo.ffprobePath(f.path); const pr = pp ? await mediaInfo.probe(pp, v.path) : null; h ||= pr?.video?.height || 720; d ||= pr?.duration || 0; if (pr?.duration && !m.duration) { (meta[v.id] ||= {}).duration = pr.duration; save('meta.json', meta); } }
    return { h, d };
  }
  const renditionsFor = h => { const r = RENDITIONS.filter(x => x.h <= Math.max(h, 360) + 40).slice(0, 3); return r.length ? r : [RENDITIONS.at(-1)]; };
  // Pieces come from one continuous ffmpeg run per video + quality (ffmpeg's HLS writer), started at the piece asked
  // for: inside a run the sound flows from piece to piece with no overlap (encoding pieces one by one gave every piece
  // its own AAC start-up frame, 20–40 ms of overlap and clicks every few seconds). A new run starts only when the
  // player asks for a piece the current run won't reach soon (a jump), where the player restarts its sound anyway.
  // Runs read at most twice real time after a 30-second head start, stop after 60 s without requests, at most 2 at once.
  const HLS_V = path.join(HLS_DIR, 'v2'); // v1 (one-by-one pieces) is removed by cleanHls()
  const hlsJobs = new Map(); // `${id}:${h}` -> { proc, start, last, lastAsk, dir, done, error }
  function stopJob(key) { const j = hlsJobs.get(key); if (j) { try { j.proc.kill(); } catch {} hlsJobs.delete(key); } }
  function startJob(v, r, n, enc) {
    const key = `${v.id}:${r.h}`;
    stopJob(key);
    for (const [k, j] of [...hlsJobs].sort((a, b) => a[1].lastAsk - b[1].lastAsk)) if (hlsJobs.size >= 2) stopJob(k); else break; // make room: oldest first
    const dir = path.join(HLS_V, v.id, String(r.h));
    fs.mkdirSync(dir, { recursive: true });
    const id = typeof enc === 'string' ? enc : enc?.id; // lib/ffmpeg.js encoder(): { id, name }, a GPU encoder when one works
    // GPU encoders ignore -force_key_frames unless told to make those frames IDR, and then the pieces don't line up
    // with the 6-second playlist (NVENC fell back to its 180-frame GOP: 7.2 s pieces)
    const idr = { h264_nvenc: ['-forced-idr', '1'], h264_qsv: ['-forced_idr', '1'], h264_amf: ['-forced_idr', '1'] }[id] || [];
    const vcodec = id && id !== 'libx264' ? [id, ...idr] : ['libx264', '-preset', 'veryfast'];
    const at = n * SEG;
    const args = ['-hide_banner', '-v', 'error', '-y', '-readrate', '2', '-readrate_initial_burst', '30', '-ss', String(at), '-i', v.path,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', `scale=-2:${r.h}`, '-c:v', ...vcodec, '-b:v', `${r.vb}k`, '-maxrate', `${Math.round(r.vb * 1.3)}k`, '-bufsize', `${r.vb * 2}k`,
      '-g', String(SEG * 30), '-sc_threshold', '0', '-force_key_frames', `expr:gte(t,n_forced*${SEG})`, '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', `${r.ab}k`, '-ac', '2', '-ar', '48000', '-output_ts_offset', String(at), '-muxdelay', '0',
      '-f', 'hls', '-hls_time', String(SEG), '-hls_list_size', '0', '-hls_segment_type', 'mpegts', '-start_number', String(n),
      '-hls_flags', 'independent_segments+temp_file', '-hls_segment_filename', path.join(dir, '%d.ts'), path.join(dir, `run-${n}.m3u8`)];
    const proc = spawn(getFfmpeg().path, args, { windowsHide: true });
    const job = { proc, start: n, started: Date.now(), lastAsk: Date.now(), dir, done: false, error: null };
    let err = ''; proc.stderr.on('data', d => { if (err.length < 4000) err += d; });
    proc.on('error', e => { job.error = e.message; job.done = true; });
    proc.on('close', code => { job.done = true; if (code && !job.killed) job.error = lastLine(err) || `ffmpeg exited with ${code}`; if (hlsJobs.get(key) === job) hlsJobs.delete(key); fs.rm(path.join(dir, `run-${n}.m3u8`), { force: true }, () => {}); });
    const kill = proc.kill.bind(proc); proc.kill = () => { job.killed = true; kill(); };
    hlsJobs.set(key, job);
    return job;
  }
  setInterval(() => { for (const [k, j] of hlsJobs) if (Date.now() - j.lastAsk > 60e3) stopJob(k); }, 15e3).unref();
  process.on('exit', () => { for (const k of [...hlsJobs.keys()]) stopJob(k); });
  async function segment(v, r, n, enc) {
    const key = `${v.id}:${r.h}`, dir = path.join(HLS_V, v.id, String(r.h)), file = path.join(dir, `${n}.ts`);
    const mtimeOf = async f => { try { const st = await fsp.stat(f); return st.size > 0 && st.mtimeMs > v.mtime ? st.mtimeMs : 0; } catch { return 0; } };
    let job = hlsJobs.get(key);
    if (job) job.lastAsk = Date.now();
    // the last piece the current run has written (pieces it rewrote count; older copies from another run don't)
    const madeBy = async j => { let made = -1; try { for (const f of await fsp.readdir(dir)) { const m = /^(\d+)\.ts$/.exec(f); if (m && +m[1] >= j.start && await mtimeOf(path.join(dir, f)) >= j.started) made = Math.max(made, +m[1]); } } catch {} return made; };
    const ahead = 4; // pieces a run may still be behind by and we'd rather wait for it
    // While a run is playing through this part, its own piece joins seamlessly with the one before; a copy left by
    // an earlier run (e.g. from a jump) would overlap by one AAC frame. So: wait for the run's piece when it's close.
    const covering = job && !job.done && n >= job.start && n <= Math.max(await madeBy(job), job.start) + ahead;
    const fresh = async () => { const t = await mtimeOf(file); return t && (!covering || t >= job.started); };
    if (await fresh()) return file;
    if (!covering) {
      if (await mtimeOf(file)) return file; // made before and no run is near it: use it
      job = startJob(v, r, n, enc); // a jump: start a run here
    }
    const until = Date.now() + 60e3;
    while (Date.now() < until) {
      if (await fresh()) return file;
      if (job.done) { if (await mtimeOf(file)) return file; throw new Error(job.error || 'The stream stopped before this part was ready.'); }
      await new Promise(res => setTimeout(res, 150));
    }
    throw new Error('This part took too long to prepare.');
  }
  // pieces older than a day are removed (they are quick to make again); anything from the old layout goes now
  async function cleanHls() {
    try {
      for (const e of await fsp.readdir(HLS_DIR)) if (e !== 'v2') await fsp.rm(path.join(HLS_DIR, e), { recursive: true, force: true });
      for (const id of await fsp.readdir(HLS_V)) {
        if ([...hlsJobs.keys()].some(k => k.startsWith(id + ':'))) continue; // being played
        const d = path.join(HLS_V, id), st = await fsp.stat(d);
        if (Date.now() - st.mtimeMs > 864e5) await fsp.rm(d, { recursive: true, force: true });
      }
    } catch {}
  }
  setInterval(cleanHls, 3 * 3600e3).unref(); setTimeout(cleanHls, 90e3).unref();

  // ======================= 32. rename to a standard pattern =======================
  async function renamePlan(vids) {
    const seasonCache = new Map();
    const plan = [];
    for (const v of vids) {
      const ext = path.extname(v.path), p = v.parsed || {};
      let info = null; try { info = ctx.infoCached(v) || (config.tmdbKey ? await ctx.infoFor(v) : null); } catch {}
      let base;
      if (p.season != null || p.episode != null) {
        const show = meta[v.id]?.series || info?.title || p.title || 'Show';
        let epTitle = '';
        if (info?.source !== 'mal' && info?.tmdbId && info.type === 'tv' && config.tmdbKey && p.episode != null) {
          const k = `${info.tmdbId}:${p.season ?? 1}`;
          if (!seasonCache.has(k)) seasonCache.set(k, ctx.tmdbLib.season(config.tmdbKey, info.tmdbId, p.season ?? 1).catch(() => []));
          epTitle = ((await seasonCache.get(k)).find(e => e.episode === p.episode) || {}).name || '';
        }
        const code = p.season != null ? `S${pad(p.season)}E${pad(p.episode ?? 0)}` : `E${pad(p.episode)}`;
        base = `${safeName(show)} - ${code}${epTitle && !/^Episode \d+$/i.test(epTitle) ? ` - ${safeName(epTitle)}` : ''}`;
      } else {
        const title = meta[v.id]?.title || info?.title || p.title || path.basename(v.path, ext);
        const year = info?.year || p.year;
        base = `${safeName(title)}${year && !String(title).includes(`(${year})`) ? ` (${year})` : ''}`;
      }
      const to = path.join(path.dirname(v.path), base + ext.toLowerCase());
      if (to.toLowerCase() === v.path.toLowerCase()) continue; // already standard (a change of capitals alone isn't worth a rename)
      const conflict = fs.existsSync(to) || plan.some(x => x.to.toLowerCase() === to.toLowerCase());
      plan.push({ id: v.id, from: v.path, to, conflict });
    }
    return plan;
  }
  async function applyRename(plan) {
    let renamed = 0; const errors = [];
    for (const mv of plan) {
      if (mv.conflict) { errors.push(`${path.basename(mv.to)}: a file with that name is already there`); continue; }
      const oldBase = path.basename(mv.from, path.extname(mv.from)), newBase = path.basename(mv.to, path.extname(mv.to));
      const ad = ctx.autoDelete; ad?.markBusy(mv.from); ad?.markBusy(mv.to); // delete after watching waits (lib/autodelete.js)
      try {
        const subs = await mediaInfo.sidecarSubs(mv.from); // "<name>.en.srt" → "<new name>.en.srt"
        await fsp.rename(mv.from, mv.to);
        for (const sb of subs) {
          const rest = path.basename(sb.file).slice(oldBase.length);
          const t = path.join(path.dirname(sb.file), newBase + rest);
          if (!fs.existsSync(t)) await fsp.rename(sb.file, t).catch(() => {});
        }
        const newId = ctx.videoIdOf(mv.to);
        ctx.forgetPath(mv.from);
        ctx.migrateId(mv.id, newId); // tags, history, thumbnail
        for (const d of ['storyboards', 'subs']) await fsp.rename(path.join(DATA, d, mv.id), path.join(DATA, d, newId)).catch(() => {});
        await fsp.rename(path.join(SUBIDX, mv.id + '.json'), path.join(SUBIDX, newId + '.json')).catch(() => {});
        idxCache.delete(mv.id);
        renamed++;
      } catch (e) { errors.push(`${path.basename(mv.from)}: ${e.message}`); }
      finally { ad?.unmarkBusy(mv.from); ad?.unmarkBusy(mv.to); }
    }
    await ctx.rescan();
    return { renamed, errors };
  }

  // ======================= 33. chapters =======================
  function cleanChapters(list, duration) {
    const out = (Array.isArray(list) ? list : []).map(c => ({ start: Math.max(0, +(+c.start || 0).toFixed(2)), title: String(c.title || '').trim().slice(0, 120) }))
      .filter(c => isFinite(c.start) && (!duration || c.start < duration)).sort((a, b) => a.start - b.start).slice(0, 300);
    out.forEach((c, i) => { c.title ||= `Chapter ${i + 1}`; c.end = out[i + 1]?.start ?? (duration || c.start + 1); });
    return out;
  }
  async function writeChapters(v, chapters) { // the file is rewritten: delete after watching waits (lib/autodelete.js)
    const ad = ctx.autoDelete; ad?.markBusy(v.path);
    try { return await writeChaptersNow(v, chapters); } finally { ad?.unmarkBusy(v.path); }
  }
  async function writeChaptersNow(v, chapters) {
    const f = getFfmpeg(); if (!f) throw new Error('ffmpeg is needed (Settings → Tools).');
    const esc = s => String(s).replace(/([=;#\\\n])/g, '\\$1');
    const metaFile = path.join(DATA, `chapters-${v.id}.txt`);
    await fsp.writeFile(metaFile, ';FFMETADATA1\n' + chapters.map(c => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${Math.round(c.start * 1000)}\nEND=${Math.round(c.end * 1000)}\ntitle=${esc(c.title)}\n`).join(''));
    const tmp = v.path.replace(/(\.[^.]+)$/, '.chapters$1');
    const r = await run(f.path, ['-hide_banner', '-v', 'error', '-y', '-i', v.path, '-i', metaFile, '-map', '0', '-map_metadata', '0', '-map_chapters', '1', '-c', 'copy',
      ...(/\.(mp4|m4v|mov)$/i.test(v.path) ? ['-movflags', '+faststart'] : []), tmp], { timeout: 3 * 3600e3 });
    fs.rm(metaFile, { force: true }, () => {});
    if (r.code !== 0) { fs.rm(tmp, { force: true }, () => {}); throw new Error(lastLine(r.err)); }
    // Only replace the original when the copy has the same streams and length: a "-c copy" that silently
    // dropped a stream (or stopped early) must never take the original's place.
    const pp = mediaInfo.ffprobePath(f.path);
    const shape = async file => {
      if (!pp) return null;
      const o = await run(pp, ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file], { timeout: 60e3, stdout: true });
      try { const j = JSON.parse(o.out.toString()); return { streams: (j.streams || []).length, duration: +j.format?.duration || 0 }; } catch { return null; }
    };
    const [before, after] = [await shape(v.path), await shape(tmp)];
    if (!before || !after || after.streams !== before.streams || Math.abs(after.duration - before.duration) > Math.max(1, before.duration * 0.002)) {
      fs.rm(tmp, { force: true }, () => {});
      throw new Error(!before || !after ? "Couldn't check the new file, so the original was left as it is."
        : `The new file didn't match the original (${after.streams} vs ${before.streams} streams, ${after.duration.toFixed(1)} vs ${before.duration.toFixed(1)} s), so the original was left as it is.`);
    }
    const bak = v.path + '.bak';
    await fsp.rename(v.path, bak);
    try { await fsp.rename(tmp, v.path); } catch (e) { await fsp.rename(bak, v.path).catch(() => {}); throw e; }
    await fsp.rm(bak, { force: true });
  }

  // ======================= routes =======================
  async function handle(req, res, { url, p, method, session }) {
    let m;
    const seeVideo = id => { const v = getVideo(id); return v && canSee(session, v) ? v : null; };
    const no = (code, error) => { send(res, code, { error }); return true; };

    // settings (admin): automatic intro detection, embedded subtitles in the search, captures folder
    if (p === '/api/extras2/settings' && method === 'GET') { if (!isAdmin(session.user)) return no(403, 'Only an admin can do that.'); send(res, 200, { ...settings(), defaultCapturesDir: path.join(DATA, 'captures'), subIndex: subJob ? { ...subJob } : null }); return true; }
    if (p === '/api/extras2/settings' && method === 'POST') {
      if (!isAdmin(session.user)) return no(403, 'Only an admin can do that.');
      const b = await readJson(req), s = settings();
      if ('autoIntro' in b) s.autoIntro = !!b.autoIntro;
      if ('subEmbedded' in b) { s.subEmbedded = !!b.subEmbedded; if (s.subEmbedded) setTimeout(() => subIndexPass().catch(() => {}), 2000); }
      if ('capturesDir' in b) {
        const d = String(b.capturesDir || '').trim();
        if (d && !path.isAbsolute(d)) return no(400, 'Pick a full folder path (like D:\\Pictures\\Captures).');
        if (d) { try { await fsp.mkdir(d, { recursive: true }); await fsp.access(d, fs.constants.W_OK); } catch { return no(400, "Can't write to that folder."); } }
        s.capturesDir = d;
      }
      save('config.json', config); send(res, 200, { ...s, defaultCapturesDir: path.join(DATA, 'captures') }); return true;
    }

    // 1. nudge one episode's detected intro / credits (seconds; credits = where the credits start)
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/marks$/.exec(p)) && method === 'PATCH') {
      if (!canEditShared(session.user)) return no(403, "Your account can't change shared details.");
      const v = seeVideo(m[1]); if (!v) return no(404, 'Video not found.');
      const b = await readJson(req), rec = meta[v.id] ||= {}, d = rec.duration || 0;
      const mk = { ...(rec.autoMarks || {}) };
      const ok = x => typeof x === 'number' && isFinite(x) && x >= 0 && (!d || x <= d);
      if ('intro' in b) { if (b.intro && ok(b.intro.start) && ok(b.intro.end) && b.intro.end > b.intro.start + 1) mk.intro = { start: +b.intro.start.toFixed(1), end: +b.intro.end.toFixed(1) }; else if (!b.intro) delete mk.intro; else return no(400, 'The intro must end after it starts.'); }
      if ('credits' in b) { if (b.credits == null) delete mk.credits; else if (ok(b.credits)) mk.credits = +b.credits.toFixed(1); else return no(400, 'Bad credits time.'); }
      if (mk.intro || mk.credits) rec.autoMarks = { ...mk, at: Date.now(), nudged: true }; else delete rec.autoMarks;
      save('meta.json', meta);
      send(res, 200, { marks: rec.autoMarks || null }); return true;
    }

    // 21. find a line in subtitles
    if (p === '/api/subsearch' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const results = searchSubs(session, q);
      const indexed = allVideos().filter(v => canSee(session, v) && readIndex(v.id)?.cues?.length).length;
      send(res, 200, { results, indexed, running: subJob ? { ...subJob } : null, embedded: settings().subEmbedded }); return true;
    }
    if (p === '/api/subsearch/reindex' && method === 'POST') {
      const { id } = await readJson(req);
      if (id) { const v = seeVideo(id); if (!v) return no(404, 'Video not found.'); try { const r = await indexOne(v); send(res, 200, { lines: r.cues.length }); } catch (e) { send(res, 500, { error: e.message }); } return true; }
      if (!isAdmin(session.user)) return no(403, 'Only an admin can do that.');
      subIndexPass().catch(() => {}); send(res, 202, { ok: true }); return true;
    }

    // 22. capture: { at, kind: 'png' | 'clip' | 'gif', len }
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/capture$/.exec(p)) && method === 'POST') {
      const v = seeVideo(m[1]); if (!v) return no(404, 'Video not found.');
      const b = await readJson(req);
      if (!['png', 'clip', 'gif'].includes(b.kind)) return no(400, 'Unknown capture.');
      if (capturing >= 2) return no(429, 'Another capture is still being made. Try again in a moment.');
      capturing++;
      try { const r = await capture(v, b); console.log(`[capture] ${session.user} saved ${r.name}`); send(res, 200, { name: r.name, url: `/api/captures/file?name=${encodeURIComponent(r.name)}`, ...(ctx.isThisPC(req) ? { file: r.file, folder: r.folder } : {}) }); } // the PC's folders only for the app on the PC (Show in folder)
      catch (e) { send(res, 500, { error: e.message }); }
      finally { capturing--; }
      return true;
    }
    if (p === '/api/captures/file' && method === 'GET') {
      const name = path.basename(url.searchParams.get('name') || '');
      const file = path.join(capturesDir(), name);
      if (!name || !/\.(png|mp4|gif)$/i.test(name) || !fs.existsSync(file)) return no(404, 'Not found.');
      const from = captureOf(name); // only for someone who can see the video it came from; older captures with no record: admins
      if (!isAdmin(session.user) && !(from && canSee(session, from))) return no(404, 'Not found.');
      const type = /\.png$/i.test(name) ? 'image/png' : /\.gif$/i.test(name) ? 'image/gif' : 'video/mp4';
      ctx.streamFile(req, res, file, type, { 'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`, 'Cache-Control': 'private, no-store' }); // not kept: another profile on the same device mustn't get it from the cache
      return true;
    }

    // 23. HLS: master playlist → one playlist per quality → 6-second pieces made when asked for
    if ((m = /^\/api\/hls\/([a-f0-9]{16})\/(master|\d{3,4})(?:\/(index\.m3u8|(\d{1,5})\.ts))?(\.m3u8)?$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) return no(404, 'Video not found.');
      if (!getFfmpeg()) return no(400, 'ffmpeg is needed (Settings → Tools).');
      const { h, d } = await sourceInfo(v);
      if (!d) return no(422, "This video's length can't be read.");
      const rends = renditionsFor(h);
      const head = { 'Cache-Control': 'no-store' };
      if (m[2] === 'master') {
        send(res, 200, '#EXTM3U\n#EXT-X-VERSION:3\n' + rends.map(r => `#EXT-X-STREAM-INF:BANDWIDTH=${(r.vb + r.ab) * 1000},RESOLUTION=${Math.round(r.h * 16 / 9 / 2) * 2}x${r.h},CODECS="avc1.640028,mp4a.40.2"\n${r.h}/index.m3u8\n`).join(''),
          { ...head, 'Content-Type': 'application/vnd.apple.mpegurl' });
        return true;
      }
      const r = rends.find(x => String(x.h) === m[2]); if (!r) return no(404, 'No such quality.');
      // a leftover under 0.1 s has no frame of its own, so ffmpeg folds it into the piece before it
      const count = Math.max(1, Math.ceil((d - 0.1) / SEG));
      if (m[3] === 'index.m3u8') {
        let pl = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${SEG + 1}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n`;
        for (let i = 0; i < count; i++) pl += `#EXTINF:${(i === count - 1 ? d - i * SEG : SEG).toFixed(3)},\n${i}.ts\n`;
        send(res, 200, pl + '#EXT-X-ENDLIST\n', { ...head, 'Content-Type': 'application/vnd.apple.mpegurl' }); return true;
      }
      const n = +m[4]; if (!(n >= 0 && n < count)) return no(404, 'No such piece.');
      const enc = ctx.encoder ? await ctx.encoder(getFfmpeg().path).catch(() => null) : null;
      try {
        const file = await segment(v, r, n, enc);
        ctx.streamFile(req, res, file, 'video/mp2t', { 'Cache-Control': 'private, max-age=86400' });
      } catch (e) { send(res, 500, { error: e.message }); }
      return true;
    }

    // 32. rename: { ids } → preview, then apply (admin: it renames files on disk)
    if ((p === '/api/library/rename/preview' || p === '/api/library/rename/apply') && method === 'POST') {
      if (!isAdmin(session.user)) return no(403, 'Only an admin can rename files.');
      const { ids = [] } = await readJson(req);
      const vids = ids.slice(0, 2000).map(seeVideo).filter(Boolean);
      if (!vids.length) return no(400, 'Choose some videos first.');
      const plan = await renamePlan(vids);
      if (p.endsWith('preview')) { send(res, 200, { plan: plan.map(x => ({ id: x.id, from: path.basename(x.from), to: path.basename(x.to), conflict: x.conflict })) }); return true; }
      const r = await applyRename(plan);
      console.log(`[rename] ${session.user} renamed ${r.renamed} file(s)${r.errors.length ? `, ${r.errors.length} skipped` : ''}`);
      send(res, 200, r); return true;
    }

    // 33. chapters: GET (own or the file's), PUT (save own), DELETE (back to the file's), POST …/write (into the file)
    if ((m = /^\/api\/videos\/([a-f0-9]{16})\/chapters(\/write)?$/.exec(p))) {
      const v = seeVideo(m[1]); if (!v) return no(404, 'Video not found.');
      const rec = meta[v.id] ||= {};
      const fileChapters = async () => { const f = getFfmpeg(), pp = f && mediaInfo.ffprobePath(f.path); const pr = pp ? await mediaInfo.probe(pp, v.path) : null; return { list: pr?.chapters || [], duration: pr?.duration || rec.duration || 0 }; };
      if (!m[2] && method === 'GET') { const fc = await fileChapters(); send(res, 200, { chapters: rec.chapters || fc.list, edited: !!rec.chapters, fromFile: fc.list, duration: fc.duration }); return true; }
      if (!canEditShared(session.user)) return no(403, "Your account can't change shared details.");
      if (!m[2] && method === 'PUT') {
        const b = await readJson(req), fc = await fileChapters();
        rec.chapters = cleanChapters(b.chapters, fc.duration);
        if (!rec.chapters.length) delete rec.chapters;
        save('meta.json', meta); send(res, 200, { chapters: rec.chapters || fc.list, edited: !!rec.chapters }); return true;
      }
      if (!m[2] && method === 'DELETE') { delete rec.chapters; save('meta.json', meta); const fc = await fileChapters(); send(res, 200, { chapters: fc.list, edited: false }); return true; }
      if (m[2] && method === 'POST') {
        if (!isAdmin(session.user)) return no(403, 'Only an admin can change the file itself.');
        if (!rec.chapters?.length) return no(400, 'Save some chapters first.');
        try {
          await writeChapters(v, rec.chapters);
          console.log(`[chapters] wrote ${rec.chapters.length} chapters into ${v.path}`);
          delete rec.chapters; save('meta.json', meta); // the file has them now
          send(res, 200, { ok: true }); ctx.rescan();
        }
        catch (e) { send(res, 500, { error: e.message }); }
        return true;
      }
    }
    return false;
  }

  return { handle, chaptersOf: id => meta[id]?.chapters || null };
}

module.exports = { createEncoderExtras };
