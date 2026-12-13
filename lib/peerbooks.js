'use strict';
// Books between linked PCs (created by lib/peers.js; the books themselves are lib/books.js).
//
// A = the PC that shares. GET /peer/books lists its books for one linked PC and /peer/book/<id>/… hands out their
// parts (cover, open, page/<n>, epub/<name>, and file when copies are allowed). Adult books (books.js adultOf) only
// for a PC that is allowed Adult. Never sent: file paths or names, anyone's reading place or favorites, kidOk.
//
// B = the PC that shows them, at /api/peerbooks/<peer>/<id>/…, with B's own rules:
//  - Adult ones through visibility() (age gate, Adult lock, hide Adult). An entry that doesn't say counts as Adult.
//  - Kids: only a book an admin here allowed (config.peerBookKids), and only while its title, format and size are
//    still what the admin saw. Restricted accounts and guests: none.
//  - Reading places are kept here, in userdata[user].peerBooks.
//  - Copies go to <data>\Books, only for people who can add books.
// Everything A sends is untrusted: sizes are capped while reading, lists are rebuilt field by field, B picks every
// content type itself (pictures by their first bytes, EPUB parts by extension), and EPUB parts get books.js's CSP.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MB = 1024 * 1024, MAX_COPY = 4e9;
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const num = (x, max) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max ? x : null);
const oops = (status, message) => Object.assign(new Error(message), { status });
// A name inside an EPUB: relative, no way out of the book, nothing odd in it.
const okEntry = n => typeof n === 'string' && n.length > 0 && n.length <= 400 && !/[\\\u0000-\u001f\u007f]/.test(n) && n.split('/').every(s => s && s !== '.' && s !== '..');
const encEntry = n => n.split('/').map(encodeURIComponent).join('/');
function imageType(b) { // by the file's first bytes; SVG is left out on purpose
  if (b.length < 16) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  const s = b.toString('latin1', 0, 12);
  if (s.startsWith('GIF8')) return 'image/gif';
  if (s.startsWith('RIFF') && s.endsWith('WEBP')) return 'image/webp';
  if (/ftypavi[fs]$/.test(s)) return 'image/avif';
  if (s.startsWith('BM')) return 'image/bmp';
  return null;
}

