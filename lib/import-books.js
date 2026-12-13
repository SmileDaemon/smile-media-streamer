'use strict';
// Which inbox files are books, and where they go (used by lib/importer.js; the shelf itself is lib/books.js).
//  - book files (pdf, epub, cbz, cbr, …) and folders of pictures move to <data>\Books with their folders kept,
//    because books.js tells manga, comics and Adult books from the folder names
//  - .txt / .md / .docx are never taken: next to videos they're usually notes. They're left where they are
//  - a folder of pictures is a book by books.js's own rule (3+ pictures, 70%+ of its files), but not when it
//    belongs to a video: posters and screenshots must never turn into a comic
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { isImg } = require('./bookfiles');

const BOOK = /\.(pdf|epub|cbz|cbr|cb7|cbt|fb2|mobi|azw|azw3|djvu)$/i;
const ADULT = /(^|[^a-z])(adult|xxx|nsfw|porn|hentai|18\+|r18)([^a-z]|$)/i; // the same words as lib/books.js
// folders people sort things into: a video directly in one says nothing about the folders next to it
const SORTING = /^(movies?|shows?|tv|anime|adult|nsfw|xxx|books?|comics?|manga|uploads?|upload [\d-]+)$/i;
// folders of pictures that come with a video
const EXTRAS = /^(samples?|screens?|screen ?shots?|caps|proofs?|covers?|posters?|art ?work|fan ?art|extras?|images?|pics?|pictures?|thumbs?|thumbnails?)$/i;
const inside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const keyOf = p => path.resolve(p).toLowerCase();

// What came with a video: the exact files lying around it when it was imported. left: { file key: { s: size, m: mtime,
// j: 1 when it may be deleted as junk } }. Only a file that is still exactly the same counts, so nothing put in that
// folder later is ever taken for a leftover.
const isLeft = (left, file, st) => { const l = left[keyOf(file)]; return !!l && l.s === st.size && l.m === Math.round(st.mtimeMs) ? l : null; };
const SAME_TIME = 3600e3; // junk must have arrived in the folder within an hour of the video
async function leftovers(video, root) { // call before the video is moved; remember the result once it has been
  const out = {}, vst = await fsp.stat(video);
  const add = async (dir, junk, deep, depth = 0) => {
    if (depth > 10) return;
    let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const f = path.join(dir, e.name);
      if (e.isFile() && keyOf(f) !== keyOf(video)) {
        let st; try { st = await fsp.stat(f); } catch { continue; }
        const k = keyOf(f), together = st.birthtimeMs > 0 && Math.abs(st.birthtimeMs - vst.birthtimeMs) < SAME_TIME;
        out[k] = { s: st.size, m: Math.round(st.mtimeMs), j: out[k]?.j || (junk && together ? 1 : 0) };
      } else if (e.isDirectory() && deep) await add(f, junk && depth === 0 && EXTRAS.test(e.name), true, depth + 1);
    }
  };
  let d = path.dirname(video);
  if (inside(d, root) && !SORTING.test(path.basename(d))) await add(d, true, true);
  // "Film\CD1\film.avi" + "Film\Artwork": the artwork belongs to it too (never deleted, just not a comic)
  for (d = path.dirname(d); inside(d, root); d = path.dirname(d)) {
    if (SORTING.test(path.basename(d))) continue;
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) if (e.isDirectory() && EXTRAS.test(e.name)) await add(path.join(d, e.name), false, true);
  }
  return out;
}

