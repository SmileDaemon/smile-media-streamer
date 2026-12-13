'use strict';
// Turns messy video file names into readable titles.
//   "the.dark.knight.2008.1080p.BluRay.x264-GRP.mkv" -> "The Dark Knight (2008)"
//   "breaking_bad_s02e05_720p.mp4"                    -> "Breaking Bad – S02E05"
//   "VID_2023-05-12_beachTrip.mp4"                    -> "Beach Trip" (date: 2023-05-12)

const JUNK = new Set(`
2160p 1440p 1080p 1080i 720p 576p 480p 360p 240p 4k 8k uhd fhd hd sd hdr hdr10 hdr10+ dv dovi sdr
x264 x265 h264 h265 h.264 h.265 hevc avc xvid divx av1 vp9 10bit 8bit 12bit hi10p
bluray blu-ray bdrip brrip bdremux remux web-dl webdl webrip web hdtv hdrip dvdrip dvdscr dvd dvd5 dvd9 hdcam cam telesync tc ts r5
aac aac2 aac5 ac3 eac3 dd dd2 dd5 ddp ddp2 ddp5 dts dts-hd dtshd truehd atmos flac mp3 opus pcm lpcm
5.1 7.1 2.0 6ch 8ch 2ch
proper repack rerip extended unrated remastered limited internal multi dual-audio dualaudio subbed dubbed hardsub softsub
nf amzn dsnp hmax atvp hulu pcok max yts yify rarbg eztv ettv psa tgx
`.trim().split(/\s+/));

const SMALL = new Set('a an the and but or nor for so yet as at by in of off on per to up via vs'.split(' '));
const ROMAN = /^(ii|iii|iv|v|vi|vii|viii|ix|x|xi|xii|xiii)$/i;

function isJunk(tok) {
  const t = tok.toLowerCase().replace(/^[-.]+|[-.]+$/g, '');
  if (!t) return false;
  if (JUNK.has(t)) return true;
  if (/^(ddp?|aac|dts|eac3|ac3)\d(\.\d)?$/.test(t)) return true; // DDP5.1, AAC2.0
  if (/^\d{3,4}x\d{3,4}$/.test(t)) return true;                  // 1920x1080
  return false;
}

