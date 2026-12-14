'use strict';
// The reader (📦 Repositories → 📖 Read): reading what Mihon / Tachiyomi extensions offer, fetched from their sites
// only when someone opens a list, a title or a chapter. Extensions are Android code, so they run inside
// Suwayomi-Server (github.com/Suwayomi/Suwayomi-Server, MPL-2.0, unmodified), which an admin sets up in
// Settings → Repositories.
//   Install    the release pinned below, downloaded from GitHub and checked against its sha256 before anything is
//              unpacked into <data>/reader/<version>/ (it brings its own Java). Its own data is <data>/reader/data.
//   Running    started when someone opens the reader, stopped after 20 idle minutes and when the app quits. It only
//              listens on 127.0.0.1, on a free port, with a new random password every start, and only this server
//              talks to it. Its tray icon, browser window, web UI, update checks, library updates, backups, automatic
//              chapter downloads and its Chromium download (kcef) are all switched off.
//   Extensions only admins install, update or remove them, from the Mihon repositories in Settings → Repositories
//              (lib/repos.js keeps Suwayomi's extension stores in step). Each one is someone else's code running with
//              this Windows account's access; that's the trade-off the admin accepted by setting up the reader.
//   Who        admins and standard accounts read; restricted accounts, kids and guests never (repos.access). A source or
//              extension marked NSFW or MIXED is Adult: shown only when ctx.adultAccess says 'ok'.
//   Proxy      the page only ever sees /api/repos/reader/… here: covers, pages and icons are passed through from
//              Suwayomi's /api/v1 paths that match a fixed pattern, and only when they are pictures.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const netMod = require('net');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const net = require('./safefetch');

const RELEASE = {
  version: 'v2.4.2373',
  url: 'https://github.com/Suwayomi/Suwayomi-Server/releases/download/v2.4.2373/Suwayomi-Server-v2.4.2373-windows-x64.zip',
  sha256: 'a8f1c7cf45ca3666afc2e8a06c7f4a968e07cee7d668e8be7cf194273a672a15',
  size: 343933469,
  folder: 'Suwayomi-Server-v2.4.2373-windows-x64',
};
const IDLE_MS = 20 * 60 * 1000, START_MS = 150 * 1000;
const fail = (status, message) => Object.assign(new Error(message), { status });
const PAGE_RE = /^\/api\/v1\/manga\/\d{1,9}\/chapter\/\d{1,9}\/page\/\d{1,5}(\?[\w=&.-]*)?$/;
const THUMB_RE = /^\/api\/v1\/manga\/\d{1,9}\/thumbnail(\?[\w=&.-]*)?$/;
const ICON_RE = /^\/api\/v1\/extension\/icon\/[\w.+-]{1,200}$/;
const adultWarn = w => w === 'NSFW' || w === 'MIXED';

