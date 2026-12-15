'use strict';
// Desktop shell: runs the library server internally and shows it in a native window (no browser needed).
const { app, BrowserWindow, dialog, ipcMain, shell, Menu, Tray, nativeImage, screen, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');

// Windows looks for a program started by bare name (powershell.exe, where, reg, attrib…) in the current folder
// first. "Open with" starts the app in the video's own folder, which could hold a planted where.exe, so: never
// search the current folder, and work from the app's own folder. Paths on the command line were given relative to
// the folder it started in (startDir).
const startDir = process.cwd();
process.env.NoDefaultCurrentDirectoryInExePath = '1';
try { process.chdir(path.dirname(process.execPath)); } catch {}
// command-line arguments with relative paths made full, against the folder this copy was started in
const fullArgs = (argv, base = startDir) => argv.map(a => (typeof a === 'string' && a && !a.startsWith('-') ? path.resolve(base, a) : a));

// Where accounts, tags and thumbnails live (see datadir.js). Everything stays inside the app's own folder:
//  - installed app   -> "<installation folder>\data"
//  - portable .exe   -> "Smile Video Viewer Data" next to the .exe (move the two together)
//  - from source     -> ./data in the project folder (same as `node server.js`)
if (!process.env.VB_DATA) {
  const { resolveDataDir } = require('./datadir');
  const r = resolveDataDir({
    exeDir: path.dirname(process.execPath),
    portableDir: process.env.PORTABLE_EXECUTABLE_DIR, isPackaged: app.isPackaged, sourceDir: path.join(__dirname, '..'),
  });
  if (r.error) { dialog.showErrorBox('Smile Media Streamer', r.error); process.exit(1); }
  process.env.VB_DATA = r.dir;
  if (r.note) console.log(`[data] ${r.note}`);
}
// The one exception to "everything in the app's folder" (the user's choice): the login data — users.json and the
// encryption key, a few KB — lives in %APPDATA%\Smile Video Viewer so accounts survive deleting or reinstalling
// the app. Only for the built app; running from source keeps it in ./data. See server.js "JSON storage".
if (!process.env.VB_ACCOUNTS && app.isPackaged && process.env.APPDATA) process.env.VB_ACCOUNTS = path.join(process.env.APPDATA, 'Smile Video Viewer');
// `--server-only`: always-on server mode (electron/servermode.js). No window, no tray; started by a Windows scheduled
// task when Windows starts or someone signs out. It steps aside when the desktop app opens (see the hand-over below).
const SERVER_ONLY = process.argv.includes('--server-only');
if (SERVER_ONLY) app.disableHardwareAcceleration(); // no screen to draw on while nobody is signed in
// Electron's own profile (caches, page storage, crash reports, logs) goes in the data folder too, never in %APPDATA%.
// Set before anything else asks for these paths (the single-instance lock below uses userData). The server-only copy
// uses its own profile folder, so it never holds the desktop copy's profile or Electron lock.
{
  const profile = path.join(process.env.VB_DATA, SERVER_ONLY ? 'electron-server' : 'electron');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('crashDumps', path.join(profile, 'Crashpad'));
  app.setPath('logs', path.join(profile, 'logs'));
}

// Only one copy may run. Electron's lock catches a second start of this same copy (it brings the window back);
// instance.js catches every other copy of the app for this Windows account (see there).
// The server-only copy and the desktop copy share that check: whichever runs, the other waits (one copy per data folder).
if (!SERVER_ONLY && !app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
const instance = require('./instance');
const hello = { argv: fullArgs(process.argv.slice(app.isPackaged ? 1 : 2)), exe: process.execPath, version: app.getVersion(), serverOnly: SERVER_ONLY };
let yielding = false;
function onHello(msg) { // another copy just started and is handing over to this one
  const me = { exe: process.execPath, version: app.getVersion(), serverOnly: SERVER_ONLY };
  if (msg.serverOnly) return me; // the server-only copy checking whether this one still runs: nothing to show
  if (SERVER_ONLY) { // the desktop app is opening: save, stop serving and quit, so it can take over this data folder
    if (!yielding) { yielding = true; console.log('[server-only] the desktop app is opening: handing over'); setTimeout(() => { app.quit(); setTimeout(() => app.exit(0), 15000); }, 100); }
    return { ...me, yielding: true };
  }
  app.whenReady().then(() => {
    showWindow();
    const files = videoArgs(Array.isArray(msg.argv) ? msg.argv : []); if (files.length) openFiles(files);
  });
  return me;
}
const instanceGate = instance.acquire(hello, onHello);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = require('../server');
const vlcLib = require('../lib/vlc');
// Settings → Other devices → "Keep serving when nobody is signed in to Windows" (admins, this PC only; server.js checks both)
const serverModeLib = require('./servermode');
const taskCmd = { exe: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, appPath: app.getAppPath(), packaged: app.isPackaged }; // portable: the .exe itself, not its temp copy
// Always on is set up and not stopped from another device (the last known answer, kept in window.json)
const alwaysOn = () => !!loadState().serverMode && !loadState().serverModePaused;
if (!SERVER_ONLY && server.setServerModeHook) server.setServerModeHook(serverModeLib.createServerMode({
  ...taskCmd, dataDir: process.env.VB_DATA,
  remember: on => { saveState({ serverMode: !!on }); if (tray) { trayMenu(); trayTip(); } }, remembered: () => loadState().serverMode,
  paused: () => !!loadState().serverModePaused, setPaused: v => saveState({ serverModePaused: !!v }),
}));
// The background copy: admins on any device see that it runs (Settings → Other devices) and can stop it. Stopping
// it there is the off switch while nobody can reach the PC: it quits, and the task's next starts quit at once,
// until Always on is ticked again in the app on this PC (no Windows prompt needed then), or unticked to remove it.
if (SERVER_ONLY && server.setServerModeHook) server.setServerModeHook({
  background: true,
  status: async () => ({ available: true, background: true, on: true, since: startedAt }),
  stop: async () => { saveState({ serverModePaused: true }); console.log('[server-only] stopped by an admin'); setTimeout(() => { quitting = true; app.quit(); setTimeout(() => app.exit(0), 15000); }, 500); return { ok: true, on: false, background: true }; },
});
let startedAt = null, sessionEnding = false;
const VIDEO_EXT = /\.(mp4|m4v|webm|mkv|mov|ogv|avi|wmv|flv|mpg|mpeg|ts|3gp)$/i;
const PREFERRED_PORT = 47821; // fixed when possible so window settings (sort, view, blur) persist between launches
let win, mini, tray, origin, rendererReady = false, quitting = false;
const pendingOpen = [];

// ---------- window state ----------
const stateFile = () => path.join(process.env.VB_DATA, 'window.json');
function loadState() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; } }
function saveState(patch) { try { fs.writeFileSync(stateFile(), JSON.stringify({ ...loadState(), ...patch })); } catch {} }
function onScreen(b) { // ignore saved positions on monitors that are no longer connected
  if (!b || b.x == null) return true;
  return screen.getAllDisplays().some(d => b.x < d.workArea.x + d.workArea.width - 50 && b.x + (b.width || 100) > d.workArea.x + 50 && b.y >= d.workArea.y - 20 && b.y < d.workArea.y + d.workArea.height - 50);
}
// AudioVideoTracks: lets the built-in player switch between a file's audio tracks (watching.js → ⚙ → Sound)
const secureWeb = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, enableBlinkFeatures: 'AudioVideoTracks' };
const fromApp = e => e.senderFrame && e.senderFrame.url.startsWith(origin);

