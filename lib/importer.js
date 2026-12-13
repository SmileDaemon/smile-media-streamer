'use strict';
// Import and a self-organizing library (page side: public/importer.js).
//
//  Library  a HIDDEN folder the app files videos into:  Movies\Title (Year)\Title (Year).ext
//                                                        Shows\Show\Season N\Show - S01E02 - Episode title.ext
//                                                        Anime\…  (same patterns)      Adult\Name.ext
//           It is one of the library folders (config.dirs), so sections, DLNA, kids rules etc. work as usual.
//  Inbox    a visible folder the app watches: anything put there (or imported in the app, or uploaded from
//           another device) is identified online (TMDB, MyAnimeList), renamed, moved into the library with its
//           subtitle files, and the folders it emptied are removed. When it isn't sure, the file waits in
//           "Needs a match" instead of getting a guessed name.
//  Where    default <data>\Library (hidden) + <data>\Inbox. With a location chosen: <chosen>\Smile Video Viewer
//           (the inbox) with the hidden library inside it: <chosen>\Smile Video Viewer\Library.
//
// Moving is careful: a rename on the same drive; across drives copy → check (size, and streams + length with
// ffprobe) → only then delete the source. Folders are only removed when the import itself emptied them, and only
// inside the inbox; "junk" files (.nfo, .txt, samples…) only when that setting is on.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { parseTitle } = require('./titles');
const bk = require('./import-books');

const VIDEO = /\.(mp4|m4v|webm|mkv|mov|ogv|avi|wmv|flv|mpg|mpeg|ts|m2ts|3gp)$/i;
const SUBS = /\.(srt|vtt|ass|ssa|sub|idx|sup)$/i;
const JUNK = /\.(nfo|txt|url|sfv|md5|jpg|jpeg|png|gif|nzb|torrent|db|lnk)$/i;
const ADULT_RE = /(^|[^a-z])(adult|xxx|nsfw|porn|18\+|r18)([^a-z]|$)/i;
const ANIME_RE = /(^|[^a-z])(anime|animes)([^a-z]|$)/i;
const safeName = s => String(s || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120);
const pad = n => String(n).padStart(2, '0');
const sameDrive = (a, b) => path.parse(path.resolve(a)).root.toLowerCase() === path.parse(path.resolve(b)).root.toLowerCase();
const inside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

