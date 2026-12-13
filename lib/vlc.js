'use strict';
// Optional VLC support (VLC 3.x). Two uses:
//  1. transcode(): VLC converts a file the browser can't play and streams it to the built-in player.
//  2. player():    VLC plays a file itself, drawn inside a window the desktop app gives it (--drawable-hwnd).
// Both are controlled through VLC's own web remote, bound to 127.0.0.1 with a random password per run.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');

function candidates(configured) {
  const list = [];
  if (configured) list.push(configured);
  if (process.env.VLC_PATH) list.push(process.env.VLC_PATH);
  if (process.platform === 'win32') {
    for (const key of ['HKLM\\SOFTWARE\\VideoLAN\\VLC', 'HKLM\\SOFTWARE\\WOW6432Node\\VideoLAN\\VLC']) {
      try {
        const r = spawnSync('reg', ['query', key, '/v', 'InstallDir'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        const m = /InstallDir\s+REG_SZ\s+(.+)/.exec(r.stdout || '');
        if (m) list.push(path.join(m[1].trim(), 'vlc.exe'));
      } catch {}
    }
    const env = process.env;
    list.push(path.join(env.ProgramFiles || 'C:\\Program Files', 'VideoLAN', 'VLC', 'vlc.exe'));
    if (env['ProgramFiles(x86)']) list.push(path.join(env['ProgramFiles(x86)'], 'VideoLAN', 'VLC', 'vlc.exe'));
  } else list.push('/usr/bin/vlc', '/Applications/VLC.app/Contents/MacOS/VLC');
  return list;
}
function version(exe) {
  if (process.platform !== 'win32') return 'unknown';
  try { // the file's version resource; avoids starting VLC just to ask
    const r = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    return (r.stdout || '').trim().replace(/,/g, '.') || 'unknown';
  } catch { return 'unknown'; }
}
function detect(configured) {
  for (const c of candidates(configured)) {
    try { if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return { path: c, version: version(c) }; } catch {}
  }
  return null;
}

// n distinct free ports (all held open together, so the OS can't hand out the same one twice)
async function freePorts(n) {
  const servers = await Promise.all(Array.from({ length: n }, () => new Promise((resolve, reject) => {
    const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve(s));
  })));
  const ports = servers.map(s => s.address().port);
  await Promise.all(servers.map(s => new Promise(r => s.close(r))));
  return ports;
}

// Options shared by every VLC we start: no GUI, never hand off to an already-open VLC, web remote on localhost only.
async function baseArgs(ctlPort) {
  const ctl = { port: ctlPort, password: crypto.randomBytes(12).toString('hex') };
  const args = ['--intf', 'dummy', '--dummy-quiet', '--no-one-instance', '--no-playlist-enqueue',
    '--extraintf', 'http', '--http-host', '127.0.0.1', '--http-port', String(ctl.port), '--http-password', ctl.password,
    '--no-random', '--no-loop', '--no-repeat', '--no-qt-privacy-ask', '--no-metadata-network-access'];
  return { ctl, args };
}

// Talk to VLC's web remote. cmd is e.g. 'pl_pause', 'seek' (val in seconds), 'volume' (0–512).
function request(ctl, params = {}) {
  const q = new URLSearchParams(params).toString();
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port: ctl.port, path: '/requests/status.json' + (q ? '?' + q : ''),
      headers: { Authorization: 'Basic ' + Buffer.from(':' + ctl.password).toString('base64') }, timeout: 3000,
    }, res => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('Bad reply from VLC')); } });
    });
    req.on('timeout', () => req.destroy(new Error('VLC did not answer')));
    req.on('error', reject);
  });
}
// Simplified status for the app: times in seconds, volume 0–1, plus the audio/subtitle tracks.
function summarize(s) {
  const tracks = { audio: [], subtitle: [] };
  for (const [name, info] of Object.entries(s.information?.category || {})) {
    const m = /^Stream (\d+)$/.exec(name); if (!m || !info) continue;
    const kind = info.Type === 'Audio' ? 'audio' : info.Type === 'Subtitle' ? 'subtitle' : null;
    if (!kind) continue;
    const label = [info.Language, info.Description, info.Codec && info.Codec.replace(/\s*\(.*$/, '')].filter(Boolean).join(' · ') || `Track ${+m[1] + 1}`;
    tracks[kind].push({ id: +m[1], label });
  }
  for (const k of ['audio', 'subtitle']) tracks[k].sort((a, b) => a.id - b.id);
  return {
    state: s.state, time: +s.time || 0, length: +s.length || 0, position: +s.position || 0,
    volume: (+s.volume || 0) / 256, rate: +s.rate || 1, fullscreen: !!s.fullscreen,
    audioTrack: s.currentAudioTrack ?? null, subtitleTrack: s.currentSubtitleTrack ?? null, tracks,
  };
}
async function waitForRemote(ctl, proc, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (proc.exitCode != null) throw new Error('VLC exited during startup');
    try { return await request(ctl); } catch { await new Promise(r => setTimeout(r, 150)); }
  }
  throw new Error('VLC did not start in time');
}
function kill(proc) { if (proc && proc.exitCode == null) try { proc.kill(); } catch {} }

