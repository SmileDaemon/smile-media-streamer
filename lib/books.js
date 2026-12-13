'use strict';
// Books, comics and manga, next to the videos.
//   Formats  PDF (pages drawn by Windows, lib/pdf-pages.ps1) · EPUB · CBZ · CBR/CB7/CBT (Windows' own tar.exe) ·
//            folders of pictures · TXT/MD/FB2 · MOBI/AZW/AZW3/DJVU… (listed and downloadable; they open too when
//            Calibre is installed, which turns them into EPUB)
//   Where    <data>/Books, folders an admin adds (config.books.dirs), and book files inside the video folders
//   Info     lib/bookinfo.js: Open Library (books), AniList (manga), Comic Vine (comics; needs a key)
//   Stored   <data>/books.json (details), books-cache/ (pages, can be deleted), book-covers/; each person's place is in
//            userdata[user].books
// Adult books follow the same rules as Adult videos (ctx.bookVisible -> visibility() in server.js).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { openZip, zipRead, parseName, readEpub, chapterHtml, unxml, isImg, IMG } = require('./bookfiles');
const bookinfo = require('./bookinfo');

const TYPES = { '.pdf': 'pdf', '.epub': 'epub', '.cbz': 'zip', '.cbr': 'arc', '.cb7': 'arc', '.cbt': 'arc', '.txt': 'text', '.md': 'text', '.fb2': 'text',
  '.mobi': 'convert', '.azw': 'convert', '.azw3': 'convert', '.djvu': 'convert', '.lit': 'convert', '.rtf': 'convert', '.docx': 'convert' };