function lockDown(w) {
  // Stay on the local app; anything else opens in the user's normal browser.
  w.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) { e.preventDefault(); openExternal(url); } });
  w.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
}
function openExternal(url) { if (/^https?:\/\//.test(url)) shell.openExternal(url); }

// ---------- main window ----------
async function createWindow() {
  const port = await server.start(PREFERRED_PORT, '127.0.0.1', true);
  origin = `http://127.0.0.1:${port}`;
  const st = loadState();
  let b = st.main && onScreen(st.main) ? st.main : { width: 1280, height: 820 };
  // tests only (tools/test-display.js): open on the monitor the Claude app is on, never on the main monitor
  const at = /^(-?\d+),(-?\d+)$/.exec(process.env.SVV_TEST_WINDOW_AT || '');
  if (at) {
    const wa = screen.getDisplayNearestPoint(screen.screenToDipPoint({ x: +at[1], y: +at[2] })).workArea;
    const width = Math.min(1280, wa.width - 40), height = Math.min(820, wa.height - 40);
    b = { width, height, x: Math.round(wa.x + (wa.width - width) / 2), y: Math.round(wa.y + (wa.height - height) / 2) };
  }
  win = new BrowserWindow({
    ...b, minWidth: 480, minHeight: 360, show: false,
    title: 'Smile Media Streamer', backgroundColor: '#0f1115',
    icon: path.join(__dirname, 'icon.png'), autoHideMenuBar: true,
    webPreferences: secureWeb,
  });
  Menu.setApplicationMenu(null);
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', e => {
    saveState({ main: { ...win.getNormalBounds(), maximized: win.isMaximized() } });
    if (mini && !mini.isDestroyed()) mini.close();
    if (!quitting && keepInTray()) { e.preventDefault(); hideToTray(); }
  });
  win.on('session-end', () => { quitting = true; sessionEnding = true; }); // Windows is signing out or shutting down: really close
  win.webContents.on('did-start-loading', () => { rendererReady = false; closeVlc(); });
  for (const ev of ['move', 'resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore']) win.on(ev, placeVlcHost);
  lockDown(win);
  // Ctrl+R / F5 reload, F11 fullscreen, Ctrl+Shift+I devtools (no menu bar, so wire them up)
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
    else if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    else if (input.control && input.shift && input.key.toLowerCase() === 'i') { win.webContents.toggleDevTools(); e.preventDefault(); }
  });
  setThumbar(null);
  win.loadURL(origin);
}

