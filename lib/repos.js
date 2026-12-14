'use strict';
// Repositories (📦 Repositories, Settings → Repositories): lists of files people publish online, browsed in the app.
//   Formats  Mihon / Tachiyomi and Aniyomi extension repositories (index.min.json, or repo.json → index.pb, Mihon's
//            gzip protobuf list), F-Droid repositories (index-v1.json, index-v2.json / entry.json) and the releases
//            of a GitHub project (github.com/<owner>/<project>).
//   Who      admins add and remove repositories; standard accounts browse and save files; restricted accounts,
//            kids and guests never see them. An entry marked adult (Mihon NSFW or MIXED, Tachiyomi nsfw, F-Droid's
//            NSFW anti-feature) follows the Adult rules through ctx.adultAccess: shown when unlocked, counted when
//            locked, otherwise left out completely.
//   Fetching only when someone asks: adding a repository, Refresh, saving a file, or an icon on screen. All of it
//            goes through lib/safefetch.js (https only, never a private or local address, size caps, sha256 checked
//            when the list gives one).
//   Stored   config.repos (this PC's list); <data>/repos/<id>.json (the list as read), repos/icons/, repos/saved.json;
//            saved files in <data>/Repositories/<repository>/ with Windows' "came from the internet" mark. The app
//            never opens or runs a saved file: it's only handed to the person's own device as a download.
// Reading what Mihon extensions offer is lib/suwayomi.js (the reader); it uses the Mihon repositories added here.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const net = require('./safefetch');

const MB = net.MB;
const MAX_LIST = 128 * MB, MAX_FILE = 2048 * MB, MAX_ICON = 512 * 1024, MAX_ENTRIES = 25000, MIN_FREE = 1024 * MB;
const KINDS = { mihon: 'Mihon / Tachiyomi', aniyomi: 'Aniyomi', fdroid: 'F-Droid', github: 'GitHub releases' };
const ALLOWED = new Set(['admin', 'standard']);
const fail = (status, message) => Object.assign(new Error(message), { status });
const str = (v, n = 200) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : typeof v === 'number' ? String(v) : '';
const num = v => Number.isFinite(+v) && +v >= 0 ? +v : 0;
const hex64 = v => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : null;
const httpsUrl = (v, base) => { try { const u = new URL(String(v), base); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; } };
// A file or folder name that's safe on Windows: no folders, no reserved names, no trailing dots or spaces.
function safeName(n, fallback = 'file') {
  let s = String(n || '').split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, '').replace(/^[. ]+|[. ]+$/g, '').slice(-180);
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³])$/i.test(s.split('.')[0].trim())) s = '_' + s; // Windows device names, with any extension ("aux.apk", "aux .apk")
  return s || fallback;
}

