'use strict';
// Checks for the default update source (GitHub releases) and the "What's new" message (server.js: checkUpdate,
// githubReleases, pickRelease, whatsNew; /api/update/check, /api/whatsnew). It never calls GitHub: it starts a mock
// releases list on 127.0.0.1 and a server from source with its own scratch data folders and VB_LOGIN_SERVER=off,
// then removes them.
//   node tools/test-update-motd.js           run the checks
//   node tools/test-update-motd.js --keep    leave both running for a look in a browser (http://127.0.0.1:8495,
//                                            admin "motdadmin" / "motd-test-8495", "standard" user "motdguest")
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require('../package.json').version;
const KEEP = process.argv.includes('--keep');
// Ports: a normal run takes free ones from the system, so it never collides with another test, a --keep copy or a
// dev server. A --keep run uses 8495 (8496 for the mock), or MOTD_TEST_PORT, so the address is known.
const FIXED = +process.env.MOTD_TEST_PORT || (KEEP ? 8495 : 0), PW = 'motd-test-8495';
const bump = (v, i) => v.split('.').map((n, j) => j === i ? +n + 1 : j > i ? 0 : +n).join('.');
const NEXT = bump(VERSION, 1), PATCH = bump(VERSION, 2);
const sha = (v, kind) => require('crypto').createHash('sha256').update(v + kind).digest('hex');
const dl = (v, kind) => ({ name: `SmileMediaStreamer-${v}-${kind}.exe`, browser_download_url: `https://github.com/SmileDaemon/smile-media-streamer/releases/download/v${v}/SmileMediaStreamer-${v}-${kind}.exe`, digest: 'sha256:' + sha(v, kind) });
const rel = (v, date, extra = {}) => ({ tag_name: 'v' + v, draft: false, prerelease: true, published_at: date, html_url: `https://github.com/SmileDaemon/smile-media-streamer/releases/tag/v${v}`, body: `Notes for ${v}`, assets: [dl(v, 'setup'), dl(v, 'portable')], ...extra });
// The mock list: newest by date is NEXT (a pre-release). A draft and a release whose installer address climbs out of the repository are newer still but
// must be skipped; the old 1.x release has the higher number but is older, so it must not win.
const RELEASES = [
  rel('99.0.0', '2027-02-01T00:00:00Z', { draft: true }),
  rel(bump(NEXT, 2), '2027-01-20T00:00:00Z', { assets: [{ name: 'SmileMediaStreamer-x-setup.exe', browser_download_url: 'https://github.com/SmileDaemon/smile-media-streamer/releases/download/../../../../evil/repo/releases/download/v1/SmileMediaStreamer-x-setup.exe', digest: 'sha256:' + sha('x', 'setup') }] }),
  rel(NEXT, '2027-01-10T00:00:00Z', { body: `## Highlights\r\n- **Faster** library scan\r\n- New \`Music\` view <img src=x onerror="window.__xss=1">\r\n\r\n<!-- hidden comment -->\r\n<script>window.__xss=2</script>\r\nSee [the site](https://example.com).`,
    assets: [dl(NEXT, 'setup'), { name: `SmileMediaStreamer-${NEXT}-portable.exe`, browser_download_url: 'https://githubXcom/SmileDaemon/smile-media-streamer/releases/download/x-portable.exe' }] }), // a look-alike host
  rel(VERSION, '2026-12-16T00:00:00Z', { body: `### What's new in ${VERSION}\n- Clusters\n- An update message <b onmouseover=alert(1)>bold?</b>` }),
  rel('1.5.0', '2026-11-01T00:00:00Z'),
];
let mockHits = 0, mockDown = false, mockGone = false;
const mock = http.createServer((req, res) => {
  if (mockDown) { req.socket.destroy(); return; }
  mockHits++;
  if (mockGone) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"message":"Not Found"}'); return; } // a private or moved repository
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(RELEASES));
});

