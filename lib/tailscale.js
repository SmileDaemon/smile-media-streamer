'use strict';
// Tailscale integration, managed from inside the app so the Tailscale tray app isn't needed:
// find the CLI, read this machine's tailnet state, connect / disconnect / sign in / sign out,
// keep it running without the tray app ("unattended mode"), and turn "Tailscale Serve"
// (HTTPS inside your tailnet only) on or off for the app.
//
// On Windows the real work is done by the Tailscale *service* (tailscaled), which runs in the
// background on its own. The tray app is only a front end that tells the service to connect;
// the CLI can do the same, which is what this module uses.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const isWin = process.platform === 'win32';

function findExe() {
  const env = process.env;
  const list = [
    env.TAILSCALE_PATH,
    path.join(env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
    path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
    '/usr/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ].filter(Boolean);
  try {
    const r = spawnSync(isWin ? 'where' : 'which', ['tailscale'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) list.push(...r.stdout.split(/\r?\n/).filter(Boolean));
  } catch {}
  return list.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
}

function run(exe, args, timeout = 15000) {
  return new Promise(resolve => {
    const p = spawn(exe, args, { windowsHide: true });
    let out = '', err = '';
    const t = setTimeout(() => p.kill(), timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); resolve({ code: -1, out, err: e.message }); });
    p.on('close', code => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
const firstLines = (s, n = 3) => String(s || '').trim().split(/\r?\n/).filter(l => l.trim()).slice(0, n).join(' ');
const AUTH_URL = /https:\/\/login\.tailscale\.com\/a\/[A-Za-z0-9]+/;

// Windows service state: 'running' | 'stopped' | 'missing' | 'unknown' (null off Windows)
function serviceState() {
  if (!isWin) return null;
  try {
    const r = spawnSync('sc.exe', ['query', 'Tailscale'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (/1060/.test(r.stdout + r.stderr)) return 'missing';
    const m = /STATE\s*:\s*\d+\s+(\w+)/.exec(r.stdout);
    return m ? (m[1] === 'RUNNING' ? 'running' : m[1] === 'STOPPED' ? 'stopped' : m[1].toLowerCase()) : 'unknown';
  } catch { return 'unknown'; }
}
// Is the Tailscale tray app (tailscale-ipn.exe) running?
function trayRunning() {
  if (!isWin) return false;
  try {
    const r = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq tailscale-ipn.exe', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return /tailscale-ipn\.exe/i.test(r.stdout);
  } catch { return false; }
}

const prettyState = st => String(st || 'not connected').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

// { installed, running, state, ip, dnsName, tailnet, serve, health, authUrl, needsLogin, peers, unattended, service, tray, version }
async function status() {
  const exe = findExe();
  if (!exe) return { installed: false, service: serviceState() };
  const r = await run(exe, ['status', '--json']);
  let s = null; try { s = JSON.parse(r.out); } catch {}
  const service = serviceState(), tray = trayRunning();
  if (!s || !s.Self) {
    const why = firstLines(r.err || r.out, 1) || 'Tailscale is not running.';
    return { installed: true, running: false, state: service === 'running' ? 'Unknown' : 'Stopped', service, tray, error: service === 'stopped' ? 'The Tailscale service is stopped.' : why, health: why };
  }
  const running = s.BackendState === 'Running';
  const ip = (s.Self.TailscaleIPs || []).find(a => a.includes('.')) || (s.Self.TailscaleIPs || [])[0] || null;
  const dnsName = (s.Self.DNSName || '').replace(/\.$/, '') || null;
  const serve = running ? await serveStatus(exe) : { on: false };
  const prefs = await readPrefs(exe);
  const peers = Object.values(s.Peer || {}).map(p => ({
    name: (p.DNSName || '').split('.')[0] || p.HostName, os: p.OS || '', online: !!p.Online,
    ip: (p.TailscaleIPs || []).find(a => a.includes('.')) || null, lastSeen: p.LastSeen && !p.LastSeen.startsWith('0001') ? p.LastSeen : null,
  })).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  const health = (s.Health || []).join(' ') || (running ? '' : `Tailscale is ${prettyState(s.BackendState)}.`);
  return {
    installed: true, running, state: s.BackendState, version: (s.Version || '').split('-')[0],
    ip, dnsName, hostName: s.Self.HostName || os.hostname(), tailnet: s.CurrentTailnet?.Name || null,
    serve, health, error: running ? null : health,
    authUrl: s.AuthURL || pendingLogin?.url || null, needsLogin: s.BackendState === 'NeedsLogin' || prefs?.LoggedOut === true,
    unattended: prefs ? !!prefs.ForceDaemon : null, wantRunning: prefs ? !!prefs.WantRunning : null,
    peers, service, tray,
  };
}
// `tailscale debug prefs` is the only CLI view of unattended mode (ForceDaemon). Only a few fields are kept.
async function readPrefs(exe) {
  const r = await run(exe, ['debug', 'prefs'], 8000);
  try { const j = JSON.parse(r.out); return { ForceDaemon: !!j.ForceDaemon, WantRunning: !!j.WantRunning, LoggedOut: !!j.LoggedOut }; } catch { return null; }
}

async function serveStatus(exe = findExe()) {
  if (!exe) return { on: false };
  const r = await run(exe, ['serve', 'status', '--json']);
  let j = null; try { j = JSON.parse(r.out || '{}'); } catch {}
  const web = j && j.Web ? Object.keys(j.Web) : [];
  const host = web[0] || null; // "machine.tailnet.ts.net:443"
  return { on: !!host, url: host ? `https://${host.replace(/:443$/, '')}/` : null };
}

// Proxy https://<machine>.<tailnet>.ts.net/ -> http://127.0.0.1:<port> (reachable only from your tailnet).
async function serveOn(port) {
  const exe = need();
  const r = await run(exe, ['serve', '--bg', '--yes', '--https=443', `http://127.0.0.1:${port}`], 30000);
  if (r.code !== 0) {
    // older CLIs don't know --yes
    const r2 = await run(exe, ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`], 30000);
    if (r2.code !== 0) throw new Error(firstLines(r2.err || r2.out) || 'tailscale serve failed');
  }
  return serveStatus(exe);
}
async function serveOff() {
  const exe = findExe(); if (!exe) return { on: false };
  await run(exe, ['serve', '--https=443', 'off']);
  return serveStatus(exe);
}
function need() { const exe = findExe(); if (!exe) throw new Error('Tailscale is not installed.'); return exe; }

// ---- connecting and signing in ----
// `tailscale up` blocks until the machine is connected. When a sign-in is needed it prints a
// login.tailscale.com URL first; we hand that back right away and let the command keep waiting
// in the background (it exits by itself once you finish signing in, or after 10 minutes).
let pendingLogin = null; // { url, proc }
function connect({ authKey = null, unattended = false, onDone = () => {} } = {}) {
  const exe = need();
  return new Promise(resolve => {
    let keyFile = null;
    const args = ['up', '--json', '--timeout=600s'];
    if (authKey) { // passed through a file so the key doesn't show up in the process list
      keyFile = path.join(process.env.VB_DATA || os.tmpdir(), `svv-ts-${process.pid}-${Date.now()}.key`); // the app's data folder, not %TEMP%
      fs.writeFileSync(keyFile, String(authKey).trim(), { mode: 0o600 });
      args.push(`--auth-key=file:${keyFile}`);
    }
    if (unattended && isWin) args.push('--unattended');
    const tryUp = (argv, retried) => {
      const p = spawn(exe, argv, { windowsHide: true });
      let out = '', settled = false;
      const finish = v => { if (!settled) { settled = true; resolve(v); } };
      const cleanup = () => { if (keyFile) fs.rm(keyFile, { force: true }, () => {}); keyFile = null; if (pendingLogin?.proc === p) pendingLogin = null; };
      const onData = d => {
        out += d;
        const m = AUTH_URL.exec(out);
        if (m && !settled) { pendingLogin = { url: m[0], proc: p }; finish({ authUrl: m[0] }); }
      };
      p.stdout.on('data', onData); p.stderr.on('data', onData);
      p.on('error', e => { cleanup(); finish({ error: e.message }); });
      p.on('close', code => {
        cleanup();
        // `up` refuses when it would silently reset settings changed elsewhere; it prints the exact command that
        // keeps them ("tailscale up --accept-routes ..."), so run that instead (once).
        const keep = /tailscale up( --[^\r\n]*)/.exec(out);
        if (code !== 0 && !retried && keep && /mention all|non-default|requires mentioning/i.test(out)) {
          const extra = keep[1].trim().split(/\s+/).filter(a => a.startsWith('--') && !argv.includes(a));
          return tryUp([...argv, ...extra], true);
        }
        const ok = code === 0;
        onDone({ ok, error: ok ? null : firstLines(out.replace(/\{[\s\S]*\}/, '')) || `tailscale up exited with code ${code}` });
        finish(ok ? { ok: true } : { error: firstLines(out.replace(/\{[\s\S]*\}/, '')) || `tailscale up exited with code ${code}` });
      });
      // If nothing happens for a while (no URL, not finished), report back and keep waiting.
      setTimeout(() => finish({ waiting: true }), 20000);
      setTimeout(() => { try { p.kill(); } catch {} }, 610000);
    };
    tryUp(args, false);
  });
}
function cancelLogin() { if (pendingLogin) { try { pendingLogin.proc.kill(); } catch {} pendingLogin = null; } }
async function disconnect() { const r = await run(need(), ['down'], 20000); if (r.code !== 0) throw new Error(firstLines(r.err || r.out) || 'tailscale down failed'); }
async function logout() { cancelLogin(); const r = await run(need(), ['logout'], 30000); if (r.code !== 0) throw new Error(firstLines(r.err || r.out) || 'tailscale logout failed'); }
async function setUnattended(on) {
  if (!isWin) return;
  const r = await run(need(), ['set', `--unattended=${!!on}`], 20000);
  if (r.code !== 0) throw new Error(firstLines(r.err || r.out) || 'Could not change unattended mode');
}
async function setHostname(name) {
  const clean = String(name || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  const r = await run(need(), ['set', `--hostname=${clean}`], 20000);
  if (r.code !== 0) throw new Error(firstLines(r.err || r.out) || 'Could not rename this device');
}

// ---- Windows-only helpers that need admin rights (they show the Windows "allow changes" prompt) ----
function elevated(psCommand) {
  return new Promise((resolve, reject) => {
    const outer = `$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-Command',$env:SVV_CMD; exit $p.ExitCode`;
    const p = spawn('powershell.exe', ['-NoProfile', '-Command', outer], { windowsHide: true, env: { ...process.env, SVV_CMD: psCommand } });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error(/canceled|cancelled/i.test(err) ? 'Windows asked for permission and it was declined.' : firstLines(err) || `Exit code ${code}`)));
  });
}
async function startService() {
  if (!isWin) throw new Error('Only needed on Windows.');
  await elevated("Set-Service -Name Tailscale -StartupType Automatic; Start-Service -Name Tailscale");
}
// Install with winget (Microsoft's package manager). Shows Windows' permission prompt.
function install() {
  if (!isWin) throw new Error('Install Tailscale from tailscale.com.');
  return new Promise((resolve, reject) => {
    const p = spawn('winget', ['install', '-e', '--id', 'Tailscale.Tailscale', '--accept-source-agreements', '--accept-package-agreements', '--silent'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.on('error', () => reject(new Error('winget is not available on this PC. Install Tailscale from tailscale.com instead.')));
    p.on('close', code => findExe() ? resolve() : reject(new Error(firstLines(out.replace(/[\r\u2588\u2592\-\\|/]+\s/g, ' '), 2) || `winget exited with code ${code}`)));
  });
}
// The tray app only shows an icon; with unattended mode on, closing it doesn't disconnect.
function closeTray() {
  if (!isWin) return;
  spawnSync('taskkill.exe', ['/IM', 'tailscale-ipn.exe', '/F'], { windowsHide: true, timeout: 5000 });
}
// The installer starts the tray app for every user at sign-in from this shortcut.
const TRAY_STARTUP = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp', 'Tailscale.lnk');
const TRAY_STARTUP_OFF = TRAY_STARTUP + '.disabled';
const trayAutostart = () => isWin ? (fs.existsSync(TRAY_STARTUP) ? true : fs.existsSync(TRAY_STARTUP_OFF) ? false : null) : null;
async function setTrayAutostart(on) {
  const [from, to] = on ? [TRAY_STARTUP_OFF, TRAY_STARTUP] : [TRAY_STARTUP, TRAY_STARTUP_OFF];
  if (!fs.existsSync(from)) return;
  try { fs.renameSync(from, to); } // works if this account may write there
  catch { await elevated(`Rename-Item -LiteralPath $env:SVV_FROM -NewName $env:SVV_TO`.replace('$env:SVV_FROM', `'${from.replace(/'/g, "''")}'`).replace('$env:SVV_TO', `'${path.basename(to).replace(/'/g, "''")}'`)); }
}

module.exports = {
  findExe, status, serveStatus, serveOn, serveOff,
  connect, cancelLogin, disconnect, logout, setUnattended, setHostname,
  startService, install, closeTray, trayAutostart, setTrayAutostart,
};
