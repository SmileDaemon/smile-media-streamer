'use strict';
// Test for the always-on server mode (electron/servermode.js, electron/main.js `--server-only`). Never registers a task.
//   node tools/test-server-mode.js           checks the task XML and scripts (PowerShell parses them, nothing runs)
//   node tools/test-server-mode.js --run     also runs Electron from source: a server-only copy serves, steps aside
//                                            when a desktop copy opens, waits while it runs and serves again after.
// The --run part uses its own instance pipe (SVV_INSTANCE_TAG), port and data folder in the system temp folder, so it
// never talks to an installed copy of the app or touches real data. The desktop copy shows a window for a moment.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync, spawn } = require('child_process');
const sm = require('../electron/servermode');

let failed = 0;
const check = (name, fn) => Promise.resolve().then(fn).then(() => console.log('ok   ' + name), e => { failed++; console.log('FAIL ' + name + ': ' + e.message); });
const psRun = script => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });

(async () => {
  const exe = 'C:\\Program Files\\Smile & Co\\app.exe';
  const cmd = sm.command({ exe, appPath: 'F:\\x y', packaged: true });
  const src = sm.command({ exe: 'F:\\p\\electron.exe', appPath: 'F:\\! video_Browser', packaged: false });
  const xml = sm.taskXml({ ...cmd, user: 'PC\\o\'brien' });
  await check('installed app: the exe with --server-only', () => assert.deepStrictEqual(cmd, { exe, args: '--server-only', dir: 'C:\\Program Files\\Smile & Co' }));
  await check('from source: electron.exe with the project folder', () => assert.strictEqual(src.args, '"F:\\! video_Browser" --server-only'));
  await check('XML: no time limit, Windows start + sign-out triggers, password logon, ignore a second start', () => {
    for (const s of ['<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>', '<BootTrigger>', 'EventID=7002', '<LogonType>Password</LogonType>', '<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>', '<DisallowStartIfOnBatteries>false', 'Smile &amp; Co']) assert.ok(xml.includes(s), s);
  });
  await check('XML parses (PowerShell [xml])', () => {
    const f = path.join(os.tmpdir(), `svv-task-${process.pid}.xml`); fs.writeFileSync(f, xml, 'utf16le');
    try { assert.match(psRun(`$x = [xml](Get-Content -Raw -Encoding Unicode '${f}'); $x.Task.Actions.Exec.Command; $x.Task.Principals.Principal.UserId; $x.Task.Triggers.EventTrigger.Subscription`), /Smile & Co\\app\.exe[\s\S]*PC\\o'brien[\s\S]*Winlogon/); } finally { fs.unlinkSync(f); }
  });
  const reg = sm.registerScript({ xml, user: 'PC\\o\'brien', errFile: 'C:\\t\\e.txt' }), rem = sm.removeScript({ errFile: 'C:\\t\\e.txt' });
  await check('scripts parse as PowerShell (not run)', () => {
    for (const s of [reg, rem, sm.elevatedLauncher(reg)]) {
      const out = psRun(`$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(s, 'utf16le').toString('base64')}')), [ref]$null, [ref]$e); $e.Count`);
      assert.strictEqual(out.trim(), '0');
    }
  });
  await check('the password goes only from Windows’ dialog to Register-ScheduledTask', () => {
    assert.ok(/Get-Credential/.test(reg) && /-Password \$c\.GetNetworkCredential\(\)\.Password/.test(reg));
    assert.ok(!/Write-|Out-File|Set-Content/.test(reg.replace(/WriteAllText\([^)]*Exception\.Message\)/, '')), 'nothing else is written out');
  });
  await check('the launcher elevates (UAC) and passes the exit code on', () => assert.ok(/-Verb RunAs -Wait -PassThru/.test(sm.elevatedLauncher(rem)) && /exit \$p\.ExitCode/.test(sm.elevatedLauncher(rem))));

  if (process.argv.includes('--run')) await runElectron();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

async function runElectron() {
  const electron = require('electron'); // path to electron.exe
  const root = path.join(__dirname, '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'svv-servermode-'));
  const env = { ...process.env, SVV_INSTANCE_TAG: 'servermode-' + process.pid, VB_DATA: path.join(tmp, 'data'), VB_ACCOUNTS: path.join(tmp, 'appdata'),
    VB_LOGIN_SERVER: 'off', SVV_TEST_NO_BUILTIN_KEYS: '1', PORT: '8472',
    SVV_TEST_WINDOW_AT: require('./test-display').claudeDisplayPoint() }; // desktop copies open on the Claude app's monitor
  delete env.ELECTRON_RUN_AS_NODE;
  const kids = [];
  const start = (args, name, extra = {}) => { const c = spawn(electron, [root, ...args], { env: { ...env, ...extra }, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }); c.log = ''; c.on('exit', code => { c.exited = true; c.code = code; }); for (const s of [c.stdout, c.stderr]) s.on('data', d => { c.log += d; }); c.name = name; kids.push(c); return c; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms) => { const t = Date.now() + ms; while (Date.now() < t) { if (await fn()) return true; await sleep(500); } return false; };
  const serving = async () => { try { return (await fetch('http://127.0.0.1:8472/')).status > 0; } catch { return false; } };
  try {
    const s1 = start(['--server-only'], 'server-only 1');
    await check('server-only copy serves on its port, with no window', async () => { assert.ok(await until(serving, 30000), 'not serving: ' + s1.log.slice(-400)); assert.match(s1.log, /\[server-only\] serving on port 8472/); });
    const d = start([], 'desktop');
    await check('opening the desktop app: the server-only copy hands over and quits', async () => { assert.ok(await until(() => s1.exited, 30000), 'still running'); assert.match(s1.log, /handing over/); });
    await check('the desktop copy takes over', async () => { assert.ok(await until(() => /running at http/.test(d.log), 30000), d.log.slice(-400)); assert.ok(!d.exited); });
    await check('port 8472 is free again (the desktop copy uses its own)', async () => assert.ok(await until(async () => !(await serving()), 10000)));
    const s2 = start(['--server-only'], 'server-only 2');
    await check('a server-only copy started while the desktop app runs waits', async () => { assert.ok(await until(() => /waiting for it to close/.test(s2.log), 30000), s2.log.slice(-400)); assert.ok(!s2.exited && !(await serving())); });
    d.kill();
    await check('once the desktop app has closed, it serves', async () => assert.ok(await until(serving, 60000), s2.log.slice(-400)));
    const s3 = start(['--server-only'], 'server-only 3');
    await check('a second server-only copy quits at once', async () => assert.ok(await until(() => s3.exited, 30000)));

    // the off switch: an admin on any device sees the background copy and stops it; later starts quit at once
    const state = path.join(env.VB_DATA, 'window.json'), setState = o => fs.writeFileSync(state, JSON.stringify(o));
    const readState = () => { try { return JSON.parse(fs.readFileSync(state, 'utf8')); } catch { return {}; } };
    const base = 'http://127.0.0.1:8472', login = { username: 'tester', password: 'servermode-test-1' };
    let ck = '';
    const call = async (p, body) => { const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', cookie: ck }, body: body ? JSON.stringify(body) : undefined }); const sc = r.headers.get('set-cookie'); if (sc) ck = sc.split(';')[0]; return { status: r.status, body: await r.json().catch(() => ({})) }; };
    await check('admins see the background copy running', async () => {
      assert.strictEqual((await call('/api/setup', login)).status, 200);
      const r = await call('/api/server-mode'); assert.ok(r.body.background && r.body.on && r.body.since, JSON.stringify(r.body));
    });
    await check('turning it on from another device is refused', async () => assert.strictEqual((await call('/api/server-mode', { on: true })).status, 400));
    await check('"Stop serving in the background" stops it and remembers that', async () => {
      assert.ok((await call('/api/server-mode', { on: false })).body.ok);
      assert.ok(await until(() => s2.exited, 30000), 'still running'); assert.strictEqual(readState().serverModePaused, true);
    });
    const s4 = start(['--server-only'], 'server-only 4');
    await check('after that, the task’s next start quits at once', async () => { assert.ok(await until(() => s4.exited, 30000)); assert.match(s4.log, /stopped from another device/); assert.ok(!(await serving())); });

    // quitting the desktop app with Always on: the background copy takes over at once (SVV_TEST_TASK_RUN stands in for the task)
    setState({ serverMode: true, serverModePaused: false });
    const d2 = start([], 'desktop 2', { SVV_TEST_TASK_RUN: '1', SVV_TEST_QUIT_AFTER: '10000' });
    await check('quitting the desktop app with Always on: the background copy takes over', async () => {
      assert.ok(await until(() => d2.exited, 40000), 'desktop did not quit');
      assert.match(d2.log, /the background copy takes over/);
      assert.ok(await until(serving, 60000), 'nobody serves');
    });
    await check('stop it again (off switch)', async () => { await call('/api/login', login); assert.ok((await call('/api/server-mode', { on: false })).body.ok); assert.ok(await until(async () => !(await serving()), 30000)); });

    // "Quit completely" with Always on: no background copy now, and the task's starts quit too until the app is opened again
    setState({ serverMode: true, serverModePaused: false });
    const d4 = start([], 'desktop 4', { SVV_TEST_TASK_RUN: '1', SVV_TEST_QUIT_AFTER: '10000', SVV_TEST_QUIT_COMPLETELY: '1' });
    await check('"Quit completely" with Always on: no background copy takes over', async () => {
      assert.ok(await until(() => d4.exited, 40000), 'desktop did not quit'); assert.doesNotMatch(d4.log, /background copy/);
      assert.strictEqual(readState().serverModeHeld, true); await sleep(8000); assert.ok(!(await serving()));
    });
    const s5 = start(['--server-only'], 'server-only 5');
    await check('after "Quit completely", the task’s next start quits at once', async () => { assert.ok(await until(() => s5.exited, 30000)); assert.match(s5.log, /quit completely/); assert.ok(!(await serving())); });
    const d5 = start([], 'desktop 5', { SVV_TEST_TASK_RUN: '1', SVV_TEST_QUIT_AFTER: '10000' });
    await check('opening the app again clears it: an ordinary quit hands over again', async () => {
      assert.ok(await until(() => d5.exited, 40000), 'desktop did not quit'); assert.ok(!readState().serverModeHeld);
      assert.match(d5.log, /the background copy takes over/); assert.ok(await until(serving, 60000), 'nobody serves');
    });
    await check('stop it once more (off switch)', async () => { await call('/api/login', login); assert.ok((await call('/api/server-mode', { on: false })).body.ok); assert.ok(await until(async () => !(await serving()), 30000)); });

    // without Always on, quitting just quits
    setState({ serverMode: false, serverModePaused: false });
    const d3 = start([], 'desktop 3', { SVV_TEST_TASK_RUN: '1', SVV_TEST_QUIT_AFTER: '10000' });
    await check('without Always on, quitting starts nothing', async () => {
      assert.ok(await until(() => d3.exited, 40000)); assert.doesNotMatch(d3.log, /background copy/);
      await sleep(8000); assert.ok(!(await serving()));
    });
  } finally {
    for (const c of kids) if (!c.exited) c.kill();
    // a background copy the desktop copy started (detached) on this test's pipe, if a check failed before stopping it
    try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.CommandLine -like '*--server-only*' -and $_.CommandLine -like '*${root.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { windowsHide: true }); } catch {}
    await sleep(2000);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}