let failed = 0;
const show = v => { try { return v === undefined ? 'undefined' : JSON.stringify(v); } catch { return String(v); } };
// A failure prints the check's name, then what it expected and what it got, each on its own line, so the last lines
// of a run say which checks failed and why (also through `| tail`: the summary repeats the failed names).
const failures = [];
const check = async (n, f) => {
  try { await f(); console.log('ok   ' + n); }
  catch (e) {
    failed++; failures.push(n);
    console.log('FAIL ' + n);
    if (e && e.code === 'ERR_ASSERTION' && ('expected' in e || 'actual' in e) && e.operator !== '==') {
      console.log('     expected: ' + show(e.expected)); console.log('     actual:   ' + show(e.actual));
    }
    console.log('     ' + String(e && e.message || e).split('\n')[0]);
  }
};
let base = '';
const freePort = () => new Promise((resolve, reject) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }).on('error', reject); });
async function call(p, { body, ck = '' } = {}) {
  const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie: ck }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); return { status: r.status, ck: sc ? sc.split(';')[0] : '', j: await r.json().catch(() => ({})) };
}
const wait = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  // a --keep run that was stopped from outside can't clean up after itself: remove its folder on the next run
  for (const d of fs.readdirSync(os.tmpdir())) if (d.startsWith('sms-motd-')) try { fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sms-motd-'));
  await new Promise((resolve, reject) => mock.once('error', reject).listen(FIXED ? FIXED + 1 : 0, '127.0.0.1', resolve)); // fails loudly if a fixed port is taken
  const MOCK = mock.address().port, PORT = FIXED || await freePort();
  const env = { ...process.env, PORT: String(PORT), VB_DATA: path.join(dir, 'data'), VB_ACCOUNTS: path.join(dir, 'appdata'), VB_LOGIN_SERVER: 'off',
    VB_UPDATE_RELEASES_URL: `http://127.0.0.1:${MOCK}/releases` };
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let log = ''; srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
  const exited = new Promise(r => srv.once('exit', r));
  const stop = async () => { // the folder goes only once the server has let go of its files
    try { srv.kill(); } catch {} mock.close();
    await Promise.race([exited, wait(5000)]);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  };
  try {
    // The server's own log says which port it got: if ours was taken meanwhile it moves to another one, and asking
    // the old port would reach some other server. So wait for that line (up to 60 s: the vault's DPAPI call alone may take 30 s on a cold start) instead of probing a port.
    for (let i = 0; i < 240 && !/running at http:\/\/[^:\s]+:\d+/.test(log); i++) await wait(250);
    const m = log.match(/running at http:\/\/[^:\s]+:(\d+)/);
    if (!m) throw new Error('the test server didn’t start: ' + log.slice(-500));
    base = `http://127.0.0.1:${m[1]}`;
    for (let i = 0; i < 40; i++) { try { if ((await fetch(base + '/api/status')).ok) break; } catch {} await wait(250); }
    // Each setup step must work before the checks run: a first run after a change starts slower (the account vault is
    // set up through Windows DPAPI, the disk is cold), and a step that failed quietly used to leave `guest` empty, which
    // then failed two unrelated checks. So each step is retried for up to 20 s and stops the run with its answer if not.
    const step = async (what, fn, ok) => {
      let last = null;
      for (const until = Date.now() + 20000; ;) {
        try { last = await fn(); if (ok(last)) return last; } catch (e) { last = { error: e.message }; }
        if (Date.now() > until) throw new Error(`${what} didn’t work: ${show(last && (last.j || last))} ${log.slice(-300)}`);
        await wait(250);
      }
    };
    // setup works once: if its answer was lost, the account exists and signing in gets the session instead
    const admin = (await step('creating the admin', async () => {
      const s = await call('/api/setup', { body: { username: 'motdadmin', password: PW } });
      return s.status === 403 ? call('/api/login', { body: { username: 'motdadmin', password: PW } }) : s;
    }, r => r.status === 200 && r.ck)).ck;
    await step('closing the setup wizard', () => call('/api/wizard/done', { body: {}, ck: admin }), r => r.status === 200);
    await step('adding the standard user', () => call('/api/users', { body: { username: 'motdguest', password: PW, role: 'standard' }, ck: admin }),
      r => r.status === 200 || /already exists/.test(r.j?.error || ''));
    const guest = (await step('signing in the standard user', () => call('/api/login', { body: { username: 'motdguest', password: PW } }), r => r.status === 200 && r.ck)).ck;
    await step('the admin’s and the standard user’s sessions', async () => [await call('/api/prefs', { ck: admin }), await call('/api/prefs', { ck: guest })], // needs a signed-in user
      ([a, g]) => a.status === 200 && g.status === 200);
    if (KEEP) { console.log(`Running: ${base}  (admin motdadmin / ${PW}, standard motdguest / ${PW}); mock list on ${MOCK}. Ctrl+C to stop.`); process.on('SIGINT', () => stop().then(() => process.exit(0))); process.on('SIGTERM', () => stop().then(() => process.exit(0))); return; }

    let r;
    await check('no feed set: the default source is GitHub releases, and it picks the newest pre-release', async () => {
      r = (await call('/api/update/check', { ck: admin })).j;
      assert.strictEqual(r.source, 'github', JSON.stringify(r)); assert.strictEqual(r.feed, '');
      assert.strictEqual(r.latest, NEXT); assert.strictEqual(r.newer, true);
    });
    await check('drafts, releases without an installer and older 1.x releases are skipped', () => { assert.notStrictEqual(r.latest, '99.0.0'); assert.notStrictEqual(r.latest, '1.5.0'); assert.notStrictEqual(r.latest, bump(NEXT, 2)); });
    await check('the setup comes from GitHub; an asset hosted elsewhere is dropped', () => {
      assert.strictEqual(r.setup, dl(NEXT, 'setup').browser_download_url); assert.strictEqual(r.portable, null);
    });
    await check("the setup comes with GitHub's SHA-256 for it (electron/main.js checks the download against it)", () => {
      assert.strictEqual(r.setupSha256, sha(NEXT, 'setup')); assert.strictEqual(r.portableSha256, null);
    });
    await check('the release text is the notes (HTML comments removed), with a GitHub link', () => {
      assert.match(r.notes, /Faster/); assert.doesNotMatch(r.notes, /hidden comment/); assert.match(r.url, /^https:\/\/github\.com\//);
    });
    await check('it asks GitHub at most every few hours (a second check is served from memory)', async () => {
      const before = mockHits; await call('/api/update/check', { ck: admin }); await call('/api/update/check', { ck: admin });
      assert.strictEqual(mockHits, before);
    });
    await check('a standard user sees the version and notes, but not the download locations or the source', async () => {
      const g = (await call('/api/update/check', { ck: guest })).j;
      assert.strictEqual(g.latest, NEXT); assert.ok(g.notes); assert.strictEqual(g.setup, undefined); assert.strictEqual(g.feed, undefined); assert.strictEqual(g.setupSha256, undefined);
    });
    await check('a standard user can’t force a fresh check', async () => {
      const before = mockHits; await call('/api/update/check?force=1', { ck: guest }); assert.strictEqual(mockHits, before);
    });
    await check('"What\'s new" gives the notes of the version this PC runs', async () => {
      const w = (await call('/api/whatsnew', { ck: guest })).j;
      assert.strictEqual(w.version, VERSION); assert.match(w.notes, /Clusters/); assert.match(w.url, new RegExp(`v${VERSION.replace(/\./g, '\\.')}$`));
    });
    await check('"What\'s new" is kept in the data folder for offline use', async () => {
      // the server saves after a short delay (debounced), so poll for the file rather than guess a wait
      // (up to 15 s: a cold disk or a virus scanner looking at the new file can hold the write up)
      let f = null; for (const until = Date.now() + 15000; !f && Date.now() < until;) { try { f = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'whatsnew.json'), 'utf8')); } catch { await wait(125); } }
      assert.ok(f, 'whatsnew.json was not written'); assert.strictEqual(f.version, VERSION);
    });
    await check('not signed in: no update or "What\'s new" answer', async () => {
      assert.strictEqual((await call('/api/update/check')).status, 401); assert.strictEqual((await call('/api/whatsnew')).status, 401);
    });
    await check('offline: an admin\'s forced check fails quietly with a plain message, and "What\'s new" still answers', async () => {
      mockDown = true;
      const o = (await call('/api/update/check?force=1', { ck: admin })).j;
      assert.ok(o.error && !o.newer, JSON.stringify(o)); assert.match(o.error, /No connection|GitHub/);
      assert.match((await call('/api/whatsnew', { ck: admin })).j.notes, /Clusters/);
      mockDown = false;
    });
    await check('the repository answers 404 (made private): quiet, no error and no update', async () => {
      mockGone = true;
      const o = (await call('/api/update/check?force=1', { ck: admin })).j;
      mockGone = false;
      assert.ok(!o.error && !o.newer, JSON.stringify(o));
      await call('/api/update/check?force=1', { ck: admin }); // back to the normal list for the checks below
    });
    await check('a custom feed in Settings overrides GitHub', async () => {
      const feedDir = path.join(dir, 'feed'); fs.mkdirSync(feedDir);
      fs.writeFileSync(path.join(feedDir, 'latest.json'), JSON.stringify({ version: PATCH, setup: `SmileMediaStreamer-${PATCH}-setup.exe`, notes: 'From the shared folder' }));
      const c = (await call('/api/update/config', { body: { feed: feedDir }, ck: admin })).j;
      assert.strictEqual(c.latest, PATCH); assert.strictEqual(c.source, undefined); assert.strictEqual(c.notes, 'From the shared folder');
      const back = (await call('/api/update/config', { body: { feed: '' }, ck: admin })).j;
      assert.strictEqual(back.source, 'github'); assert.strictEqual(back.latest, NEXT);
    });
  } catch (e) { failed++; failures.push('setup'); console.log('FAIL setup'); console.log('     ' + e.message); }
  if (KEEP) return;
  await stop();
  console.log(failed ? `\n${failed} failed: ${failures.join(' | ')}` : '\nall passed'); process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
