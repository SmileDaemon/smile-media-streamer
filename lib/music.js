'use strict';
// 🎵 Music (server side; the page is public/music.js).
//   Where    folders an admin picks (config.music.dirs), scanned at start, every 30 minutes and when files change
//   Formats  MP3, FLAC, M4A/AAC, OGG, Opus, WAV. What a player can't play (ALAC on Windows, Ogg on an iPhone…) is
//            turned into MP3 by ffmpeg when it's installed (kept in music-cache/); otherwise it can be downloaded.
//   Tags     lib/musictags.js reads them at once (no npm package); ffprobe refines them in the background when ffmpeg
//            is installed. Files without tags fall back to folder and file names (Artist/Album/01 Title.mp3).
//   Stored   <data>/music.json (the index, can be deleted), music-covers/, music-cache/ (both can be deleted),
//            music-playlists.json (per account, shareable like video playlists), config.music (folders, what kids
//            don't see), and each person's play counts and place in long tracks in userdata[user].music
// Who sees it: admins and standard accounts; restricted accounts within their limits (the general section, no tag
// limit); kids everything except albums and artists an admin hid from kids; guests only a music playlist their pass
// names (lib/family.js asks guestList / guestServe). Music in a folder called Adult (xxx, nsfw…, as for books) follows
// the Adult rules (ctx.adultAccess): never kids or guests, the Adult PIN for the rest. Files are served only from
// inside the music folders, checked again on every request after links are followed (safePath).
// Kids' screen time and bedtime cover music: lib/family.js gate() runs before handle() (server.js), refuses a kid's
// stream / convert / file once time is up and counts songs on the same counter as videos; the page ticks while a song plays.
// Music stays on this PC: no linked PCs, cluster or DLNA.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const musictags = require('./musictags');
const mediaInfo = require('./mediainfo');