function createPeerBooks(ctx, { rules, peerFetch, peerById, mayBrowse }) {
  const { send, readJson, config, save, ud, userdata, isAdmin, roleOf, streamFile, peerVisibility, books } = ctx;
  const { TYPES, WEB, EPUB_CSP, MIN_FREE, HOME, chapterHtml } = books;
  // config.peerBookKids: peerId -> { bookId: what it looked like when an admin allowed it } (lib/peers.js sets the default)

  // ---------------- A: the PC that shares ----------------
  const shares = (c, b) => !!b && (!books.adultOf(b) || rules(c).adult);
  async function handlePeer(req, res, { p, method, c }) {
    if (p !== '/peer/books' && !p.startsWith('/peer/book/')) return false;
    const no = (code, error) => { send(res, code, { error }); return true; };
    if (method !== 'GET') return no(405, 'Not allowed.');
    if (p === '/peer/books') { send(res, 200, { copies: rules(c).copies, books: books.all().filter(b => shares(c, b)).map(books.publicEntry) }); return true; }
    const m = /^\/peer\/book\/([a-f0-9]{16})\/(cover|open|file|page\/(\d{1,5})|epub\/(.+))$/.exec(p);
    const b = m && books.get(m[1]);
    if (!b || !shares(c, b)) return no(404, 'Not found.');
    try {
      const raw = { 'Content-Type': 'application/octet-stream' };
      const sendPart = g => { if (!g) return no(404, 'Not found.'); if (g.file) streamFile(req, res, g.file, 'application/octet-stream'); else send(res, 200, g.buf, raw); return true; };
      if (m[2] === 'cover') { const file = await books.cover(b).catch(() => null); return sendPart(file && { file }); }
      if (m[2] === 'open') { send(res, 200, await books.openInfo(b)); return true; }
      if (m[2] === 'file') {
        if (!rules(c).copies) return no(403, 'Copies are turned off for this PC.');
        if (b.type === 'images') return no(400, 'This one is a folder of pictures.');
        return sendPart({ file: b.path });
      }
      if (m[3] != null) return sendPart(await books.page(b, +m[3]));
      let n; try { n = decodeURIComponent(m[4]); } catch { return no(400, 'Bad address.'); }
      if (!okEntry(n)) return no(400, 'Bad address.');
      const buf = await books.epubPart(b, n);
      return sendPart(buf && { buf });
    } catch (e) {
      if (res.headersSent) { res.destroy(); return true; }
      return no(422, e.code ? 'This book can’t be opened.' : clip(e.message, 200)); // system errors can name files
    }
  }

  // ---------------- B: asking the other PC ----------------
  async function get(peer, pathname, max, ms = 30000) { // → a Buffer of at most max bytes
    let r;
    try { r = await peerFetch(peer, pathname, { signal: AbortSignal.timeout(ms) }); }
    catch { throw oops(502, `${peer.name} can’t be reached right now.`); }
    if (+r.headers.get('content-length') > max) { r.body?.cancel().catch(() => {}); throw oops(422, 'That part of the book is too big.'); }
    const parts = []; let n = 0;
    try {
      for await (const d of r.body || []) { n += d.length; if (n > (r.ok ? max : 64 * 1024)) throw oops(422, 'That part of the book is too big.'); parts.push(d); }
    } catch (e) { throw e.status ? e : oops(502, `${peer.name} stopped answering.`); }
    const buf = Buffer.concat(parts);
    if (r.ok) return buf;
    let said = ''; try { said = clip(JSON.parse(buf.toString('utf8')).error, 200); } catch {}
    throw oops(r.status === 422 ? 422 : r.status === 403 ? 403 : [400, 401, 404].includes(r.status) ? 404 : 502, (r.status === 422 && said) || `${peer.name} couldn’t open that.`);
  }
  const getJson = async (...a) => { const b = await get(...a); try { return JSON.parse(b.toString('utf8')); } catch { throw oops(502, 'The other PC sent something unreadable.'); } };

  function cleanBook(x) {
    if (!x || typeof x !== 'object' || !/^[a-f0-9]{16}$/.test(x.id)) return null;
    const ext = String(x.ext || '').toLowerCase();
    if (ext !== 'images' && !Object.hasOwn(TYPES, '.' + ext)) return null;
    const i = x.info && typeof x.info === 'object' ? x.info : null;
    return { id: x.id, title: clip(x.title, 300) || 'Untitled', author: clip(x.author, 200), year: num(x.year, 3000), number: num(x.number, 99999),
      kind: ['book', 'comic', 'manga'].includes(x.kind) ? x.kind : 'book', ext, size: num(x.size, Number.MAX_SAFE_INTEGER) || 0,
      adult: x.adult !== false, readable: x.readable !== false, v: String(x.v || '').replace(/[^a-z0-9]/gi, '').slice(0, 40),
      info: i ? { overview: clip(i.overview, 4000), genres: (Array.isArray(i.genres) ? i.genres : []).slice(0, 12).map(g => clip(g, 60)).filter(Boolean), rating: num(i.rating, 10), source: clip(i.source, 60), url: /^https:\/\/[^\s"'<>\\]{1,300}$/.test(i.url) ? i.url : '' } : null };
  }
  const lists = new Map(); // peerId -> { at, data } or { at, wait }
  async function fetchList(peer) {
    let j;
    try { j = await getJson(peer, '/peer/books', 30 * MB, 8000); }
    catch (e) { if (e.status === 404) return { copies: false, books: new Map() }; throw e; } // an older version without books
    const out = new Map();
    for (const x of (Array.isArray(j?.books) ? j.books : []).slice(0, 20000)) { const b = cleanBook(x); if (b) out.set(b.id, b); }
    return { copies: j?.copies === true, books: out };
  }
  function list(peer, fresh) { // kept a minute (15 s after a failure, so a PC that's off doesn't slow everything down)
    const c = lists.get(peer.id);
    if (c && c.key === peer.key && (c.wait || (!fresh && Date.now() - c.at < (c.error ? 15e3 : 60e3)))) return c.wait || (c.error ? Promise.reject(c.error) : Promise.resolve(c.data));
    const e = { key: peer.key, at: Date.now() };
    e.wait = fetchList(peer).then(d => { e.data = d; return d; }, x => { e.error = x; throw x; }).finally(() => { e.at = Date.now(); e.wait = null; });
    lists.set(peer.id, e);
    return e.wait;
  }
  function forget(peerId) { lists.delete(peerId); if (config.peerBookKids[peerId]) { delete config.peerBookKids[peerId]; save('config.json', config); } }

  // ---- this PC's own rules ----
  const looks = b => `${b.title}|${b.ext}|${b.size}`;
  const kidAllowed = (peer, b) => !b.adult && Object.hasOwn(config.peerBookKids, peer.id) && config.peerBookKids[peer.id][b.id] === looks(b);
  function access(session, peer, b) { // 'ok' | 'locked' | 'no'
    const role = roleOf(session.user);
    if (role === 'guest') return 'no';
    if (role === 'kid') return kidAllowed(peer, b) ? 'ok' : 'no';
    return mayBrowse(session.user) ? peerVisibility(session, b.adult ? 'adult' : 'none') : 'no';
  }
  const placeKey = (peer, b) => `${peer.id}:${b.id}`;
  const place = (user, peer, b) => { const r = ud(user).peerBooks?.[placeKey(peer, b)] || {}; return { frac: r.frac || 0, at: r.at || null, readAt: r.readAt || 0, done: !!r.done, fav: !!r.fav }; };
  const view = (session, peer, b, copies) => ({ ...b, peerId: peer.id, bookId: b.id, id: `${peer.id}-${b.id}`, base: `/api/peerbooks/${peer.id}/${b.id}`, from: peer.name, added: 0, folder: '', kidOk: kidAllowed(peer, b),
    canCopy: !!copies && b.ext !== 'images' && books.editor(session), ...place(session.user, peer, b) });

  // ---- copies into <data>\Books ----
  let copyChain = Promise.resolve(); const copying = new Set();
  function copyName(b) {
    const ext = '.' + b.ext;
    let base = `${b.title}${b.number != null ? ` #${b.number}` : ''}`.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').slice(0, 140).replace(/^[. ]+|[. ]+$/g, '') || 'Book';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base)) base = '_' + base; // names Windows keeps for itself
    let dest = path.join(HOME, base + ext);
    for (let i = 2; fs.existsSync(dest) || fs.existsSync(dest + '.part'); i++) dest = path.join(HOME, `${base} (${i})${ext}`);
    return dest;
  }
  async function copyBook(peer, b) {
    if (!b.size || b.size > MAX_COPY) throw oops(422, 'That book is too big to copy.');
    if ((await books.freeSpace(HOME)) - b.size < MIN_FREE) throw oops(507, 'There isn’t enough free space on the PC.');
    const dest = copyName(b), tmp = dest + '.part', id = books.idOf(dest), ac = new AbortController();
    let idle; const alive = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), 60e3); };
    let fh = null, done = false;
    try {
      alive();
      let r; try { r = await peerFetch(peer, `/peer/book/${b.id}/file`, { signal: ac.signal }); } catch { throw oops(502, `${peer.name} can’t be reached right now.`); }
      if (!r.ok) { r.body?.cancel().catch(() => {}); throw oops(r.status === 403 ? 403 : 404, r.status === 403 ? `${peer.name} doesn’t allow copies.` : `${peer.name} no longer shares this book.`); }
      fh = await fsp.open(tmp, 'wx');
      let n = 0;
      try { for await (const d of r.body) { alive(); n += d.length; if (n > b.size) break; await fh.writeFile(d); } }
      catch (e) { throw e.code ? oops(422, 'The copy couldn’t be saved.') : oops(502, 'The copy was interrupted. Try again.'); }
      if (n !== b.size) throw oops(422, 'The copy didn’t match the book. Refresh and try again.');
      await fh.close(); fh = null;
      // Marked before the file appears, so an Adult book is never on the shelf without its mark.
      books.setRec(id, { title: b.title, ...(b.author ? { author: b.author } : {}), kind: b.kind, ...(b.adult ? { adult: true } : {}) });
      await fsp.link(tmp, dest).then(() => fsp.rm(tmp, { force: true }), async e => { // link: fails rather than overwrite
        if (e.code === 'EEXIST') throw oops(409, 'A book with that name just appeared. Try again.');
        if (fs.existsSync(dest)) throw oops(409, 'A book with that name just appeared. Try again.');
        await fsp.rename(tmp, dest); // drives without links (exFAT)
      });
      done = true;
    } finally {
      clearTimeout(idle); ac.abort();
      await fh?.close().catch(() => {});
      if (!done) { await fsp.rm(tmp, { force: true }).catch(() => {}); books.dropRec(id); }
    }
    await books.scan(); if (!books.get(id)) await books.scan(); // a scan already under way may have missed it
    return path.basename(dest);
  }

  // ---------------- B: routes ----------------
  async function handle(req, res, { url, p, method, session }) {
    if (p !== '/api/peerbooks' && !p.startsWith('/api/peerbooks/')) return false;
    const ok = o => { send(res, 200, o); return true; }, fail = (c, error) => { send(res, c, { error }); return true; };
    const user = session.user;
    try {
      if (p === '/api/peerbooks' && method === 'GET') { // a kid's shelf: what an admin here allowed, from every linked PC
        if (roleOf(user) !== 'kid') return ok({ books: [] });
        const all = await Promise.all(config.peers.filter(x => Object.keys(config.peerBookKids[x.id] || {}).length).map(async peer => {
          try { return [...(await list(peer)).books.values()].filter(b => kidAllowed(peer, b)).map(b => ({ ...view(session, peer, b, false), from: '' })); } catch { return []; }
        }));
        return ok({ books: all.flat() });
      }
      const m = /^\/api\/peerbooks\/([a-f0-9]{1,32})(?:\/([a-f0-9]{16})\/(.+))?$/.exec(p);
      const peer = m && peerById(m[1]);
      if (!peer) return fail(404, 'Not found.');
      if (!m[2]) {
        if (method !== 'GET' || !mayBrowse(user) || roleOf(user) === 'guest') return fail(404, 'Not found.');
        let d; try { d = await list(peer, url.searchParams.has('refresh')); } catch { return ok({ books: [], locked: 0 }); } // quiet: the PC's page already says when it's off
        const out = []; let locked = 0;
        for (const b of d.books.values()) { const a = access(session, peer, b); if (a === 'ok') out.push(view(session, peer, b, d.copies)); else if (a === 'locked') locked++; }
        return ok({ books: out, locked });
      }
      const d = await list(peer), b = d.books.get(m[2]), sub = m[3];
      if (!b || access(session, peer, b) !== 'ok') return fail(404, 'Book not found.');
      const at = `/peer/book/${b.id}/`, day = { 'Cache-Control': 'private, max-age=86400' };
      let x;
      if (method === 'GET' && (sub === 'cover' || (x = /^page\/(\d{1,5})$/.exec(sub)))) {
        const buf = await get(peer, at + (x ? `page/${+x[1]}` : 'cover'), x ? 80 * MB : 15 * MB, 100e3), type = imageType(buf);
        if (!type) return fail(422, 'That picture can’t be shown.');
        send(res, 200, buf, { 'Content-Type': type, 'Content-Security-Policy': "default-src 'none'; sandbox", ...day }); return true;
      }
      if (method === 'GET' && sub === 'open') {
        const o = await getJson(peer, at + 'open', 45 * MB, 310e3);
        if (o?.mode === 'pages' && Number.isInteger(o.n) && o.n > 0 && o.n <= 99999) return ok({ mode: 'pages', n: o.n });
        if (o?.mode === 'text' && typeof o.text === 'string') return ok({ mode: 'text', text: o.text });
        if (o?.mode === 'epub' && Array.isArray(o.spine)) {
          const spine = o.spine.slice(0, 5000).filter(okEntry), names = {};
          for (const h of spine) if (o.names && Object.hasOwn(o.names, h) && typeof o.names[h] === 'string' && h !== '__proto__') names[h] = clip(o.names[h], 120);
          if (spine.length) return ok({ mode: 'epub', spine, names });
        }
        return fail(422, 'This book can’t be shown.');
      }
      if (method === 'GET' && sub.startsWith('epub/')) {
        let n; try { n = decodeURIComponent(sub.slice(5)); } catch { return fail(400, 'Bad address.'); }
        if (!okEntry(n)) return fail(400, 'Bad address.');
        const ext = path.extname(n).toLowerCase(), html = /^\.(x?html?|xml)$/.test(ext);
        if (!html && !Object.hasOwn(WEB, ext)) return fail(404, 'Not found.');
        const buf = await get(peer, at + 'epub/' + encEntry(n), (html ? 4 : 40) * MB), h = { 'Content-Security-Policy': EPUB_CSP, 'Referrer-Policy': 'no-referrer' };
        if (!html) { send(res, 200, buf, { 'Content-Type': WEB[ext], ...day, ...h }); return true; }
        const s = buf.toString('utf8');
        if ((s.match(/<script\b|<!doctype/gi) || []).length > 100) return fail(422, 'This chapter can’t be shown.'); // would make cleaning it up very slow
        send(res, 200, chapterHtml(s), { 'Content-Type': 'text/html; charset=utf-8', ...h }); return true;
      }
      if (method === 'PUT' && sub === 'me') { // where you are, favorite, finished: kept on this PC
        const j = await readJson(req), r = (ud(user).peerBooks ||= {})[placeKey(peer, b)] ||= {};
        if (j.at && typeof j.at === 'object') { r.at = { p: Math.max(0, Math.floor(+j.at.p || 0)), s: Math.min(1, Math.max(0, +j.at.s || 0)) }; r.readAt = Date.now(); }
        if ('frac' in j) { r.frac = Math.min(1, Math.max(0, +j.frac || 0)); if (r.frac >= 0.98) r.done = true; }
        if ('done' in j) { r.done = !!j.done; if (!j.done) { r.frac = 0; r.at = null; } }
        if ('fav' in j) r.fav = !!j.fav;
        save('userdata.json', userdata); return ok(place(user, peer, b));
      }
      if (method === 'POST' && sub === 'kids') {
        if (!isAdmin(user)) return fail(403, 'Only an admin can allow books for kids.');
        const on = (await readJson(req)).on === true;
        if (on && b.adult) return fail(400, 'Adult books are never for kids.');
        const l = config.peerBookKids[peer.id] ||= {};
        if (on) l[b.id] = looks(b); else delete l[b.id];
        save('config.json', config); return ok({ kidOk: on });
      }
      if (method === 'POST' && sub === 'copy') {
        await readJson(req); // also refuses simple cross-site posts
        if (!books.editor(session)) return fail(403, 'Your account can’t add books.');
        if (!d.copies) return fail(403, `${peer.name} doesn’t allow copies.`);
        if (b.ext === 'images') return fail(400, 'This one is a folder of pictures, which can’t be copied.');
        const k = placeKey(peer, b);
        if (copying.has(k)) return fail(409, 'That book is already being copied.');
        if (copying.size >= 10) return fail(429, 'Several books are being copied already. Try again in a moment.');
        copying.add(k);
        try { const run = copyChain.then(() => copyBook(peer, b)); copyChain = run.catch(() => {}); const name = await run; console.log(`[peers] ${user} copied the book “${b.title}” from ${peer.name}`); return ok({ ok: true, name }); }
        finally { copying.delete(k); }
      }
    } catch (e) {
      if (res.headersSent) { res.destroy(); return true; }
      if (!e.status) console.warn('[peers] books: ' + e.message);
      return fail(e.status || 422, e.status ? e.message : 'This book can’t be shown.');
    }
    return fail(404, 'Not found.');
  }
  return { handlePeer, handle, forget, clear: () => lists.clear() };
}

module.exports = { createPeerBooks };