function createImporter(ctx) {
  const { send, readJson, config, save, DATA, getFfmpeg, mediaInfo, isAdmin, canEditShared, broadcast, infoFor, tmdbLib } = ctx;
  const settings = () => { const c = config.library ||= {}; c.junk ??= false; c.maxUploadGB ??= 100; return c; };
  function locations() {
    const c = settings();
    if (c.base) { const inbox = path.join(c.base, 'Smile Video Viewer'); return { custom: true, base: c.base, inbox, library: path.join(inbox, 'Library') }; }
    return { custom: false, base: null, inbox: path.join(DATA, 'Inbox'), library: path.join(DATA, 'Library') };
  }
  function hide(dir) { // the Windows "hidden" attribute (a dot name would hide it from tools that skip dot folders)
    if (process.platform !== 'win32') return;
    const p = spawn('attrib', ['+h', dir], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => {});
  }
  function ensure() {
    const L = locations();
    fs.mkdirSync(L.inbox, { recursive: true }); fs.mkdirSync(L.library, { recursive: true });
    hide(L.library);
    if (!(config.dirs || []).some(d => path.resolve(d).toLowerCase() === path.resolve(L.library).toLowerCase())) ctx.setLibraryDir(null, L.library);
    return L;
  }

  // ---------------- state: the "Needs a match" list and recent imports (<data>\import.json) ----------------
  const STATE_FILE = path.join(DATA, 'import.json');
  let st = (() => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; } })();
  st.queue ||= []; st.log ||= []; st.skipped ||= {};
  st.left ||= {}; delete st.had; // files that lay next to imported videos (lib/import-books.js leftovers)
  let saveT = null;
  const saveState = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(st, null, 1)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); } catch {} }, 300); };
  const idOf = file => crypto.createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 12);
  // ---- who may see what (SEC-20261211-2): these lists name files, so Adult entries only go to accounts that may see
  // Adult things right now. Adult = a word in its names or folders, or the library / bookshelf knows the file is Adult.
  const access = session => ctx.adultAccess?.(session) ?? (ctx.adultOk?.(session) ? 'ok' : 'no'); // 'ok' | 'locked' | 'no'
  const adultWord = s => !!s && (ADULT_RE.test(s) || bk.ADULT.test(s));
  const isAdult = x => {
    if (x.adult || x.book?.adult || [x.rel, x.path, x.from, x.to, x.reason, x.error].some(adultWord)) return true;
    const dup = /^Already (in the library|on the bookshelf) as (.+)\.$/.exec(x.reason || '');
    const files = [x.path, x.to && path.join(x.book ? DATA : locations().library, x.to), dup && path.join(dup[1] === 'in the library' ? locations().library : path.join(DATA, 'Books'), dup[2])].filter(Boolean);
    return files.some(f => {
      const v = ctx.getVideo?.(ctx.videoIdOf?.(f)); if (v && ctx.categoryOf?.(v) === 'adult') return true;
      const b = ctx.books?.all().find(b => path.resolve(b.path).toLowerCase() === path.resolve(f).toLowerCase()); return !!b && ctx.books.adultOf(b);
    });
  };
  const shown = (session, list) => access(session) === 'ok' ? list : list.filter(x => !isAdult(x));
  const publicState = session => {
    const may = access(session), queue = shown(session, st.queue), log = st.log.slice(0, 50);
    return { queue, log: shown(session, log), hiddenAdult: may === 'locked' ? st.queue.length - queue.length + log.length - shown(session, log).length : 0, // "unlock to see them"
      running: job ? { total: job.total, done: job.done, current: job.adult && may !== 'ok' ? '' : job.current } : null, relocating: reloc ? { ...reloc } : null, locations: locations(), settings: settings() };
  };
  // events reach every open window, kids' too: no names, paths or counts. Windows fetch what they may see themselves.
  const tell = () => broadcast('import', { running: !!job, relocating: reloc ? { done: reloc.done, total: reloc.total } : null });

  // ---------------- identify ----------------
  // rel: the path inside the inbox (folder names help: "Anime\", "Adult\", "Movie Name (2010)\file.mkv", "Show\S01E02.mkv")
  function guess(file, root) {
    const rel = root && inside(file, root) ? path.relative(root, file) : path.basename(file);
    const parts = rel.split(/[\\/]/), name = parts.pop();
    const p = { ...parseTitle(name) };
    const folders = parts.filter(x => !/^(season|series|s)\s*\d+$|^specials$|^(movies?|shows?|tv|anime|adult|uploads?|imported.*)$/i.test(x));
    const near = folders.length ? parseTitle(folders[folders.length - 1] + '.mkv') : null;
    if (!p.title && near?.title) Object.assign(p, { title: near.title, year: p.year || near.year });
    // "Movie Name (2010)\movie-1080p.mkv": the folder knows better than a scrambled file name
    if (p.season == null && p.episode == null && near?.title && near.year && !p.year) Object.assign(p, { title: near.title, year: near.year });
    if (p.season == null) { const sf = parts.map(x => /^(?:season|series|s)\s*(\d+)$/i.exec(x)).find(Boolean); if (sf && p.episode != null) p.season = +sf[1]; }
    // picked by hand (no root): an Adult folder anywhere above keeps it Adult, like books
    const adult = adultWord(parts.join('/')) || (!root && adultWord(path.dirname(file)));
    const anime = !adult && (ANIME_RE.test(parts.join('/')) || /^\[[^\]]+\]/.test(name));
    return { ...p, episodeLike: p.season != null || p.episode != null, adult, anime, rel, name };
  }
  // -> { kind: 'movie'|'show'|'adult', title, year?, season?, episode?, epTitle?, checked } or { needsMatch: reason }
  async function identify(g, forced) {
    if (g.adult) return { kind: 'adult', title: g.title || path.parse(g.name).name, checked: false };
    const want = forced || {};
    const isShow = want.type ? want.type === 'tv' : g.episodeLike;
    const title = want.title || g.title;
    if (!title) return { needsMatch: 'The name doesn’t say what it is.' };
    if (isShow && (want.episode ?? g.episode) == null) return { needsMatch: 'Looks like an episode, but the episode number is missing.' };
    let info = null;
    const onlineOk = g.anime || !!config.tmdbKey; // anime: MyAnimeList (works without a key); the rest: TMDB
    if (!want.title && onlineOk) {
      const pseudo = { id: 'import-' + idOf(g.rel), name: g.name, path: g.rel, root: '', folder: '', autoCategory: g.anime ? 'anime' : 'none',
        parsed: { ...g, title, season: isShow ? (g.season ?? 1) : null, episode: isShow ? g.episode : null } };
      try { info = await infoFor(pseudo); } catch (e) { return { needsMatch: `Couldn’t look it up: ${e.message}` }; }
      if (!info) return { needsMatch: `“${title}”${g.year ? ` (${g.year})` : ''} wasn’t found on ${g.anime ? 'MyAnimeList' : 'TMDB'}.` };
    }
    if (isShow) {
      const season = want.season ?? g.season ?? 1, episode = want.episode ?? g.episode;
      const show = want.title || info?.title || title;
      let epTitle = '';
      if (info?.tmdbId && info.source !== 'mal' && info.type === 'tv' && config.tmdbKey) {
        try { epTitle = ((await tmdbLib.season(config.tmdbKey, info.tmdbId, season)).find(e => e.episode === episode) || {}).name || ''; } catch {}
      }
      return { kind: 'show', anime: g.anime, title: show, season, episode, epTitle: /^Episode \d+$/i.test(epTitle) ? '' : epTitle, checked: !!info || !!want.title };
    }
    const year = want.year || info?.year || g.year;
    if (!year) return { needsMatch: 'No year: several movies could have this name.' };
    return { kind: 'movie', anime: g.anime, title: want.title || info?.title || title, year, checked: !!info || !!want.title };
  }
  function destFor(id, ext, libDir) {
    if (id.kind === 'adult') return path.join(libDir, 'Adult', safeName(id.title) + ext);
    const top = id.anime ? 'Anime' : id.kind === 'show' ? 'Shows' : 'Movies';
    if (id.kind === 'show') {
      const show = safeName(id.title), code = `S${pad(id.season)}E${pad(id.episode)}`;
      return path.join(libDir, top, show, `Season ${id.season}`, `${show} - ${code}${id.epTitle ? ` - ${safeName(id.epTitle)}` : ''}${ext}`);
    }
    const t = `${safeName(id.title)} (${id.year})`;
    return path.join(libDir, top, t, t + ext);
  }

  // ---------------- moving files safely ----------------
  async function shape(file) { // streams + length, to check a copy against its source
    const f = getFfmpeg(), pp = f && mediaInfo.ffprobePath(f.path); if (!pp) return null;
    return new Promise(resolve => {
      const p = spawn(pp, ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', file], { windowsHide: true });
      let out = ''; p.stdout.on('data', d => { out += d; });
      const t = setTimeout(() => p.kill(), 60e3);
      p.on('error', () => { clearTimeout(t); resolve(null); });
      p.on('close', () => { clearTimeout(t); try { const j = JSON.parse(out); resolve({ streams: (j.streams || []).length, duration: +j.format?.duration || 0 }); } catch { resolve(null); } });
    });
  }
  // keep = copy only (the source stays). Returns the final path. Both ends are "busy" while this runs, so delete after
  // watching (lib/autodelete.js) never removes a file halfway through a move.
  async function moveFile(src, dst, opts = {}) {
    const ad = ctx.autoDelete, files = [path.resolve(src), path.resolve(dst)];
    files.forEach(f => ad?.markBusy(f));
    try { return await moveFileNow(src, dst, opts); } finally { files.forEach(f => ad?.unmarkBusy(f)); }
  }
  async function moveFileNow(src, dst, { keep = false, video = false } = {}) {
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    if (!keep && sameDrive(src, dst)) { await fsp.rename(src, dst); return dst; }
    const part = dst + '.importing';
    await fsp.copyFile(src, part);
    const [a, b] = await Promise.all([fsp.stat(src), fsp.stat(part)]);
    if (a.size !== b.size) { await fsp.rm(part, { force: true }); throw new Error('The copy came out a different size.'); }
    if (video) {
      const [x, y] = [await shape(src), await shape(part)];
      if (x && (!y || x.streams !== y.streams || Math.abs(x.duration - y.duration) > 1)) { await fsp.rm(part, { force: true }); throw new Error('The copy didn’t match the original.'); }
    }
    await fsp.rename(part, dst);
    if (!keep) await fsp.rm(src, { force: true });
    return dst;
  }
  async function freePath(dst, src, anyway) { // an existing different file keeps its name; ours gets " (2)"
    let d = dst;
    for (let i = 2; fs.existsSync(d); i++) {
      if (!anyway) try { const [a, b] = await Promise.all([fsp.stat(d), fsp.stat(src)]); if (a.size === b.size) return { dup: d }; } catch {}
      d = dst.replace(/(\.[^.]+)$/, ` (${i})$1`);
    }
    return { path: d };
  }

  // ---------------- one file ----------------
  // opts: { root (the inbox, for folder hints), keep (copy), forced (a match chosen by hand), user }
  async function importFile(src, opts = {}) {
    const L = ensure();
    const g = guess(src, opts.root);
    if (/(^|[^a-z])sample([^a-z]|$)/i.test(g.name)) {
      const size = (await fsp.stat(src)).size;
      if (size < 400e6) return { skipped: 'sample' };
    }
    const id = await identify(g, opts.forced);
    if (id.needsMatch) {
      const qid = idOf(src);
      st.queue = [{ id: qid, path: src, rel: g.rel, reason: id.needsMatch, guess: { title: g.title || '', year: g.year || null, season: g.season ?? null, episode: g.episode ?? null, type: g.episodeLike ? 'tv' : 'movie', anime: g.anime }, keep: !!opts.keep, at: Date.now() },
        ...st.queue.filter(q => q.id !== qid)].slice(0, 500);
      saveState();
      return { needsMatch: id.needsMatch };
    }
    const ext = path.extname(src).toLowerCase();
    const want = destFor(id, ext, L.library);
    const fp = await freePath(want, src, opts.anyway);
    if (fp.dup) {
      st.queue = [{ id: idOf(src), path: src, rel: g.rel, reason: `Already in the library as ${path.relative(L.library, fp.dup)}.`, guess: { title: id.title, year: id.year || null, season: id.season ?? null, episode: id.episode ?? null, type: id.kind === 'show' ? 'tv' : 'movie', anime: !!id.anime }, duplicate: true, keep: !!opts.keep, at: Date.now() },
        ...st.queue.filter(q => q.id !== idOf(src))];
      saveState();
      return { duplicate: fp.dup };
    }
    const subs = await mediaInfo.sidecarSubs(src);
    const left = opts.root && !opts.keep ? await bk.leftovers(src, opts.root) : null;
    const dst = await moveFile(src, fp.path, { keep: opts.keep, video: true });
    if (left) for (const [k, l] of Object.entries(left)) st.left[k] = { ...l, j: l.j || (st.left[k]?.s === l.s && st.left[k]?.m === l.m ? st.left[k].j : 0) };
    const oldBase = path.basename(src, path.extname(src)), newBase = path.basename(dst, path.extname(dst));
    for (const sb of subs) { // "<name>.en.srt" → "<new name>.en.srt"
      const t = path.join(path.dirname(dst), newBase + path.basename(sb.file).slice(oldBase.length));
      if (!fs.existsSync(t)) await moveFile(sb.file, t, { keep: opts.keep }).catch(() => {});
    }
    st.queue = st.queue.filter(q => q.id !== idOf(src));
    st.log = [{ from: g.rel, to: path.relative(L.library, dst), checked: id.checked, ...(id.kind === 'adult' ? { adult: true } : {}), by: opts.user || 'inbox', at: Date.now() }, ...st.log].slice(0, 300);
    saveState();
    console.log(`[import] ${g.rel} → ${path.relative(L.library, dst)}${id.checked ? '' : ' (not checked online: no TMDB key)'}`);
    return { to: dst };
  }

  // ---------------- books (rules in lib/import-books.js; the shelf is lib/books.js) ----------------
  const BOOKS = path.join(DATA, 'Books');
  // b: { path, dir, rel, adult }
  async function importBook(b, opts = {}) {
    const qid = idOf(b.path);
    const want = bk.destination(BOOKS, b, b.adult);
    const free = await bk.freeName(want, b.path, b.dir, opts.anyway);
    if (free.dup) {
      st.queue = [{ id: qid, path: b.path, rel: b.rel, reason: `Already on the bookshelf as ${path.relative(BOOKS, free.dup)}.`, book: { dir: !!b.dir, rel: b.rel, adult: !!b.adult }, duplicate: true, keep: !!opts.keep, at: Date.now() },
        ...st.queue.filter(q => q.id !== qid)].slice(0, 500);
      saveState();
      return { duplicate: free.dup };
    }
    const ad = ctx.autoDelete, busy = [path.resolve(b.path), path.resolve(free.path)];
    busy.forEach(f => ad?.markBusy(f));
    try { await bk.moveBook(b.path, free.path, { dir: b.dir, keep: opts.keep }); } finally { busy.forEach(f => ad?.unmarkBusy(f)); }
    const to = path.join('Books', path.relative(BOOKS, free.path));
    st.queue = st.queue.filter(q => q.id !== qid);
    st.log = [{ from: b.rel, to, checked: true, book: true, by: opts.user || 'inbox', at: Date.now() }, ...st.log].slice(0, 300);
    saveState();
    console.log(`[import] ${b.rel} → ${to}`);
    return { to: free.path };
  }
  // Is this leftover really junk? A sample clip, or a small junk-type file. Never a book, and never a .txt big enough to be one.
  async function junkFile(dir, name) {
    let s; try { s = await fsp.stat(path.join(dir, name)); } catch { return false; }
    if (!s.isFile() || bk.BOOK.test(name) || !bk.isLeft(st.left, path.join(dir, name), s)?.j) return false; // only what came with the video, unchanged
    if (VIDEO.test(name)) return /(^|[^a-z])sample([^a-z]|$)/i.test(name) && s.size < 400e6;
    return JUNK.test(name) && !(/\.txt$/i.test(name) && s.size > 64 * 1024);
  }
  // All of it has to be junk that came with a video, and not so many pictures that it may be a comic.
  async function onlyJunk(dir, names) {
    if (!names.length || names.filter(bk.isImg).length > 20) return false;
    for (const n of names) if (!(await junkFile(dir, n))) return false;
    return true;
  }

  // ---------------- the inbox ----------------
  const seen = new Map(); // path -> size at the last look (a file still being copied keeps growing)
  const seenBooks = new Map(); // the same for books: path -> { sig, at }
  let job = null;
  async function walk(dir, out, skipDir) {
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (path.resolve(full).toLowerCase() !== path.resolve(skipDir).toLowerCase() && !e.name.startsWith('.')) await walk(full, out, skipDir); }
      else if (e.isFile() && VIDEO.test(e.name)) out.push(full);
    }
  }
  // folders the import emptied (and junk files in them, when that's on); never the inbox itself, never outside it
  async function tidy(dirs, inbox) {
    const order = [...dirs].sort((a, b) => b.length - a.length);
    for (let d of order) {
      while (inside(d, inbox)) {
        let names; try { names = await fsp.readdir(d); } catch { break; }
        if (settings().junk && await onlyJunk(d, names)) {
          for (const n of names) await fsp.rm(path.join(d, n), { force: true, recursive: false }).catch(() => {});
          names = await fsp.readdir(d).catch(() => names);
        }
        if (names.length) break;
        await fsp.rmdir(d).catch(() => {});
        d = path.dirname(d);
      }
    }
  }
  // with the junk setting on: inbox folders left holding only junk (an earlier import took the video), untouched
  // for 10 minutes, so a folder still being copied in is never removed
  async function sweepJunk(L) {
    const dirs = [];
    const walkDirs = async d => { let es; try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; } for (const e of es) if (e.isDirectory() && !e.name.startsWith('.')) { const f = path.join(d, e.name); if (path.resolve(f).toLowerCase() !== path.resolve(L.library).toLowerCase()) { dirs.push(f); await walkDirs(f); } } };
    await walkDirs(L.inbox);
    const quiet = [];
    for (const d of dirs) {
      let names; try { names = await fsp.readdir(d); } catch { continue; }
      if (!(await onlyJunk(d, names))) continue;
      const times = await Promise.all(names.map(n => fsp.stat(path.join(d, n)).then(s => s.mtimeMs, () => Date.now())));
      if (Math.max(...times, (await fsp.stat(d)).mtimeMs) < Date.now() - 10 * 60e3) quiet.push(d);
    }
    if (quiet.length) await tidy(new Set(quiet), L.inbox);
  }
  async function processInbox(force) {
    if (job || reloc) return;
    const L = ensure();
    for (const [k, l] of Object.entries(st.left)) { // forget leftovers that are gone or changed
      const s = await fsp.stat(k).catch(() => null);
      if (!s || s.size !== l.s || Math.round(s.mtimeMs) !== l.m) { delete st.left[k]; saveState(); }
    }
    if (settings().junk) await sweepJunk(L).catch(() => {}); // first, so nothing it removes is picked up below
    const files = []; await walk(L.inbox, files, L.library);
    const ready = [];
    for (const f of files) {
      let s; try { s = await fsp.stat(f); } catch { continue; }
      const key = path.resolve(f), was = seen.get(key); seen.set(key, s.size);
      if (st.skipped[key] && st.skipped[key] === s.mtimeMs) continue; // set aside by hand ("Leave it")
      if (st.queue.some(q => path.resolve(q.path) === key)) continue; // waiting for a match
      if (!force && (was !== s.size || Date.now() - s.mtimeMs < 15e3)) continue; // still being copied in
      ready.push(f);
    }
    for (const k of seen.keys()) if (!files.some(f => path.resolve(f) === k)) seen.delete(k);
    const books = await bk.findBooks(L.inbox, { isVideo: n => VIDEO.test(n), skip: [L.library], left: st.left });
    let settling = false;
    const now = Date.now(), keys = new Set();
    for (const b of books) {
      const key = path.resolve(b.path); keys.add(key);
      let s; try { s = await fsp.stat(b.path); } catch { continue; }
      if (!b.sig || (st.skipped[key] && st.skipped[key] === s.mtimeMs) || st.queue.some(q => path.resolve(q.path) === key)) continue;
      const was = seenBooks.get(key);
      if (!was || was.sig !== b.sig) { seenBooks.set(key, { sig: b.sig, at: now }); if (b.dir || !force) { settling = true; continue; } }
      else if (now - was.at < 15e3 && (b.dir || !force)) { settling = true; continue; } // a folder of pictures may still be filling up
      ready.push(b);
    }
    for (const k of seenBooks.keys()) if (!keys.has(k)) seenBooks.delete(k);
    if (settling) { clearTimeout(inboxT); inboxT = setTimeout(() => processInbox().catch(() => {}), 17e3); }
    if (!ready.length || job || reloc) return;
    await runBatch(ready, { root: L.inbox, tidyIn: L.inbox });
  }
  async function runBatch(list, opts) {
    job = { total: list.length, done: 0, current: '' }; tell();
    const dirs = new Set(), added = []; let books = 0, openVideos = 0, openBooks = 0; // open…: not Adult, fine to mention to everyone
    try {
      for (const item of list) { // a video's path, or { book: true, path, … }
        const f = item.book ? item.path : item;
        job.adult = isAdult({ path: f, adult: item.adult }); job.current = path.basename(f); tell();
        try {
          const r = item.book ? await importBook(item, opts) : await importFile(f, opts);
          if (r.to) {
            const adult = isAdult({ path: f, adult: item.adult, reason: r.to }); // the place it went says so too
            if (item.book) { books++; if (!adult) openBooks++; } else { added.push(r.to); if (!adult) openVideos++; }
            if (opts.tidyIn && !opts.keep) { dirs.add(path.dirname(f)); if (item.dir) dirs.add(f); } }
        } catch (e) { console.warn(`[import] ${path.basename(f)}: ${e.message}`); st.log = [{ from: path.basename(f), error: e.message, ...(job.adult ? { adult: true } : {}), at: Date.now() }, ...st.log].slice(0, 300); saveState(); }
        job.done++;
      }
      if (opts.tidyIn) await tidy(dirs, opts.tidyIn);
    } finally { job = null; tell(); }
    if (added.length) {
      await ctx.rescan();
      const ids = added.map(ctx.videoIdOf).filter(id => ctx.getVideo(id));
      if (ids.length) ctx.announce?.('media-added', { ids });
    }
    if (books) broadcast('library', { reason: 'books' }); // lib/books.js looks at its folders again
    if (added.length || books) broadcast('import', { done: true, added: openVideos, books: openBooks });
    return added.length + books;
  }
  let watcher = null, watchedInbox = null, inboxT = null;
  function watchInbox() {
    const L = ensure();
    if (watchedInbox === L.inbox) return;
    try { watcher?.close(); } catch {}
    watchedInbox = L.inbox;
    try {
      watcher = fs.watch(L.inbox, { recursive: true }, (evt, f) => {
        if (f && inside(path.join(L.inbox, f), L.library)) return; // our own moves into the library
        clearTimeout(inboxT); inboxT = setTimeout(() => processInbox().catch(e => console.warn(`[import] ${e.message}`)), 20e3);
      });
      watcher.on('error', () => { watcher = null; watchedInbox = null; });
    } catch (e) { console.warn(`[import] can't watch the inbox: ${e.message}`); }
  }
  setTimeout(() => { try { watchInbox(); processInbox().catch(() => {}); } catch (e) { console.warn(`[import] ${e.message}`); } }, 15e3).unref();
  setInterval(() => { try { watchInbox(); processInbox().catch(() => {}); } catch {} }, 60e3).unref();

  // ---------------- choosing another location (moves the library safely) ----------------
  let reloc = null;
  async function relocate(base) {
    const from = locations();
    const c = settings(), prevBase = c.base;
    c.base = base || null;
    const to = locations(); c.base = prevBase; // switch only once everything is copied
    if (path.resolve(to.library).toLowerCase() === path.resolve(from.library).toLowerCase()) return { same: true };
    // the new library can't be inside the current one, nor the other way round (the copy would copy itself)
    if (inside(to.library, from.library) || inside(from.library, to.library) || inside(to.inbox, from.library)) throw new Error('Pick a folder outside the current library.');
    fs.mkdirSync(to.library, { recursive: true }); hide(to.library);
    const all = [];
    // subtitles and other files in the library go along too
    const walkAll = async d => { let es; try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) await walkAll(f); else if (e.isFile()) all.push(f); } };
    await walkAll(from.library);
    reloc = { total: all.length, done: 0, to: to.library }; tell();
    const moved = [];
    try {
      for (const f of all) {
        const dst = path.join(to.library, path.relative(from.library, f));
        await moveFile(f, dst, { keep: true, video: VIDEO.test(f) }); // copy + check first; the originals go only at the end
        moved.push([f, dst]); reloc.done++; if (reloc.done % 10 === 0) tell();
      }
      // everything is there: switch over, carry each video's tags/history/thumbnails to its new id
      c.base = base || null; save('config.json', config);
      ctx.setLibraryDir(from.library, to.library);
      for (const [a, b] of moved) if (VIDEO.test(a)) { ctx.forgetPath(a); ctx.migrateId(ctx.videoIdOf(a), ctx.videoIdOf(b)); }
      const left = [];
      for (const [a] of moved) await fsp.rm(a, { force: true }).catch(() => left.push(a)); // a file being played can't go yet
      await tidy(new Set(moved.map(([a]) => path.dirname(a))), path.dirname(from.library)).catch(() => {});
      // everything waiting in the old inbox (videos, subtitles, the rest) moves to the new one; the folders it leaves empty go
      const waiting = [];
      const walkInbox = async d => { let es; try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) { if (path.resolve(f).toLowerCase() !== path.resolve(from.library).toLowerCase()) await walkInbox(f); } else if (e.isFile()) waiting.push(f); } };
      await walkInbox(from.inbox);
      for (const f of waiting) await moveFile(f, path.join(to.inbox, path.relative(from.inbox, f)), { video: VIDEO.test(f) }).catch(() => {});
      const emptied = new Set(); const walkDirs = async d => { let es; try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; } for (const e of es) if (e.isDirectory()) { const f = path.join(d, e.name); emptied.add(f); await walkDirs(f); } };
      await walkDirs(from.inbox);
      // what came with a video is remembered at its new place
      for (const [k, v] of Object.entries(st.left)) if (inside(k, bk.keyOf(from.inbox))) { st.left[bk.keyOf(path.join(to.inbox, path.relative(bk.keyOf(from.inbox), k)))] = v; delete st.left[k]; }
      saveState();
      await tidy(emptied, from.inbox).catch(() => {});
      await fsp.rmdir(from.inbox).catch(() => {}); // only if it's empty now (the default one is recreated when it's used again)
      console.log(`[import] library moved to ${to.library} (${moved.length} files${left.length ? `, ${left.length} old copies still in use` : ''})`);
      if (left.length) setTimeout(() => left.forEach(a => fs.rm(a, { force: true }, () => {})), 10 * 60e3).unref();
      watchInbox(); await ctx.rescan();
      return { moved: moved.length, left: left.length };
    } catch (e) {
      for (const [, b] of moved) await fsp.rm(b, { force: true }).catch(() => {}); // undo the copies; the originals were never touched
      throw e;
    } finally { reloc = null; tell(); }
  }

  // ---------------- routes ----------------
  const MAX_NAME = 180;
  const cleanRel = s => String(s || '').split(/[\\/]+/).map(x => safeName(x)).filter(x => x && x !== '.' && x !== '..').join(path.sep);
  async function handle(req, res, { url, p, method, session }) {
    if (!p.startsWith('/api/import')) return false;
    const no = (code, error) => { send(res, code, { error }); return true; };
    const editor = canEditShared(session.user) && ctx.roleOf?.(session.user) !== 'kid';
    if (p === '/api/import' && method === 'GET') { // an account that can't import isn't told what others import
      ensure(); send(res, 200, { ...(editor ? publicState(session) : { queue: [], log: [], hiddenAdult: 0, running: null, relocating: null, locations: { inbox: '' }, settings: {} }), canImport: editor, admin: isAdmin(session.user) }); return true;
    }
    if (!editor) return no(403, "Your account can't import videos.");

    // check the inbox now (also files that only just arrived)
    if (p === '/api/import/scan' && method === 'POST') { processInbox(true).catch(e => console.warn(`[import] ${e.message}`)); send(res, 202, { ok: true }); return true; }

    // files or folders on this PC (desktop app): copied (default) or moved
    if (p === '/api/import/paths' && method === 'POST') {
      if (!ctx.isThisPC(req)) return no(403, 'Only from the app on this PC. Use upload from other devices.');
      const { paths = [], move = false } = await readJson(req);
      const files = [], books = [], L = ensure();
      for (const x of paths.slice(0, 2000)) {
        let s; const full = path.resolve(String(x)); try { s = await fsp.stat(full); } catch { continue; }
        if (s.isDirectory()) {
          await walk(full, files, L.library);
          books.push(...await bk.findBooks(full, { isVideo: n => VIDEO.test(n), skip: [L.library, BOOKS], left: st.left, self: true, base: path.dirname(full) }));
        } else if (s.isFile() && VIDEO.test(full)) files.push(full);
        else if (s.isFile() && bk.BOOK.test(full)) books.push({ book: true, dir: false, path: full, rel: path.basename(full) });
      }
      // an Adult folder anywhere above keeps the book Adult, even though that folder isn't part of what was picked
      for (const b of books) b.adult = bk.ADULT.test((b.dir ? b.path : path.dirname(b.path)).replace(/\\/g, '/'));
      const mine = [...books.filter(b => !inside(b.path, BOOKS) && !inside(b.path, L.library)), ...files.filter(f => !inside(f, L.library))];
      if (!mine.length) return no(400, 'No videos or books there.');
      if (job) return no(409, 'An import is already running. Try again when it finishes.');
      runBatch(mine, { keep: !move, user: session.user, tidyIn: null }).catch(e => console.warn(`[import] ${e.message}`));
      send(res, 202, { count: mine.length }); return true;
    }

    // upload from any device: ?name=<file>&dir=<folder inside the upload> — written to the inbox as .part, renamed when complete
    if (p === '/api/import/upload' && method === 'POST') {
      const L = ensure();
      const name = safeName(path.basename(url.searchParams.get('name') || '')).slice(0, MAX_NAME);
      if (!name || !(VIDEO.test(name) || SUBS.test(name) || bk.BOOK.test(name))) return no(400, 'Only videos, subtitles and books can be uploaded.');
      const len = +req.headers['content-length'] || 0, max = settings().maxUploadGB * 1e9;
      if (!len) return no(411, 'Unknown size.');
      if (len > max) return no(413, `That file is larger than the ${settings().maxUploadGB} GB limit.`);
      try { const f = await fsp.statfs(L.inbox); if (f.bavail * f.bsize < len + 2e9) return no(507, 'Not enough free space on the drive with the library.'); } catch {}
      const dir = path.join(L.inbox, 'Uploads', cleanRel(url.searchParams.get('dir')));
      if (!inside(path.join(dir, name), L.inbox) || inside(path.join(dir, name), L.library)) return no(400, 'Bad folder.');
      await fsp.mkdir(dir, { recursive: true });
      const part = path.join(dir, name + '.part');
      const out = fs.createWriteStream(part);
      let got = 0, failed = false;
      req.on('data', d => { got += d.length; if (got > max) { failed = true; req.destroy(); } });
      req.pipe(out);
      await new Promise(resolve => { out.on('finish', resolve); out.on('error', () => { failed = true; resolve(); }); req.on('aborted', () => { failed = true; out.destroy(); resolve(); }); req.on('error', () => { failed = true; resolve(); }); });
      if (failed || got !== len) { await fsp.rm(part, { force: true }).catch(() => {}); if (!res.headersSent) send(res, 400, { error: 'The upload didn’t finish.' }); return true; }
      let final = path.join(dir, name);
      for (let i = 2; fs.existsSync(final); i++) final = path.join(dir, name.replace(/(\.[^.]+)$/, ` (${i})$1`));
      await fsp.rename(part, final);
      clearTimeout(inboxT); inboxT = setTimeout(() => processInbox(true).catch(() => {}), 3000); // the rest of a multi-file upload may follow
      send(res, 200, { ok: true, name: path.basename(final) }); return true;
    }

    // "Needs a match": { id, type: 'movie'|'tv', title, year, season, episode } — a title chosen by hand (from the search or typed)
    if (p === '/api/import/match' && method === 'POST') {
      const b = await readJson(req);
      const q = shown(session, st.queue).find(x => x.id === b.id); if (!q) return no(404, 'That file is no longer waiting.');
      if (!fs.existsSync(q.path)) { st.queue = st.queue.filter(x => x !== q); saveState(); return no(404, 'The file is gone.'); }
      if (q.book) { // a book only waits when it's already on the shelf
        if (!b.importAnyway) return no(409, 'It’s already on the bookshelf. Tick “Import anyway” to keep both.');
        const L = locations();
        try {
          const r = await importBook({ ...q.book, path: q.path }, { keep: q.keep, anyway: true, user: session.user });
          if (inside(q.path, L.inbox) && !q.keep) await tidy(new Set([path.dirname(q.path), ...(q.book.dir ? [q.path] : [])]), L.inbox);
          broadcast('library', { reason: 'books' });
          send(res, 200, { to: path.join('Books', path.relative(BOOKS, r.to)), queue: shown(session, st.queue) });
        } catch (e) { send(res, 500, { error: e.message }); }
        tell(); return true;
      }
      const forced = { type: b.type === 'tv' ? 'tv' : 'movie', title: String(b.title || '').trim().slice(0, 200), year: +b.year || null,
        season: b.season != null && b.season !== '' ? +b.season : null, episode: b.episode != null && b.episode !== '' ? +b.episode : null };
      if (!forced.title) return no(400, 'Give it a title.');
      if (forced.type === 'movie' && !forced.year) return no(400, 'Give the movie its year.');
      if (forced.type === 'tv' && (forced.episode == null || !(forced.episode >= 0))) return no(400, 'Give the episode number.');
      if (q.duplicate && !b.importAnyway) return no(409, 'It’s already in the library. Tick “Import anyway” to keep both.');
      st.queue = st.queue.filter(x => x !== q); saveState();
      try {
        const L = locations();
        const r = await importFile(q.path, { root: inside(q.path, L.inbox) ? L.inbox : null, keep: q.keep, forced, anyway: !!b.importAnyway, user: session.user });
        if (r.to) { if (inside(q.path, L.inbox) && !q.keep) await tidy(new Set([path.dirname(q.path)]), L.inbox); await ctx.rescan(); ctx.announce?.('media-added', { ids: [ctx.videoIdOf(r.to)] }); }
        send(res, 200, { needsMatch: r.needsMatch, duplicate: !!r.duplicate, to: r.to ? path.relative(L.library, r.to) : undefined, queue: shown(session, st.queue) });
      } catch (e) { send(res, 500, { error: e.message }); }
      tell(); return true;
    }
    // leave a waiting file where it is (it isn't tried again until it changes)
    if (p === '/api/import/skip' && method === 'POST') {
      const { id } = await readJson(req);
      const q = shown(session, st.queue).find(x => x.id === id);
      if (q) { try { st.skipped[path.resolve(q.path)] = (await fsp.stat(q.path)).mtimeMs; } catch {} st.queue = st.queue.filter(x => x !== q); saveState(); }
      send(res, 200, { queue: shown(session, st.queue) }); tell(); return true;
    }

    if (!isAdmin(session.user)) return no(403, 'Only an admin can change this.');
    if (p === '/api/import/settings' && method === 'POST') {
      const b = await readJson(req), s = settings();
      if ('junk' in b) s.junk = !!b.junk;
      if ('maxUploadGB' in b) s.maxUploadGB = Math.max(1, Math.min(2000, Math.round(+b.maxUploadGB) || 100));
      save('config.json', config); send(res, 200, publicState(session)); return true;
    }
    // { base: 'D:\\Media' } or { base: null } (back to the app's data folder)
    if (p === '/api/import/location' && method === 'POST') {
      const { base } = await readJson(req);
      const b = base ? path.resolve(String(base).trim()) : null;
      if (b && !path.isAbsolute(String(base).trim())) return no(400, 'Pick a full folder path (like D:\\Media).');
      if (b) { try { fs.mkdirSync(b, { recursive: true }); fs.accessSync(b, fs.constants.W_OK); } catch { return no(400, "Can't write to that folder."); } }
      if (job || reloc) return no(409, 'An import or a move is running. Try again when it finishes.');
      { // same check as relocate(), answered right away
        const from = locations(), to = b ? { library: path.join(b, 'Smile Video Viewer', 'Library'), inbox: path.join(b, 'Smile Video Viewer') } : { library: path.join(DATA, 'Library'), inbox: path.join(DATA, 'Inbox') };
        if (inside(to.library, from.library) || inside(from.library, to.library) || inside(to.inbox, from.library)) return no(400, 'Pick a folder outside the current library.');
      }
      relocate(b).then(r => broadcast('import', { relocated: true, moved: r.moved })).catch(e => { console.warn(`[import] moving the library failed: ${e.message}`); broadcast('import', { relocateError: 'a file couldn’t be copied (Settings → Logs says which)' }); });
      send(res, 202, { ok: true }); return true;
    }
    return no(404, 'Not found.');
  }

  return { handle, locations, ensure, processInbox };
}

module.exports = { createImporter };
