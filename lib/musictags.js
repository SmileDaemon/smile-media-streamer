'use strict';
// Music tags without any npm package (lib/music.js uses it; ffprobe refines the results when ffmpeg is installed).
//   ID3v2.2/2.3/2.4 + ID3v1 (MP3, and ID3 inside WAV/AAC/FLAC) · FLAC metadata blocks · MP4/M4A (iTunes "ilst") ·
//   Ogg Vorbis/Opus/FLAC comments · WAV LIST/INFO.
// read(file) -> { title, artists[], album, albumArtist, track, trackOf, disc, discOf, year, genres[], compilation,
//                 duration (seconds or null), codec, pic (true if it has a picture) }
// read(file, { picture: true }) -> the same plus picture: { mime, data } (the front cover when it says which).
// Files can be damaged or hostile: every length is checked against what was read, and reads are capped.
const fsp = require('fs').promises;

const MAX_TAG = 24 * 1024 * 1024;   // an ID3 tag or an MP4 "moov" bigger than this is skipped
const MAX_OGG_HEAD = 8 * 1024 * 1024;
const GENRES = ['Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop', 'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae', 'Rock',
  'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks', 'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion', 'Trance', 'Classical',
  'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip', 'Gospel', 'Noise', 'Alternative Rock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative', 'Instrumental Pop', 'Instrumental Rock',
  'Ethnic', 'Gothic', 'Darkwave', 'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock', 'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap',
  'Pop/Funk', 'Jungle', 'Native American', 'Cabaret', 'New Wave', 'Psychedelic', 'Rave', 'Showtunes', 'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro',
  'Musical', 'Rock & Roll', 'Hard Rock'];

// ---------- small helpers ----------
async function readAt(fh, pos, len) {
  if (len <= 0 || pos < 0) return Buffer.alloc(0);
  const b = Buffer.alloc(len); const { bytesRead } = await fh.read(b, 0, len, pos);
  return bytesRead < len ? b.subarray(0, bytesRead) : b;
}
const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const clean = s => String(s || '').replace(/\u0000+$/, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
function decode(buf, enc) { // ID3 text encodings: 0 latin1, 1 UTF-16 with BOM, 2 UTF-16BE, 3 UTF-8
  if (!buf.length) return '';
  if (enc === 0) return buf.toString('latin1');
  if (enc === 3) return buf.toString('utf8');
  let le = enc === 1, b = buf;
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) { le = true; b = b.subarray(2); } else if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) { le = false; b = b.subarray(2); }
  b = b.subarray(0, b.length - (b.length % 2));
  if (!le) { const c = Buffer.from(b); c.swap16(); b = c; }
  return b.toString('utf16le').replace(/^﻿/, '');
}
const nullLen = enc => (enc === 1 || enc === 2 ? 2 : 1);
function findNull(buf, from, enc) { // where the terminating null starts
  if (nullLen(enc) === 1) { const i = buf.indexOf(0, from); return i < 0 ? buf.length : i; }
  for (let i = from; i + 1 < buf.length; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) return i;
  return buf.length;
}
const num = s => { const m = /^\s*(\d{1,4})/.exec(String(s || '')); return m ? +m[1] : null; };
const pair = s => { const m = /^\s*(\d{1,4})?\s*(?:\/\s*(\d{1,4}))?/.exec(String(s || '')) || []; return [m[1] ? +m[1] : null, m[2] ? +m[2] : null]; };
const year = s => { const m = /(\d{4})/.exec(String(s || '')); return m && +m[1] > 1000 && +m[1] < 3000 ? +m[1] : null; };
function genreText(s) { // ID3 "(17)", "(17)Rock", "17", "Rock"
  s = clean(s); if (!s) return [];
  const out = [];
  for (const part of s.split(/\u0000|;\s*/)) {
    let p = part.trim(); if (!p) continue;
    const m = /^\((\d{1,3})\)(.*)$/.exec(p);
    if (m) p = m[2].trim() || GENRES[+m[1]] || '';
    else if (/^\d{1,3}$/.test(p)) p = GENRES[+p] || '';
    if (p && p !== 'RX' && p !== 'CR') out.push(p);
  }
  return out;
}
const splitMulti = s => clean(s).split('\u0000').map(x => x.trim()).filter(Boolean);
const empty = () => ({ title: '', artists: [], album: '', albumArtist: '', track: null, trackOf: null, disc: null, discOf: null, year: null, genres: [], compilation: false, duration: null, codec: '', pic: false });

