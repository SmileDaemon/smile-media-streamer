'use strict';
// Video for TVs: whether a TV can play a file as it is, and a live conversion when it can't.
// Used by casting (lib/cast.js) and by the DLNA media server (lib/dlna-server.js).
const { spawn } = require('child_process');

// What TVs reliably play straight from the file. DLNA TVs differ a lot, so this stays on the safe side;
// casting also offers "Send the original file" to override it.
const DIRECT = {
  chromecast: { ext: ['.mp4', '.m4v', '.mov', '.webm', '.mkv'], video: ['h264', 'vp8', 'vp9'], audio: ['aac', 'mp3', 'opus', 'vorbis', 'flac'] },
  dlna: { ext: ['.mp4', '.m4v', '.mov', '.mkv'], video: ['h264'], audio: ['aac', 'mp3', 'ac3'] },
};

/** 'direct' | 'audio' (only the sound needs converting) | 'full' (convert everything). probe: lib/mediainfo probe() result. */
function plan(kind, ext, probe) {
  const d = DIRECT[kind] || DIRECT.dlna;
  const vOk = probe?.video ? d.video.includes(probe.video.codec) : d.ext.includes(ext) && ['.mp4', '.m4v'].includes(ext);
  const a = probe?.audio?.[0];
  const aOk = !a || d.audio.includes(a.codec) && (a.channels || 2) <= (kind === 'chromecast' ? 2 : 6);
  if (d.ext.includes(ext) && vOk && aOk) return 'direct';
  if (probe?.video && ['h264'].includes(probe.video.codec)) return 'audio';
  return 'full';
}

// Containers for converted streams: MPEG-TS for DLNA TVs (what TVs accept most widely), fragmented MP4 for Chromecast.
const FORMATS = {
  ts: { mime: 'video/mp2t', dlnaMime: 'video/mpeg', args: ['-f', 'mpegts', '-muxdelay', '0'] },
  mp4: { mime: 'video/mp4', dlnaMime: 'video/mp4', args: ['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4'] },
};

/**
 * Stream a live conversion of `input` from `start` seconds into an HTTP response.
 * how: 'audio' copies the video and converts only the sound; 'full' converts both (graphics card when there is one).
 * encoder: from lib/ffmpeg encoder(). The conversion stops when the TV disconnects.
 */
// Live conversions running right now (SEC-20261212-11). Each is a whole ffmpeg, and DLNA asks for no sign-in, so a
// device on the home network must not be able to start any number of them.
const MAX_LIVE = 4;
let live = 0;
function stream(req, res, { ffmpeg, encoder, input, start = 0, how = 'full', format = 'ts', extraHeaders = {} }) {
  const f = FORMATS[format] || FORMATS.ts;
  if (req.method !== 'HEAD' && live >= MAX_LIVE) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '5' }); return res.end('Too many TV conversions are running right now.'); }
  res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'no-store', 'Accept-Ranges': 'none', ...extraHeaders });
  if (req.method === 'HEAD') return res.end();
  const video = how === 'audio'
    ? ['-c:v', 'copy']
    : ['-vf', "scale='min(1920,iw)':-2", '-c:v', encoder.id, ...encoder.q(23), '-pix_fmt', encoder.pix, '-g', '60', ...(encoder.id === 'libx264' ? ['-tune', 'zerolatency'] : [])];
  const args = ['-hide_banner', '-loglevel', 'error', ...(start > 0 ? ['-ss', String(start)] : []), '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', ...video, '-c:a', 'aac', '-ac', '2', '-b:a', '192k', ...(how === 'audio' && format === 'ts' ? ['-bsf:v', 'h264_mp4toannexb'] : []),
    ...f.args, 'pipe:1'];
  const p = spawn(ffmpeg, args, { windowsHide: true });
  live++;
  let ended = false;
  const done = () => { if (!ended) { ended = true; live--; } }; // the slot frees when this ffmpeg ends, however it ends
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-2000); });
  p.stdout.pipe(res);
  p.on('close', code => { done(); if (code && !res.writableEnded && err) console.warn(`[tv] conversion stopped: ${err.trim().split(/\r?\n/).pop()}`); res.end(); });
  p.on('error', () => { done(); res.end(); });
  const stop = () => { if (p.exitCode == null) p.kill(); };
  req.on('close', stop);
  res.on('close', stop);
}

// WebVTT → SubRip, for DLNA TVs (they want .srt)
function vttToSrt(vtt) {
  const blocks = String(vtt).replace(/\r/g, '').replace(/^WEBVTT[^\n]*\n+/, '').split(/\n{2,}/)
    .filter(b => /-->/.test(b)).map(b => b.split('\n').filter(l => !/^(NOTE|STYLE|REGION)\b/.test(l)));
  return blocks.map((lines, i) => {
    const at = lines.findIndex(l => l.includes('-->'));
    const time = lines[at].replace(/ (align|line|position|size|vertical):\S+/g, '')
      .replace(/(^|\s)(\d\d:\d\d)\.(\d\d\d)/g, '$100:$2,$3').replace(/(\d\d:\d\d:\d\d)\.(\d\d\d)/g, '$1,$2');
    return `${i + 1}\n${time}\n${lines.slice(at + 1).join('\n').replace(/<[^>]+>/g, '')}`;
  }).join('\n\n') + '\n';
}

// Move every WebVTT cue earlier by `by` seconds (a converted stream that starts part-way starts its clock at 0);
// cues that end before the new start are dropped.
function shiftVtt(vtt, by) {
  if (!by) return vtt;
  const t = s => { const m = /(?:(\d+):)?(\d\d):(\d\d)\.(\d\d\d)/.exec(s); return m ? (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : 0; };
  const f = x => { x = Math.max(0, x); const ms = Math.round(x * 1000); return `${String(ms / 3600000 | 0).padStart(2, '0')}:${String((ms % 3600000) / 60000 | 0).padStart(2, '0')}:${String((ms % 60000) / 1000 | 0).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
  const [head, ...blocks] = String(vtt).replace(/\r/g, '').split(/\n{2,}/);
  const kept = blocks.map(b => {
    const m = /^((?:.*\n)?)([\d:.]+) --> ([\d:.]+)(.*)\n([\s\S]*)$/.exec(b);
    if (!m) return b;
    const end = t(m[3]) - by; if (end <= 0) return null;
    return `${m[1]}${f(t(m[2]) - by)} --> ${f(end)}${m[4]}\n${m[5]}`;
  }).filter(Boolean);
  return [head, ...kept].join('\n\n') + '\n';
}

// Seconds ↔ the H:MM:SS(.mmm) times DLNA speaks
const toHms = s => { s = Math.max(0, Math.floor(s)); return `${s / 3600 | 0}:${String((s % 3600) / 60 | 0).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const fromHms = t => { const m = /^(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(String(t || '')); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0; };

module.exports = { plan, stream, FORMATS, vttToSrt, shiftVtt, toHms, fromHms };
