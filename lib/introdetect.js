'use strict';
// Finds intros and end credits automatically by comparing the audio of episodes of the same show:
// the theme song (and the credits music) is the same in every episode, so the longest stretch of
// matching audio near the start is the intro, and near the end the credits.
//
// Audio fingerprints come from ffmpeg's chromaprint muxer (raw 32-bit values, one every ~0.124 s).
// Two values "match" when they differ in only a few bits. For two episodes we try the time shifts
// suggested by exactly-equal values, and keep the longest run of matching values for each shift.
const { spawn } = require('child_process');

const ITEM = 4096 / 3 / 11025;   // seconds per fingerprint value (chromaprint: 11025 Hz, 4096 frame, 2/3 overlap)
const INTRO_WINDOW = 600;         // look for the intro in the first 10 minutes
const CREDITS_WINDOW = 420;       // and for credits in the last 7 minutes
const MAX_BITS = 5;               // values match when at most this many of the 32 bits differ (identical audio: 0–2)
const EDGE_BITS = 2;              // a match's first and last values must be this close (keeps it from spilling into what's around it)
const MIN_INTRO = 12, MAX_INTRO = 150; // seconds
const MIN_CREDITS = 15;

function popcount(x) { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; }

// part: 'start' (first INTRO_WINDOW s) or 'end' (last CREDITS_WINDOW s). Resolves Uint32Array (or null).
function fingerprint(ffmpeg, file, part, duration) {
  return new Promise(resolve => {
    const pre = part === 'end' ? ['-ss', String(Math.max(0, (duration || 0) - CREDITS_WINDOW))] : [];
    // the intro is looked for in the first 10 minutes, but never past 45% of a short episode (that would reach the credits)
    const introLen = duration ? Math.min(INTRO_WINDOW, Math.max(60, duration * 0.45)) : INTRO_WINDOW;
    const args = ['-hide_banner', '-loglevel', 'error', ...pre, '-i', file, '-t', String(part === 'end' ? CREDITS_WINDOW : Math.round(introLen)),
      '-vn', '-sn', '-ac', '1', '-f', 'chromaprint', '-fp_format', 'raw', 'pipe:1'];
    const p = spawn(ffmpeg, args, { windowsHide: true });
    const chunks = [];
    const t = setTimeout(() => p.kill(), 180000);
    p.stdout.on('data', d => chunks.push(d));
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('close', code => {
      clearTimeout(t);
      const buf = Buffer.concat(chunks);
      if (code !== 0 || buf.length < 400) return resolve(null);
      const n = Math.floor(buf.length / 4), out = new Uint32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readUInt32LE(i * 4);
      resolve(out);
    });
  });
}

// Longest stretch where a[i] ≈ b[i + shift]. Returns { aStart, bStart, len } in fingerprint items, or null.
function bestMatch(a, b, minLen) {
  // candidate shifts from exactly equal values (both are content fingerprints, so true matches share many)
  const index = new Map();
  for (let i = 0; i < a.length; i++) { const k = a[i]; const l = index.get(k); if (l) { if (l.length < 8) l.push(i); } else index.set(k, [i]); }
  const votes = new Map();
  for (let j = 0; j < b.length; j++) { const l = index.get(b[j]); if (l) for (const i of l) { const s = j - i; votes.set(s, (votes.get(s) || 0) + 1); } }
  // merge neighbouring shifts and keep the best ~12
  const shifts = [...votes.entries()].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([s]) => s);
  let best = null;
  const consider = (start, run, s) => {
    // trim loose values off both ends
    while (run > 0 && popcount(a[start] ^ b[start + s]) > EDGE_BITS) { start++; run--; }
    while (run > 0 && popcount(a[start + run - 1] ^ b[start + run - 1 + s]) > EDGE_BITS) run--;
    if (run >= minLen && (!best || run > best.len)) best = { aStart: start, bStart: start + s, len: run };
  };
  for (const s0 of shifts) for (const s of [s0 - 1, s0, s0 + 1]) {
    let run = 0, start = -1, gap = 0;
    const from = Math.max(0, -s), to = Math.min(a.length, b.length - s);
    for (let i = from; i < to; i++) {
      if (popcount(a[i] ^ b[i + s]) <= MAX_BITS) {
        if (run === 0) start = i;
        run += 1 + gap; gap = 0;
      } else if (run > 0 && gap < 6) gap++;          // tolerate short glitches (a sound effect over the theme)
      else { if (run) consider(start, run, s); run = 0; gap = 0; }
    }
    if (run) consider(start, run, s);
  }
  return best;
}

// episodes: [{ id, file, duration }] in episode order (2 or more). onProgress(fraction).
// Resolves { [id]: { intro: {start,end} | null, credits: seconds | null } }
async function detect(ffmpeg, episodes, onProgress = () => {}) {
  const fp = [];
  let done = 0;
  const total = episodes.length * 2;
  for (const ep of episodes) {
    const start = await fingerprint(ffmpeg, ep.file, 'start', ep.duration);
    onProgress(++done / total * 0.8);
    const end = ep.duration > CREDITS_WINDOW + 60 ? await fingerprint(ffmpeg, ep.file, 'end', ep.duration) : null;
    onProgress(++done / total * 0.8);
    fp.push({ ...ep, start, end, endOffset: Math.max(0, (ep.duration || 0) - CREDITS_WINDOW) });
  }
  const result = {};
  for (let i = 0; i < fp.length; i++) {
    const me = fp[i];
    // compare with the neighbours (next first, then previous, then the one after): the first good match wins
    const others = [fp[i + 1], fp[i - 1], fp[i + 2], fp[i - 2]].filter(Boolean);
    let intro = null, credits = null;
    if (me.start) for (const o of others) {
      if (!o.start) continue;
      const m = bestMatch(me.start, o.start, Math.round(MIN_INTRO / ITEM));
      if (m && m.len * ITEM <= MAX_INTRO + 30) { intro = { start: +(m.aStart * ITEM).toFixed(1), end: +((m.aStart + m.len) * ITEM).toFixed(1) }; break; }
    }
    if (me.end) for (const o of others) {
      if (!o.end) continue;
      const m = bestMatch(me.end, o.end, Math.round(MIN_CREDITS / ITEM));
      // credits run to (nearly) the end of the episode
      if (m && (m.aStart + m.len) * ITEM > CREDITS_WINDOW - 90) { credits = +(me.endOffset + m.aStart * ITEM).toFixed(1); break; }
    }
    if (intro && intro.end - intro.start > MAX_INTRO) intro.end = +(intro.start + MAX_INTRO).toFixed(1);
    result[me.id] = { intro, credits };
    onProgress(0.8 + (i + 1) / fp.length * 0.2);
  }
  return result;
}

module.exports = { detect, fingerprint, bestMatch, ITEM };