function titleCase(str, preserveCaps) {
  const words = str.split(' ').filter(Boolean);
  return words.map((w, i) => {
    const lower = w.toLowerCase();
    if (ROMAN.test(w)) return w.toUpperCase();
    if (/\d/.test(w) && !/^\d+(st|nd|rd|th)$/i.test(w)) return w;            // S01E02, 3D, 2nd stays ok
    if (preserveCaps && w.length > 1 && w === w.toUpperCase() && /[A-Z]/.test(w)) return w; // NASA, FBI
    const prev = words[i - 1] || '';
    const afterBreak = i === 0 || /[-–:]$/.test(prev) || (i === 1 && /^\d+$/.test(prev));
    if (!afterBreak && i < words.length - 1 && SMALL.has(lower)) return lower;
    // capitalise after hyphens/apostrophe-starts too: "spider-man" -> "Spider-Man"
    return lower.replace(/(^|[-(])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  }).join(' ');
}

function cutAtJunk(str) {
  const toks = str.split(' ');
  const idx = toks.findIndex(isJunk);
  return idx === -1 ? str : toks.slice(0, idx).join(' ');
}

function clean(str) {
  return str.replace(/\s+/g, ' ').replace(/^[\s\-–_.,:]+|[\s\-–_.,:]+$/g, '').trim();
}

function parseTitle(fileName) {
  let s = fileName.replace(/\.[a-z0-9]{2,4}$/i, '');
  const out = { title: '', year: null, season: null, episode: null, episodeEnd: null, episodeTitle: null, date: null };

  // [release group], {hash} — always noise
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');

  // (2019) / (1080p x265) / (Director's Cut)
  s = s.replace(/\(([^)]*)\)/g, (m, inner) => {
    const t = inner.trim();
    if (/^(19|20)\d{2}$/.test(t)) { out.year = +t; return ' '; }
    const toks = t.split(/[\s._]+/).filter(Boolean);
    if (toks.length && toks.every(isJunk)) return ' ';
    return m;
  });

  // Separators: underscores always; dots when the name has no spaces or is dot-separated
  s = s.replace(/_+/g, ' ');
  const dotCount = (s.match(/\./g) || []).length;
  if (!/ /.test(s.trim()) || dotCount >= 2) s = s.replace(/\.(?!\d(?:\s|$))/g, ' ');
  // hyphen-separated names ("my-holiday-video")
  if (!/ /.test(s.trim())) s = s.replace(/-+/g, ' ');
  // camelCase / PascalCase ("beachTrip", "MyHolidayVideo")
  s = s.replace(/([a-z])([A-Z])/g, '$1 $2');
  s = clean(s);

  // Dates like 2023-05-12 / 20230512 (phones, cameras)
  let m = s.match(/\b((?:19|20)\d{2})[-. ]?(0[1-9]|1[0-2])[-. ]?(0[1-9]|[12]\d|3[01])\b/);
  if (m) {
    out.date = `${m[1]}-${m[2]}-${m[3]}`;
    s = clean(s.replace(m[0], ' ').replace(/\b\d{6}\b/, ' ')); // drop trailing HHMMSS
    s = clean(s.replace(/^(vid|img|mov|pxl|dsc|mvi|gopr|video|wp|screen ?recording)\b/i, ''));
  }

  // Episodes: S01E02, S01E02-E03, 1x02, "Season 1 Episode 2"
  m = s.match(/\bS(\d{1,2})\s?E(\d{1,3})(?:\s?-?\s?E(\d{1,3}))?\b/i)
   || s.match(/\b(\d{1,2})x(\d{2,3})\b/i)
   || s.match(/\bSeason\s?(\d{1,2})\s?Episode\s?(\d{1,3})\b/i);
  if (m) {
    out.season = +m[1]; out.episode = +m[2]; if (m[3]) out.episodeEnd = +m[3];
    const before = s.slice(0, m.index);
    const after = cutAtJunk(clean(s.slice(m.index + m[0].length)));
    const ym = before.match(/\b((?:19|20)\d{2})\s*$/);
    if (ym && before.trim() !== ym[1]) { out.year = out.year || +ym[1]; s = before.slice(0, ym.index); }
    else s = before;
    const epTitle = clean(after.replace(/\b(19|20)\d{2}\b.*$/, ''));
    if (epTitle) out.episodeTitle = epTitle;
  } else if ((m = cutAtJunk(s).match(/\s-\s(\d{1,4})(?:v\d)?\s*$/))) {
    // Anime-style "Show - 12"
    out.episode = +m[1];
    s = cutAtJunk(s).slice(0, m.index);
  } else {
    // Year: take the last plausible year that isn't the whole title ("2001 A Space Odyssey 1968")
    const years = [...s.matchAll(/\b((?:19|20)\d{2})\b/g)].filter(y => y.index > 0);
    if (years.length) {
      const y = years[years.length - 1];
      out.year = out.year || +y[1];
      s = s.slice(0, y.index);
    }
    s = cutAtJunk(clean(s));
  }

  s = clean(s.replace(/\s-\s*$/, ''));
  const mixedCase = /[a-z]/.test(fileName) && /[A-Z]/.test(fileName);
  const isEpisode = out.season != null || out.episode != null;
  // Episodes with no show name in the file ("S01E02.mkv") get it from their folder (see server.js)
  out.title = titleCase(s, mixedCase) || (isEpisode ? '' : out.date ? `Video ${out.date}` : fileName);
  if (out.episodeTitle) out.episodeTitle = titleCase(out.episodeTitle, mixedCase);
  out.display = formatDisplay(out);
  return out;
}

function formatDisplay(p) {
  if (p.season == null && p.episode != null) return `${p.title} – Episode ${p.episode}`;
  if (p.season != null) {
    const code = `S${String(p.season).padStart(2, '0')}E${String(p.episode).padStart(2, '0')}` +
      (p.episodeEnd ? `-E${String(p.episodeEnd).padStart(2, '0')}` : '');
    return [p.title, code, p.episodeTitle].filter(Boolean).join(' – ');
  }
  return p.year ? `${p.title} (${p.year})` : p.title;
}

module.exports = { parseTitle, formatDisplay };