function createReader(ctx) {
  const { send, readJson, isAdmin, DATA, ud, save, userdata, adultAccess, repos } = ctx;
  const ROOT = path.join(DATA, 'reader'), HOME = path.join(ROOT, RELEASE.version), STORE = path.join(ROOT, 'data'), LOG = path.join(ROOT, 'reader.log');
  const PIDF = path.join(ROOT, 'reader.pid'), TMP = path.join(ROOT, 'tmp');
  const JAVA = path.join(HOME, RELEASE.folder, 'jre', 'bin', 'java.exe'), JAR = path.join(HOME, RELEASE.folder, 'bin', 'Suwayomi-Server.jar');
  const installed = () => fs.existsSync(JAVA) && fs.existsSync(JAR);
  const st = { phase: installed() ? 'ready' : 'none', progress: 0, error: null };
  let proc = null, port = 0, auth = '', starting = null, lastUse = 0;

  // ---------------- install / remove ----------------
  async function install() {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw fail(400, 'The reader needs 64-bit Windows.');
    if (installed() || ['downloading', 'unpacking'].includes(st.phase)) return;
    fs.mkdirSync(ROOT, { recursive: true });
    try { const s = await fsp.statfs(ROOT); if (s.bavail * s.bsize < RELEASE.size * 3) throw fail(507, 'The reader needs about 1 GB of free space on the PC.'); } catch (e) { if (e.status) throw e; }
    Object.assign(st, { phase: 'downloading', progress: 0, error: null });
    const zip = path.join(ROOT, 'download.zip'), tmp = HOME + '.part';
    (async () => {
      try {
        await net.download(RELEASE.url, zip, { max: RELEASE.size + 1024, sha256: RELEASE.sha256, timeout: 90000, onProgress: n => { st.progress = Math.min(0.99, n / RELEASE.size); } });
        Object.assign(st, { phase: 'unpacking', progress: 0 });
        await fsp.rm(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
        const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        await new Promise((ok, no) => execFile(tar, ['-xf', zip, '-C', tmp, '--exclude', '*/electron/*'], { windowsHide: true, timeout: 600000 }, e => e ? no(fail(500, 'The reader couldn’t be unpacked: ' + e.message)) : ok()));
        if (!fs.existsSync(path.join(tmp, RELEASE.folder, 'bin', 'Suwayomi-Server.jar'))) throw fail(500, 'The download didn’t have what the reader needs.');
        await fsp.rm(HOME, { recursive: true, force: true }); fs.renameSync(tmp, HOME);
        Object.assign(st, { phase: 'ready', progress: 1 });
        console.log('[reader] installed Suwayomi ' + RELEASE.version);
      } catch (e) {
        Object.assign(st, { phase: 'error', error: e.message }); console.warn('[reader] install failed: ' + e.message);
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
      } finally { fsp.rm(zip, { force: true }).catch(() => {}); fsp.rm(zip + '.part', { force: true }).catch(() => {}); }
    })();
  }
  async function remove() {
    await stop();
    await fsp.rm(ROOT, { recursive: true, force: true });
    Object.assign(st, { phase: 'none', progress: 0, error: null });
    sources.clear(); mangaSource.clear(); chapters.clear(); extensions.clear();
  }

  // ---------------- running it ----------------
  const freePort = () => new Promise((ok, no) => { const s = netMod.createServer(); s.unref(); s.on('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
  // Suwayomi writes its settings file with open defaults (0.0.0.0, no password). The -D flags below override them
  // at run time; this also keeps the file itself closed, in case anyone ever starts it by hand.
  function closeSettingsFile() {
    const f = path.join(STORE, 'server.conf'); let s; try { s = fs.readFileSync(f, 'utf8'); } catch { return; }
    const want = { ip: '"127.0.0.1"', webUIEnabled: 'false', initialOpenInBrowserEnabled: 'false', systemTrayEnabled: 'false', kcefEnabled: 'false', authMode: 'BASIC_AUTH', authUsername: '""', authPassword: '""', globalUpdateInterval: '0', webUIUpdateCheckInterval: '0', backupInterval: '0' };
    for (const [k, v] of Object.entries(want)) s = s.replace(new RegExp(`^server\\.${k} = [^#\\r\\n]*`, 'm'), `server.${k} = ${v} `);
    try { fs.writeFileSync(f, s); } catch {}
  }
  // A reader left running by an app that didn't quit properly (a crash, a forced close): stop it first.
  async function stopLeftover() {
    let pid; try { pid = +fs.readFileSync(PIDF, 'utf8'); } catch { return; }
    if (Number.isInteger(pid) && pid > 0) {
      const out = await new Promise(ok => execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 10000 }, (e, o) => ok(e ? '' : String(o))));
      if (/^"java\.exe"/i.test(out.trim())) await new Promise(ok => execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true, timeout: 10000 }, () => ok()));
    }
    try { fs.unlinkSync(PIDF); } catch {}
  }
  function start() {
    if (proc && !starting) return Promise.resolve();
    if (starting) return starting;
    if (!installed()) return Promise.reject(fail(409, 'The reader isn’t set up on this PC yet.'));
    starting = (async () => {
      await stopLeftover(); fs.mkdirSync(STORE, { recursive: true }); closeSettingsFile();
      // Java's temp folder: Suwayomi caches pages and its network cache there, so keep it in the data folder and empty it each start
      await fsp.rm(TMP, { recursive: true, force: true }).catch(() => {}); fs.mkdirSync(TMP, { recursive: true });
      port = await freePort();
      const pw = crypto.randomBytes(24).toString('base64url'); auth = 'Basic ' + Buffer.from('svv:' + pw).toString('base64');
      const P = 'suwayomi.tachidesk.config.server';
      const set = { rootDir: STORE, ip: '127.0.0.1', port, webUIEnabled: false, initialOpenInBrowserEnabled: false, systemTrayEnabled: false, webUIUpdateCheckInterval: 0,
        globalUpdateInterval: 0, kcefEnabled: false, backupInterval: 0, autoDownloadNewChapters: false, debugLogsEnabled: false, authMode: 'basic_auth', authUsername: 'svv', authPassword: pw };
      const args = ['-Xmx768m', '-XX:-UsePerfData', '-Djava.awt.headless=true', `-Djava.io.tmpdir=${TMP}`, ...Object.entries(set).map(([k, v]) => `-D${P}.${k}=${v}`), '-jar', JAR];
      const log = fs.createWriteStream(LOG, { flags: 'w' }); let logged = 0;
      const p = spawn(JAVA, args, { cwd: path.dirname(JAR), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const keep = d => { if ((logged += d.length) < 5 * 1024 * 1024) log.write(String(d).replace(new RegExp(pw, 'g'), '***')); };
      p.stdout.on('data', keep); p.stderr.on('data', keep);
      p.on('exit', code => { try { if (+fs.readFileSync(PIDF, 'utf8') === p.pid) fs.unlinkSync(PIDF); } catch {} if (proc === p) { proc = null; if (st.phase === 'running' || st.phase === 'starting') Object.assign(st, { phase: 'ready', error: code ? `The reader stopped (code ${code}). See ${LOG}.` : null }); } log.end(); });
      p.on('error', e => { if (proc === p) proc = null; Object.assign(st, { phase: 'error', error: 'The reader couldn’t start: ' + e.message }); });
      proc = p; st.phase = 'starting'; if (p.pid) try { fs.writeFileSync(PIDF, String(p.pid)); } catch {}
      const until = Date.now() + START_MS;
      for (;;) {
        if (proc !== p) throw fail(502, st.error || 'The reader stopped while starting.');
        try { const r = await gqlRaw('{ aboutServer { version } }', undefined, 4000); if (r?.aboutServer) break; } catch {}
        if (Date.now() > until) { p.kill(); throw fail(504, 'The reader took too long to start.'); }
        await new Promise(r => setTimeout(r, 1000));
      }
      st.phase = 'running'; st.error = null; lastUse = Date.now();
      closeSettingsFile(); // the very first start writes the file only now
      await syncStores().catch(e => console.warn('[reader] extension repositories: ' + e.message));
    })().finally(() => { starting = null; });
    return starting;
  }
  function stop() {
    const p = proc; proc = null;
    if (!p) return Promise.resolve();
    return new Promise(done => { p.once('exit', done); try { p.kill(); } catch { done(); } setTimeout(done, 5000); }).then(() => { if (installed()) st.phase = 'ready'; });
  }
  setInterval(() => { if (proc && !starting && Date.now() - lastUse > IDLE_MS) stop(); }, 60000).unref();
  process.on('exit', () => { try { proc?.kill(); } catch {} });

  // ---------------- talking to it ----------------
  async function gqlRaw(query, variables, timeout = 90000) {
    const r = await fetch(`http://127.0.0.1:${port}/api/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(timeout) });
    const j = await r.json().catch(() => ({}));
    if (j.errors?.length) throw fail(502, String(j.errors[0].message || 'The reader couldn’t do that.').replace(/\s+/g, ' ').slice(0, 300));
    if (!r.ok) throw fail(502, `The reader answered ${r.status}.`);
    return j.data;
  }
  async function gql(query, variables, timeout) { await start(); lastUse = Date.now(); return gqlRaw(query, variables, timeout); }
  // Passes a picture through (covers, pages, icons). Anything that isn't a picture is refused.
  async function pipePicture(res, p) {
    await start(); lastUse = Date.now();
    return new Promise(done => {
      const rq = http.get({ host: '127.0.0.1', port, path: p, headers: { Authorization: auth }, timeout: 90000 }, up => {
        const m = /^image\/(png|jpe?g|webp|gif|avif|bmp)\b/i.exec(String(up.headers['content-type'] || '')); // a cached page comes back as image/jpg
        const type = m && 'image/' + m[1].toLowerCase().replace('jpg', 'jpeg');
        if (up.statusCode !== 200 || !type) {
          up.resume(); console.warn(`[reader] picture ${p.split('?')[0]}: ${up.statusCode} ${String(up.headers['content-type'] || '').slice(0, 60)}`);
          send(res, 502, { error: 'The picture couldn’t be loaded.' }); return done(true);
        }
        res.writeHead(200, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', ...(up.headers['content-length'] ? { 'Content-Length': up.headers['content-length'] } : {}) });
        up.pipe(res); up.on('end', () => done(true)); up.on('error', () => { res.destroy(); done(true); });
      });
      rq.on('timeout', () => rq.destroy(new Error('timeout')));
      rq.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'The picture couldn’t be loaded.' }); done(true); });
    });
  }

  // Suwayomi's extension stores follow the Mihon repositories in Settings → Repositories.
  async function syncStores() {
    if (!proc) return;
    const want = repos.list().filter(r => r.kind === 'mihon');
    const have = (await gqlRaw('{ extensionStores { nodes { indexUrl } } }')).extensionStores.nodes.map(n => n.indexUrl);
    for (const r of want) if (!have.includes(r.indexUrl)) {
      try { await gqlRaw('mutation($u:String!){ addExtensionStore(input:{indexUrl:$u}){ extensionStore { indexUrl } } }', { u: r.indexUrl }); }
      catch { await gqlRaw('mutation($u:String!){ addExtensionStore(input:{indexUrl:$u}){ extensionStore { indexUrl } } }', { u: r.url }).catch(e => console.warn(`[reader] ${r.name}: ${e.message}`)); }
    }
    const keep = new Set(want.map(r => r.indexUrl));
    for (const u of have) if (!keep.has(u) && !want.some(r => r.url === u)) await gqlRaw('mutation($u:String!){ removeExtensionStore(input:{indexUrl:$u}){ clientMutationId } }', { u }).catch(() => {});
    await gqlRaw('mutation{ fetchExtensions(input:{}){ clientMutationId } }', undefined, 120000).catch(e => console.warn('[reader] extension lists: ' + e.message));
  }
  repos.onChange(() => { syncStores().catch(e => console.warn('[reader] extension repositories: ' + e.message)); });

  // What's Adult: sources and titles remember where they came from.
  const sources = new Map(), mangaSource = new Map(), chapters = new Map(), extensions = new Map();
  const SRC = 'id name lang displayName supportsLatest contentWarning iconUrl extension { pkgName name contentWarning iconUrl }';
  const keepSource = s => { const v = { id: s.id, name: s.name, lang: s.lang, display: s.displayName, latest: !!s.supportsLatest, adult: adultWarn(s.contentWarning) || adultWarn(s.extension?.contentWarning), pkg: s.extension?.pkgName, icon: s.extension?.iconUrl || s.iconUrl }; sources.set(String(s.id), v); return v; };
  async function sourceOf(id) {
    id = String(id); if (id === '0') return null; // Suwayomi's Local source (files in its own folder): not offered
    if (sources.has(id)) return sources.get(id);
    const d = await gql(`query($id:LongString!){ source(id:$id){ ${SRC} } }`, { id }).catch(() => null);
    return d?.source ? keepSource(d.source) : null;
  }
  async function mangaAdult(id) {
    let sid = mangaSource.get(id);
    if (sid == null) { const d = await gql('query($id:Int!){ manga(id:$id){ sourceId } }', { id }).catch(() => null); if (!d) return null; sid = String(d.manga.sourceId); mangaSource.set(id, sid); }
    const s = await sourceOf(sid); return s ? s.adult : null;
  }
  const mangaView = m => { mangaSource.set(m.id, String(m.sourceId ?? '')); return { id: m.id, title: m.title, thumb: !!m.thumbnailUrl }; };

  // ---------------- routes ----------------
  async function handle(req, res, { url, p, method, session }) {
    if (!p.startsWith('/api/repos/reader')) return false;
    const ok = (o, c = 200) => { send(res, c, o); return true; }, no = (c, error) => ok({ error }, c);
    const a = repos.access(session); if (!a) return no(403, 'Your account can’t use the reader.');
    const admin = isAdmin(session.user), adultOk = adultAccess(session) === 'ok';
    const statusView = () => ({ phase: st.phase, progress: st.progress, error: st.error, installed: installed(), running: !!proc && st.phase === 'running', version: RELEASE.version, downloadMB: Math.round(RELEASE.size / 1e6), canManage: admin });
    let m;

    if (p === '/api/repos/reader/status' && method === 'GET') return ok(statusView());
    if (p === '/api/repos/reader/install' && method === 'POST') { await readJson(req); if (!admin) return no(403, 'Only an admin can set up the reader.'); await install(); return ok(statusView()); }
    if (p === '/api/repos/reader/remove' && method === 'POST') { await readJson(req); if (!admin) return no(403, 'Only an admin can remove the reader.'); await remove(); return ok(statusView()); }
    if (p === '/api/repos/reader/start' && method === 'POST') { await readJson(req); await start(); return ok(statusView()); }
    if (p === '/api/repos/reader/stop' && method === 'POST') { await readJson(req); if (!admin) return no(403, 'Only an admin can stop the reader.'); await stop(); return ok(statusView()); }
    if (!installed()) return no(409, 'The reader isn’t set up on this PC yet.');

    // extensions (admins): what the Mihon repositories offer, and what's installed
    if (p === '/api/repos/reader/extensions' && method === 'GET') {
      if (!admin) return no(403, 'Only an admin can manage extensions.');
      if (url.searchParams.get('refresh') === '1') await syncStores();
      const d = await gql('{ extensions { nodes { pkgName name lang versionName contentWarning isInstalled hasUpdate isObsolete iconUrl } } }');
      const q = String(url.searchParams.get('q') || '').toLowerCase().trim(), lang = url.searchParams.get('lang') || '', only = url.searchParams.get('installed') === '1';
      let list = d.extensions.nodes; for (const e of list) extensions.set(e.pkgName, e);
      const hidden = adultOk ? 0 : list.filter(e => adultWarn(e.contentWarning)).length;
      list = list.filter(e => (adultOk || !adultWarn(e.contentWarning)) && (!only || e.isInstalled) && (!lang || e.lang === lang) && (!q || (e.name + ' ' + e.pkgName).toLowerCase().includes(q)));
      list.sort((x, y) => (y.isInstalled - x.isInstalled) || x.name.localeCompare(y.name));
      return ok({ total: list.length, hiddenAdult: hidden, langs: [...new Set(d.extensions.nodes.map(e => e.lang))].sort(),
        extensions: list.slice(0, 300).map(e => ({ pkg: e.pkgName, name: e.name, lang: e.lang, ver: e.versionName, adult: adultWarn(e.contentWarning), installed: e.isInstalled, update: e.hasUpdate, obsolete: e.isObsolete })) });
    }
    if ((m = p.match(/^\/api\/repos\/reader\/extensions\/([\w.]{1,200})$/)) && method === 'POST') {
      if (!admin) return no(403, 'Only an admin can manage extensions.');
      const j = await readJson(req), act = ['install', 'uninstall', 'update'].find(k => j[k]);
      if (!act) return no(400, 'Install, update or uninstall?');
      const e = extensions.get(m[1]) || (await gql('query($p:String!){ extension(pkgName:$p){ pkgName contentWarning } }', { p: m[1] }).catch(() => null))?.extension;
      if (!e) return no(404, 'That extension isn’t in the repositories.');
      if (adultWarn(e.contentWarning) && !adultOk) return no(404, 'That extension isn’t in the repositories.');
      const d = await gql(`mutation($id:String!){ updateExtension(input:{id:$id, patch:{${act}:true}}){ extension { pkgName isInstalled hasUpdate versionName } } }`, { id: m[1] }, 300000);
      for (const k of [...sources.keys()]) if (sources.get(k).pkg === m[1]) sources.delete(k);
      console.log(`[reader] ${session.user} ${act === 'install' ? 'installed' : act === 'update' ? 'updated' : 'removed'} the extension ${m[1]}`);
      return ok({ extension: d.updateExtension.extension });
    }
    if ((m = p.match(/^\/api\/repos\/reader\/icon\/([\w.]{1,200})$/)) && method === 'GET') {
      const e = extensions.get(m[1]) || [...sources.values()].find(s => s.pkg === m[1]);
      const icon = e?.iconUrl || e?.icon; if (!icon || !ICON_RE.test(icon) || ((e.adult || adultWarn(e.contentWarning)) && !adultOk)) return no(404, 'Not found.');
      return pipePicture(res, icon);
    }

    // reading (everyone allowed)
    if (p === '/api/repos/reader/sources' && method === 'GET') {
      const d = await gql(`{ sources { nodes { ${SRC} } } }`);
      const list = d.sources.nodes.filter(s => s.id !== '0').map(keepSource); // 0 = Suwayomi's "Local source"
      return ok({ sources: list.filter(s => adultOk || !s.adult).map(s => ({ id: s.id, name: s.name, lang: s.lang, display: s.display, latest: s.latest, adult: s.adult, pkg: s.pkg })),
        hiddenAdult: a === 'locked' ? list.filter(s => s.adult).length : 0 });
    }
    if (p === '/api/repos/reader/browse' && method === 'GET') {
      const id = String(url.searchParams.get('source') || ''); if (!/^-?\d{1,20}$/.test(id) || id === '0') return no(400, 'Which source?');
      const s = await sourceOf(id); if (!s || (s.adult && !adultOk)) return no(404, 'Not found.');
      const type = { popular: 'POPULAR', latest: 'LATEST', search: 'SEARCH' }[url.searchParams.get('type')] || 'POPULAR';
      const q = String(url.searchParams.get('q') || '').slice(0, 200), page = Math.min(500, Math.max(1, +url.searchParams.get('page') || 1));
      if (type === 'SEARCH' && !q.trim()) return no(400, 'Type something to search for.');
      const d = await gql('mutation($s:LongString!,$t:FetchSourceMangaType!,$p:Int!,$q:String){ fetchSourceManga(input:{source:$s,type:$t,page:$p,query:$q}){ hasNextPage mangas { id title thumbnailUrl sourceId } } }', { s: id, t: type, p: page, q: type === 'SEARCH' ? q : null });
      return ok({ mangas: d.fetchSourceManga.mangas.map(mangaView), hasNext: d.fetchSourceManga.hasNextPage });
    }
    if ((m = p.match(/^\/api\/repos\/reader\/manga\/(\d{1,9})$/)) && method === 'GET') {
      const id = +m[1], adult = await mangaAdult(id); if (adult == null || (adult && !adultOk)) return no(404, 'Not found.');
      const F = 'manga { id title author artist description status genre thumbnailUrl realUrl sourceId source { displayName } } chapters { id name chapterNumber uploadDate scanlator sourceOrder }';
      let d = url.searchParams.get('refresh') === '1' ? null : await gql(`query($id:Int!){ manga(id:$id){ initialized chapters { totalCount } } }`, { id });
      if (!d || !d.manga.initialized || !d.manga.chapters.totalCount) d = (await gql(`mutation($id:Int!){ fetchMangaAndChapters(input:{id:$id,fetchManga:true,fetchChapters:true}){ ${F} } }`, { id }, 120000)).fetchMangaAndChapters;
      else { const q = await gql(`query($id:Int!){ manga(id:$id){ id title author artist description status genre thumbnailUrl realUrl sourceId source { displayName } chapters { nodes { id name chapterNumber uploadDate scanlator sourceOrder } } } }`, { id }); d = { manga: q.manga, chapters: q.manga.chapters.nodes }; }
      const mg = d.manga; if (chapters.size > 20000) chapters.clear(); for (const c of d.chapters) if (!chapters.has(c.id)) chapters.set(c.id, { manga: id });
      const list = d.chapters.slice().sort((x, y) => y.sourceOrder - x.sourceOrder); // newest first
      return ok({ manga: { id: mg.id, title: mg.title, author: mg.author, artist: mg.artist, description: mg.description, status: mg.status, genre: mg.genre, thumb: !!mg.thumbnailUrl,
        link: /^https:\/\//.test(mg.realUrl || '') ? mg.realUrl : null, source: mg.source?.displayName || '', adult },
        chapters: list.map(c => ({ id: c.id, name: c.name, number: c.chapterNumber, date: +c.uploadDate || null, by: c.scanlator || '' })) });
    }
    if ((m = p.match(/^\/api\/repos\/reader\/thumb\/(\d{1,9})$/)) && method === 'GET') {
      const id = +m[1], adult = await mangaAdult(id); if (adult == null || (adult && !adultOk)) return no(404, 'Not found.');
      return pipePicture(res, `/api/v1/manga/${id}/thumbnail`);
    }
    if ((m = p.match(/^\/api\/repos\/reader\/chapter\/(\d{1,9})$/)) && method === 'GET') {
      const id = +m[1]; let c = chapters.get(id);
      if (!c) { const d = await gql('query($id:Int!){ chapter(id:$id){ mangaId } }', { id }).catch(() => null); if (!d) return no(404, 'Not found.'); c = { manga: d.chapter.mangaId }; chapters.set(id, c); }
      const adult = await mangaAdult(c.manga); if (adult == null || (adult && !adultOk)) return no(404, 'Not found.');
      if (!c.pages || Date.now() - c.at > 30 * 60000) { // page lists are asked for again after a while (some sites sign their page addresses)
        const d = await gql('mutation($c:Int!){ fetchChapterPages(input:{chapterId:$c}){ pages chapter { name mangaId } } }', { c: id }, 120000);
        c.pages = d.fetchChapterPages.pages.filter(x => PAGE_RE.test(x)); c.name = d.fetchChapterPages.chapter.name; c.at = Date.now();
      }
      return ok({ id, manga: c.manga, name: c.name, pages: c.pages.length });
    }
    if ((m = p.match(/^\/api\/repos\/reader\/page\/(\d{1,9})\/(\d{1,5})$/)) && method === 'GET') {
      const c = chapters.get(+m[1]); if (!c?.pages) return no(404, 'Open the chapter first.');
      const adult = await mangaAdult(c.manga); if (adult == null || (adult && !adultOk)) return no(404, 'Not found.');
      const pg = c.pages[+m[2]]; if (!pg) return no(404, 'Not found.');
      return pipePicture(res, pg);
    }

    // where each person got to (the last 40 titles)
    if (p === '/api/repos/reader/recent' && method === 'GET') {
      const list = (ud(session.user).reader?.recent || []).filter(r => adultOk || !r.adult);
      return ok({ recent: list });
    }
    if (p === '/api/repos/reader/progress' && method === 'POST') {
      const j = await readJson(req), manga = +j.manga, chapter = +j.chapter;
      if (!Number.isInteger(manga) || !Number.isInteger(chapter)) return no(400, 'Bad request.');
      const adult = await mangaAdult(manga); if (adult == null || (adult && !adultOk)) return no(404, 'Not found.');
      const u = ud(session.user), r = (u.reader ||= {}), list = (r.recent ||= []);
      const i = list.findIndex(x => x.manga === manga); if (i >= 0) list.splice(i, 1);
      list.unshift({ manga, chapter, page: Math.max(0, +j.page || 0), title: String(j.title || '').slice(0, 200), chapterName: String(j.chapterName || '').slice(0, 200), adult, at: Date.now() });
      list.length = Math.min(list.length, 40); save('userdata.json', userdata);
      return ok({ ok: true });
    }
    return no(404, 'Not found.');
  }

  return { handle, stop, status: () => ({ ...st }) };
}

module.exports = { createReader, RELEASE };