// ---------- notification-area (tray) icon ----------
// Closing the window keeps the app (and so the library server for phones and other PCs) running in the
// tray, unless "Keep running in the tray" is switched off in the tray menu. Quit from the tray menu.
const keepInTray = () => loadState().tray !== false;
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
}
function hideToTray() {
  command('pause'); // don't keep playing sound with no window
  closeVlc();
  win.hide();
  if (!loadState().trayNoticeShown && tray) {
    saveState({ trayNoticeShown: true });
    tray.displayBalloon({ iconType: 'info', title: 'Smile Media Streamer is still running',
      content: 'It keeps your library available to your other devices. Right-click this icon to open it again or quit.' });
  }
}
function quitApp() { quitting = true; app.quit(); }
// Always on, "Quit completely": quit without the background copy taking over, and keep the task's starts (sign-out,
// restart) from serving until the app is opened again on this PC (which clears serverModeHeld). Always on stays set up.
function quitCompletely() { saveState({ serverModeHeld: true }); quitApp(); }
function trayMenu() {
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Smile Media Streamer', click: showWindow },
    { type: 'separator' },
    { label: 'Keep running in the tray when closed', type: 'checkbox', checked: keepInTray(),
      click: item => { saveState({ tray: item.checked }); trayMenu(); } },
    { type: 'separator' },
    { label: alwaysOn() ? 'Quit (keeps serving in the background: Always on)' : 'Quit Smile Media Streamer', click: quitApp },
    ...(alwaysOn() ? [{ label: 'Quit completely (no background serving until you open the app again)', click: quitCompletely }] : []),
  ]));
}
const trayTip = () => tray?.setToolTip(alwaysOn() ? 'Smile Media Streamer (Always on: keeps serving in the background after you quit)' : 'Smile Media Streamer');
function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 32, height: 32, quality: 'best' });
  tray = new Tray(img);
  trayTip();
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  tray.on('balloon-click', showWindow);
  trayMenu();
}

// ---------- "Open with Smile Media Streamer" (file associations / drag onto the .exe) ----------
function videoArgs(argv) {
  return fullArgs(argv.filter(a => typeof a === 'string' && !a.startsWith('-') && VIDEO_EXT.test(a))).filter(a => fs.existsSync(a));
}
async function openFiles(files) {
  for (const f of files.slice(0, 1)) { // play the first file; the rest are ignored
    try { pendingOpen.push(await server.registerExternal(f)); } catch (e) { dialog.showErrorBox('Cannot open file', `${f}\n\n${e.message}`); }
  }
  flushOpen();
}
function flushOpen() {
  if (!rendererReady || !win || !pendingOpen.length) return;
  win.webContents.send('open-video', pendingOpen.splice(0).pop());
  showWindow();
}
ipcMain.on('renderer-ready', e => { if (e.sender === win?.webContents) { rendererReady = true; flushOpen(); } });