// ---- 1. Transcode to a stream the browser can play ----
// mode 'audio': keep the video as-is, convert the sound (fixes AC3/DTS/etc. in MKV/MP4).
// mode 'full':  convert both (AVI/WMV/FLV, old codecs).
const AUDIO = 'acodec=vorb,ab=192,channels=2,samplerate=48000';
const PROFILES = {
  audio: { chain: `#transcode{${AUDIO}}`, mux: 'mkv', type: 'video/x-matroska' },
  full: { chain: `#transcode{vcodec=VP80,vb=4000,venc=vpx{quality-mode=1},maxheight=1080,${AUDIO}}`, mux: 'webm', type: 'video/webm' },
};
async function transcode(exe, file, { start = 0, mode = 'full' } = {}) {
  const [ctlPort, port] = await freePorts(2);
  const { ctl, args } = await baseArgs(ctlPort);
  const prof = PROFILES[mode] || PROFILES.full;
  const sout = `${prof.chain}:std{access=http,mux=${prof.mux},dst=127.0.0.1:${port}/stream}`;
  args.push('--sout-mux-caching=1500', '--no-sout-all', '--sout-keep', '--play-and-exit', '--no-sout-spu');
  // VLC's own ASF reader leaves a gap in the timestamps after a jump (no sound in browsers); ffmpeg's doesn't
  if (/\.(wmv|asf)$/i.test(file)) args.push('--demux=avformat,any');
  if (start > 0) args.push('--start-time=' + start.toFixed(2));
  args.push('--sout=' + sout, path.resolve(file)); // VLC can't open C:/forward/slash paths
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  proc.on('error', () => {});
  const job = { proc, ctl, type: prof.type, url: `http://127.0.0.1:${port}/stream`, kill: () => kill(proc) };
  try { job.status = summarize(await waitForRemote(ctl, proc)); } catch (e) { job.kill(); throw e; }
  return job;
}
// Connect to VLC's HTTP output (it opens a moment after the remote does). Resolves with the response stream.
function openStream(job, ms = 15000) {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (job.proc.exitCode != null) return reject(new Error('VLC stopped before streaming'));
      http.get(job.url, res => resolve(res)).on('error', () => Date.now() < end ? setTimeout(attempt, 150) : reject(new Error('VLC stream did not open')));
    };
    attempt();
  });
}

// ---- 2. Play inside a native window (desktop app only) ----
async function player(exe, { hwnd, file, start = 0, title, volume = 1, night = false }) {
  const { ctl, args } = await baseArgs((await freePorts(1))[0]);
  args.push('--drawable-hwnd=' + hwnd, '--no-video-deco', '--no-video-title-show', '--no-osd',
    '--no-mouse-events', '--no-keyboard-events', '--no-embedded-video', '--play-and-pause', '--no-snapshot-preview',
    '--volume-step=12.8', '--gain=1');
  // Night mode: VLC's dynamic range compressor (quiet dialogue up, explosions down)
  if (night) args.push('--audio-filter=compressor', '--compressor-rms-peak=0.2', '--compressor-attack=25', '--compressor-release=100',
    '--compressor-threshold=-20', '--compressor-ratio=8', '--compressor-knee=4', '--compressor-makeup-gain=12');
  if (start > 0) args.push('--start-time=' + start.toFixed(2));
  if (title) args.push('--meta-title=' + title);
  args.push(path.resolve(file));
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  proc.on('error', () => {});
  await waitForRemote(ctl, proc);
  const p = {
    proc, ctl,
    status: async () => summarize(await request(ctl)),
    command: (command, val) => request(ctl, val == null ? { command } : { command, val: String(val) }).then(summarize),
    kill: () => kill(proc),
  };
  if (volume !== 1) await p.command('volume', Math.round(volume * 256)).catch(() => {});
  return p;
}

module.exports = { detect, transcode, openStream, player, request, summarize };
