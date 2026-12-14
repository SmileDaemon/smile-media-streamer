'use strict';
// Find and download subtitles from OpenSubtitles.com (REST API v1; needs a free API key, Settings → Movie & show info).
// Results are matched by the file's OpenSubtitles hash first (exact release), then by title.
// Downloaded subtitles are kept in <data>\subs\<videoId>\ (inside the app's folder), never next to the video.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const API = process.env.OPENSUBS_BASE || 'https://api.opensubtitles.com/api/v1';
const UA = 'SmileVideoViewer v1';

// OpenSubtitles hash: file size + 64-bit sum of the first and last 64 KB
async function fileHash(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 131072) return null;
    let sum = BigInt(size);
    const buf = Buffer.alloc(65536);
    for (const pos of [0, size - 65536]) {
      await fh.read(buf, 0, 65536, pos);
      for (let i = 0; i < 65536; i += 8) sum = (sum + buf.readBigUInt64LE(i)) & 0xffffffffffffffffn;
    }
    return sum.toString(16).padStart(16, '0');
  } finally { await fh.close(); }
}

async function call(key, url, opts = {}) {
  const r = await fetch(API + url, { ...opts, headers: { 'Api-Key': key, 'User-Agent': UA, Accept: 'application/json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? 'OpenSubtitles refused the API key.' : r.status === 406 || r.status === 429
    ? (j.message || 'The daily download limit of OpenSubtitles is reached. Try again tomorrow.') : j.message || `OpenSubtitles said ${r.status}.`);
  return j;
}

// q: { file, title, year, season, episode, langs: 'en,es' } -> [{ fileId, lang, name, downloads, exact, hearing }]
async function search(key, q) {
  const params = new URLSearchParams();
  let hash = null; try { hash = q.file ? await fileHash(q.file) : null; } catch {}
  if (hash) params.set('moviehash', hash);
  if (q.title) params.set('query', q.title);
  if (q.season != null && q.episode != null) { params.set('season_number', q.season); params.set('episode_number', q.episode); }
  else if (q.year) params.set('year', q.year);
  params.set('languages', (q.langs || 'en').toLowerCase().replace(/[^a-z,-]/g, ''));
  params.sort();
  const j = await call(key, '/subtitles?' + params.toString());
  return (j.data || []).flatMap(d => {
    const a = d.attributes || {}, f = (a.files || [])[0];
    if (!f) return [];
    return [{ fileId: f.file_id, lang: a.language || '', name: a.release || f.file_name || a.feature_details?.title || 'Subtitles',
      downloads: a.download_count || 0, exact: !!a.moviehash_match, hearing: !!a.hearing_impaired }];
  }).sort((x, y) => (y.exact - x.exact) || (y.downloads - x.downloads)).slice(0, 40);
}

// Saves the subtitle and resolves its local file path.
async function download(key, fileId, dir, lang) {
  const j = await call(key, '/download', { method: 'POST', body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }) });
  if (!j.link) throw new Error('OpenSubtitles did not return a download link.');
  const r = await fetch(j.link, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`Download failed (${r.status}).`);
  const text = Buffer.from(await r.arrayBuffer());
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${String(lang || 'xx').replace(/[^a-z-]/gi, '').slice(0, 8) || 'xx'}-${String(fileId).replace(/\D/g, '')}.srt`);
  await fsp.writeFile(file, text);
  return { file, remaining: j.remaining };
}

// Downloaded subtitles for one video: [{ file, label, lang }]
async function listDownloaded(dir) {
  let names = []; try { names = await fsp.readdir(dir); } catch { return []; }
  return names.filter(n => /\.(srt|vtt)$/i.test(n)).sort().map(n => {
    const lang = n.split('-')[0];
    return { file: path.join(dir, n), lang: lang.slice(0, 3), label: `${lang.toUpperCase()} (downloaded)` };
  });
}

module.exports = { search, download, listDownloaded, fileHash };