// ---------- taskbar: thumbnail buttons + progress bar ----------
// Icons are drawn here as raw pixels (white glyphs), so no image files are needed.
function glyph(kind) {
  const S = 32, buf = Buffer.alloc(S * S * 4);
  const tri = (x, y, ax, ay, bx, by, cx, cy) => {
    const d = (x1, y1, x2, y2, x3, y3) => (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3);
    const d1 = d(x, y, ax, ay, bx, by), d2 = d(x, y, bx, by, cx, cy), d3 = d(x, y, cx, cy, ax, ay);
    return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
  };
  const rect = (x, y, x0, y0, x1, y1) => x >= x0 && x < x1 && y >= y0 && y < y1;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    let a = 0;
    for (let sy = 0.25; sy < 1; sy += 0.5) for (let sx = 0.25; sx < 1; sx += 0.5) {
      const X = x + sx, Y = y + sy; let on = false;
      if (kind === 'play') on = tri(X, Y, 9, 6, 9, 26, 26, 16);
      if (kind === 'pause') on = rect(X, Y, 8, 6, 14, 26) || rect(X, Y, 18, 6, 24, 26);
      if (kind === 'prev') on = rect(X, Y, 6, 7, 10, 25) || tri(X, Y, 26, 7, 26, 25, 10, 16);
      if (kind === 'next') on = rect(X, Y, 22, 7, 26, 25) || tri(X, Y, 6, 7, 6, 25, 22, 16);
      if (on) a += 0.25;
    }
    const i = (y * S + x) * 4; buf[i] = buf[i + 1] = buf[i + 2] = 255; buf[i + 3] = Math.round(a * 255);
  }
  return nativeImage.createFromBitmap(buf, { width: S, height: S, scaleFactor: 2 });
}
const icons = {};
const icon = k => icons[k] ||= glyph(k);
const command = cmd => win?.webContents.send('media-command', cmd);
function setThumbar(s) {
  if (!win || process.platform !== 'win32') return;
  if (!s || s.state === 'closed') { win.setThumbarButtons([]); return; }
  win.setThumbarButtons([
    { tooltip: 'Previous', icon: icon('prev'), click: () => command('prev'), flags: s.hasPrev ? [] : ['disabled'] },
    { tooltip: s.state === 'playing' ? 'Pause' : 'Play', icon: icon(s.state === 'playing' ? 'pause' : 'play'), click: () => command('toggle') },
    { tooltip: 'Next', icon: icon('next'), click: () => command('next'), flags: s.hasNext ? [] : ['disabled'] },
  ]);
}
let lastThumbarKey = '';
ipcMain.on('player-state', (e, s) => {
  if (e.sender !== win?.webContents || !s || typeof s !== 'object') return;
  const key = `${s.state}|${s.hasPrev}|${s.hasNext}`;
  if (key !== lastThumbarKey) { lastThumbarKey = key; setThumbar(s); }
  if (s.state === 'closed') { win.setProgressBar(-1); win.setTitle('Smile Media Streamer'); return; }
  const p = Number(s.progress);
  win.setProgressBar(isFinite(p) ? Math.max(0, Math.min(1, p)) : -1, { mode: s.state === 'playing' ? 'normal' : 'paused' });
  if (typeof s.title === 'string') win.setTitle(`${s.title.slice(0, 120)} — Smile Media Streamer`);
});

// ---------- mini player: small always-on-top window ----------
ipcMain.handle('mini-open', async (e, data) => {
  if (!fromApp(e) || !data || !Array.isArray(data.items) || !data.items.length) return false;
  if (mini && !mini.isDestroyed()) mini.destroy();
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  const st = loadState().mini;
  const b = st && onScreen(st) ? st : { width: 480, height: 270, x: wa.x + wa.width - 500, y: wa.y + wa.height - 290 };
  mini = new BrowserWindow({
    ...b, minWidth: 240, minHeight: 135, frame: false, alwaysOnTop: true, show: false,
    title: 'Smile Media Streamer — mini player', backgroundColor: '#000', icon: path.join(__dirname, 'icon.png'),
    webPreferences: secureWeb,
  });
  mini.setAlwaysOnTop(true, 'floating');
  mini.setAspectRatio(16 / 9);
  lockDown(mini);
  mini.on('close', () => saveState({ mini: mini.getBounds() }));
  mini.on('closed', () => { mini = null; });
  mini.webContents.once('did-finish-load', () => { mini.webContents.send('mini-init', data); mini.show(); });
  mini.loadURL(origin + '/mini.html');
  return true;
});
ipcMain.on('mini-expand', (e, data) => {
  if (e.sender !== mini?.webContents) return;
  win.webContents.send('mini-expand', data);
  showWindow();
  mini.close();
});
ipcMain.on('mini-close', e => { if (e.sender === mini?.webContents) mini.close(); });
ipcMain.on('mini-shut', e => { if (e.sender === win?.webContents && mini && !mini.isDestroyed()) mini.close(); });

