'use strict';
// node tools/test-books.js: hostile book files must not freeze the app. Made-up data in the temp folder only.
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), assert = require('assert');
const { openZip, readEpub, chapterHtml, unxml } = require('../lib/bookfiles');
function zip(files) { // a minimal ZIP
  const parts = [], cds = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), raw = Buffer.from(text), d = zlib.deflateRawSync(raw), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    parts.push(h, n, d); cds.push(c, n); off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(cds), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svv-books-')), LIMIT = 4000, N = 7e6; // close to the 8 MB an index file may be
const fill = (s, n = N) => s.repeat(Math.floor(n / s.length));
const cont = p => `<container><rootfiles><rootfile full-path="${p}"/></rootfiles></container>`;
const opf = (nav, extra = '') => `<package><metadata><dc:title>A &amp; B</dc:title><dc:creator>Jane</dc:creator><meta name="cover" content="c"/></metadata><manifest><item id="a" href="a.xhtml"/><item id="c" href="c.jpg" media-type="image/jpeg"/>${nav}${extra}</manifest><spine><itemref idref="a"/></spine></package>`;
const NAV = '<item id="n" href="nav.xhtml" properties="nav"/>', NCX = '<item id="t" href="t.ncx" media-type="application/x-dtbncx+xml"/>';
const book = o => ({ 'META-INF/container.xml': cont('c.opf'), 'c.opf': opf(NAV), 'a.xhtml': '<p>hi</p>', 'nav.xhtml': '<a href="a.xhtml">One</a>', ...o });
const deep = 'd'.repeat(60000) + '/c.opf';
const hostile = {
  'titles left open': book({ 'c.opf': '<package>' + fill('<dc:title>') }), 'items left open': book({ 'c.opf': opf(NAV, fill('<item ')) }),
  'metas left open': book({ 'c.opf': opf(NAV, fill('<meta ')) }), 'half a million items': book({ 'c.opf': opf(NAV, fill('<item id="q"/>')) }),
  'chapters without end': book({ 'c.opf': opf(NAV, fill('<itemref idref="a"/>')) }), 'one endless tag': book({ 'c.opf': opf(NAV, '<item ' + fill('id href ')) }),
  'links left open': book({ 'nav.xhtml': fill('<a href="q">') }), 'a million links': book({ 'nav.xhtml': fill('<a href="q">x</a>') }),
  'contents left open': book({ 'c.opf': opf(NCX), 't.ncx': fill('<navLabel><text></text>') }),
  'a winding path': book({ 'c.opf': opf(NAV, `<item id="w" href="${fill('a/', 2e6)}${fill('b/../', 4e6)}"/>`) }),
  'a very long folder': { 'META-INF/container.xml': cont(deep), [deep]: opf(NAV, fill('<item id="q" href="x"/>')) },
};
const chapters = { scripts: fill('<script '), 'doctypes': fill('<!DOCTYPE ['), tags: fill('<a '), slashes: '<a ' + fill('/'), 'less-thans': fill('<') };
let worst = 0;
const timed = async (name, f) => { const t = Date.now(); try { await f(); } catch (e) { if (e instanceof assert.AssertionError) throw e; } const ms = Date.now() - t; worst = Math.max(worst, ms); console.log(`${String(ms).padStart(6)} ms  ${name}`); assert(ms < LIMIT, name + ' takes too long'); };
(async () => {
  const f = path.join(tmp, 'b.epub'), read = async o => { fs.writeFileSync(f, zip(o)); return readEpub(await openZip(f)); };
  const good = await read(book({ 'c.jpg': 'x' })), ncx = await read(book({ 'c.opf': opf(NCX), 't.ncx': '<navLabel> <text>One</text></navLabel><content src="a.xhtml#p"/>' }));
  for (const r of [good, ncx]) assert.deepStrictEqual([r.title, r.author, r.spine, r.names, r.cover], ['A & B', 'Jane', ['a.xhtml'], { 'a.xhtml': 'One' }, 'c.jpg']);
  const ch = x => chapterHtml(x).replace('<!doctype html>', '');
  assert.strictEqual(ch('<?xml version="1.0"?><!DOCTYPE html><p>ok</p>'), '<p>ok</p>');
  assert.strictEqual(ch('<!DOCTYPE html [<!ENTITY a "b"> <!ENTITY c "d">]><p>[ok]</p>'), '<p>[ok]</p>');
  assert.strictEqual(ch('<!DOCTYPE html PUBLIC "-//W3C//DTD" "x"><p>a [b] c</p>'), '<p>a [b] c</p>');
  assert.strictEqual(ch('a<script>x</script>b<script src="y"/>c<title/>'), 'abc<title></title>');
  assert.strictEqual(unxml('a <i>b</i> &amp; c'), 'a b & c');
  for (const [k, o] of Object.entries(hostile)) { fs.writeFileSync(f, zip(o)); await timed('EPUB: ' + k, async () => readEpub(await openZip(f))); }
  for (const [k, s] of Object.entries(chapters)) await timed('chapter: ' + k, () => chapterHtml(s));
  console.log('books: all checks passed, slowest ' + worst + ' ms');
})().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => fs.rmSync(tmp, { recursive: true, force: true }));
