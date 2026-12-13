'use strict';
// Reading book files (used by lib/books.js): ZIP archives (CBZ, EPUB), names, and EPUB contents. No outside packages.
const fsp = require('fs').promises;
const path = require('path');
const zlib = require('zlib');

const IMG = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif' };
const isImg = n => !!IMG[path.extname(n).toLowerCase()] && !/(^|\/)(__MACOSX\/|\._)/.test(n.replace(/\\/g, '/'));
const MAX_ENTRY = 80 * 1024 * 1024; // the most one page or chapter may unpack to
const MAX_TEXT = 8 * 1024 * 1024; // the most an EPUB's own index files may be
// Patterns here run over text from untrusted books: keep them linear ([^<>]*, no lazy [\s\S]*? that restarts at every tag).
const MAX_LIST = 20000; // the most files, chapters or contents lines read from one book
const MAX_PATH = 1000;
const codePoint = n => { try { return String.fromCodePoint(n); } catch { return ''; } };
const unxml = s => String(s || '').replace(/<[^<>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => codePoint(parseInt(h, 16))).replace(/&#(\d{1,7});/g, (_, n) => codePoint(+n)).replace(/&amp;/g, '&').trim();

async function openZip(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat(), n = Math.min(size, 66000), tail = Buffer.alloc(n);
    await fh.read(tail, 0, n, size - n);
    let e = -1; for (let i = n - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('This file is damaged or not a real book file.');
    const count = tail.readUInt16LE(e + 10), len = tail.readUInt32LE(e + 12), off = tail.readUInt32LE(e + 16);
    if (len > 32 * 1024 * 1024 || off + len > size) throw new Error('This file can’t be read.');
    const cd = Buffer.alloc(len); await fh.read(cd, 0, len, off);
    const entries = new Map();
    for (let p = 0, i = 0; i < count && p + 46 <= len && cd.readUInt32LE(p) === 0x02014b50; i++) {
      const nl = cd.readUInt16LE(p + 28), flags = cd.readUInt16LE(p + 8), raw = cd.subarray(p + 46, p + 46 + nl);
      const name = raw.toString(flags & 0x800 || !raw.some(b => b > 127) ? 'utf8' : 'latin1').replace(/\\/g, '/');
      if (!name.endsWith('/')) entries.set(name, { method: cd.readUInt16LE(p + 10), csize: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), off: cd.readUInt32LE(p + 42), enc: flags & 1 });
      p += 46 + nl + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    }
    return { file, entries };
  } finally { await fh.close(); }
}
async function zipRead(zip, name) {
  const e = zip.entries.get(name); if (!e) return null;
  if (e.enc) throw new Error('This book is protected with a password.');
  if (e.csize > MAX_ENTRY || e.size > MAX_ENTRY) throw new Error('A part of this book is too big.');
  const fh = await fsp.open(zip.file, 'r');
  try {
    const h = Buffer.alloc(30); await fh.read(h, 0, 30, e.off);
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error('This file is damaged.');
    const b = Buffer.alloc(e.csize); await fh.read(b, 0, e.csize, e.off + 30 + h.readUInt16LE(26) + h.readUInt16LE(28));
    return e.method === 0 ? b : zlib.inflateRawSync(b, { maxOutputLength: MAX_ENTRY });
  } finally { await fh.close(); }
}

// "Jane Austen - Title (1813)", "Hero #003 (2021)", "Berserk v01", "Title ch 12"
function parseName(base) {
  let s = base.replace(/_/g, ' ').replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim(), year = null, number = null, author = '', m;
  if ((m = /\((\d{4})[^)]*\)/.exec(s))) year = +m[1];
  s = s.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if ((m = /^(.*?)[\s,-]+(?:#|v(?:ol(?:ume)?)?\.?\s*|ch(?:apter)?\.?\s*|issue\s*)(\d{1,4}(?:\.\d)?)\b/i.exec(s)) && m[1]) { number = +m[2]; s = m[1].trim(); }
  if (number == null && (m = /^([^-]{3,40}?) - (.{2,})$/.exec(s)) && /^[A-Z]/.test(m[1]) && m[1].split(' ').length <= 4) { author = m[1].trim(); s = m[2].trim(); }
  return { title: s || base, year, number, author };
}

// Long paths are refused: tidying up one full of "a/../" takes time that grows with the square of its length
const resolveIn = (base, href) => { if (base.length > MAX_PATH || href.length > MAX_PATH) return ''; let h = href.split('#')[0]; try { h = decodeURIComponent(h); } catch {} return path.posix.normalize(path.posix.join(path.posix.dirname(base), h)); };
const attr = (tag, n) => unxml((new RegExp(`\\b${n}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag) || [])[1]);
const firstFew = (s, re) => { const out = []; for (const m of s.matchAll(re)) { out.push(m[0]); if (out.length >= MAX_LIST) break; } return out; };
async function readEpub(zip) {
  const text = async n => { const x = await zipRead(zip, n); if (x && x.length > MAX_TEXT) throw new Error('A part of this book is too big.'); return x ? x.toString('utf8') : ''; };
  if (zip.entries.has('META-INF/rights.xml') && zip.entries.has('META-INF/encryption.xml')) throw new Error('This book is copy-protected (DRM) and can’t be opened here.');
  const opfPath = attr((/<(?:\w+:)?rootfile\b[^<>]*>/i.exec(await text('META-INF/container.xml')) || [''])[0], 'full-path');
  const opf = opfPath && await text(opfPath); if (!opf) throw new Error('This EPUB is damaged.');
  const man = new Map(firstFew(opf, /<(?:\w+:)?item\b[^<>]*>/gi).map(x => [attr(x, 'id'), { href: resolveIn(opfPath, attr(x, 'href')), props: attr(x, 'properties'), type: attr(x, 'media-type') }]));
  const spine = firstFew(opf, /<(?:\w+:)?itemref\b[^<>]*>/gi).map(x => man.get(attr(x, 'idref'))?.href).filter(h => h && zip.entries.has(h));
  const items = [...man.values()], nav = items.find(i => /\bnav\b/.test(i.props)) || items.find(i => /ncx/.test(i.type)), names = {};
  if (nav) {
    const t = await text(nav.href).catch(() => ''), ncx = /ncx/.test(nav.type);
    const found = ncx ? t.split(/<navLabel>/i, MAX_LIST).slice(1).map(x => { // each piece is read once
      const a = x.search(/<text>/i), b = x.search(/<\/text>/i); if (a < 0 || b < a) return ['', ''];
      return [x.slice(a + 6, b), attr((/<content\b[^<>]*>/i.exec(x.slice(b)) || [''])[0], 'src')];
    }) : t.split(/<a\b/i, MAX_LIST).slice(1).map(x => { const a = x.indexOf('>'), b = x.search(/<\/a>/i); return a < 0 || b < a ? ['', ''] : [x.slice(a + 1, b), attr(x.slice(0, a), 'href')]; });
    for (const [label, href] of found) if (href) names[resolveIn(nav.href, href)] ||= unxml(label).slice(0, 120);
  }
  const meta = t => {
    const open = new RegExp(`<(?:\\w+:)?${t}\\b[^<>]*>`, 'i').exec(opf); if (!open) return '';
    const at = open.index + open[0].length, rest = opf.slice(at, at + 4000), end = rest.search(new RegExp(`</(?:\\w+:)?${t}>`, 'i'));
    return end < 0 ? '' : unxml(rest.slice(0, end));
  };
  const coverId = attr(firstFew(opf, /<meta\b[^<>]*>/gi).find(x => /\bname=["']cover["']/i.test(x)) || '', 'content');
  const cover = items.find(i => /cover-image/.test(i.props)) || man.get(coverId) || items.find(i => /^image\//.test(i.type) && /cover/i.test(i.href)) || items.find(i => /^image\//.test(i.type));
  return { zip, spine, names, title: meta('title'), author: meta('creator'), cover: cover && isImg(cover.href) ? cover.href : null };
}
// Takes out the first <!DOCTYPE …>, with its [ … ] part if it has one
function noDoctype(s) {
  const i = s.search(/<!DOCTYPE/i); if (i < 0) return s;
  let end = s.indexOf('>', i); const open = s.indexOf('[', i);
  if (open >= 0 && open < end) { const close = s.indexOf(']', open); if (close >= 0) end = s.indexOf('>', close); }
  return end < 0 ? s : s.slice(0, i) + s.slice(end + 1);
}
// A chapter as HTML: XML quirks fixed and scripts taken out (the response headers forbid them as well)
const chapterHtml = s => '<!doctype html>' + noDoctype(s.replace(/^﻿?\s*<\?xml[^>]*\?>/, ''))
  .split(/<script\b/i).map((x, i) => { const m = i && /<\/script\s*>|\/>/i.exec(x); return !i ? x : m ? x.slice(m.index + m[0].length) : ''; }).join('')
  .replace(/<(title|a|div|span|p|i|b|em|strong|td|th|style|iframe|h[1-6]|li|ul|ol|sup|sub)\b([^<>]*)\/>/gi, '<$1$2></$1>');

module.exports = { openZip, zipRead, parseName, readEpub, chapterHtml, unxml, isImg, IMG };