const TYPES = { '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav' };
const COVER_NAMES = /^(cover|folder|front|album|albumart(small|large)?|albumartwork)\.(jpe?g|png)$/i;
const DISC_DIR = /^(cd|disc|disk)\s*\d+$/i;
const LONG = 15 * 60;              // tracks at least this long keep each person's place in them
const CACHE_MAX = 2 * 1024 ** 3;   // converted copies kept up to this much
const SKIP = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git']);
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/&/g, 'and').replace(/^(the|a|an)\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const isImage = b => b && b.length > 8 && ((b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG'));
const ADULT_DIR = /(^|[^a-z])(adult|xxx|nsfw|porn|hentai|18\+|r18)([^a-z]|$)/; // the same words as books (lib/books.js)
const inside = (p, d) => { const r = path.relative(path.resolve(d), path.resolve(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

// The type a player is asked about (audio.canPlayType), so it can ask for a converted copy instead.
function mimeOf(ext, codec) {
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.flac') return 'audio/flac';
  if (ext === '.wav') return `audio/wav; codecs="${!codec || codec === 'pcm' ? 1 : codec}"`;
  if (ext === '.m4a' || ext === '.aac') {
    const c = { alac: 'alac', flac: 'flac', opus: 'opus', ac3: 'ac-3', eac3: 'ec-3', mp3: 'mp3' }[codec];
    return c ? `audio/mp4; codecs="${c}"` : ext === '.aac' ? 'audio/aac' : 'audio/mp4; codecs="mp4a.40.2"';
  }
  return `audio/ogg; codecs="${codec === 'opus' || (ext === '.opus' && !codec) ? 'opus' : codec === 'flac' ? 'flac' : 'vorbis'}"`;
}
// Tags missing? Then the names: <root>/Artist/Album (2001)/CD1/03 - Title.mp3
function fromNames(full, root) {
  const parts = path.relative(root, full).split(path.sep), file = parts.pop();
  let disc = null;
  if (parts.length && DISC_DIR.test(parts[parts.length - 1])) disc = +/\d+/.exec(parts.pop())[0];
  let title = path.basename(file, path.extname(file)).replace(/_/g, ' ').trim(), track = null, artist = '', album = '', year = null;
  const m = /^(\d{1,3})(?:\s*[-.)]\s*|\s+)(.+)$/.exec(title); if (m) { track = +m[1]; title = m[2].trim(); }
  if (parts.length >= 2) { album = parts[parts.length - 1]; artist = parts[parts.length - 2]; } else if (parts.length === 1) album = parts[0];
  if (album && !artist) { const d = /^(.+?)\s+-\s+(.+)$/.exec(album); if (d) { artist = d[1]; album = d[2]; } }
  const y = /\s*[([](\d{4})[)\]]\s*/.exec(album); if (y) { year = +y[1]; album = album.replace(y[0], ' ').trim(); }
  if (!artist) { const d = /^(.+?)\s+-\s+(.+)$/.exec(title); if (d) { artist = d[1]; title = d[2]; } }
  return { title, artists: artist ? [artist] : [], album, track, disc, year };
}

function createMusic(ctx) {
  const { send, readJson, config, save, load, ud, userdata, users, isAdmin, roleOf, DATA, getFfmpeg, streamFile, musicVisible, broadcast, sendTo } = ctx;
  const adultOk = session => typeof ctx.adultAccess === 'function' && ctx.adultAccess(session) === 'ok'; // fails closed
  const FILE = path.join(DATA, 'music.json'), COVERS = path.join(DATA, 'music-covers'), CACHE = path.join(DATA, 'music-cache');
  for (const d of [COVERS, CACHE]) fs.mkdirSync(d, { recursive: true });
  const cfg = () => { const m = config.music ||= {}; m.dirs ||= []; m.kidsHidden ||= {}; m.kidsHidden.albums ||= {}; m.kidsHidden.artists ||= {}; return m; };
  let files = {}; try { files = JSON.parse(fs.readFileSync(FILE, 'utf8')).files || {}; } catch {}
  let saveT;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(FILE + '.tmp', JSON.stringify({ files })); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.warn('[music] could not save: ' + e.message); } }, 500); };
  const idOf = p => hash('music:' + path.resolve(p).toLowerCase());
  let tracks = new Map(), albums = new Map(), folderImages = new Map();

  // ---------------- scanning ----------------
  async function walk(root, dir, out, imgs, depth = 0) {
    if (depth > 20) return;
    let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name.toLowerCase())) await walk(root, full, out, imgs, depth + 1); continue; }
      if (!e.isFile()) continue;
      if (COVER_NAMES.test(e.name)) { const st = await fsp.stat(full).catch(() => null); if (st) (imgs.get(dir) || imgs.set(dir, []).get(dir)).push({ name: e.name, mtime: Math.round(st.mtimeMs) }); continue; }
      if (!TYPES[path.extname(e.name).toLowerCase()]) continue;
      let st; try { st = await fsp.stat(full); } catch { continue; }
      out.set(full, { root, size: st.size, mtime: Math.round(st.mtimeMs) });
    }
  }
  let scanning = null, again = false;
  function scan() {
    if (scanning) { again = true; return scanning; }
    return scanning = (async () => {
      const found = new Map(), imgs = new Map();
      for (const d of cfg().dirs) await walk(d, d, found, imgs);
      let changed = found.size !== Object.keys(files).length;
      for (const p of Object.keys(files)) if (!found.has(p)) { delete files[p]; changed = true; }
      for (const [p, f] of found) {
        const old = files[p];
        if (old && old.size === f.size && old.mtime === f.mtime && old.root === f.root) continue;
        let tags = null; try { tags = await musictags.read(p); } catch {}
        files[p] = { ...f, tags: tags || {}, src: 'b' }; changed = true;
      }
      folderImages = imgs;
      build();
      if (changed) { persist(); broadcast('music', { count: tracks.size }); console.log(`[music] ${tracks.size} track(s) in ${albums.size} album(s)`); }
      probePass().catch(e => console.warn('[music] ffprobe: ' + e.message));
    })().finally(() => { scanning = null; if (again) { again = false; scan(); } });
  }
  function build() {
    const t2 = new Map(), a2 = new Map(), roots = new Set(cfg().dirs);
    for (const [p, f] of Object.entries(files)) {
      if (!roots.has(f.root) || !inside(p, f.root)) continue; // a folder an admin removed (the next scan forgets it)
      const g = f.tags || {}, n = fromNames(p, f.root), ext = path.extname(p).toLowerCase();
      const adult = ADULT_DIR.test((path.basename(f.root) + '/' + path.dirname(path.relative(f.root, p))).toLowerCase());
      const t = { id: idOf(p), path: p, root: f.root, adult, ext, size: f.size, mtime: f.mtime,
        title: g.title || n.title, artists: g.artists?.length ? g.artists : n.artists, album: g.album || n.album, albumArtist: g.albumArtist || (g.compilation ? 'Various Artists' : ''),
        track: g.track ?? n.track, disc: g.disc ?? n.disc, year: g.year || n.year, genres: g.genres || [], duration: g.duration || null, codec: g.codec || '', pic: !!g.pic };
      const dir = path.dirname(p), albumDir = DISC_DIR.test(path.basename(dir)) ? path.dirname(dir) : dir;
      t.albumDir = albumDir;
      t.albumId = hash('album:' + (adult ? 'adult:' : '') + norm(t.album) + '|' + (t.albumArtist ? 'a:' + norm(t.albumArtist) : 'f:' + albumDir.toLowerCase())); // an Adult album never shares a cover with another
      t2.set(t.id, t);
      let a = a2.get(t.albumId);
      if (!a) a2.set(t.albumId, a = { id: t.albumId, title: t.album || 'Unknown album', albumArtist: t.albumArtist, tracks: [], year: null, genres: new Set(), added: 0, dirs: new Set() });
      a.tracks.push(t); a.year ||= t.year; a.added = Math.max(a.added, t.mtime); a.dirs.add(albumDir); a.dirs.add(dir);
      for (const x of t.genres) a.genres.add(x);
    }
    for (const a of a2.values()) {
      a.tracks.sort((x, y) => (x.disc || 0) - (y.disc || 0) || (x.track ?? 999) - (y.track ?? 999) || x.title.localeCompare(y.title, undefined, { numeric: true }));
      const names = new Set(a.tracks.map(t => t.artists.join(', ')).filter(Boolean));
      a.artist = a.albumArtist || (names.size === 1 ? [...names][0] : names.size ? 'Various Artists' : 'Unknown artist');
      a.genres = [...a.genres];
      const pt = a.tracks.find(t => t.pic);
      if (pt) a.cover = { kind: 't', id: pt.id, v: hash(pt.path + pt.mtime).slice(0, 8) };
      else for (const d of a.dirs) { const im = (folderImages.get(d) || [])[0]; if (im) { const fp = path.join(d, im.name); a.cover = { kind: 'f', path: fp, v: hash(fp + im.mtime).slice(0, 8) }; break; } }
    }
    tracks = t2; albums = a2;
  }
  // ffprobe (with ffmpeg installed) fills in what the built-in reader missed and corrects lengths, one file at a time
  let probing = false;
  async function probePass() {
    const f = getFfmpeg(), pp = f && mediaInfo.ffprobePath(f.path);
    if (!pp || probing) return;
    probing = true; let n = 0;
    try {
      for (const [p, e] of Object.entries(files)) {
        if (e.src !== 'b' || files[p] !== e) continue;
        const r = await ffprobe(pp, p);
        if (files[p] !== e) continue; // changed meanwhile
        if (r) { const g = e.tags || {}; for (const [k, v] of Object.entries(r)) if (v != null && v !== '' && !(Array.isArray(v) && !v.length) && (k === 'duration' || k === 'codec' || g[k] == null || g[k] === '' || (Array.isArray(g[k]) && !g[k].length))) g[k] = v; e.tags = g; }
        e.src = 'p'; n++;
        if (n % 200 === 0) { build(); persist(); }
      }
    } finally { probing = false; }
    if (n) { build(); persist(); broadcast('music', { count: tracks.size }); }
  }
  function ffprobe(pp, file) {
    return new Promise(resolve => {
      const p = spawn(pp, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file], { windowsHide: true });
      let out = ''; const t = setTimeout(() => p.kill(), 20000);
      p.stdout.on('data', d => { if (out.length < 4e6) out += d; });
      p.on('error', () => { clearTimeout(t); resolve(null); });
      p.on('close', () => {
        clearTimeout(t);
        let j; try { j = JSON.parse(out); } catch { return resolve(null); }
        const a = (j.streams || []).find(s => s.codec_type === 'audio'); if (!a) return resolve(null);
        const tg = {}; for (const src of [a.tags, j.format?.tags]) for (const [k, v] of Object.entries(src || {})) tg[k.toLowerCase()] ??= String(v);
        const pr = s => { const m = /^\s*(\d+)?(?:\s*\/\s*(\d+))?/.exec(s || '') || []; return [m[1] ? +m[1] : null, m[2] ? +m[2] : null]; };
        const [track, trackOf] = pr(tg.track || tg.tracknumber), [disc, discOf] = pr(tg.disc || tg.discnumber);
        const y = /(\d{4})/.exec(tg.date || tg.year || '');
        const codec = /^pcm_/.test(a.codec_name) ? 'pcm' : a.codec_name || '';
        resolve({ title: (tg.title || '').trim(), artists: tg.artist ? tg.artist.split(/\s*;\s*|\u0000/).filter(Boolean) : [], album: (tg.album || '').trim(),
          albumArtist: (tg.album_artist || tg.albumartist || tg['album artist'] || '').trim(), track, trackOf: trackOf || +tg.tracktotal || null, disc, discOf: discOf || +tg.disctotal || null,
          year: y ? +y[1] : null, genres: tg.genre ? tg.genre.split(/\s*;\s*/).filter(Boolean) : [], compilation: tg.compilation === '1' || undefined,
          duration: +j.format?.duration || +a.duration || null, codec, pic: (j.streams || []).some(s => s.codec_type === 'video') || undefined });
      });
    });
  }
  // watch the folders: new, changed or removed songs show up by themselves
  const watchers = new Map(); let watchT;
  function syncWatchers() {
    const dirs = cfg().dirs;
    for (const [d, w] of watchers) if (!dirs.includes(d)) { w.close(); watchers.delete(d); }
    for (const d of dirs) {
      if (watchers.has(d)) continue;
      try {
        const w = fs.watch(d, { recursive: true }, (evt, file) => {
          const ext = file && path.extname(file).toLowerCase();
          if (ext && !TYPES[ext] && !/^\.(jpe?g|png)$/.test(ext)) return;
          clearTimeout(watchT); watchT = setTimeout(scan, 3000);
        });
        w.on('error', () => { w.close(); watchers.delete(d); });
        watchers.set(d, w);
      } catch (e) { console.warn(`[music] cannot watch ${d}: ${e.message}`); }
    }
  }
  setTimeout(() => { build(); syncWatchers(); scan(); }, 2500).unref();
  setInterval(scan, 30 * 60e3).unref();

  // ---------------- who sees what ----------------
  function mode(session) { // 'ok' | 'kid' | 'no'
    if (roleOf(session.user) === 'kid') return 'kid';
    return musicVisible(session) === 'ok' ? 'ok' : 'no';
  }
  const kidHidden = t => { const h = cfg().kidsHidden, a = albums.get(t.albumId); return !!h.albums[t.albumId] || [...t.artists, a?.artist].some(x => x && h.artists[norm(x)]); };
  const viewer = session => ({ m: mode(session), adult: adultOk(session) }); // once per request
  const visible = (v, t) => (!t.adult || (v.adult && v.m !== 'kid')) && (v.m === 'ok' || (v.m === 'kid' && !kidHidden(t)));
  const see = (session, id, v = viewer(session)) => { const t = tracks.get(id); return t && visible(v, t) ? t : null; };
  const editor = session => !['kid', 'restricted'].includes(roleOf(session.user));
  const mine = user => { const d = ud(user); d.music ||= {}; d.music.plays ||= {}; d.music.pos ||= {}; return d.music; };
  const tView = t => ({ id: t.id, t: t.title, a: t.artists, al: t.albumId, n: t.track, d: t.disc, y: t.year, g: t.genres, du: t.duration ? Math.round(t.duration * 10) / 10 : null, x: t.ext.slice(1), m: mimeOf(t.ext, t.codec), ad: t.mtime, sz: t.size });
  const aView = (a, admin) => ({ id: a.id, t: a.title, a: a.artist, y: a.year, c: a.cover?.v || null, ad: a.added, g: a.genres, ...(admin ? { kh: !!cfg().kidsHidden.albums[a.id] } : {}) });

  // Every file sent or handed to ffmpeg must be inside a music folder now, after links are followed: the real path, or a 404
  async function safePath(p) {
    const real = await fsp.realpath(p).catch(() => null);
    if (real) for (const d of cfg().dirs) { const rd = await fsp.realpath(d).catch(() => null); if (rd && inside(real, rd)) return real; }
    throw Object.assign(new Error('Song not found.'), { status: 404 });
  }

  // ---------------- covers ----------------
  const busy = new Map();
  const once = (k, fn) => { if (!busy.has(k)) busy.set(k, fn().finally(() => busy.delete(k))); return busy.get(k); };
  function run(cmd, args, ms) {
    return new Promise((res, rej) => {
      const p = spawn(cmd, args, { windowsHide: true }); let err = '';
      const t = setTimeout(() => p.kill(), ms);
      p.stderr.on('data', d => { if (err.length < 2000) err += d; });
      p.on('error', e => { clearTimeout(t); rej(e); });
      p.on('close', c => { clearTimeout(t); c === 0 ? res() : rej(new Error(err.trim().split('\n')[0] || 'ffmpeg failed or took too long')); });
    });
  }
  async function coverFile(a) {
    const c = a.cover; if (!c) return null;
    const out = path.join(COVERS, `${a.id}-${c.v}.img`);
    if (fs.existsSync(out)) return out;
    return once('cover' + a.id, async () => {
      const f = getFfmpeg(); let src = c.kind === 'f' ? await safePath(c.path) : null, tmp = null;
      if (c.kind === 't') {
        const t = tracks.get(c.id); if (!t) return null;
        const tp = await safePath(t.path), r = await musictags.read(tp, { picture: true }).catch(() => null);
        if (isImage(r?.picture?.data)) { tmp = path.join(COVERS, a.id + '.tmp'); await fsp.writeFile(tmp, r.picture.data); src = tmp; }
        else if (f) { tmp = path.join(COVERS, a.id + '.tmp.jpg'); try { await run(f.path, ['-v', 'error', '-y', '-i', tp, '-map', '0:v:0', '-frames:v', '1', tmp], 30000); src = tmp; } catch { tmp = null; } }
      }
      if (!src) return null;
      try {
        if (f) await run(f.path, ['-v', 'error', '-y', '-i', src, '-vf', "scale='min(600,iw)':-2", '-frames:v', '1', '-q:v', '4', '-f', 'image2', '-c:v', 'mjpeg', out], 30000);
        else throw new Error('no ffmpeg');
      } catch { const buf = await fsp.readFile(src).catch(() => null); if (!isImage(buf) || buf.length > 15e6) return null; await fsp.writeFile(out, buf); }
      finally { if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {}); }
      for (const n of await fsp.readdir(COVERS).catch(() => [])) if (n.startsWith(a.id + '-') && n !== path.basename(out)) await fsp.rm(path.join(COVERS, n), { force: true }).catch(() => {}); // older versions
      return out;
    });
  }
  async function sendCover(req, res, a) {
    const f = await coverFile(a).catch(() => null);
    if (!f) { send(res, 404, { error: 'No cover.' }); return; }
    const head = Buffer.alloc(4); const fd = await fsp.open(f, 'r'); try { await fd.read(head, 0, 4, 0); } finally { await fd.close(); }
    streamFile(req, res, f, head[0] === 0x89 ? 'image/png' : 'image/jpeg', { 'Cache-Control': 'private, max-age=604800' });
  }

  // ---------------- converted copies (MP3), for what a player can't play ----------------
  async function trimCache() {
    const l = await Promise.all((await fsp.readdir(CACHE).catch(() => [])).map(async n => { const st = await fsp.stat(path.join(CACHE, n)).catch(() => null); return st && { n, t: st.mtimeMs, s: st.size }; }));
    let total = 0;
    for (const x of l.filter(Boolean).sort((a, b) => b.t - a.t)) { total += x.s; if (total > CACHE_MAX) await fsp.rm(path.join(CACHE, x.n), { force: true }).catch(() => {}); }
  }
  async function converted(t) {
    const src = await safePath(t.path), f = getFfmpeg(); if (!f) throw Object.assign(new Error('This song can’t be played here. Install ffmpeg on the PC to convert it, or download it.'), { status: 409 });
    const out = path.join(CACHE, `${t.id}-${t.mtime.toString(36)}.mp3`);
    if (fs.existsSync(out)) { const now = new Date(); await fsp.utimes(out, now, now).catch(() => {}); return out; }
    return once('conv' + t.id, async () => {
      const part = out + '.part';
      try { await run(f.path, ['-v', 'error', '-y', '-i', src, '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', part], 10 * 60e3); await fsp.rename(part, out); }
      catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); console.warn(`[music] convert ${path.basename(t.path)}: ${e.message}`); throw Object.assign(new Error('This song couldn’t be converted.'), { status: 422 }); }
      trimCache().catch(() => {});
      return out;
    });
  }
  async function sendAudio(req, res, t, convert) {
    if (convert) return streamFile(req, res, await converted(t), 'audio/mpeg', { 'Cache-Control': 'private, max-age=3600' });
    streamFile(req, res, await safePath(t.path), TYPES[t.ext] || 'application/octet-stream', { 'Cache-Control': 'private, max-age=3600' });
  }

  // ---------------- playlists (per account, shared like video playlists) ----------------
  const lists = load('music-playlists.json', { lists: {} });
  const saveLists = () => save('music-playlists.json', lists);
  const access = (pl, user) => pl.owner === user ? 'owner' : pl.share?.[user] || null;
  const members = pl => new Set([pl.owner, ...Object.keys(pl.share || {})]);
  const tell = who => sendTo(c => who.has(c.user), 'musicPlaylists', {});
  const listsFor = user => Object.values(lists.lists).filter(pl => users[pl.owner] && access(pl, user));
  function plView(pl, session) {
    const v = viewer(session), items = pl.items.filter(id => see(session, id, v));
    return { id: pl.id, name: pl.name, owner: pl.owner, access: access(pl, session.user), items, hidden: pl.items.length - items.length,
      share: pl.owner === session.user ? pl.share || {} : undefined, updated: pl.updated };
  }
  const cleanIds = (ids, session, v = viewer(session)) => [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)))].filter(id => see(session, id, v));

  // ---------------- routes ----------------
  async function handle(req, res, { url, p, method, session }) {
    if (p !== '/api/music' && !p.startsWith('/api/music/')) return false;
    const ok = (o, c = 200) => { send(res, c, o); return true; }, fail = (c, error) => ok({ error }, c);
    const v = viewer(session), m0 = v.m, admin = isAdmin(session.user);
    if (m0 === 'no') return p === '/api/music' && method === 'GET' ? ok({ tracks: [], albums: [], none: true }) : fail(403, 'Music isn’t available for this account.');
    let m;
    try {
      if (p === '/api/music' && method === 'GET') {
        const ts = [...tracks.values()].filter(t => visible(v, t)), ids = new Set(ts.map(t => t.albumId)), me = mine(session.user);
        const f = admin && getFfmpeg();
        return ok({ tracks: ts.map(tView), albums: [...albums.values()].filter(a => ids.has(a.id)).map(a => aView(a, admin)), me: { plays: me.plays, pos: me.pos },
          canEdit: editor(session), kid: m0 === 'kid', convert: !!getFfmpeg(), long: LONG,
          ...(admin ? { dirs: cfg().dirs, ffmpeg: !!f, ffprobe: !!(f && mediaInfo.ffprobePath(f.path)), kidsArtists: Object.values(cfg().kidsHidden.artists), scanning: !!scanning || probing } : {}) });
      }
      if (p === '/api/music/rescan' && method === 'POST') { if (!editor(session)) return fail(403, 'Your account can’t do that.'); await scan(); return ok({ ok: true, count: tracks.size }); }
      if (p === '/api/music/settings' && method === 'POST') {
        if (!admin) return fail(403, 'Only an admin can do that.');
        const j = await readJson(req);
        if (Array.isArray(j.dirs)) {
          const l = [];
          for (const d of j.dirs.slice(0, 50).map(String)) { let st = null; try { st = await fsp.stat(d); } catch {} if (!path.isAbsolute(d) || !st?.isDirectory()) return fail(400, 'That folder doesn’t exist: ' + d); l.push(path.resolve(d)); }
          cfg().dirs = [...new Set(l)];
        }
        save('config.json', config); syncWatchers(); scan(); return ok({ ok: true });
      }
      if (p === '/api/music/kids' && method === 'POST') { // an admin hides an album or an artist from kids profiles
        if (!admin) return fail(403, 'Only an admin can do that.');
        const j = await readJson(req), h = cfg().kidsHidden;
        if (j.album) { const a = albums.get(String(j.album)); if (!a) return fail(404, 'Album not found.'); if (j.hidden) h.albums[a.id] = a.title; else delete h.albums[a.id]; }
        else if (j.artist) { const name = String(j.artist).slice(0, 200), k = norm(name); if (!k) return fail(400, 'Which artist?'); if (j.hidden) h.artists[k] = name; else delete h.artists[k]; }
        else return fail(400, 'Which album or artist?');
        save('config.json', config); broadcast('music', { count: tracks.size }); return ok({ ok: true });
      }
      if (p === '/api/music/me' && method === 'GET') { const me = mine(session.user); return ok({ plays: me.plays, pos: me.pos }); }
      // ---- playlists ----
      if (p === '/api/music/playlists' && method === 'GET') return ok({ playlists: listsFor(session.user).map(pl => plView(pl, session)), users: Object.keys(users).filter(n => n !== session.user) });
      if (p === '/api/music/playlists' && method === 'POST') {
        const j = await readJson(req), name = String(j.name || '').trim().slice(0, 80);
        if (!name) return fail(400, 'Give the playlist a name.');
        if (listsFor(session.user).filter(pl => pl.owner === session.user).length >= 300) return fail(400, 'That’s a lot of playlists. Delete some first.');
        const id = crypto.randomBytes(6).toString('hex');
        const pl = lists.lists[id] = { id, name, owner: session.user, items: cleanIds(j.items, session, v).slice(0, 5000), share: {}, created: Date.now(), updated: Date.now() };
        saveLists(); tell(members(pl)); return ok(plView(pl, session));
      }
      if ((m = /^\/api\/music\/playlists\/([a-f0-9]{12})$/.exec(p))) {
        const pl = lists.lists[m[1]], acc = pl && users[pl.owner] && access(pl, session.user);
        if (!acc) return fail(404, 'Playlist not found.');
        if (method === 'DELETE') {
          const who = members(pl);
          if (acc === 'owner') delete lists.lists[pl.id]; else delete pl.share[session.user]; // someone else's: stop seeing it
          saveLists(); tell(who); return ok({ ok: true });
        }
        if (method !== 'PATCH') return fail(405, 'Not allowed.');
        const j = await readJson(req);
        if (['name', 'items', 'add', 'remove'].some(k => j[k] !== undefined) && acc === 'view') return fail(403, 'You can only listen to this playlist.');
        if (j.share !== undefined && acc !== 'owner') return fail(403, 'Only the owner can share it.');
        const before = members(pl);
        if (j.name !== undefined) { const n = String(j.name).trim().slice(0, 80); if (n) pl.name = n; }
        if (j.items !== undefined) { const kept = pl.items.filter(id => !see(session, id, v)); pl.items = [...cleanIds(j.items, session, v), ...kept].slice(0, 5000); } // keep what this person can't see
        if (j.add !== undefined) pl.items = [...new Set([...pl.items, ...cleanIds(j.add, session, v)])].slice(0, 5000);
        if (j.remove !== undefined) { const r = new Set(Array.isArray(j.remove) ? j.remove : []); pl.items = pl.items.filter(id => !r.has(id)); }
        if (j.share !== undefined) { const sh = {}; for (const [u, a] of Object.entries(j.share || {})) if (users[u] && u !== pl.owner && (a === 'view' || a === 'edit')) sh[u] = a; pl.share = sh; }
        pl.updated = Date.now(); saveLists(); tell(new Set([...before, ...members(pl)]));
        return ok(plView(pl, session));
      }
      if ((m = /^\/api\/music\/cover\/([a-f0-9]{16})$/.exec(p)) && method === 'GET') {
        const a = albums.get(m[1]); if (!a || !a.tracks.some(t => visible(v, t))) return fail(404, 'No cover.');
        await sendCover(req, res, a); return true;
      }
      // ---- one song ----
      if (!(m = /^\/api\/music\/([a-f0-9]{16})\/(stream|convert|file|played|pos)$/.exec(p))) return fail(404, 'Not found.');
      const t = see(session, m[1], v); if (!t) return fail(404, 'Song not found.');
      if (method === 'GET' && (m[2] === 'stream' || m[2] === 'convert')) { await sendAudio(req, res, t, m[2] === 'convert'); return true; }
      if (method === 'GET' && m[2] === 'file') {
        if (m0 === 'kid') return fail(403, 'Kids profiles can’t download songs. Listen to them here instead.');
        streamFile(req, res, await safePath(t.path), 'application/octet-stream', { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(t.path))}` }); return true;
      }
      if (method === 'POST' && m[2] === 'played') { // counted once per listen (the page sends it halfway through or at the end)
        const me = mine(session.user), r = me.plays[t.id] || [0, 0]; me.plays[t.id] = [r[0] + 1, Date.now()];
        if (t.duration >= LONG) delete me.pos[t.id];
        save('userdata.json', userdata); return ok({ plays: me.plays[t.id] });
      }
      if (method === 'PUT' && m[2] === 'pos') { // the place in a long track (an audiobook-length mix, a live set…)
        const j = await readJson(req), me = mine(session.user), at = Math.max(0, +j.t || 0);
        if (!(t.duration >= LONG) || at < 15 || at > t.duration - 30) delete me.pos[t.id]; else me.pos[t.id] = Math.round(at);
        save('userdata.json', userdata); return ok({ ok: true });
      }
      return fail(405, 'Not allowed.');
    } catch (e) {
      if (res.headersSent) { res.destroy(); return true; }
      return fail(e.status || 422, e.code === 'ENOENT' ? 'The file is gone.' : e.message);
    }
  }

  // ---------------- guests (lib/family.js): a pass for one music playlist ----------------
  const playlistName = id => lists.lists[id] && users[lists.lists[id].owner] ? lists.lists[id].name : null;
  const ownerOf = id => lists.lists[id]?.owner || null;
  function guestTrack(scope, id) { const pl = scope?.type === 'music' && lists.lists[scope.id]; const t = pl && pl.items.includes(id) ? tracks.get(id) : null; return t && !t.adult ? t : null; }
  function guestList(scope) {
    const pl = scope?.type === 'music' && lists.lists[scope.id]; if (!pl) return [];
    return pl.items.map(id => tracks.get(id)).filter(t => t && !t.adult).map(t => { const a = albums.get(t.albumId); return { id: t.id, title: t.title, artist: t.artists.join(', '), album: a?.title || '', duration: t.duration, mime: mimeOf(t.ext, t.codec), cover: !!a?.cover }; });
  }
  async function guestServe(req, res, kind, id, scope) { // kind: 'song' | 'songcover'; false = not this pass's
    const t = guestTrack(scope, id); if (!t) return false;
    if (kind === 'songcover') { const a = albums.get(t.albumId); if (!a) return false; await sendCover(req, res, a); return true; }
    try { await sendAudio(req, res, t, new URL(req.url, 'http://x').searchParams.get('convert') === '1'); } catch (e) { if (!res.headersSent) send(res, e.status || 422, { error: e.message }); }
    return true;
  }
  function onUserDeleted(name) {
    let changed = false;
    for (const pl of Object.values(lists.lists)) {
      if (pl.owner === name) { delete lists.lists[pl.id]; changed = true; } else if (pl.share?.[name]) { delete pl.share[name]; changed = true; }
    }
    if (changed) saveLists();
  }
  function stop() { for (const w of watchers.values()) w.close(); watchers.clear(); }
  return { handle, scan, stop, playlistName, ownerOf, guestList, guestServe, onUserDeleted, count: () => tracks.size };
}

module.exports = { createMusic, mimeOf, fromNames };