// ---------------- reading the lists ----------------
// Protocol buffers, just enough for Mihon's ExtensionStore (mihon data/extension/model/NetworkExtensionStore.kt).
function pbFields(buf) {
  const out = []; let i = 0;
  const varint = () => { let r = 0n, s = 0n, b; do { if (i >= buf.length) throw new Error('bad'); b = buf[i++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80 && s < 70n); return r; };
  while (i < buf.length) {
    const key = Number(varint()), f = key >>> 3, w = key & 7;
    if (w === 0) out.push([f, varint()]);
    else if (w === 2) { const n = Number(varint()); if (n < 0 || i + n > buf.length) throw new Error('bad'); out.push([f, buf.subarray(i, i + n)]); i += n; }
    else if (w === 1) i += 8; else if (w === 5) i += 4; else throw new Error('bad');
    if (i > buf.length) throw new Error('bad');
  }
  return out;
}
const pbStr = v => Buffer.isBuffer(v) ? v.toString('utf8') : '';
function pbObj(buf, map) { // map: field number -> [name, 'str'|'int'|'msg'|'list'|'strs']
  const o = {};
  for (const [f, v] of pbFields(buf)) {
    const m = map[f]; if (!m) continue;
    const [name, t] = m;
    if (t === 'str') o[name] = pbStr(v); else if (t === 'int') o[name] = typeof v === 'bigint' ? v : 0n;
    else if (t === 'msg') o[name] = Buffer.isBuffer(v) ? v : null; else if (t === 'list') (o[name] ||= []).push(v);
  }
  return o;
}
function readStore(buf) { // → { name, entries, listUrl }
  let top; try { top = pbObj(buf, { 1: ['name', 'str'], 101: ['list', 'msg'], 102: ['listUrl', 'str'] }); } catch { throw fail(502, 'The repository’s list couldn’t be read.'); }
  return { name: str(top.name, 80), listUrl: top.listUrl || null, entries: top.list ? readExtensionList(top.list) : null };
}
function readExtensionList(buf) {
  const out = [];
  try {
    for (const [f, v] of pbFields(buf)) {
      if (f !== 1 || !Buffer.isBuffer(v) || out.length >= MAX_ENTRIES) continue;
      const e = pbObj(v, { 1: ['name', 'str'], 2: ['pkg', 'str'], 3: ['res', 'msg'], 5: ['code', 'int'], 6: ['ver', 'str'], 7: ['warn', 'int'], 8: ['src', 'list'] });
      if (!e.pkg) continue;
      const res = e.res ? pbObj(e.res, { 1: ['apk', 'str'], 2: ['icon', 'str'] }) : {};
      const sources = (e.src || []).filter(Buffer.isBuffer).slice(0, 200).map(s => pbObj(s, { 2: ['name', 'str'], 3: ['lang', 'str'], 4: ['home', 'str'] }))
        .map(s => ({ name: str(s.name, 120), lang: str(s.lang, 12), home: httpsUrl(s.home) || '' }));
      const langs = [...new Set(sources.map(s => s.lang).filter(Boolean))];
      const apk = httpsUrl(res.apk);
      out.push({ k: str(e.pkg, 200), name: str(e.name, 120), ver: str(e.ver, 40), lang: langs.length === 1 ? langs[0] : 'all', adult: e.warn === 2n || e.warn === 3n,
        icon: httpsUrl(res.icon), sources, files: apk ? [{ name: safeName(decodeURIComponent(new URL(apk).pathname.split('/').pop() || ''), 'extension.apk'), url: apk, size: 0, sha256: null }] : [] });
    }
  } catch { throw fail(502, 'The repository’s list couldn’t be read.'); }
  return out;
}
function readTachiJson(arr, base) {
  const out = [];
  for (const e of arr) {
    if (out.length >= MAX_ENTRIES) break;
    if (!e || typeof e.pkg !== 'string' || typeof e.apk !== 'string' || !/^[\w.]+$/.test(e.pkg) || !/^[\w.+-]+\.apk$/.test(e.apk)) continue;
    const sources = (Array.isArray(e.sources) ? e.sources : []).slice(0, 200).map(s => ({ name: str(s?.name, 120), lang: str(s?.lang, 12), home: httpsUrl(s?.baseUrl) || '' }));
    out.push({ k: e.pkg, name: str(e.name, 120).replace(/^(Tachiyomi|Aniyomi):\s*/, ''), ver: str(e.version, 40), lang: str(e.lang, 12), adult: e.nsfw === 1 || e.nsfw === true,
      icon: httpsUrl(`icon/${e.pkg}.png`, base), sources, files: [{ name: e.apk, url: httpsUrl('apk/' + e.apk, base), size: 0, sha256: null }].filter(f => f.url) });
  }
  return out;
}
const loc = o => o && typeof o === 'object' && !Array.isArray(o) ? (o['en-US'] ?? o.en ?? o['en-GB'] ?? Object.values(o)[0]) : o;
function readFdroidV1(j, base) {
  const out = [], pk = j.packages && typeof j.packages === 'object' ? j.packages : {};
  for (const a of Array.isArray(j.apps) ? j.apps : []) {
    if (out.length >= MAX_ENTRIES) break;
    const pkg = str(a?.packageName); if (!pkg) continue;
    const l = loc(a.localized) || {};
    const v = (Array.isArray(pk[pkg]) ? pk[pkg] : []).filter(x => x && typeof x.apkName === 'string').sort((x, y) => num(y.versionCode) - num(x.versionCode))[0];
    const url = v && /^[\w.+-]+\.apk$/.test(v.apkName) ? httpsUrl(v.apkName, base) : null;
    out.push({ k: pkg, name: str(a.name || l.name || pkg, 120), ver: str(v?.versionName, 40), lang: '', adult: Array.isArray(a.antiFeatures) && a.antiFeatures.includes('NSFW'),
      desc: str(a.summary || l.summary, 300), icon: typeof a.icon === 'string' && /^[\w.+-]+$/.test(a.icon) ? httpsUrl('icons-640/' + a.icon, base) : null, date: num(a.lastUpdated) || null,
      files: url ? [{ name: v.apkName, url, size: num(v.size), sha256: v.hashType === 'sha256' ? hex64(v.hash) : null }] : [] });
  }
  return out;
}
function readFdroidV2(j, base) {
  const out = [];
  for (const [pkg, p] of Object.entries(j.packages && typeof j.packages === 'object' ? j.packages : {})) {
    if (out.length >= MAX_ENTRIES) break;
    if (!p || typeof p !== 'object') continue;
    const md = p.metadata || {}, vs = Object.values(p.versions && typeof p.versions === 'object' ? p.versions : {}).filter(v => v && typeof v === 'object');
    const v = vs.sort((a, b) => num(b.manifest?.versionCode) - num(a.manifest?.versionCode))[0], f = v?.file;
    const fname = typeof f?.name === 'string' ? f.name.replace(/^\/+/, '') : '';
    const url = /^[\w.+\-/]+\.apk$/.test(fname) && !fname.includes('..') ? httpsUrl(fname, base) : null, icon = loc(md.icon)?.name;
    out.push({ k: str(pkg), name: str(loc(md.name) || pkg, 120), ver: str(v?.manifest?.versionName, 40), lang: '', adult: !!(v?.antiFeatures?.NSFW || md.antiFeatures?.NSFW),
      desc: str(loc(md.summary), 300), icon: typeof icon === 'string' && !icon.includes('..') ? httpsUrl(icon.replace(/^\/+/, ''), base) : null, date: num(md.lastUpdated) || null,
      files: url ? [{ name: safeName(fname), url, size: num(f.size), sha256: hex64(f.sha256) }] : [] });
  }
  return out;
}
function readGithub(arr) {
  return arr.filter(r => r && typeof r === 'object' && !r.draft).slice(0, 100).map(r => ({
    k: str(r.tag_name, 120), name: str(r.name || r.tag_name, 120), ver: str(r.tag_name, 60), lang: '', adult: false, pre: !!r.prerelease, date: Date.parse(r.published_at) || null,
    desc: str(r.body, 600), files: (Array.isArray(r.assets) ? r.assets : []).slice(0, 100).map(a => ({ name: safeName(a?.name), url: httpsUrl(a?.browser_download_url), size: num(a?.size),
      sha256: typeof a?.digest === 'string' && a.digest.startsWith('sha256:') ? hex64(a.digest.slice(7)) : null })).filter(f => f.url) })).filter(e => e.k);
}
const aniyomiOf = entries => entries.length && entries.filter(e => /\.animeextension\./.test(e.k)).length > entries.length / 2;

// Works out what an address is and reads it. → { kind, fmt, indexUrl, name, entries }
async function readRepo(input) {
  const u = net.checkUrl(String(input || '').trim());
  const gh = u.hostname.toLowerCase() === 'github.com' && u.pathname.match(/^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:releases|tags)(?:\/latest)?)?\/?$/);
  if (gh) return readKnown({ fmt: 'github', indexUrl: `https://api.github.com/repos/${gh[1]}/${gh[2]}/releases?per_page=60`, name: `${gh[1]}/${gh[2]}` });
  const file = u.pathname.split('/').pop().toLowerCase(), folder = new URL('.', u).href;
  const tries = /\.(json|pb)$/.test(file) ? (/^index(\.min)?\.json$/.test(file) ? [folder + 'repo.json', u.href] : [u.href]) // index.min.json → the newer list next to it, when there is one
    : ['repo.json', 'index.min.json', 'entry.json', 'index-v1.json'].map(f => new URL(f, u.href.replace(/\/?$/, '/')).href);
  let last;
  for (const t of tries) {
    try { const r = await sniff(t); if (r) return r; } catch (e) { last = e; }
  }
  throw last?.status === 400 ? last : fail(400, 'That doesn’t look like a repository this app can read (Mihon, Tachiyomi, Aniyomi, F-Droid, or a GitHub project).');
}
async function sniff(url) {
  const { buf, url: final } = await net.getBuffer(url, { max: MAX_LIST, gunzip: true });
  const base = new URL('.', final).href, text = buf.subarray(0, 1).toString();
  if (text !== '[' && text !== '{') { const s = readStore(buf); return s.entries || s.listUrl ? storeResult(s, final) : null; }
  let j; try { j = JSON.parse(buf.toString('utf8').replace(/^﻿/, '')); } catch { return null; }
  if (Array.isArray(j)) { const entries = readTachiJson(j, base); return entries.length || j.length === 0 ? { fmt: 'tachi', kind: aniyomiOf(entries) ? 'aniyomi' : 'mihon', indexUrl: final, name: '', entries } : null; }
  if (typeof j.index_v2 === 'string') { const r = await readKnown({ fmt: 'store', indexUrl: httpsUrl(j.index_v2, base) }); r.name ||= str(j.meta?.name, 80); return r; }
  if (Array.isArray(j.apps)) return { fmt: 'fdroid1', kind: 'fdroid', indexUrl: final, name: str(loc(j.repo?.name), 80), entries: readFdroidV1(j, base) };
  if (j.packages && typeof j.packages === 'object' && j.repo) return { fmt: 'fdroid2', kind: 'fdroid', indexUrl: final, name: str(loc(j.repo?.name), 80), entries: readFdroidV2(j, base) };
  if (typeof j.index?.name === 'string') return readKnown({ fmt: 'fdroid2', indexUrl: httpsUrl(j.index.name.replace(/^\/+/, ''), base) });
  return null;
}
async function storeResult(s, indexUrl) {
  let entries = s.entries;
  if (!entries && s.listUrl) { const { buf } = await net.getBuffer(s.listUrl, { max: MAX_LIST, gunzip: true }); entries = readExtensionList(buf); }
  return { fmt: 'store', kind: aniyomiOf(entries) ? 'aniyomi' : 'mihon', indexUrl, name: s.name, entries };
}
// Reads a repository whose format is already known (Refresh).
async function readKnown({ fmt, indexUrl, name = '' }) {
  if (!indexUrl) throw fail(502, 'The repository points at an address this app can’t use.');
  if (fmt === 'github') {
    const { json } = await net.getJson(indexUrl, { max: 32 * MB, headers: { Accept: 'application/vnd.github+json' } });
    if (!Array.isArray(json)) throw fail(502, 'GitHub didn’t give a list of releases.');
    return { fmt, kind: 'github', indexUrl, name, entries: readGithub(json) };
  }
  if (fmt === 'store') { const { buf, url } = await net.getBuffer(indexUrl, { max: MAX_LIST, gunzip: true }); const r = await storeResult(readStore(buf), url); r.name ||= name; return r; }
  const r = await sniff(indexUrl);
  if (!r) throw fail(502, 'The repository’s list couldn’t be read any more.');
  r.name ||= name; return r;
}