// ---------- VLC inside the window ----------
// VLC draws into a frameless child window (--drawable-hwnd) that sits exactly over the page's #vlcHost box.
// The page reports that box; we keep the child window on it when the main window moves or resizes.
let vlcHost = null, vlcPlayer = null, vlcRect = null, vlcSeq = 0;
function ensureVlcHost() {
  if (vlcHost && !vlcHost.isDestroyed()) return vlcHost;
  vlcHost = new BrowserWindow({
    parent: win, show: false, frame: false, focusable: false, skipTaskbar: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, hasShadow: false, backgroundColor: '#000000',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  vlcHost.loadURL('data:text/html,<body style="margin:0;background:#000"></body>');
  vlcHost.setIgnoreMouseEvents(true); // clicks fall through to the page below (click = pause, double-click = fullscreen)
  vlcHost.on('closed', () => { vlcHost = null; });
  return vlcHost;
}
function hwndOf(w) {
  const buf = w.getNativeWindowHandle();
  return buf.length >= 8 ? buf.readBigUInt64LE(0).toString() : String(buf.readUInt32LE(0));
}
function placeVlcHost() {
  if (!vlcHost || vlcHost.isDestroyed() || !win) return;
  if (!vlcRect || !vlcPlayer || win.isMinimized()) { vlcHost.hide(); return; }
  const cb = win.getContentBounds(), z = win.webContents.getZoomFactor();
  vlcHost.setBounds({
    x: Math.round(cb.x + vlcRect.x * z), y: Math.round(cb.y + vlcRect.y * z),
    width: Math.max(1, Math.round(vlcRect.width * z)), height: Math.max(1, Math.round(vlcRect.height * z)),
  });
  if (!vlcHost.isVisible()) vlcHost.showInactive();
}
function closeVlc() {
  vlcSeq++;
  if (vlcPlayer) { vlcPlayer.kill(); vlcPlayer = null; }
  if (vlcHost && !vlcHost.isDestroyed()) vlcHost.hide();
}
const VLC_COMMANDS = new Set(['pl_pause', 'pl_forcepause', 'pl_forceresume', 'seek', 'volume', 'audio_track', 'subtitle_track', 'rate', 'subdelay', 'aspectratio']);
const VLC_ASPECTS = new Set(['', '16:9', '4:3', '16:10', '1.85:1', '2.35:1', '2.39:1']); // aspectratio takes one of these (not a number)
ipcMain.handle('vlc-open', async (e, opts) => {
  if (!fromApp(e) || !opts || typeof opts.id !== 'string') return { error: 'Bad request' };
  const file = server.videoPath(opts.id), exe = server.getVlc();
  if (!file) return { error: 'Video not found' };
  if (!exe) return { error: 'VLC is not installed' };
  closeVlc();
  const seq = vlcSeq, host = ensureVlcHost();
  try {
    const start = Math.max(0, Number(opts.start) || 0), volume = Math.max(0, Math.min(1, Number(opts.volume ?? 1)));
    const p = await vlcLib.player(exe.path, { hwnd: hwndOf(host), file, start, volume, night: !!opts.night });
    if (seq !== vlcSeq) { p.kill(); return { error: 'Cancelled' }; }
    vlcPlayer = p;
    p.proc.on('exit', () => { if (vlcPlayer === p) { vlcPlayer = null; placeVlcHost(); win?.webContents.send('vlc-exit'); } });
    placeVlcHost();
    return { ok: true };
  } catch (err) {
    return { error: err.message };
  }
});
ipcMain.handle('vlc-cmd', async (e, command, val) => {
  if (!fromApp(e) || !vlcPlayer || !VLC_COMMANDS.has(command)) return null;
  if (command === 'aspectratio') {
    if (!VLC_ASPECTS.has(String(val ?? ''))) return null;
    try { return await vlcPlayer.command(command, String(val ?? '')); } catch { return null; }
  }
  const v = val == null ? null : Number(val);
  if (val != null && !isFinite(v)) return null;
  try { return await vlcPlayer.command(command, v); } catch { return null; }
});
ipcMain.handle('vlc-status', async e => {
  if (!fromApp(e) || !vlcPlayer) return null;
  try { return await vlcPlayer.status(); } catch { return null; }
});
ipcMain.on('vlc-bounds', (e, r) => {
  if (!fromApp(e)) return;
  vlcRect = r && [r.x, r.y, r.width, r.height].every(n => typeof n === 'number' && isFinite(n)) ? r : null;
  placeVlcHost();
});
ipcMain.on('vlc-close', e => { if (fromApp(e)) closeVlc(); });

// ---------- other native helpers ----------
ipcMain.handle('pick-folder', async e => {
  if (!fromApp(e)) return null;
  const r = await dialog.showOpenDialog(win, { title: 'Add a video folder', properties: ['openDirectory', 'multiSelections'] });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('pick-file', async (e, kind) => {
  if (!fromApp(e)) return null;
  const tool = kind === 'ffmpeg' || kind === 'vlc', importing = kind === 'import'; // import: several videos for lib/importer.js
  const books = importing ? ['pdf', 'epub', 'cbz', 'cbr', 'cb7', 'cbt', 'fb2', 'mobi', 'azw', 'azw3', 'djvu'] : []; // lib/import-books.js
  const filters = tool ? [{ name: kind, extensions: ['exe'] }] : [{ name: importing ? 'Videos and books' : 'Videos', extensions: [...VIDEO_EXT.source.match(/\(([^)]+)\)/)[1].split('|'), ...books] }];
  const r = await dialog.showOpenDialog(win, { title: tool ? `Locate ${kind}.exe` : importing ? 'Import videos' : 'Open a video', properties: importing ? ['openFile', 'multiSelections'] : ['openFile'], filters });
  if (r.canceled || !r.filePaths[0]) return importing ? [] : null;
  if (tool) return r.filePaths[0];
  if (importing) return r.filePaths;
  openFiles(r.filePaths);
  return true;
});
ipcMain.handle('show-in-folder', (e, filePath) => {
  if (!fromApp(e) || typeof filePath !== 'string' || !fs.existsSync(filePath)) return false;
  shell.showItemInFolder(path.resolve(filePath)); // reveals only; never opens or runs the file
  return true;
});

// ---------- updates: install a newer version from the update source (Settings → Updates) ----------
// The installed app runs the new setup.exe and quits; the portable app saves the new .exe next to the current one.
ipcMain.handle('install-update', async (e, info) => {
  if (!fromApp(e)) return { message: 'Invalid update.' };
  // Only what the update source offers right now, never an address or path the page passes in.
  try { info = await server.checkUpdate(); } catch (err) { return { message: err.message }; }
  if (!info.newer) return { message: 'No newer version is available.' };
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  const src = portableDir ? (info.portable || null) : (info.setup || null);
  if (!src || typeof src !== 'string' || !/\.exe$/i.test(src)) return { message: portableDir ? 'The update source has no portable version.' : 'The update source has no installer.' };
  const name = path.basename(src.split('?')[0]);
  // the downloaded installer waits in the data folder, not in %TEMP%, so nothing lands outside the app's folder
  const updDir = path.join(process.env.VB_DATA, 'updates');
  if (!portableDir) fs.mkdirSync(updDir, { recursive: true });
  const dest = portableDir ? path.join(portableDir, name) : path.join(updDir, name);
  if (/^https?:\/\//i.test(src)) {
    const r = await fetch(src);
    if (!r.ok) return { message: `Download failed (${r.status}).` };
    fs.writeFileSync(dest + '.part', Buffer.from(await r.arrayBuffer()));
    fs.renameSync(dest + '.part', dest);
  } else {
    if (!fs.existsSync(src)) return { message: `Not found: ${src}` };
    if (path.resolve(src) !== path.resolve(dest)) fs.copyFileSync(src, dest);
  }
  if (portableDir) { shell.showItemInFolder(dest); return { message: `The new version was saved next to this one:\n${dest}\n\nClose this app and start the new file. Your data folder is shared.` }; }
  const err = await shell.openPath(dest); // starts the installer
  if (err) return { message: `Could not start the installer: ${err}` };
  updating = true; // the installer replaces the app's files: no background copy now (the task's next trigger starts the new one)
  setTimeout(quitApp, 500);
  return { message: '' };
});

app.on('second-instance', (e, argv, workingDirectory) => {
  if (SERVER_ONLY) return;
  showWindow(); // starting the app again while it's in the tray brings the window back
  const files = videoArgs(fullArgs(argv.slice(1), workingDirectory || startDir)); if (files.length) openFiles(files);
});
app.whenReady().then(async () => {
  let gate = await instanceGate;
  if (!gate.first && SERVER_ONLY) {
    if (gate.other?.serverOnly) { quitting = true; app.quit(); return; } // a server-only copy already runs
    // the desktop app runs: wait until it has closed (e.g. its user signs out), then serve
    console.log('[server-only] the desktop app is running: waiting for it to close');
    // every 2 s for the first minute (the desktop app may be quitting and have started this copy), then every 30 s
    for (let i = 0; !gate.first; i++) { await sleep(i < 30 ? 2000 : 30000); gate = await instance.acquire({ ...hello, probe: true }, onHello); if (!gate.first && gate.other?.serverOnly) { quitting = true; app.quit(); return; } }
  }
  if (!gate.first && gate.other?.serverOnly) {
    // the always-on server copy runs: it saves and steps aside; take over once it has gone (a few seconds)
    for (let i = 0; i < 60 && !gate.first; i++) { await sleep(500); gate = await instance.acquire(hello, onHello); }
  }
  if (SERVER_ONLY) { // no window, no tray: serve, and quit cleanly when asked to hand over
    if (loadState().serverModePaused) { console.log('[server-only] stopped from another device: not serving'); quitting = true; app.quit(); return; }
    if (loadState().serverModeHeld) { console.log('[server-only] the app was quit completely: not serving until it is opened again'); quitting = true; app.quit(); return; }
    startedAt = Date.now();
    const port = await server.start(+process.env.PORT || PREFERRED_PORT, '127.0.0.1', true);
    console.log(`[server-only] serving on port ${port}`);
    return;
  }
  if (!gate.first) {
    // Another copy is already running: it has been brought to the front (and given any file to play). Stop here.
    const o = gate.other || {};
    if (o.exe && path.resolve(o.exe).toLowerCase() !== path.resolve(process.execPath).toLowerCase()) {
      dialog.showMessageBoxSync({ type: 'error', title: 'Smile Media Streamer', buttons: ['OK'],
        message: 'Multiple instances of Smile Media Streamer cannot be run simultaneously.' });
    }
    quitting = true; app.quit(); return;
  }
  if (loadState().serverModeHeld) saveState({ serverModeHeld: false }); // opened again after "Quit completely": Always on serves again after this
  await createWindow();
  createTray();
  // Windows locked: sign out users who asked for that (Settings → Your account)
  powerMonitor.on('lock-screen', () => {
    server.lockAllSessions();
    win?.webContents.send('system-lock');
  });
  const files = videoArgs(process.argv.slice(app.isPackaged ? 1 : 2));
  if (files.length) openFiles(files);
}).catch(err => {
  dialog.showErrorBox('Smile Media Streamer could not start', String(err && err.stack || err));
  app.quit();
});
app.on('before-quit', () => {
  // Always on: quitting the desktop app while someone stays signed in hands over to the background copy at once
  // (it waits for this copy to go). Windows signing out or shutting down needs nothing: the task's own triggers do it.
  if (!SERVER_ONLY && origin && !quitting2 && !sessionEnding && !updating && alwaysOn() && !loadState().serverModeHeld) { // origin: this copy served (not one that found another copy running)
    quitting2 = true;
    serverModeLib.startNow(taskCmd).then(ok => console.log(ok ? '[always on] the background copy takes over' : '[always on] Windows didn’t start the background copy; the next sign-out or restart will'));
    try { const { Notification } = require('electron'); if (Notification.isSupported()) new Notification({ title: 'Still serving in the background (Always on)', body: 'Your other devices can keep watching. To quit without this, use Quit completely in the tray menu; turn it off in Settings → Other devices.', silent: true }).show(); } catch {}
  }
  quitting = true; closeVlc(); server.flush();
});
let quitting2 = false, updating = false;
if (process.env.SVV_TEST_QUIT_AFTER && !SERVER_ONLY) app.whenReady().then(() => setTimeout(process.env.SVV_TEST_QUIT_COMPLETELY ? quitCompletely : quitApp, +process.env.SVV_TEST_QUIT_AFTER)); // tools/test-server-mode.js only
app.on('window-all-closed', () => app.quit());
