'use strict';
// Seek-bar previews: small frames from across the video, packed into a few JPEG sprite sheets
// (10×10 tiles of 160 px wide). Only keyframes are decoded, so even a long movie takes seconds.
// Stored in <data>\storyboards\<id>\ (inside the app's folder).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const COLS = 10, ROWS = 10, WIDTH = 160, MAX_FRAMES = 300;

// Resolves { interval, cols, rows, width, height, count, sheets } and writes sheet-1.jpg, sheet-2.jpg…
function build(ffmpeg, input, outDir, duration) {
  const interval = Math.max(2, Math.ceil(duration / MAX_FRAMES));
  fs.mkdirSync(outDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-skip_frame', 'nokey', '-i', input, '-an', '-sn',
      '-vf', `fps=1/${interval},scale=${WIDTH}:-2,tile=${COLS}x${ROWS}`, '-fps_mode', 'vfr', '-q:v', '5',
      path.join(outDir, 'sheet-%d.jpg')];
    const p = spawn(ffmpeg, args, { windowsHide: true });
    let err = '';
    const t = setTimeout(() => p.kill(), 10 * 60000);
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => {
      clearTimeout(t);
      const sheets = fs.readdirSync(outDir).filter(f => /^sheet-\d+\.jpg$/.test(f)).length;
      if (code !== 0 || !sheets) return reject(new Error(err.trim().split('\n').pop() || 'ffmpeg failed'));
      // tile height: read the JPEG size from the first sheet (SOF marker)
      let height = Math.round(WIDTH * 9 / 16);
      try { const sz = jpegSize(fs.readFileSync(path.join(outDir, 'sheet-1.jpg'))); if (sz) height = Math.round(sz.h / ROWS); } catch {}
      const info = { interval, cols: COLS, rows: ROWS, width: WIDTH, height, count: Math.ceil(duration / interval), sheets, v: 1 };
      fs.writeFileSync(path.join(outDir, 'info.json'), JSON.stringify(info));
      resolve(info);
    });
  });
}
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
function read(outDir) { try { return JSON.parse(fs.readFileSync(path.join(outDir, 'info.json'), 'utf8')); } catch { return null; } }

module.exports = { build, read };
