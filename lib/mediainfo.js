'use strict';
// Subtitles and chapters.
//  - sidecar subtitle files next to a video: "Movie.srt", "Movie.en.srt", "Movie.English.forced.vtt"
//  - embedded text subtitle tracks and chapters, read with ffprobe / extracted with ffmpeg (optional)
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const SUB_EXT = new Set(['.srt', '.vtt']);
const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const LANGS = { en: 'English', eng: 'English', es: 'Spanish', spa: 'Spanish', fr: 'French', fre: 'French', fra: 'French', de: 'German', ger: 'German', deu: 'German',
  it: 'Italian', ita: 'Italian', pt: 'Portuguese', por: 'Portuguese', ja: 'Japanese', jpn: 'Japanese', ko: 'Korean', kor: 'Korean', zh: 'Chinese', chi: 'Chinese', zho: 'Chinese',
  ru: 'Russian', rus: 'Russian', nl: 'Dutch', dut: 'Dutch', sv: 'Swedish', swe: 'Swedish', pl: 'Polish', pol: 'Polish', ar: 'Arabic', ara: 'Arabic', hi: 'Hindi', hin: 'Hindi' };
const langName = code => LANGS[String(code || '').toLowerCase()] || (code ? String(code) : '');

async function sidecarSubs(videoPath) {
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath).replace(/\.[^.]+$/, '').toLowerCase();
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  return names.filter(n => SUB_EXT.has(path.extname(n).toLowerCase()) && n.toLowerCase().startsWith(base))
    .map(n => {
      const middle = n.slice(base.length, -path.extname(n).length).replace(/^[._\- ]+/, ''); // "en", "English.forced"
      const parts = middle.split(/[._\- ]+/).filter(Boolean);
      const lang = parts.find(p => LANGS[p.toLowerCase()]) || parts[0] || '';
      const extra = parts.filter(p => p !== lang).join(' ');
      return { file: path.join(dir, n), label: [langName(lang) || 'Subtitles', extra].filter(Boolean).join(' – '), lang: lang.toLowerCase().slice(0, 3) };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

function srtToVtt(text) {
  const body = String(text).replace(/^\uFEFF/, '').replace(/\r/g, '')
    .replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2')       // 00:01:02,345 -> 00:01:02.345
    .replace(/^\d+\n(?=\d\d:\d\d)/gm, '');                  // drop cue numbers
  return 'WEBVTT\n\n' + body.trim() + '\n';
}
async function readSubAsVtt(file) {
  const buf = await fsp.readFile(file);
  let text = buf.toString('utf8');
  if (text.includes('\uFFFD')) text = buf.toString('latin1'); // old non-UTF8 .srt files
  return /\.vtt$/i.test(file) ? text : srtToVtt(text);
}

function ffprobePath(ffmpegPath) {
  if (!ffmpegPath) return null;
  const p = path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  return fs.existsSync(p) ? p : null;
}
function probe(ffprobe, file) {
  return new Promise(resolve => {
    const p = spawn(ffprobe, ['-v', 'quiet', '-print_format', 'json', '-show_chapters', '-show_streams', '-show_format', file], { windowsHide: true });
    let out = '';
    const t = setTimeout(() => p.kill(), 20000);
    p.stdout.on('data', d => { out += d; });
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('close', () => {
      clearTimeout(t);
      let j; try { j = JSON.parse(out); } catch { return resolve(null); }
      const subStreams = (j.streams || []).filter(s => s.codec_type === 'subtitle');
      resolve({
        duration: +j.format?.duration || null,
        chapters: (j.chapters || []).map((c, i) => ({ start: +c.start_time, end: +c.end_time, title: c.tags?.title || `Chapter ${i + 1}` })),
        subs: subStreams.map((s, n) => ({ n, codec: s.codec_name, text: TEXT_CODECS.has(s.codec_name), lang: s.tags?.language || '',
          label: [langName(s.tags?.language) || `Track ${n + 1}`, s.tags?.title, s.disposition?.forced ? 'forced' : ''].filter(Boolean).join(' – ') })),
        video: (j.streams || []).filter(s => s.codec_type === 'video' && !s.disposition?.attached_pic).map(s => ({ codec: s.codec_name, width: s.width, height: s.height }))[0] || null,
        audio: (j.streams || []).filter(s => s.codec_type === 'audio').map(s => ({ codec: s.codec_name, lang: s.tags?.language || '', channels: s.channels })),
      });
    });
  });
}
// Extract embedded text subtitle track n as WebVTT.
function extractSub(ffmpeg, file, n) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', `0:s:${n}`, '-f', 'webvtt', 'pipe:1'], { windowsHide: true });
    const chunks = []; let err = '';
    const t = setTimeout(() => p.kill(), 120000);
    p.stdout.on('data', d => chunks.push(d));
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(new Error(err.trim() || 'ffmpeg failed')); });
  });
}

module.exports = { sidecarSubs, readSubAsVtt, srtToVtt, ffprobePath, probe, extractSub };