// ---------- ID3v2 ----------
function unsync(b) { // 0xFF 0x00 -> 0xFF
  const out = Buffer.alloc(b.length); let j = 0;
  for (let i = 0; i < b.length; i++) { out[j++] = b[i]; if (b[i] === 0xff && b[i + 1] === 0) i++; }
  return out.subarray(0, j);
}
function parseId3(tag, r, wantPic) { // tag: the whole tag, header included
  const ver = tag[3], flags = tag[5];
  if (ver < 2 || ver > 4) return;
  let body = tag.subarray(10);
  if (flags & 0x80 && ver < 4) body = unsync(body);
  let o = 0;
  if (flags & 0x40 && ver >= 3) o = ver === 4 ? syncsafe(body, 0) : body.readUInt32BE(0) + 4; // extended header
  const idLen = ver === 2 ? 3 : 4, headLen = ver === 2 ? 6 : 10;
  let pic = null, picFront = false;
  while (o + headLen <= body.length) {
    const id = body.toString('latin1', o, o + idLen);
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break; // padding
    let size = ver === 2 ? body.readUIntBE(o + 3, 3) : ver === 4 ? syncsafe(body, o + 4) : body.readUInt32BE(o + 4);
    const fflags = ver === 2 ? 0 : body.readUInt16BE(o + 8);
    let data = body.subarray(o + headLen, o + headLen + size);
    o += headLen + size;
    if (size <= 0 || data.length < size) { if (data.length < size) break; continue; }
    if (ver === 3 && fflags & 0x00c0) continue; // compressed / encrypted
    if (ver === 4) {
      if (fflags & 0x000c) continue;
      if (fflags & 0x0001) data = data.subarray(4); // data length indicator
      if (fflags & 0x0002) data = unsync(data);
    }
    const key = { TT2: 'TIT2', TP1: 'TPE1', TAL: 'TALB', TP2: 'TPE2', TRK: 'TRCK', TPA: 'TPOS', TYE: 'TYER', TCO: 'TCON', TLE: 'TLEN', TCP: 'TCMP', PIC: 'APIC' }[id] || id;
    if (key === 'APIC') {
      r.pic = true; if (!wantPic) continue;
      const enc = data[0]; let p = 1, mime;
      if (id === 'PIC') { mime = data.toString('latin1', 1, 4).toLowerCase() === 'png' ? 'image/png' : 'image/jpeg'; p = 4; }
      else { const e = data.indexOf(0, 1); if (e < 0) continue; mime = data.toString('latin1', 1, e).toLowerCase(); p = e + 1; }
      const type = data[p]; p++;
      p = findNull(data, p, enc) + nullLen(enc);
      if (p >= data.length) continue;
      if (!pic || (type === 3 && !picFront)) { pic = { mime: /png/.test(mime) ? 'image/png' : 'image/jpeg', data: data.subarray(p) }; picFront = type === 3; }
      continue;
    }
    if (key[0] !== 'T' || key === 'TXXX') {
      if (key === 'TXXX') { // TXXX: description \0 value (album artist sometimes lives here)
        const enc = data[0], e = findNull(data, 1, enc), desc = clean(decode(data.subarray(1, e), enc)).toLowerCase();
        const val = clean(decode(data.subarray(e + nullLen(enc)), enc));
        if ((desc === 'album artist' || desc === 'albumartist') && !r.albumArtist) r.albumArtist = val;
      }
      continue;
    }
    const text = clean(decode(data.subarray(1), data[0]));
    if (!text) continue;
    if (key === 'TIT2') r.title = splitMulti(text)[0] || '';
    else if (key === 'TPE1') r.artists = splitMulti(text);
    else if (key === 'TALB') r.album = splitMulti(text)[0] || '';
    else if (key === 'TPE2') r.albumArtist = splitMulti(text).join(', ');
    else if (key === 'TRCK') [r.track, r.trackOf] = pair(text);
    else if (key === 'TPOS') [r.disc, r.discOf] = pair(text);
    else if ((key === 'TYER' || key === 'TDRC' || key === 'TDOR' || key === 'TORY') && !r.year) r.year = year(text);
    else if (key === 'TCON') r.genres = genreText(text);
    else if (key === 'TLEN' && !r.duration && +text > 0) r.duration = +text / 1000;
    else if (key === 'TCMP') r.compilation = text === '1';
  }
  if (pic) r.picture = pic;
}
async function id3At(fh, pos, r, wantPic) { // returns the tag's total length (0 if there is none)
  const h = await readAt(fh, pos, 10);
  if (h.length < 10 || h.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = syncsafe(h, 6), total = 10 + size + (h[5] & 0x10 ? 10 : 0);
  if (size > 0 && size <= MAX_TAG) parseId3(Buffer.concat([h, await readAt(fh, pos + 10, size)]), r, wantPic);
  return total;
}
async function id3v1(fh, fileSize, r) {
  if (fileSize < 128) return false;
  const b = await readAt(fh, fileSize - 128, 128);
  if (b.toString('latin1', 0, 3) !== 'TAG') return false;
  const s = (a, z) => clean(b.toString('latin1', a, z));
  if (!r.title) r.title = s(3, 33);
  if (!r.artists.length && s(33, 63)) r.artists = [s(33, 63)];
  if (!r.album) r.album = s(63, 93);
  if (!r.year) r.year = year(s(93, 97));
  if (!r.track && b[125] === 0 && b[126]) r.track = b[126];
  if (!r.genres.length && GENRES[b[127]]) r.genres = [GENRES[b[127]]];
  return true;
}

// ---------- MP3 length (Xing / VBRI header, else the bitrate) ----------
const BITRATES = { '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
async function mp3Length(fh, start, fileSize, hasV1) {
  const b = await readAt(fh, start, 64 * 1024);
  for (let i = 0; i + 4 < b.length; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const verBits = (b[i + 1] >> 3) & 3, layerBits = (b[i + 1] >> 1) & 3, brIdx = b[i + 2] >> 4, srIdx = (b[i + 2] >> 2) & 3;
    if (verBits === 1 || layerBits === 0 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const v1 = verBits === 3, layer = 4 - layerBits;
    const sr = [44100, 48000, 32000][srIdx] / (verBits === 3 ? 1 : verBits === 2 ? 2 : 4);
    const kbps = BITRATES[v1 ? `1-${layer}` : layer === 1 ? '2-1' : '2-2'][brIdx];
    const spf = layer === 1 ? 384 : layer === 3 && !v1 ? 576 : 1152;
    const mono = (b[i + 3] >> 6) === 3;
    const side = v1 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const x = i + 4 + side, tag = b.toString('latin1', x, x + 4);
    if ((tag === 'Xing' || tag === 'Info') && x + 12 <= b.length && b.readUInt32BE(x + 4) & 1) return b.readUInt32BE(x + 8) * spf / sr;
    if (b.toString('latin1', i + 36, i + 40) === 'VBRI' && i + 54 <= b.length) return b.readUInt32BE(i + 50) * spf / sr;
    const audio = fileSize - start - i - (hasV1 ? 128 : 0);
    return kbps ? audio * 8 / (kbps * 1000) : null;
  }
  return null;
}

// ---------- Vorbis comments (FLAC, Ogg) ----------
function vorbisComments(b, r, wantPic) {
  if (b.length < 8) return;
  let o = 4 + b.readUInt32LE(0); if (o + 4 > b.length) return;
  const n = b.readUInt32LE(o); o += 4;
  const artists = [], albumArtists = [], genres = [];
  for (let k = 0; k < n && o + 4 <= b.length; k++) {
    const len = b.readUInt32LE(o); o += 4;
    if (o + len > b.length) break;
    const s = b.toString('utf8', o, o + len); o += len;
    const eq = s.indexOf('='); if (eq < 1) continue;
    const key = s.slice(0, eq).toUpperCase(), val = clean(s.slice(eq + 1));
    if (key === 'METADATA_BLOCK_PICTURE') { r.pic = true; if (wantPic && !r.picture) { try { flacPicture(Buffer.from(val, 'base64'), r); } catch {} } continue; }
    if (!val) continue;
    if (key === 'TITLE') r.title ||= val;
    else if (key === 'ARTIST') artists.push(val);
    else if (key === 'ALBUM') r.album ||= val;
    else if (key === 'ALBUMARTIST' || key === 'ALBUM ARTIST' || key === 'ALBUM_ARTIST') albumArtists.push(val);
    else if (key === 'TRACKNUMBER') { const [a, z] = pair(val); r.track ??= a; if (z) r.trackOf ??= z; }
    else if (key === 'TRACKTOTAL' || key === 'TOTALTRACKS') r.trackOf ??= num(val);
    else if (key === 'DISCNUMBER') { const [a, z] = pair(val); r.disc ??= a; if (z) r.discOf ??= z; }
    else if (key === 'DISCTOTAL' || key === 'TOTALDISCS') r.discOf ??= num(val);
    else if (key === 'DATE' || key === 'YEAR' || key === 'ORIGINALDATE') r.year ??= year(val);
    else if (key === 'GENRE') genres.push(...genreText(val));
    else if (key === 'COMPILATION') r.compilation = val === '1';
  }
  if (artists.length) r.artists = artists;
  if (albumArtists.length) r.albumArtist = albumArtists.join(', ');
  if (genres.length) r.genres = genres;
}
function flacPicture(b, r) { // a FLAC PICTURE block
  let o = 0; const type = b.readUInt32BE(o); o += 4;
  const ml = b.readUInt32BE(o); o += 4; const mime = b.toString('latin1', o, o + ml); o += ml;
  const dl = b.readUInt32BE(o); o += 4 + dl + 16;
  const len = b.readUInt32BE(o); o += 4;
  if (o + len > b.length || !len) return;
  if (!r.picture || (type === 3 && !r.picFront)) { r.picture = { mime: /png/i.test(mime) ? 'image/png' : 'image/jpeg', data: b.subarray(o, o + len) }; r.picFront = type === 3; }
}
async function flac(fh, start, r, wantPic) {
  let o = start + 4;
  for (let n = 0; n < 64; n++) {
    const h = await readAt(fh, o, 4); if (h.length < 4) break;
    const last = h[0] & 0x80, type = h[0] & 0x7f, len = h.readUIntBE(1, 3); o += 4;
    if (type === 0 && len >= 18) {
      const b = await readAt(fh, o, len);
      const sr = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
      const total = (b[13] & 0x0f) * 2 ** 32 + b.readUInt32BE(14);
      if (sr && total) r.duration = total / sr;
    } else if (type === 4 && len <= MAX_TAG) vorbisComments(await readAt(fh, o, len), r, wantPic);
    else if (type === 6) { r.pic = true; if (wantPic && len <= MAX_TAG) { try { flacPicture(await readAt(fh, o, len), r); } catch {} } }
    o += len;
    if (last) break;
  }
  r.codec = 'flac';
}

// ---------- Ogg (Vorbis, Opus, FLAC) ----------
async function ogg(fh, fileSize, r, wantPic) {
  const head = await readAt(fh, 0, Math.min(fileSize, MAX_OGG_HEAD));
  const packets = []; let cur = [], o = 0, serial = null;
  while (o + 27 <= head.length && packets.length < 3) {
    if (head.toString('latin1', o, o + 4) !== 'OggS') break;
    const ser = head.readUInt32LE(o + 14); if (serial == null) serial = ser;
    const nseg = head[o + 26], segs = head.subarray(o + 27, o + 27 + nseg);
    let p = o + 27 + nseg;
    if (ser === serial) for (const s of segs) { cur.push(head.subarray(p, p + s)); p += s; if (s < 255) { packets.push(Buffer.concat(cur)); cur = []; if (packets.length >= 3) break; } }
    else p += segs.reduce((a, s) => a + s, 0);
    o = o + 27 + nseg + segs.reduce((a, s) => a + s, 0);
  }
  const id = packets[0]; if (!id) return;
  let rate = 0, preskip = 0;
  if (id.toString('latin1', 1, 7) === 'vorbis') { r.codec = 'vorbis'; rate = id.readUInt32LE(12); if (packets[1]?.toString('latin1', 1, 7) === 'vorbis') vorbisComments(packets[1].subarray(7), r, wantPic); }
  else if (id.toString('latin1', 0, 8) === 'OpusHead') { r.codec = 'opus'; rate = 48000; preskip = id.readUInt16LE(10); if (packets[1]?.toString('latin1', 0, 8) === 'OpusTags') vorbisComments(packets[1].subarray(8), r, wantPic); }
  else if (id.toString('latin1', 1, 5) === 'FLAC') { r.codec = 'flac'; rate = (id[27] << 12) | (id[28] << 4) | (id[29] >> 4); for (const pk of packets.slice(1)) if ((pk[0] & 0x7f) === 4) vorbisComments(pk.subarray(4), r, wantPic); }
  if (!rate) return;
  const tail = await readAt(fh, Math.max(0, fileSize - 65536), Math.min(fileSize, 65536));
  for (let i = tail.length - 27; i >= 0; i--) {
    if (tail[i] !== 0x4f || tail.toString('latin1', i, i + 4) !== 'OggS') continue;
    const g = Number(tail.readBigUInt64LE(i + 6));
    if (g > 0 && g < 2 ** 52) { r.duration = Math.max(0, g - preskip) / rate; break; }
  }
}

// ---------- MP4 / M4A ----------
function boxes(b, from, to, fn) {
  let o = from;
  while (o + 8 <= to) {
    let size = b.readUInt32BE(o); const type = b.toString('latin1', o + 4, o + 8); let head = 8;
    if (size === 1) { if (o + 16 > to) break; size = Number(b.readBigUInt64BE(o + 8)); head = 16; } else if (size === 0) size = to - o;
    if (size < head || o + size > to) break;
    if (fn(type, o + head, o + size) === false) break;
    o += size;
  }
}
function mp4Meta(b, r, wantPic) {
  const walk = (from, to, depth) => boxes(b, from, to, (type, s, e) => {
    if (depth > 12) return false;
    if (type === 'mvhd') { const v = b[s]; const ts = v === 1 ? b.readUInt32BE(s + 20) : b.readUInt32BE(s + 12); const d = v === 1 ? Number(b.readBigUInt64BE(s + 24)) : b.readUInt32BE(s + 16); if (ts && d) r.duration = d / ts; }
    else if (type === 'stsd' && !r.codec && e - s >= 16) r.codec = { mp4a: 'aac', alac: 'alac', 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', fLaC: 'flac', '.mp3': 'mp3' }[b.toString('latin1', s + 12, s + 16)] || b.toString('latin1', s + 12, s + 16);
    else if (['trak', 'mdia', 'minf', 'stbl', 'udta', 'ilst'].includes(type)) walk(s, e, depth + 1);
    else if (type === 'meta') walk(b.toString('latin1', s + 4, s + 8) === 'hdlr' ? s : s + 4, e, depth + 1); // iTunes: a "full" box (4 more bytes); QuickTime: not
    else if (depth >= 2 && (type.charCodeAt(0) === 0xa9 || ['aART', 'trkn', 'disk', 'gnre', 'covr', 'cpil', '----'].includes(type))) item(type, s, e);
  });
  let freeName = '';
  const item = (type, s, e) => boxes(b, s, e, (t, ds, de) => {
    if (t === 'name') { freeName = b.toString('utf8', ds + 4, de).toUpperCase(); return; }
    if (t !== 'data' || de - ds < 8) return;
    const kind = b.readUInt32BE(ds) & 0xffffff, v = b.subarray(ds + 8, de), txt = () => clean(v.toString('utf8'));
    const k = type.charCodeAt(0) === 0xa9 ? type.slice(1) : type;
    if (k === 'nam') r.title ||= txt();
    else if (k === 'ART') r.artists = r.artists.length ? r.artists : [txt()].filter(Boolean);
    else if (k === 'alb') r.album ||= txt();
    else if (k === 'aART') r.albumArtist ||= txt();
    else if (k === 'day') r.year ??= year(txt());
    else if (k === 'gen') r.genres = r.genres.length ? r.genres : genreText(txt());
    else if (k === 'gnre' && v.length >= 2) r.genres = r.genres.length ? r.genres : [GENRES[v.readUInt16BE(0) - 1]].filter(Boolean);
    else if ((k === 'trkn' || k === 'disk') && v.length >= 6) { const a = v.readUInt16BE(2) || null, z = v.readUInt16BE(4) || null; if (k === 'trkn') { r.track ??= a; r.trackOf ??= z; } else { r.disc ??= a; r.discOf ??= z; } }
    else if (k === 'cpil') r.compilation = !!v[0];
    else if (k === 'covr') { r.pic = true; if (wantPic && !r.picture && v.length) r.picture = { mime: kind === 14 ? 'image/png' : 'image/jpeg', data: v }; }
    else if (k === '----' && /^ALBUM ?ARTIST$/.test(freeName)) r.albumArtist ||= txt();
  });
  walk(0, b.length, 0);
}
async function mp4(fh, fileSize, r, wantPic) {
  let o = 0;
  for (let n = 0; n < 64 && o + 8 <= fileSize; n++) { // top-level boxes; "moov" may come after the audio
    const h = await readAt(fh, o, 16); if (h.length < 8) break;
    let size = h.readUInt32BE(0); const type = h.toString('latin1', 4, 8); let head = 8;
    if (size === 1) { size = Number(h.readBigUInt64BE(8)); head = 16; } else if (size === 0) size = fileSize - o;
    if (size < head) break;
    if (type === 'moov') { if (size <= MAX_TAG) mp4Meta(await readAt(fh, o + head, size - head), r, wantPic); break; }
    o += size;
  }
}

// ---------- WAV ----------
async function wav(fh, fileSize, r, wantPic) {
  let o = 12, byteRate = 0, fmt = 0;
  for (let n = 0; n < 200 && o + 8 <= fileSize; n++) {
    const h = await readAt(fh, o, 8); if (h.length < 8) break;
    const id = h.toString('latin1', 0, 4), len = h.readUInt32LE(4);
    if (id === 'fmt ' && len >= 16) { const b = await readAt(fh, o + 8, 16); fmt = b.readUInt16LE(0); byteRate = b.readUInt32LE(8); }
    else if (id === 'data' && byteRate) r.duration = Math.min(len, fileSize - o - 8) / byteRate;
    else if (id === 'LIST' && len <= 1024 * 1024) {
      const b = await readAt(fh, o + 8, len);
      if (b.toString('latin1', 0, 4) === 'INFO') {
        for (let p = 4; p + 8 <= b.length;) {
          const k = b.toString('latin1', p, p + 4), l = b.readUInt32LE(p + 4), v = clean(b.toString('utf8', p + 8, Math.min(b.length, p + 8 + l)));
          if (k === 'INAM') r.title ||= v; else if (k === 'IART' && v && !r.artists.length) r.artists = [v]; else if (k === 'IPRD') r.album ||= v;
          else if (k === 'ICRD') r.year ??= year(v); else if (k === 'IGNR' && !r.genres.length) r.genres = genreText(v); else if ((k === 'ITRK' || k === 'IPRT') && r.track == null) r.track = num(v);
          p += 8 + l + (l & 1);
        }
      }
    } else if ((id === 'id3 ' || id === 'ID3 ') && len <= MAX_TAG) { const t = empty(); await id3At(fh, o + 8, t, wantPic); merge(r, t); }
    o += 8 + len + (len & 1);
  }
  r.codec = fmt === 1 || fmt === 3 || fmt === 0xfffe ? 'pcm' : fmt ? 'wav-' + fmt : '';
}
function merge(r, t) { // fill what r doesn't have from t
  for (const k of new Set([...Object.keys(r), ...Object.keys(t)])) {
    const a = r[k], b = t[k];
    if (b == null || b === '' || (Array.isArray(b) && !b.length) || b === false) continue;
    if (a == null || a === '' || (Array.isArray(a) && !a.length) || a === false) r[k] = b;
  }
}

// ---------- entry point ----------
async function read(file, { picture = false } = {}) {
  const fh = await fsp.open(file, 'r');
  try {
    const size = (await fh.stat()).size, r = empty();
    const head = await readAt(fh, 0, 12);
    let start = 0;
    if (head.toString('latin1', 0, 3) === 'ID3') start = await id3At(fh, 0, r, picture); // MP3, AAC, sometimes FLAC
    const at = start ? await readAt(fh, start, 12) : head;
    if (at.toString('latin1', 0, 4) === 'fLaC') { const t = empty(); await flac(fh, start, t, picture); merge(t, r); Object.assign(r, t); }
    else if (head.toString('latin1', 0, 4) === 'OggS') await ogg(fh, size, r, picture);
    else if (head.toString('latin1', 4, 8) === 'ftyp') await mp4(fh, size, r, picture);
    else if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') await wav(fh, size, r, picture);
    else {
      const v1 = await id3v1(fh, size, r);
      if (/\.mp3$/i.test(file) || (at[0] === 0xff && (at[1] & 0xe0) === 0xe0)) { r.codec ||= /\.aac$/i.test(file) ? 'aac' : 'mp3'; if (!r.duration) r.duration = await mp3Length(fh, start, size, v1); }
      else if (/\.aac$/i.test(file)) r.codec = 'aac';
    }
    if (r.duration != null && !(r.duration > 0 && r.duration < 7 * 86400)) r.duration = null;
    delete r.picFront;
    if (!picture) delete r.picture;
    return r;
  } finally { await fh.close(); }
}

module.exports = { read, GENRES };