// opts: { isVideo(name), skip: [folders], left, self: the starting folder may itself be a book (a folder picked by hand),
//         base: what `rel` is relative to }
// -> [{ book: true, path, dir: bool, rel, sig }]   sig changes while a folder is still being copied in
async function findBooks(root, { isVideo, skip = [], left = {}, self = false, base = root }) {
  const skipKeys = new Set(skip.map(keyOf)), top = path.resolve(root);
  async function read(dir, depth) {
    const node = { dir, files: [], kids: [], here: false, below: false };
    if (depth > 20) return node;
    let es; try { es = await fsp.readdir(dir, { withFileTypes: true }); } catch { return node; }
    for (const e of es) {
      if (e.name.startsWith('.') || e.name.startsWith('$')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!skipKeys.has(keyOf(full))) node.kids.push(await read(full, depth + 1)); }
      else if (e.isFile()) {
        node.files.push(e.name); if (isVideo(e.name)) node.here = true;
        if (left[keyOf(full)]) { const st = await fsp.stat(full).catch(() => null); if (st && isLeft(left, full, st)) node.left = true; }
      }
    }
    node.below = node.here || node.kids.some(k => k.below);
    return node;
  }
  const out = [];
  function visit(node, up) {
    const name = path.basename(node.dir), imgs = node.files.filter(isImg).length;
    const ofVideo = node.below || node.left
      || up.some(a => a.dir !== top && !SORTING.test(path.basename(a.dir)) && a.here)
      || (EXTRAS.test(name) && up.some(a => a.dir !== top && a.below));
    const whole = (node.dir !== top || self) && !SORTING.test(name) && imgs >= 3 && imgs >= node.files.length * 0.7 && !ofVideo;
    if (whole) out.push({ book: true, dir: true, path: node.dir, rel: path.relative(base, node.dir) });
    else for (const f of node.files) if (BOOK.test(f)) { const full = path.join(node.dir, f); out.push({ book: true, dir: false, path: full, rel: path.relative(base, full) }); }
    for (const k of node.kids) visit(k, [node, ...up]);
  }
  visit(await read(path.resolve(root), 0), []);
  for (const b of out) b.sig = await signature(b).catch(() => null);
  return out;
}
async function listing(dir) { // the files straight inside a folder: { name: size }
  const o = {};
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) if (e.isFile()) o[e.name] = (await fsp.stat(path.join(dir, e.name))).size;
  return o;
}
async function signature(b) {
  if (!b.dir) return String((await fsp.stat(b.path)).size);
  return JSON.stringify(Object.entries(await listing(b.path)).sort());
}
function sha1(file) {
  return new Promise((res, rej) => { const h = crypto.createHash('sha1'); fs.createReadStream(file).on('data', d => h.update(d)).on('error', rej).on('end', () => res(h.digest('hex'))); });
}
async function same(a, b, dir) {
  if (!dir) { const [x, y] = await Promise.all([fsp.stat(a), fsp.stat(b)]); return x.isFile() && y.isFile() && x.size === y.size && await sha1(a) === await sha1(b); }
  if (!(await fsp.stat(b)).isDirectory()) return false;
  const [x, y] = [await listing(a), await listing(b)];
  if (JSON.stringify(Object.entries(x).sort()) !== JSON.stringify(Object.entries(y).sort())) return false;
  for (const n of Object.keys(x)) if (await sha1(path.join(a, n)) !== await sha1(path.join(b, n))) return false;
  return true;
}
// rel -> the place under Books. adult: the file came from an Adult folder whose name isn't part of rel.
function destination(home, b, adult) {
  const parts = b.rel.split(/[\\/]/).filter(Boolean);
  while (parts.length > 1 && /^(uploads?|upload [\d-]+|books?)$/i.test(parts[0])) parts.shift();
  const folders = b.dir ? parts : parts.slice(0, -1);
  if (adult && !ADULT.test(folders.join('/'))) parts.unshift('Adult');
  const dst = path.join(home, ...parts);
  if (!inside(dst, home)) throw new Error('Bad folder.');
  return dst;
}
// A free name; never an existing one. { dup } when the very same book is already there (unless anyway).
async function freeName(dst, src, dir, anyway) {
  let d = dst;
  for (let i = 2; fs.existsSync(d); i++) {
    if (!anyway && await same(src, d, dir).catch(() => false)) return { dup: d };
    d = dir ? `${dst} (${i})` : dst.replace(/(\.[^.]+)$/, ` (${i})$1`);
  }
  return { path: d };
}
// Move (or copy, with keep) one book. Copies are compared byte for byte before any original is deleted.
async function moveBook(src, dst, { dir, keep }) {
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  const oneDrive = path.parse(path.resolve(src)).root.toLowerCase() === path.parse(path.resolve(dst)).root.toLowerCase();
  const plain = !dir || !(await fsp.readdir(src, { withFileTypes: true })).some(e => e.isDirectory());
  if (!keep && oneDrive && plain) { await fsp.rename(src, dst); return; }
  // a leading dot: books.js doesn't list it while it's half-copied
  const tmp = path.join(path.dirname(dst), `.importing-${path.basename(dst)}`);
  await fsp.rm(tmp, { recursive: true, force: true });
  const names = dir ? Object.keys(await listing(src)) : [null];
  try {
    if (dir) await fsp.mkdir(tmp);
    for (const n of names) {
      const a = n === null ? src : path.join(src, n), b = n === null ? tmp : path.join(tmp, n);
      await fsp.copyFile(a, b);
      if (await sha1(a) !== await sha1(b)) throw new Error('The copy didn’t match the original.');
    }
    if (fs.existsSync(dst)) throw new Error('Something with that name just appeared there.');
    await fsp.rename(tmp, dst);
  } catch (e) { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); throw e; }
  if (!keep) for (const n of names) await fsp.rm(n === null ? src : path.join(src, n), { force: true });
}

module.exports = { BOOK, ADULT, isImg, isLeft, leftovers, findBooks, destination, freeName, moveBook, keyOf };