// ---------------- the module ----------------
function createRepos(ctx) {
  const { send, readJson, config, save, isAdmin, roleOf, DATA, streamFile, adultAccess } = ctx;
  const DIR = path.join(DATA, 'repos'), ICONS = path.join(DIR, 'icons'), FILES = path.join(DATA, 'Repositories'), SAVED = path.join(DIR, 'saved.json');
  for (const d of [DIR, ICONS]) fs.mkdirSync(d, { recursive: true });
  const repos = () => (config.repos ||= []);
  const listFile = id => path.join(DIR, id.replace(/[^\w-]/g, '') + '.json');
  const lists = new Map(); // id -> { fetched, name, entries, fmt }
  const loadList = id => { if (!lists.has(id)) { try { lists.set(id, JSON.parse(fs.readFileSync(listFile(id), 'utf8'))); } catch { lists.set(id, null); } } return lists.get(id); };
  const storeList = (id, l) => { lists.set(id, l); fs.writeFileSync(listFile(id) + '.tmp', JSON.stringify(l)); fs.renameSync(listFile(id) + '.tmp', listFile(id)); };
  let saved = []; try { saved = JSON.parse(fs.readFileSync(SAVED, 'utf8')).files || []; } catch {}
  const persistSaved = () => { try { fs.writeFileSync(SAVED + '.tmp', JSON.stringify({ files: saved })); fs.renameSync(SAVED + '.tmp', SAVED); } catch (e) { console.warn('[repos] couldn’t save the list of saved files: ' + e.message); } };
  saved = saved.filter(f => fs.existsSync(f.path)); // removed by hand
  const listeners = new Set(); // lib/suwayomi.js follows the Mihon repositories
  const changed = () => { for (const fn of listeners) try { fn(repos()); } catch {} };

  const access = session => !session?.user || !ctx.users?.[session.user] || !ALLOWED.has(roleOf(session.user)) ? null // only real accounts, never guests
    : adultAccess(session) === 'ok' ? 'adult' : adultAccess(session) === 'locked' ? 'locked' : 'safe';
  const summary = (r, a) => {
    const l = loadList(r.id), es = l?.entries || [], shown = a === 'adult' ? es.length : es.filter(e => !e.adult).length;
    return { id: r.id, name: r.name, kind: r.kind, kindLabel: KINDS[r.kind], url: r.url, count: shown, hiddenAdult: a === 'locked' ? es.length - shown : 0, fetched: l?.fetched || null, error: r.error || null };
  };
  const lastRefresh = new Map();
  async function refresh(r) {
    try {
      const got = await readKnown({ fmt: r.fmt, indexUrl: r.indexUrl, name: r.name });
      storeList(r.id, { fetched: Date.now(), entries: got.entries });
      r.kind = got.kind; delete r.error;
    } catch (e) { r.error = e.message; throw e; } finally { save('config.json', config); }
  }

  // ---- saving files ----
  const busy = new Map(); // url -> promise
  const freeSpace = async dir => { try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; } };
  async function saveFile(r, e, f, user) {
    const have = saved.find(s => s.url === f.url && fs.existsSync(s.path));
    if (have) return have;
    if (busy.has(f.url)) return busy.get(f.url);
    if (busy.size >= 3) throw fail(429, 'Three files are already being saved. Try again in a moment.');
    const job = (async () => {
      const dir = path.join(FILES, safeName(r.name, 'Repository')); fs.mkdirSync(dir, { recursive: true });
      if ((await freeSpace(dir)) - (f.size || 0) < MIN_FREE) throw fail(507, 'There isn’t enough free space on the PC.');
      // the name comes from someone else's list: clean it here too (folders, reserved Windows names like aux.apk or com1.apk)
      const fname = safeName(f.name, 'download'), ext = path.extname(fname), stem = fname.slice(0, fname.length - ext.length);
      let dest = path.join(dir, fname); for (let i = 2; fs.existsSync(dest); i++) dest = path.join(dir, `${stem} (${i})${ext}`);
      const got = await net.download(f.url, dest, { max: MAX_FILE, sha256: f.sha256 });
      net.markFromInternet(dest, f.url, r.url); // the list's address for the file, not the signed one it redirected to
      const rec = { id: crypto.randomBytes(8).toString('hex'), repo: r.id, repoName: r.name, entry: e.k, entryName: e.name, ver: e.ver, name: path.basename(dest), path: dest,
        size: got.size, sha256: got.sha256, checked: !!f.sha256, url: f.url, adult: !!e.adult, at: Date.now(), by: user };
      saved.unshift(rec); persistSaved(); return rec;
    })().finally(() => busy.delete(f.url));
    busy.set(f.url, job); return job;
  }
  const savedView = s => ({ id: s.id, repo: s.repo, repoName: s.repoName, entry: s.entry, entryName: s.entryName, ver: s.ver, name: s.name, size: s.size, sha256: s.sha256, checked: s.checked, adult: s.adult, at: s.at });

  // ---- icons (only the ones a list names, fetched when shown, kept) ----
  async function icon(url) {
    const file = path.join(ICONS, crypto.createHash('sha1').update(url).digest('hex'));
    try { const st = await fsp.stat(file); return { file, type: (await fsp.readFile(file + '.type', 'utf8').catch(() => 'image/png')), fresh: Date.now() - st.mtimeMs < 30 * 864e5 }; } catch {}
    const { buf, type } = await net.getBuffer(url, { max: MAX_ICON, timeout: 15000 });
    const t = /^image\/(png|jpeg|webp|gif)\b/.exec(type)?.[0] || (buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : null);
    if (!t) throw fail(415, 'Not a picture.');
    await fsp.writeFile(file, buf); await fsp.writeFile(file + '.type', t);
    return { file, type: t };
  }

  // ---------------- routes ----------------
  async function handle(req, res, { url, p, method, session }) {
    if (p !== '/api/repos' && !p.startsWith('/api/repos/')) return false;
    if (p.startsWith('/api/repos/reader')) return false; // lib/suwayomi.js
    const ok = (o, c = 200) => { send(res, c, o); return true; }, no = (c, error) => ok({ error }, c);
    const a = access(session);
    if (!a) return no(403, 'Your account can’t use repositories.');
    const admin = isAdmin(session.user);
    const seeEntry = e => !e.adult || a === 'adult';
    let m;

    if (p === '/api/repos' && method === 'GET')
      return ok({ repos: repos().map(r => summary(r, a)), canManage: admin, kinds: KINDS, adult: a });
    if (p === '/api/repos' && method === 'POST') {
      if (!admin) return no(403, 'Only an admin can add repositories.');
      const j = await readJson(req), input = String(j.url || '').trim();
      if (!input || input.length > 500) return no(400, 'Enter the repository’s address.');
      if (repos().length >= 50) return no(400, 'That’s the most repositories this app keeps (50).');
      const got = await readRepo(input);
      if (repos().some(r => r.indexUrl === got.indexUrl)) return no(409, 'That repository is already in the list.');
      const r = { id: crypto.randomBytes(6).toString('hex'), url: input, indexUrl: got.indexUrl, fmt: got.fmt, kind: got.kind, name: str(j.name, 80) || got.name || new URL(got.indexUrl).hostname, added: Date.now(), by: session.user };
      storeList(r.id, { fetched: Date.now(), entries: got.entries });
      repos().push(r); save('config.json', config); changed();
      return ok({ repo: summary(r, a) });
    }
    if ((m = p.match(/^\/api\/repos\/([\w-]{1,20})$/)) && method === 'DELETE') {
      if (!admin) return no(403, 'Only an admin can remove repositories.');
      const i = repos().findIndex(r => r.id === m[1]); if (i < 0) return no(404, 'Not found.');
      repos().splice(i, 1); save('config.json', config); lists.delete(m[1]); try { fs.unlinkSync(listFile(m[1])); } catch {}
      changed(); return ok({ ok: true }); // files saved from it stay (Saved files)
    }
    if ((m = p.match(/^\/api\/repos\/([\w-]{1,20})\/refresh$/)) && method === 'POST') {
      await readJson(req);
      const r = repos().find(x => x.id === m[1]); if (!r) return no(404, 'Not found.');
      if (!admin && Date.now() - (lastRefresh.get(r.id) || 0) < 60000) return no(429, 'This list was just refreshed. Try again in a minute.');
      lastRefresh.set(r.id, Date.now());
      await refresh(r); changed();
      return ok({ repo: summary(r, a) });
    }
    if ((m = p.match(/^\/api\/repos\/([\w-]{1,20})\/entries$/)) && method === 'GET') {
      const r = repos().find(x => x.id === m[1]); if (!r) return no(404, 'Not found.');
      const l = loadList(r.id); if (!l) return ok({ entries: [], total: 0, langs: [], hiddenAdult: 0, needsRefresh: true });
      const q = String(url.searchParams.get('q') || '').toLowerCase().trim().slice(0, 100), lang = String(url.searchParams.get('lang') || '');
      const off = Math.max(0, +url.searchParams.get('offset') || 0), lim = Math.min(100, Math.max(1, +url.searchParams.get('limit') || 60));
      const visible = l.entries.filter(seeEntry), langs = [...new Set(visible.map(e => e.lang).filter(Boolean))].sort();
      const hits = visible.filter(e => (!lang || e.lang === lang) && (!q || (e.name + ' ' + e.k + ' ' + (e.sources || []).map(s => s.name).join(' ')).toLowerCase().includes(q)));
      const savedUrls = new Set(saved.map(s => s.url));
      return ok({ total: hits.length, langs, hiddenAdult: a === 'locked' ? l.entries.length - visible.length : 0, fetched: l.fetched,
        entries: hits.slice(off, off + lim).map(e => ({ ...e, icon: !!e.icon, files: e.files.map(f => ({ name: f.name, size: f.size, checked: !!f.sha256, saved: savedUrls.has(f.url) })) })) });
    }
    if ((m = p.match(/^\/api\/repos\/([\w-]{1,20})\/icon$/)) && method === 'GET') {
      const e = loadList(m[1])?.entries.find(x => x.k === url.searchParams.get('k'));
      if (!e?.icon || !seeEntry(e)) return no(404, 'Not found.');
      try { const ic = await icon(e.icon); return streamFile(req, res, ic.file, ic.type, { 'Cache-Control': 'private, max-age=86400' }), true; } catch { return no(404, 'No icon.'); }
    }
    if ((m = p.match(/^\/api\/repos\/([\w-]{1,20})\/save$/)) && method === 'POST') {
      const j = await readJson(req);
      const r = repos().find(x => x.id === m[1]); if (!r) return no(404, 'Not found.');
      const e = loadList(r.id)?.entries.find(x => x.k === j.k); if (!e || !seeEntry(e)) return no(404, 'Not found.');
      const f = e.files.find(x => x.name === j.file) || (j.file == null && e.files.length === 1 ? e.files[0] : null); if (!f) return no(404, 'That file isn’t in the list.');
      const rec = await saveFile(r, e, f, session.user);
      return ok({ saved: savedView(rec) });
    }
    if (p === '/api/repos/saved' && method === 'GET')
      return ok({ files: saved.filter(s => !s.adult || a === 'adult').map(savedView), hiddenAdult: a === 'locked' ? saved.filter(s => s.adult).length : 0, folder: admin ? FILES : undefined });
    if ((m = p.match(/^\/api\/repos\/saved\/([0-9a-f]{16})\/file$/)) && method === 'GET') {
      const s = saved.find(x => x.id === m[1]); if (!s || (s.adult && a !== 'adult') || !fs.existsSync(s.path)) return no(404, 'Not found.');
      streamFile(req, res, s.path, 'application/octet-stream', { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(s.name)}`, 'Cache-Control': 'private, no-store' });
      return true;
    }
    if ((m = p.match(/^\/api\/repos\/saved\/([0-9a-f]{16})$/)) && method === 'DELETE') {
      if (!admin) return no(403, 'Only an admin can delete saved files.');
      const i = saved.findIndex(x => x.id === m[1]); if (i < 0) return no(404, 'Not found.');
      try { await fsp.unlink(saved[i].path); } catch (e) { if (e.code !== 'ENOENT') return no(500, 'The file couldn’t be deleted: ' + e.message); }
      saved.splice(i, 1); persistSaved(); return ok({ ok: true });
    }
    return no(404, 'Not found.');
  }

  return { handle, access, list: () => repos().map(r => ({ ...r })), entriesOf: id => loadList(id)?.entries || [], onChange: fn => listeners.add(fn) };
}

module.exports = { createRepos, readRepo, readKnown, safeName, KINDS };
