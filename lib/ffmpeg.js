'use strict';
// Optional ffmpeg support: converting unplayable videos to MP4 and grabbing thumbnails.
// Nothing here runs unless ffmpeg is installed (e.g. `winget install ffmpeg`) or FFMPEG_PATH is set.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function candidates(configured) {
  const list = [];
  if (configured) list.push(configured);
  if (process.env.FFMPEG_PATH) list.push(process.env.FFMPEG_PATH);
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) list.push(...r.stdout.split(/\r?\n/).filter(Boolean));
  } catch {}
  const env = process.env;
  if (process.platform === 'win32') {
    // PATH as currently saved in Windows (a running app keeps the PATH it started with,
    // so a fresh `winget install ffmpeg` would otherwise go unnoticed until restart)
    for (const hive of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
      try {
        const r = spawnSync('reg', ['query', hive, '/v', 'Path'], { encoding: 'utf8', windowsHide: true });
        const m = /Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i.exec(r.stdout || '');
        if (m) for (const dir of m[1].split(';')) {
          const d = dir.trim().replace(/%([^%]+)%/g, (_, k) => env[k] || '');
          if (d) list.push(path.join(d, 'ffmpeg.exe'));
        }
      } catch {}
    }
    // winget user installs: %LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg_*\ffmpeg-*\bin\ffmpeg.exe
    const pkgs = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const p of fs.readdirSync(pkgs).filter(n => /ffmpeg/i.test(n))) {
        for (const sub of fs.readdirSync(path.join(pkgs, p))) list.push(path.join(pkgs, p, sub, 'bin', 'ffmpeg.exe'));
      }
    } catch {}
  }
  if (process.platform === 'win32') list.push(
    path.join(env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    path.join(env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    path.join(env.USERPROFILE || '', 'scoop', 'shims', 'ffmpeg.exe'),
    'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe',
  );
  return list;
}
function detect(configured) {
  for (const c of candidates(configured)) {
    try {
      if (!fs.existsSync(c)) continue;
      const r = spawnSync(c, ['-hide_banner', '-version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      if (r.status === 0) return { path: c, version: (r.stdout.match(/ffmpeg version (\S+)/) || [])[1] || 'unknown' };
    } catch {}
  }
  return null;
}

const toSec = t => { const m = /(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(t); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null; };

// ---- H.264 encoders: the graphics card's when it has one (much faster), else the CPU's (libx264) ----
// Each GPU encoder is tried once on a tiny test clip, because ffmpeg lists e.g. h264_nvenc even on PCs without an
// NVIDIA card. The first that works is used; one that fails on a real file is dropped and the job redone on the CPU.
const GPU_ENCODERS = [
  { id: 'h264_nvenc', name: 'NVIDIA NVENC', pix: 'yuv420p', q: crf => ['-preset', 'p4', '-rc', 'vbr', '-cq', String(crf + 3), '-b:v', '0'] },
  { id: 'h264_qsv', name: 'Intel Quick Sync', pix: 'nv12', q: crf => ['-preset', 'veryfast', '-global_quality', String(crf + 3)] },
  { id: 'h264_amf', name: 'AMD AMF', pix: 'nv12', q: crf => ['-quality', 'speed', '-rc', 'cqp', '-qp_i', String(crf + 2), '-qp_p', String(crf + 4)] },
];
const CPU = { id: 'libx264', name: 'CPU (x264)', pix: 'yuv420p', q: crf => ['-preset', 'veryfast', '-crf', String(crf)] };
const encoderCache = new Map(); // ffmpeg path -> Promise<encoder>
const lastEncoder = new Map();  // ffmpeg path -> encoder, once known (for the Settings screen)
const broken = new Set();       // GPU encoders that failed 3 real files in a row this session (then the CPU is used)
const failures = new Map();

function testEncoder(ffmpeg, enc) {
  return new Promise(resolve => {
    const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=0.4', '-frames:v', '8',
      '-c:v', enc.id, '-pix_fmt', enc.pix, '-f', 'null', '-'], { windowsHide: true });
    const timer = setTimeout(() => p.kill(), 15000);
    p.on('close', code => { clearTimeout(timer); resolve(code === 0); });
    p.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}
/** The fastest working H.264 encoder for this ffmpeg (detected once, then cached). refresh tests again. */
function encoder(ffmpeg, refresh) {
  if (refresh) { encoderCache.delete(ffmpeg); lastEncoder.delete(ffmpeg); broken.clear(); failures.clear(); }
  if (!encoderCache.has(ffmpeg)) encoderCache.set(ffmpeg, (async () => {
    for (const enc of GPU_ENCODERS) {
      if (await testEncoder(ffmpeg, enc)) { console.log(`[ffmpeg] using ${enc.name} (${enc.id}) for conversions`); return enc; }
    }
    return CPU;
  })());
  return encoderCache.get(ffmpeg).then(enc => { const use = broken.has(enc.id) ? CPU : enc; lastEncoder.set(ffmpeg, use); return use; });
}
/** The encoder in use, for Settings → Tools: { id, name, gpu }, or null while it's still being detected. */
function encoderInfo(ffmpeg) {
  encoder(ffmpeg).catch(() => {});
  const enc = lastEncoder.get(ffmpeg);
  return enc ? { id: enc.id, name: enc.name, gpu: enc !== CPU } : null;
}

// Transcode to a widely playable MP4 (H.264 + AAC). onProgress(0..1). Returns { promise, cancel }.
// preset 'phone': max 720p and a lower bitrate, for offline copies on phones/USB sticks.
// Uses the graphics card when it can (see encoder()); if that fails, the same job is redone on the CPU.
function convert(ffmpeg, input, output, onProgress, preset) {
  const tmp = output.replace(/\.mp4$/i, '.converting.mp4');
  const phone = preset === 'phone';
  let proc = null, cancelled = false;
  const run = enc => new Promise((resolve, reject) => {
    if (cancelled) return reject(Object.assign(new Error('Cancelled'), { cancelled: true }));
    const args = ['-hide_banner', '-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
      ...(phone ? ['-vf', "scale='min(1280,iw)':-2"] : []),
      '-c:v', enc.id, ...enc.q(phone ? 26 : 20), '-pix_fmt', enc.pix,
      '-c:a', 'aac', '-b:a', phone ? '128k' : '192k', '-movflags', '+faststart', tmp];
    proc = spawn(ffmpeg, args, { windowsHide: true });
    let duration = null, tail = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', d => {
      tail = (tail + d).slice(-4000);
      if (duration == null) { const m = /Duration: (\d+:\d+:\d+\.\d+)/.exec(tail); if (m) duration = toSec(m[1]); }
      const times = [...d.matchAll(/time=(\d+:\d+:\d+\.\d+)/g)];
      if (duration && times.length) onProgress(Math.min(0.999, toSec(times[times.length - 1][1]) / duration));
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0 && !cancelled) { fs.renameSync(tmp, output); resolve({ output, duration, encoder: enc.id }); }
      else {
        fs.rm(tmp, { force: true }, () => {});
        reject(Object.assign(new Error(cancelled ? 'Cancelled' : (tail.trim().split(/\r?\n/).pop() || `ffmpeg exited with code ${code}`)), { cancelled }));
      }
    });
  });
  const promise = encoder(ffmpeg).then(enc => run(enc).then(r => { failures.delete(enc.id); return r; }, err => {
    if (err.cancelled || enc === CPU) throw err;
    console.warn(`[ffmpeg] ${enc.name} failed (${err.message}); converting this one on the CPU instead`);
    const n = (failures.get(enc.id) || 0) + 1; failures.set(enc.id, n);
    if (n >= 3) { broken.add(enc.id); console.warn(`[ffmpeg] ${enc.name} failed 3 times in a row; using the CPU from now on`); }
    return run(CPU);
  }));
  return { promise, cancel: () => { cancelled = true; proc?.kill(); } };
}

// Grab one frame as a JPEG thumbnail; also reports the duration ffmpeg found.
function thumbnail(ffmpeg, input, outJpg) {
  const run = seek => new Promise(resolve => {
    const args = ['-hide_banner', '-y', '-ss', String(seek), '-i', input, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', outJpg];
    const p = spawn(ffmpeg, args, { windowsHide: true });
    let err = '';
    p.stderr.setEncoding('utf8'); p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    const timer = setTimeout(() => p.kill(), 30000);
    p.on('close', code => { clearTimeout(timer); const m = /Duration: (\d+:\d+:\d+\.\d+)/.exec(err); resolve({ ok: code === 0 && fs.existsSync(outJpg), duration: m ? toSec(m[1]) : null }); });
    p.on('error', () => { clearTimeout(timer); resolve({ ok: false }); });
  });
  return run(30).then(r => r.ok ? r : run(1));
}

module.exports = { detect, convert, thumbnail, encoder, encoderInfo };