const ONLY_IN_BOOK_FOLDERS = new Set(['.txt', '.md', '.rtf', '.docx', '.lit']); // next to videos these are usually notes
const WEB = { ...IMG, '.svg': 'image/svg+xml', '.css': 'text/css; charset=utf-8', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
// A book's own pages may show pictures and styles from the book, and nothing else: no scripts, no outside connections.
const EPUB_CSP = "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-same-origin";
const GB = 1024 ** 3, MAX_UNPACKED = 3 * GB, MIN_FREE = 2 * GB;
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;
const norm = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, 'and').replace(/^(the|a|an)\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function createBooks(ctx) {
  const { send, readJson, config, save, ud, userdata, isAdmin, canEditShared, roleOf, DATA, getFfmpeg, streamFile, bookVisible } = ctx;
  const CACHE = path.join(DATA, 'books-cache'), COVERS = path.join(DATA, 'book-covers'), HOME = path.join(DATA, 'Books'), FILE = path.join(DATA, 'books.json');
  for (const d of [CACHE, COVERS, HOME]) fs.mkdirSync(d, { recursive: true });
  let store = {}; try { store = JSON.parse(fs.readFileSync(FILE, 'utf8')).books || {}; } catch {}
  let saveT;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(FILE + '.tmp', JSON.stringify({ books: store })); fs.renameSync(FILE + '.tmp', FILE); } catch (e) { console.warn('[books] could not save: ' + e.message); } }, 400); };
  const dirs = () => [HOME, ...((config.books || {}).dirs || [])];
  const idOf = p => crypto.createHash('sha1').update('book:' + path.resolve(p).toLowerCase()).digest('hex').slice(0, 16);
  const inside = (p, d) => { const r = path.relative(path.resolve(d), path.resolve(p)); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  let shelf = new Map();

  // ---------------- scanning ----------------
  function make(full, root, st, type) {
    const ext = type === 'images' ? '' : path.extname(full), rel = path.relative(root, full);
    const where = (path.basename(root) + '/' + (type === 'images' ? rel : path.dirname(rel))).toLowerCase();
    const kind = /(^|[^a-z])(manga|manhwa|manhua)([^a-z]|$)/.test(where) ? 'manga' : ['zip', 'arc', 'images'].includes(type) || /(^|[^a-z])comics?([^a-z]|$)/.test(where) ? 'comic' : 'book';
    return { id: idOf(full), path: full, type, ext: ext.slice(1).toLowerCase() || 'images', size: st.size, mtime: Math.round(st.mtimeMs), parsed: parseName(path.basename(full, ext)),
      autoKind: kind, autoAdult: /(^|[^a-z])(adult|xxx|nsfw|porn|hentai|18\+|r18)([^a-z]|$)/.test(where), folder: path.dirname(rel) === '.' ? '' : path.dirname(rel) };
  }
  async function walk(root, dir, out, bookFolder, depth = 0) {
    if (depth > 15) return;
    let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    es = es.filter(e => !e.name.startsWith('.') && !e.name.startsWith('$'));
    const files = es.filter(e => e.isFile()), imgs = files.filter(e => isImg(e.name));
    // a folder of pictures is a book (only in book folders: next to videos, pictures are posters)
    if (bookFolder && dir !== root && imgs.length >= 3 && imgs.length >= files.length * 0.7) { const st = await fsp.stat(dir); out.set(idOf(dir), make(dir, root, { size: 0, mtimeMs: st.mtimeMs }, 'images')); }
    for (const e of files) {
      const ext = path.extname(e.name).toLowerCase();
      if (!TYPES[ext] || (!bookFolder && ONLY_IN_BOOK_FOLDERS.has(ext))) continue;
      const full = path.join(dir, e.name); let st; try { st = await fsp.stat(full); } catch { continue; }
      const b = make(full, root, st, TYPES[ext]); out.set(b.id, b);
    }
    for (const e of es) if (e.isDirectory()) await walk(root, path.join(dir, e.name), out, bookFolder, depth + 1);
  }
  let scanning = null;
  function scan() {
    return scanning ||= (async () => {
      const out = new Map();
      for (const d of config.dirs || []) await walk(d, d, out, false);
      for (const d of dirs()) await walk(d, d, out, true);
      if (out.size !== shelf.size) console.log(`[books] ${out.size} book(s)`);
      shelf = out;
      lookupPass().catch(e => console.warn('[books] info: ' + e.message));
    })().finally(() => { scanning = null; });
  }
  setTimeout(scan, 3000).unref(); setInterval(scan, 10 * 60e3).unref();
  ctx.onBroadcast('library', () => setTimeout(scan, 1500));

  // ---------------- what people see ----------------
  const rec = b => store[b.id] || {};
  const kindOf = b => rec(b).kind || b.autoKind;
  const adultOf = b => rec(b).adult ?? (b.autoAdult || !!rec(b).info?.adult);
  function access(session, b) { // 'ok' | 'locked' (Adult, PIN needed) | 'no'
    const role = roleOf(session.user);
    if (role === 'guest') return 'no';
    if (role === 'kid' && rec(b).kidOk && !adultOf(b)) return 'ok'; // an admin said it's fine for kids
    return bookVisible(session, adultOf(b) ? 'adult' : 'none');
  }
  const see = (session, id) => { const b = shelf.get(id); return b && access(session, b) === 'ok' ? b : null; };
  const editor = session => canEditShared(session.user) && !['kid', 'restricted', 'guest'].includes(roleOf(session.user));
  const calibre = () => ['C:\\Program Files\\Calibre2\\ebook-convert.exe', 'C:\\Program Files (x86)\\Calibre2\\ebook-convert.exe'].find(p => fs.existsSync(p)) || null;
  function view(session, b) {
    const r = rec(b), i = r.info || {}, me = ud(session.user).books?.[b.id] || {};
    return { id: b.id, title: r.title || i.title || r.epubTitle || b.parsed.title, author: r.author || i.author || r.epubAuthor || b.parsed.author || '', year: i.year || b.parsed.year, number: b.parsed.number, kind: kindOf(b), ext: b.ext, size: b.size, added: b.mtime,
      folder: b.folder, adult: adultOf(b), kidOk: !!r.kidOk, info: r.info ? { overview: i.overview || '', genres: i.genres || [], rating: i.rating || null, source: i.source, url: i.url || '' } : null,
      readable: b.type !== 'convert' || !!calibre(), frac: me.frac || 0, at: me.at || null, readAt: me.readAt || 0, done: !!me.done, fav: !!me.fav, v: b.mtime.toString(36) + (r.info?.cover ? 'c' + (r.info.ref || '') : '') };
  }

  // ---------------- pages ----------------
  const zips = new Map();
  async function zipOf(b, file = b.path) {
    const k = b.id + file, c = zips.get(k); if (c && c.mtime === b.mtime) return c.zip;
    const zip = await openZip(file); zips.set(k, { mtime: b.mtime, zip }); if (zips.size > 20) zips.delete(zips.keys().next().value); return zip;
  }
  const cacheDir = b => path.join(CACHE, `${b.id}-${b.mtime.toString(36)}`);
  const busy = new Map(); // the same job never runs twice at once
  const once = (k, fn) => { if (!busy.has(k)) busy.set(k, fn().finally(() => busy.delete(k))); return busy.get(k); };
  const freeSpace = async dir => { try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; } };
  async function folderSize(dir) { // never follows links
    let n = 0;
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) { const f = path.join(dir, e.name); if (e.isDirectory()) n += await folderSize(f); else if (e.isFile()) n += (await fsp.stat(f).catch(() => ({ size: 0 }))).size; }
    return n;
  }
  function run(cmd, args, opts = {}, ms = 180000, tooMuch = null) { // tooMuch(): asked twice a second; true stops it
    return new Promise((res, rej) => {
      const p = spawn(cmd, args, { windowsHide: true, ...opts }); let out = '', err = '', checking = false;
      const t = setTimeout(() => p.kill(), ms);
      const w = tooMuch && setInterval(async () => { if (checking) return; checking = true; if (await tooMuch().catch(() => false)) p.kill(); checking = false; }, 500);
      p.on('close', () => clearInterval(w)); p.on('error', () => clearInterval(w));
      p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { if (err.length < 2000) err += d; });
      p.on('error', e => { clearTimeout(t); rej(e); });
      p.on('close', c => { clearTimeout(t); c === 0 ? res(out) : rej(new Error(err.trim().split('\n')[0] || 'It failed or took too long.')); });
    });
  }
  async function trimCache() { // keep the 12 most recently opened books
    const names = await fsp.readdir(CACHE).catch(() => []);
    const l = (await Promise.all(names.map(async n => ({ n, t: (await fsp.stat(path.join(CACHE, n)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })))).sort((a, b) => b.t - a.t);
    for (const x of l.slice(12)) await fsp.rm(path.join(CACHE, x.n), { recursive: true, force: true }).catch(() => {});
  }
  async function ready(dir) { await fsp.mkdir(dir, { recursive: true }); const now = new Date(); await fsp.utimes(dir, now, now).catch(() => {}); trimCache().catch(() => {}); return dir; }
  async function listImages(dir, depth = 0) { // real files only: never follows a link out of the folder
    if (depth > 6) return [];
    const out = [];
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...await listImages(f, depth + 1)); else if (e.isFile() && isImg(e.name)) out.push(f);
    }
    return out;
  }
  const extract = b => once('x' + b.id, async () => { // CBR / CB7 / CBT
    const dir = cacheDir(b), mark = path.join(dir, '.done');
    if (fs.existsSync(mark)) return ready(dir);
    await fsp.rm(dir, { recursive: true, force: true }); await ready(dir);
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    // an archive can unpack to far more than its size: stop at 3 GB, or when the drive is down to 2 GB
    const full = async () => (await freeSpace(dir)) < MIN_FREE || (await folderSize(dir)) > MAX_UNPACKED;
    if (await full()) { await fsp.rm(dir, { recursive: true, force: true }); throw new Error('There isn’t enough free space on the PC to open this comic.'); }
    try { await run(tar, ['-xf', path.resolve(b.path), '-C', dir], {}, 180000, full); if (await full()) throw new Error('too big'); } catch { await fsp.rm(dir, { recursive: true, force: true }); throw new Error('This comic couldn’t be unpacked: it may be damaged, too big or password-protected.'); }
    await fsp.writeFile(mark, '');
    return dir;
  });
  // PowerShell can't read a file inside the packed app, so the script is copied to the data folder (fresh each time)
  // and read from there. No -EncodedCommand or -ExecutionPolicy: antivirus programs distrust both.
  const PS_FILE = path.join(DATA, 'pdf-pages.ps1');
  const PS_RUN = '& ([scriptblock]::Create([IO.File]::ReadAllText($env:SVV_SCRIPT)))';
  const pdfRender = (b, from, to) => once(`pdf${b.id}:${from}`, async () => {
    if (process.platform !== 'win32') throw new Error('Showing PDFs needs Windows.');
    const dir = await ready(cacheDir(b));
    const script = fs.readFileSync(path.join(__dirname, 'pdf-pages.ps1'), 'utf8');
    if (await fsp.readFile(PS_FILE, 'utf8').catch(() => '') !== script) await fsp.writeFile(PS_FILE, script);
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_RUN],
      { env: { ...process.env, SVV_SCRIPT: PS_FILE, SVV_PDF: path.resolve(b.path), SVV_OUT: dir, SVV_FROM: String(from), SVV_TO: String(to), SVV_WIDTH: '1400' } }, 90000);
    let j; try { j = JSON.parse(out.trim().split(/\r?\n/).pop()); } catch { j = { error: 'no answer' }; }
    if (j.error) { console.warn('[books] PDF: ' + j.error); throw new Error('This PDF couldn’t be opened: it may be damaged or password-protected.'); }
    await fsp.writeFile(path.join(dir, 'pages.json'), JSON.stringify(j));
    return j.pages;
  });
  async function pages(b) { // { n, get(i) -> { file } or { buf, ext } }
    if (b.type === 'pdf') {
      const dir = cacheDir(b); let n;
      try { n = JSON.parse(await fsp.readFile(path.join(dir, 'pages.json'), 'utf8')).pages; } catch { n = await pdfRender(b, 1, 4); }
      return { n, get: async i => { const f = path.join(dir, `p-${i + 1}.png`); if (!fs.existsSync(f)) { const s = Math.floor(i / 4) * 4 + 1; await pdfRender(b, s, s + 3); } return { file: f }; } };
    }
    if (b.type === 'zip') { const z = await zipOf(b), l = [...z.entries.keys()].filter(isImg).sort(natural); return { n: l.length, get: async i => ({ buf: await zipRead(z, l[i]), ext: path.extname(l[i]).toLowerCase() }) }; }
    const l = (b.type === 'images' ? (await fsp.readdir(b.path, { withFileTypes: true })).filter(e => e.isFile() && isImg(e.name)).map(e => path.join(b.path, e.name)) : await listImages(await extract(b))).sort(natural);
    return { n: l.length, get: async i => ({ file: l[i] }) };
  }
  const epubFile = b => b.type === 'epub' ? Promise.resolve(b.path) : once('c' + b.id, async () => {
    const exe = calibre(); if (!exe) throw new Error('To read this format here, install Calibre (free, calibre-ebook.com) on the PC. You can still download it.');
    const f = path.join(await ready(cacheDir(b)), 'book.epub');
    if (!fs.existsSync(f)) await run(exe, [path.resolve(b.path), f], {}, 300000);
    return f;
  });
  const epub = async b => readEpub(await zipOf(b, await epubFile(b)));
  async function plainText(b) {
    if (b.size > 20 * 1024 * 1024) throw new Error('This text file is too big to show.');
    const raw = await fsp.readFile(b.path);
    let s = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
    if (b.ext === 'fb2') {
      if (/encoding=["']windows-1251/i.test(s.slice(0, 200))) s = new TextDecoder('windows-1251').decode(raw);
      // books can be hostile: each step reads the text once, where one pattern across <body>…</body> could take hours
      const from = s.search(/<body\b/i); let to = -1; for (const m of s.matchAll(/<\/body>/gi)) to = m.index;
      if (from >= 0 && to > from) s = s.slice(from, to);
      s = s.split(/<binary\b/i).map((x, i) => { if (!i) return x; const e = x.search(/<\/binary>/i); return e < 0 ? '' : x.slice(e + 9); }).join('').replace(/<\/(p|title|subtitle|v|empty-line)>/gi, '\n\n');
      s = unxml(s).split(/\n\n+/).map(x => x.trim()).filter(Boolean).join('\n\n');
    } else if (s.includes('\uFFFD')) s = new TextDecoder('windows-1252').decode(raw);
    return s.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  }
  async function cover(b) {
    const i = rec(b).info?.cover; if (i && fs.existsSync(path.join(COVERS, i))) return path.join(COVERS, i);
    const out = path.join(COVERS, `${b.id}-${b.mtime.toString(36)}.jpg`); if (fs.existsSync(out)) return out;
    return once('cover' + b.id, async () => {
      let src = null;
      if (b.type === 'epub') { const e = await epub(b), buf = e.cover && await zipRead(e.zip, e.cover); if (buf) src = { buf }; }
      else if (['pdf', 'zip', 'images', 'arc'].includes(b.type)) { const p = await pages(b); if (p.n) src = await p.get(0); }
      if (!src) return null;
      const f = getFfmpeg(), tmp = path.join(COVERS, b.id + '.tmp');
      if (src.buf) await fsp.writeFile(tmp, src.buf);
      const from = src.buf ? tmp : src.file;
      try { if (!f) throw new Error('no ffmpeg'); await run(f.path, ['-v', 'error', '-y', '-i', from, '-vf', 'scale=400:-2', '-frames:v', '1', '-q:v', '4', out], {}, 30000); } catch { await fsp.copyFile(from, out); }
      await fsp.rm(tmp, { force: true });
      return out;
    });
  }

  // ---------------- book info ----------------
  const search = (kind, q, author) => bookinfo.search(kind, q, { author, comicVineKey: config.comicVineKey });
  async function applyInfo(b, m) {
    const { coverUrl, alt, ...info } = m; // eslint-disable-line no-unused-vars
    info.overview = await bookinfo.overview(m);
    const pic = await bookinfo.cover(m);
    if (pic) { info.cover = `${b.id}-info.jpg`; await fsp.writeFile(path.join(COVERS, info.cover), pic); }
    (store[b.id] ||= {}).info = info; delete store[b.id].miss; persist();
  }
  // By itself only a sure match is taken (the same title, and the author when it's a book).
  async function autoMatch(b) {
    let q = b.parsed.title, author = b.parsed.author;
    if (b.type === 'epub') { const e = await epub(b).catch(() => null); if (e?.title) { q = e.title; author = e.author || author; Object.assign(store[b.id] ||= {}, { epubTitle: e.title, epubAuthor: e.author }); persist(); } }
    // a one- or two-word book title alone fits too many books: the author has to fit as well
    const kind = kindOf(b), who = norm(author).split(' ').pop(), loose = kind === 'manga' || norm(q).split(' ').length >= 3;
    const hit = (await search(kind, q, author)).find(m => [m.title, ...m.alt].some(t => norm(t) === norm(q)) && (who ? norm(m.author).includes(who) || kind !== 'book' : loose));
    if (hit) await applyInfo(b, hit); else { (store[b.id] ||= {}).miss = Date.now(); persist(); }
  }
  let looking = false;
  async function lookupPass() {
    if (looking || config.books?.lookup === false) return;
    looking = true;
    try {
      for (const b of shelf.values()) {
        const r = rec(b); // Adult titles are never sent anywhere by themselves
        if (r.info || adultOf(b) || b.ext === 'txt' || b.ext === 'md' || (r.miss && Date.now() - r.miss < 14 * 864e5) || (kindOf(b) === 'comic' && !config.comicVineKey)) continue;
        try { await autoMatch(b); } catch (e) { console.warn('[books] info: ' + e.message); break; } // offline or busy: the next scan tries again
        await new Promise(r2 => setTimeout(r2, 1500));
      }
    } finally { looking = false; }
  }

  async function openInfo(b) { // what the reader needs to start
    if (['pdf', 'zip', 'arc', 'images'].includes(b.type)) { const { n } = await pages(b); if (!n) throw new Error('There are no pages in this one.'); return { mode: 'pages', n }; }
    if (b.type === 'text') return { mode: 'text', text: await plainText(b) };
    const e = await epub(b); if (!e.spine.length) throw new Error('This book has no chapters that can be shown.');
    return { mode: 'epub', spine: e.spine, names: e.names };
  }

  // ---------------- routes ----------------
  async function handle(req, res, { url, p, method, session }) {
    if (p !== '/api/books' && !p.startsWith('/api/books/')) return false;
    const ok = (o, c = 200) => { send(res, c, o); return true; }, fail = (c, error, x) => ok({ error, ...x }, c);
    let m;
    if (p === '/api/books' && method === 'GET') {
      const list = []; let locked = 0;
      for (const b of shelf.values()) { const a = access(session, b); if (a === 'ok') list.push(view(session, b)); else if (a === 'locked') locked++; }
      return ok({ books: list, locked, canEdit: editor(session), ...(isAdmin(session.user) ? { home: HOME, dirs: (config.books || {}).dirs || [], comicVine: !!config.comicVineKey, calibre: !!calibre(), lookup: config.books?.lookup !== false } : {}) });
    }
    if (p === '/api/books/rescan' && method === 'POST') { await scan(); return ok({ ok: true }); }
    if (p === '/api/books/settings' && method === 'POST') {
      if (!isAdmin(session.user)) return fail(403, 'Only an admin can do that.');
      const j = await readJson(req);
      if (Array.isArray(j.dirs)) {
        const l = [];
        for (const d of j.dirs.slice(0, 50).map(String)) { let st = null; try { st = await fsp.stat(d); } catch {} if (!path.isAbsolute(d) || !st?.isDirectory()) return fail(400, 'That folder doesn’t exist: ' + d); if (path.resolve(d) !== HOME) l.push(path.resolve(d)); }
        (config.books ||= {}).dirs = [...new Set(l)];
      }
      if ('lookup' in j) (config.books ||= {}).lookup = !!j.lookup;
      if ('comicVineKey' in j) {
        const k = String(j.comicVineKey || '').trim();
        if (k) { try { await bookinfo.search('comic', 'batman', { comicVineKey: k }); } catch (e) { return fail(400, e.message); } config.comicVineKey = k; } else delete config.comicVineKey;
      }
      save('config.json', config); scan(); return ok({ ok: true });
    }
    if (p === '/api/books/upload' && method === 'POST') {
      if (!editor(session)) return fail(403, 'Your account can’t add books.');
      if (req.headers['x-svv-upload'] !== '1') return fail(415, 'Bad upload.'); // another site can't send this header
      const name = path.basename(String(url.searchParams.get('name') || '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/^[. ]+|[. ]+$/g, '').slice(-180), ext = path.extname(name).toLowerCase();
      if (!TYPES[ext]) return fail(400, 'That isn’t a book format this app knows.');
      if ((await freeSpace(HOME)) - (+req.headers['content-length'] || 0) < MIN_FREE) return fail(507, 'There isn’t enough free space on the PC.');
      let dest = path.join(HOME, name); for (let i = 2; fs.existsSync(dest); i++) dest = path.join(HOME, `${name.slice(0, -ext.length)} (${i})${ext}`);
      const tmp = dest + '.part';
      try {
        await new Promise((done, rej) => {
          let n = 0; const w = fs.createWriteStream(tmp, { flags: 'wx' });
          req.on('data', d => { n += d.length; if (n > 4e9) rej(new Error('That file is too big.')); });
          req.on('aborted', () => rej(new Error('The upload was interrupted.'))); req.on('error', rej); w.on('error', rej); w.on('finish', done); req.pipe(w);
        });
        await fsp.rename(tmp, dest);
      } catch (e) { req.destroy?.(); await fsp.rm(tmp, { force: true }).catch(() => {}); return res.destroyed ? true : fail(400, e.message); }
      await scan(); return ok({ ok: true, name: path.basename(dest) });
    }
    if (!(m = /^\/api\/books\/([a-f0-9]{16})(?:\/(.*))?$/.exec(p))) return fail(404, 'Not found.');
    const b = see(session, m[1]), sub = m[2] || ''; let x;
    if (!b) return fail(404, 'Book not found.');
    try {
      if (method === 'GET' && sub === 'cover') {
        const f = await cover(b).catch(() => null); if (!f) return fail(404, 'No cover.');
        streamFile(req, res, f, 'image/jpeg', { 'Cache-Control': 'private, max-age=86400' }); return true;
      }
      if (method === 'GET' && sub === 'file') {
        if (b.type === 'images') return fail(400, 'This one is a folder of pictures.');
        streamFile(req, res, b.path, 'application/octet-stream', { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(b.path))}` }); return true;
      }
      if (method === 'GET' && sub === 'open') return ok(await openInfo(b));
      if (method === 'GET' && (x = /^page\/(\d{1,5})$/.exec(sub))) {
        const pg = await pages(b), i = +x[1]; if (i >= pg.n) return fail(404, 'No such page.');
        const g = await pg.get(i), h = { 'Cache-Control': 'private, max-age=86400' };
        if (g.file) streamFile(req, res, g.file, IMG[path.extname(g.file).toLowerCase()] || 'image/png', h); else send(res, 200, g.buf, { 'Content-Type': IMG[g.ext] || 'image/jpeg', ...h });
        return true;
      }
      if (method === 'GET' && sub.startsWith('epub/')) {
        let n; try { n = decodeURIComponent(sub.slice(5)); } catch { return fail(400, 'Bad address.'); }
        const buf = await zipRead(await zipOf(b, await epubFile(b)), n); if (!buf) return fail(404, 'Not found.'); // only names listed in the book itself
        const ext = path.extname(n).toLowerCase(), h = { 'Content-Security-Policy': EPUB_CSP, 'Referrer-Policy': 'no-referrer' };
        if (/^\.(x?html?|xml)$/.test(ext)) send(res, 200, chapterHtml(buf.toString('utf8')), { 'Content-Type': 'text/html; charset=utf-8', ...h });
        else if (WEB[ext]) send(res, 200, buf, { 'Content-Type': WEB[ext], 'Cache-Control': 'private, max-age=86400', ...h });
        else return fail(404, 'Not found.');
        return true;
      }
      if (method === 'PUT' && sub === 'me') { // where you are, favorite, finished
        const j = await readJson(req), r = (ud(session.user).books ||= {})[b.id] ||= {};
        if (j.at && typeof j.at === 'object') { r.at = { p: Math.max(0, Math.floor(+j.at.p || 0)), s: Math.min(1, Math.max(0, +j.at.s || 0)) }; r.readAt = Date.now(); }
        if ('frac' in j) { r.frac = Math.min(1, Math.max(0, +j.frac || 0)); if (r.frac >= 0.98) r.done = true; }
        if ('done' in j) { r.done = !!j.done; if (!j.done) { r.frac = 0; r.at = null; } }
        if ('fav' in j) r.fav = !!j.fav;
        save('userdata.json', userdata); return ok(view(session, b));
      }
      if (['PATCH', 'POST'].includes(method) || sub === 'search') { if (!editor(session)) return fail(403, 'Your account can’t change this.'); }
      if (method === 'PATCH' && sub === '') {
        const j = await readJson(req);
        if ('kidOk' in j && !isAdmin(session.user)) return fail(403, 'Only an admin can allow books for kids.');
        const r = store[b.id] ||= {};
        for (const k of ['title', 'author']) if (k in j) { const t = String(j[k] || '').trim().slice(0, 200); if (t) r[k] = t; else delete r[k]; }
        if (['book', 'comic', 'manga'].includes(j.kind)) { r.kind = j.kind; delete r.miss; }
        if ('adult' in j) r.adult = !!j.adult;
        if ('kidOk' in j) r.kidOk = !!j.kidOk;
        persist(); return ok(view(session, b));
      }
      if (method === 'GET' && sub === 'search') return ok({ results: (await search(kindOf(b), String(url.searchParams.get('q') || '').slice(0, 120) || b.parsed.title)).map(({ coverUrl, ...r }) => r) }); // eslint-disable-line no-unused-vars
      if (method === 'POST' && sub === 'match') {
        const j = await readJson(req);
        if (j.clear) { const r = store[b.id] ||= {}; delete r.info; r.miss = Date.now(); persist(); return ok(view(session, b)); }
        const hit = (await search(kindOf(b), String(j.q || '').slice(0, 120))).find(h => h.ref === j.ref); // asked again, so the page can't make up details
        if (!hit) return fail(404, 'That result is gone. Search again.');
        await applyInfo(b, hit); return ok(view(session, b));
      }
    } catch (e) {
      if (res.headersSent) { res.destroy(); return true; }
      return fail(e.status || 422, e.code === 'ENOENT' ? 'The file is gone.' : e.message, e.needsKey ? { needsKey: true } : {});
    }
    return fail(404, 'Not found.');
  }
  // For linked PCs (lib/peerbooks.js), which applies the sharing rules. publicEntry: no path, file name, reading place or kidOk.
  function publicEntry(b) {
    const r = rec(b), i = r.info || {};
    return { id: b.id, title: r.title || i.title || r.epubTitle || b.parsed.title, author: r.author || i.author || r.epubAuthor || b.parsed.author || '', year: i.year || b.parsed.year, number: b.parsed.number, kind: kindOf(b), ext: b.ext, size: b.size, adult: adultOf(b),
      info: r.info ? { overview: i.overview || '', genres: i.genres || [], rating: i.rating || null, source: i.source, url: i.url || '' } : null, readable: b.type !== 'convert' || !!calibre(), v: b.mtime.toString(36) + (i.cover ? 'c' : '') };
  }
  return { handle, scan, all: () => [...shelf.values()], get: id => shelf.get(id), publicEntry, adultOf, editor, cover, openInfo,
    page: async (b, i) => { if (!['pdf', 'zip', 'arc', 'images'].includes(b.type)) return null; const pg = await pages(b); return i < pg.n ? pg.get(i) : null; },
    epubPart: async (b, name) => ['epub', 'convert'].includes(b.type) ? zipRead(await zipOf(b, await epubFile(b)), name) : null,
    idOf, freeSpace, setRec: (id, o) => { Object.assign(store[id] ||= {}, o); persist(); }, dropRec: id => { if (store[id]) { delete store[id]; persist(); } },
    HOME, TYPES, WEB, EPUB_CSP, MIN_FREE, chapterHtml };
}
module.exports = { createBooks };
