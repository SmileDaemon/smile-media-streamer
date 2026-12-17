'use strict';
// Library and info extras:
//  9. Missing episodes: a show's seasons compared with TMDB
// 10. Quality: resolution / HDR / codec of every file (background ffprobe), for badges and search filters
// 12. New-episode alerts: tell people when a new episode of a show they watch appears
// 13. Automatic tags: genres, decade and main cast from movie & show info (opt-in, admin)
// 14. Trailers: the best YouTube trailer from TMDB
// server.js passes in what it owns as ctx; handle() returns true when it answered.
const { spawn } = require('child_process');

function createLibraryExtras(ctx) {
  const { send, readJson, getVideo, canSee, meta, save, config, getFfmpeg, mediaInfo, sendTo, ud, allVideos, isAdmin, broadcast,
    infoFor, infoCached, tmdbLib, normTag, userCanSee, users } = ctx;
  const normShow = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const showOf = v => v.parsed && (v.parsed.season != null || v.parsed.episode != null) ? normShow(meta[v.id]?.series || v.parsed.title) : null;

  // ---------------- 10. quality (background probing) ----------------
  const QV = 2; // quality record version: 2 added the sound (channels, Atmos/DTS/TrueHD); older records are probed again
  const qualityOf = m => m.quality ? { w: m.quality.w, h: m.quality.h, codec: m.quality.codec, hdr: m.quality.hdr, label: m.quality.label, a: m.quality.a || null } : null;
  // the main sound track: layout (2.0 / 5.1 / 7.1) and format (Atmos, DTS-HD MA, TrueHD, DD+, …)
  function audioInfo(s) {
    if (!s) return null;
    const n = +s.channels || 0, prof = String(s.profile || ''), codec = String(s.codec_name || '');
    const ch = n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 2 ? '2.0' : n === 1 ? '1.0' : n ? `${n}ch` : null;
    const atmos = /atmos/i.test(prof) || /atmos/i.test(s.tags?.title || '');
    const dtsx = /DTS:X|DTS-X/i.test(prof);
    const fmt = codec === 'truehd' ? 'TrueHD' : codec === 'eac3' ? 'DD+' : codec === 'ac3' ? 'DD' : codec === 'dts' ? (dtsx ? 'DTS:X' : /MA/.test(prof) ? 'DTS-HD MA' : /HRA|HD/.test(prof) ? 'DTS-HD' : 'DTS')
      : { aac: 'AAC', flac: 'FLAC', opus: 'Opus', mp3: 'MP3', vorbis: 'Vorbis', pcm_s16le: 'PCM', pcm_s24le: 'PCM', alac: 'ALAC', wmav2: 'WMA' }[codec] || codec.toUpperCase();
    return { ch, fmt, codec, atmos };
  }
  function label(w, h) {
    if (!w || !h) return null;
    if (w >= 3200 || h >= 2000) return '4K';
    if (w >= 1800 || h >= 1000) return '1080p';
    if (w >= 1200 || h >= 700) return '720p';
    return 'SD';
  }
  function probeQuality(ffprobe, file) {
    return new Promise(resolve => {
      const p = spawn(ffprobe, ['-v', 'quiet', '-print_format', 'json',
        '-show_entries', 'stream=codec_type,codec_name,profile,width,height,color_transfer,color_primaries,channels,side_data_list:stream_tags=title:stream_disposition=default,attached_pic:format=duration', file], { windowsHide: true });
      let out = '';
      const t = setTimeout(() => p.kill(), 20000);
      p.stdout.on('data', d => { out += d; });
      p.on('error', () => { clearTimeout(t); resolve(null); });
      p.on('close', () => {
        clearTimeout(t);
        let j; try { j = JSON.parse(out); } catch { return resolve(null); }
        const streams = j.streams || [];
        const s = streams.find(x => x.codec_type === 'video' && !x.disposition?.attached_pic);
        const auds = streams.filter(x => x.codec_type === 'audio');
        const a = audioInfo(auds.find(x => x.disposition?.default) || auds[0]);
        if (!s) return resolve({ none: true, a, duration: +j.format?.duration || null });
        const transfer = s.color_transfer || '';
        const dv = (s.side_data_list || []).some(x => /DOVI|Dolby Vision/i.test(x.side_data_type || ''));
        const hdr = /smpte2084/.test(transfer) ? (dv ? 'Dolby Vision' : 'HDR10') : /arib-std-b67/.test(transfer) ? 'HLG' : dv ? 'Dolby Vision' : null;
        const codec = { hevc: 'HEVC', h264: 'H.264', av1: 'AV1', vp9: 'VP9', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2', vc1: 'VC-1', wmv3: 'WMV' }[s.codec_name] || (s.codec_name || '').toUpperCase();
        resolve({ w: s.width || 0, h: s.height || 0, codec, hdr, label: label(s.width, s.height), a, duration: +j.format?.duration || null });
      });
    });
  }
  let qJob = null;
  async function qualityPass() {
    if (qJob) return;
    const f = getFfmpeg(), ffprobe = f && mediaInfo.ffprobePath(f.path);
    if (!ffprobe) return;
    const todo = allVideos().filter(v => { const q = meta[v.id]?.quality; return !q || q.mtime !== v.mtime || (q.v || 1) < QV; });
    if (!todo.length) return;
    qJob = { total: todo.length, done: 0 };
    let batch = {};
    const flush = () => { if (Object.keys(batch).length) { broadcast('quality', { updates: batch }); batch = {}; save('meta.json', meta); } };
    try {
      for (const v of todo) {
        if (!getVideo(v.id)) continue;
        const r = await probeQuality(ffprobe, v.path);
        const rec = meta[v.id] ||= {};
        rec.quality = r && !r.none ? { w: r.w, h: r.h, codec: r.codec, hdr: r.hdr, label: r.label, a: r.a, mtime: v.mtime, v: QV } : { none: true, a: r?.a || null, mtime: v.mtime, v: QV };
        if (r?.duration && !rec.duration) rec.duration = r.duration;
        batch[v.id] = qualityOf(rec);
        qJob.done++;
        if (qJob.done % 25 === 0) flush();
        await new Promise(res => setTimeout(res, 40)); // keep the disk responsive for playback
      }
    } finally { flush(); console.log(`[quality] read the picture details of ${qJob.done} file(s)`); qJob = null; }
  }

  // ---------------- 12. new-episode alerts ----------------
  let known = null; // ids seen so far
  function checkNewEpisodes() {
    const vids = allVideos();
    if (!known) { known = new Set(vids.map(v => v.id)); return; } // first look: remember, don't announce
    const fresh = vids.filter(v => !known.has(v.id));
    for (const v of vids) known.add(v.id);
    const eps = fresh.filter(showOf);
    if (!eps.length) return;
    // which shows each user watches: any episode with a watch time
    const byShow = new Map(); for (const v of vids) { const s = showOf(v); if (s) (byShow.get(s) || byShow.set(s, []).get(s)).push(v.id); }
    for (const user of Object.keys(users)) {
      const d = ud(user);
      if (d.prefs?.newEpisodeAlerts === false) continue;
      const watched = new Set(Object.entries(d.videos).filter(([, x]) => x.watchedAt).map(([id]) => id));
      for (const v of eps) {
        const show = showOf(v);
        if (!(byShow.get(show) || []).some(id => id !== v.id && watched.has(id))) continue;
        if (!userCanSee(user, v)) continue;
        const p = v.parsed;
        const notice = { id: v.id, show: meta[v.id]?.series || p.title, code: p.season != null ? `S${String(p.season).padStart(2, '0')}E${String(p.episode ?? 0).padStart(2, '0')}` : p.episode != null ? `Episode ${p.episode}` : '',
          title: meta[v.id]?.title || p.display || v.name, at: Date.now() };
        d.notices = [notice, ...(d.notices || []).filter(n => n.id !== v.id)].slice(0, 50);
        sendTo(c => c.user === user, 'newepisode', notice);
      }
    }
    save('userdata.json', ctx.userdata);
  }

  // ---------------- 13. automatic tags ----------------
  const at = () => { const a = config.autoTags ||= { enabled: false }; a.kinds ||= { genres: true, decade: true, cast: true }; return a; };
  let tagJob = null;
  function tagsFromInfo(info, extraGenres) {
    const k = at().kinds, out = [];
    if (k.genres) for (const g of [...(info.genres || []), ...(extraGenres || [])]) out.push(...String(g).split(/\s*&\s*/)); // "Action & Adventure" -> two tags
    if (k.decade && info.year) out.push(`${Math.floor(info.year / 10) * 10}s`);
    if (k.cast) for (const c of (info.cast || []).slice(0, 3)) out.push(c.name);
    return [...new Set(out.map(normTag).filter(Boolean))];
  }
  // Anime matched on TMDB only gets "Animation": its MyAnimeList genres and themes are much more useful (needs a MAL Client ID)
  async function malGenres(v, info) {
    if (!at().kinds.genres || ctx.categoryOf(v) !== 'anime' || info.source === 'mal' || !config.malClientId || !ctx.malLib) return null;
    const rec = meta[v.id] ||= {};
    if (rec.malGenres && Date.now() - (rec.malGenres.at || 0) < 30 * 864e5) return rec.malGenres.list;
    try {
      const m = await ctx.malLib.lookup(config.malClientId, info.type === 'tv' ? 'tv' : 'movie', info.title || v.parsed?.title, info.year);
      rec.malGenres = { list: (m?.genres || []).slice(0, 8), at: Date.now() };
    } catch { rec.malGenres = { list: [], at: Date.now() }; }
    return rec.malGenres.list;
  }
  function applyTags(v, info, extraGenres) {
    const rec = meta[v.id] ||= {};
    const auto = info ? tagsFromInfo(info, extraGenres) : [];
    const prevAuto = new Set(rec.autoTagsAdded || []);
    const manual = (rec.tags || []).filter(t => !prevAuto.has(t)); // tags someone added themselves stay
    const added = auto.filter(t => !manual.includes(t));
    const next = [...new Set([...manual, ...added])].sort().slice(0, 100);
    const changed = JSON.stringify(next) !== JSON.stringify(rec.tags || []);
    rec.tags = next; if (added.length) rec.autoTagsAdded = added; else delete rec.autoTagsAdded;
    if (!rec.tags.length) delete rec.tags;
    return changed;
  }
  async function tagPass(lookUp) {
    if (tagJob) return;
    tagJob = { done: 0, total: 0, changed: 0 };
    try {
      const vids = allVideos().filter(v => ctx.categoryOf(v) !== 'adult');
      tagJob.total = vids.length;
      for (const v of vids) {
        let info = infoCached(v);
        if (!info && lookUp && at().enabled) { try { info = await infoFor(v); } catch {} await new Promise(r => setTimeout(r, 300)); }
        const extra = info && at().enabled && lookUp ? await malGenres(v, info) : meta[v.id]?.malGenres?.list;
        if (at().enabled ? (info && applyTags(v, info, extra)) : (meta[v.id]?.autoTagsAdded && applyTags(v, null))) tagJob.changed++;
        tagJob.done++;
      }
      if (tagJob.changed) { save('meta.json', meta); broadcast('library', { reason: 'tags' }); }
      console.log(`[tags] ${at().enabled ? 'added tags from movie & show info to' : 'removed automatic tags from'} ${tagJob.changed} video(s)`);
    } finally { tagJob = null; }
  }

  // ---------------- 9. missing episodes: TMDB, or AniList for anime ----------------
  // AniList (no key needed) lists each anime season as its own entry, linked by "SEQUEL": season N = the Nth TV entry.
  const ANI_FIELDS = 'id format episodes status nextAiringEpisode { episode airingAt } title { romaji english } startDate { year }';
  async function anilist(query, variables) {
    const r = await fetch('https://graphql.anilist.co', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15000) });
    if (r.status === 429) throw new Error('AniList is busy (too many requests). Try again in a minute.');
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.data) throw new Error(j?.errors?.[0]?.message || `AniList answered ${r.status}`);
    return j.data;
  }
  async function anilistSeasons(title, year) {
    const q = `query ($s: String) { Page(perPage: 8) { media(search: $s, type: ANIME, format_in: [TV, TV_SHORT, ONA]) { ${ANI_FIELDS} relations { edges { relationType node { id type format } } } } } }`;
    const list = (await anilist(q, { s: title })).Page.media || [];
    if (!list.length) return null;
    let cur = (year && list.find(m => m.startDate?.year === year)) || list[0];
    // go back to the first season (PREQUEL), then forward (SEQUEL)
    const one = `query ($id: Int) { Media(id: $id) { ${ANI_FIELDS} relations { edges { relationType node { id type format } } } } }`;
    const tv = e => e.node.type === 'ANIME' && ['TV', 'TV_SHORT', 'ONA'].includes(e.node.format);
    for (let i = 0; i < 8; i++) { const pre = (cur.relations?.edges || []).find(e => e.relationType === 'PREQUEL' && tv(e)); if (!pre) break; cur = (await anilist(one, { id: pre.node.id })).Media; }
    const seasons = [cur];
    for (let i = 0; i < 12; i++) { const nx = (seasons.at(-1).relations?.edges || []).find(e => e.relationType === 'SEQUEL' && tv(e)); if (!nx) break; seasons.push((await anilist(one, { id: nx.node.id })).Media); }
    return { title: cur.title?.english || cur.title?.romaji, id: cur.id, seasons };
  }
  // eps: a show's episodes in the library → { show, source, seasons:[{season, aired, have, missing, upcoming}], missingTotal } or { unsupported, reason }
  async function missingFor(eps) {
    const anime = eps.some(v => ctx.categoryOf(v) === 'anime');
    const have = new Set(eps.map(v => `${v.parsed.season ?? 1}x${v.parsed.episode}`));
    let info = null; try { info = await infoFor(eps[0]); } catch {}
    if (anime || info?.source === 'mal') {
      const name = meta[eps[0].id]?.series || info?.title || eps[0].parsed.title;
      const a = await anilistSeasons(name, info?.year);
      if (!a) return { unsupported: true, reason: `“${name}” wasn’t found on AniList.` };
      const seasons = a.seasons.map((s, i) => {
        const aired = s.status === 'FINISHED' ? (s.episodes || 0) : s.nextAiringEpisode ? s.nextAiringEpisode.episode - 1 : (s.status === 'NOT_YET_RELEASED' ? 0 : s.episodes || 0);
        const missing = [];
        for (let e = 1; e <= aired; e++) if (!have.has(`${i + 1}x${e}`)) missing.push({ episode: e, name: '', airDate: null });
        const upcoming = s.nextAiringEpisode ? [{ episode: s.nextAiringEpisode.episode, name: '', airDate: new Date(s.nextAiringEpisode.airingAt * 1000).toISOString().slice(0, 10) }] : [];
        return { season: i + 1, aired, have: aired - missing.length, missing, upcoming, title: s.title?.english || s.title?.romaji };
      });
      return { show: a.title, source: 'anilist', seasons, missingTotal: seasons.reduce((n, s) => n + s.missing.length, 0) };
    }
    if (!config.tmdbKey) return { unsupported: true, needsKey: true, reason: 'Add a TMDB API key in Settings → Movie & show info first.' };
    if (!info || info.type !== 'tv' || !info.tmdbId) return { unsupported: true, reason: 'This show wasn’t found on TMDB. Use “Wrong match?” on an episode’s details screen.' };
    const today = new Date().toISOString().slice(0, 10), out = [];
    for (const s of await tmdbLib.seasonList(config.tmdbKey, info.tmdbId)) {
      const list = await tmdbLib.season(config.tmdbKey, info.tmdbId, s.season);
      const aired = list.filter(e => e.airDate && e.airDate <= today);
      const missing = aired.filter(e => !have.has(`${s.season}x${e.episode}`));
      out.push({ season: s.season, aired: aired.length, have: aired.length - missing.length, missing, upcoming: list.filter(e => !e.airDate || e.airDate > today).slice(0, 3) });
    }
    return { show: info.title, source: 'tmdb', tmdbId: info.tmdbId, seasons: out, missingTotal: out.reduce((a, s) => a + s.missing.length, 0) };
  }
  // the overview: every show, checked in the background (results kept in <data>\missing-episodes.json)
  const MISSING_FILE = require('path').join(ctx.DATA, 'missing-episodes.json');
  let missingAll = (() => { try { return JSON.parse(require('fs').readFileSync(MISSING_FILE, 'utf8')); } catch { return { at: 0, shows: [] }; } })();
  let missingJob = null;
  function showsInLibrary() {
    const byShow = new Map();
    for (const v of allVideos()) { const s = showOf(v); if (s && ctx.categoryOf(v) !== 'adult') (byShow.get(s) || byShow.set(s, []).get(s)).push(v); }
    return byShow;
  }
  async function missingPass() {
    if (missingJob) return;
    const shows = [...showsInLibrary()];
    missingJob = { done: 0, total: shows.length };
    const results = [];
    try {
      for (const [key, eps] of shows) {
        try {
          const r = await missingFor(eps);
          results.push({ key, name: meta[eps[0].id]?.series || r.show || eps[0].parsed.title, ids: eps.map(v => v.id), ...(r.unsupported ? { unsupported: true, reason: r.reason }
            : { source: r.source, missingTotal: r.missingTotal, seasons: r.seasons.map(s => ({ season: s.season, aired: s.aired, have: s.have, missing: s.missing.map(e => ({ episode: e.episode, name: e.name, airDate: e.airDate })), next: s.upcoming[0]?.airDate || null })) }) });
        } catch (e) { results.push({ key, name: eps[0].parsed.title, ids: eps.map(v => v.id), error: e.message }); }
        missingJob.done++;
        if (missingJob.done % 5 === 0) broadcast('missing', { progress: missingJob.done / missingJob.total });
        await new Promise(r => setTimeout(r, 700)); // stay well inside TMDB / AniList rate limits
      }
      missingAll = { at: Date.now(), shows: results };
      try { require('fs').writeFileSync(MISSING_FILE, JSON.stringify(missingAll)); } catch {}
      console.log(`[missing] checked ${results.length} shows: ${results.reduce((n, s) => n + (s.missingTotal || 0), 0)} aired episode(s) not in the library`);
    } finally { missingJob = null; broadcast('missing', { done: true }); }
  }

  // ---------------- timers ----------------
  setTimeout(() => { checkNewEpisodes(); qualityPass(); }, 20e3).unref();
  setInterval(() => { checkNewEpisodes(); qualityPass(); if (at().enabled) tagPass(false); }, 90e3).unref();
  // the missing-episodes overview refreshes itself once a week (only when there is movie & show info to compare with)
  setInterval(() => { if (!missingJob && Date.now() - missingAll.at > 7 * 864e5 && (config.tmdbKey || missingAll.at) && showsInLibrary().size) missingPass().catch(() => {}); }, 3600e3).unref();
  ctx.onBroadcast('library', d => { if (d?.reason !== 'tags') setTimeout(() => { checkNewEpisodes(); qualityPass(); }, 2000); });

  async function handle(req, res, { url, p, method, session }) {
    let m;
    const seeVideo = id => { const v = getVideo(id); return v && canSee(session, v) ? v : null; };

    // 9. missing episodes of a show (ids: the show's episodes in the library)
    if (p === '/api/library/missing' && method === 'GET') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(x => /^[a-f0-9]{16}$/.test(x));
      const eps = ids.map(seeVideo).filter(Boolean);
      if (!eps.length) { send(res, 400, { error: 'No episodes.' }); return true; }
      try { const r = await missingFor(eps); send(res, r.needsKey ? 400 : 200, r.needsKey ? { error: r.reason, needsKey: true } : r); }
      catch (e) { send(res, 502, { error: e.message }); }
      return true;
    }
    // 9. the overview across all shows (only the shows this user can see)
    if (p === '/api/library/missing-all' && method === 'GET') {
      // episodes are looked up by show now (ids change when files are renamed or moved)
      const byKey = showsInLibrary();
      const shows = missingAll.shows.map(s => ({ ...s, ids: (byKey.get(s.key) || []).map(v => v.id).filter(id => seeVideo(id)) })).filter(s => s.ids.length);
      send(res, 200, { at: missingAll.at, running: missingJob ? { ...missingJob } : null, shows }); return true;
    }
    if (p === '/api/library/missing-all' && method === 'POST') {
      if (!ctx.canEditShared(session.user)) { send(res, 403, { error: "Your account can't do that." }); return true; }
      if (!missingJob) missingPass().catch(e => console.warn(`[missing] ${e.message}`));
      send(res, 202, { running: true }); return true;
    }
    // 16. overnight "quality check" job: read a file's picture and sound details again
    if (p === '/api/library/quality/recheck' && method === 'POST') {
      const { ids = [] } = await readJson(req);
      let n = 0; for (const id of ids) { const v = seeVideo(id); if (v && meta[v.id]?.quality) { delete meta[v.id].quality; n++; } }
      if (n) { save('meta.json', meta); setTimeout(qualityPass, 500); }
      send(res, 200, { ok: true, count: n }); return true;
    }

    // 14. trailer
    if ((m = /^\/api\/info\/([a-f0-9]{16})\/trailer$/.exec(p)) && method === 'GET') {
      const v = seeVideo(m[1]); if (!v) { send(res, 404, { error: 'Video not found.' }); return true; }
      if (!config.tmdbKey) { send(res, 200, { none: true, reason: 'Needs a TMDB API key.' }); return true; }
      const info = infoCached(v);
      if (!info || info.source === 'mal' || !info.tmdbId) { send(res, 200, { none: true, reason: 'Trailers come from TMDB; this video has no TMDB match.' }); return true; }
      const rec = meta[v.id] ||= {};
      try {
        const t = await tmdbLib.trailer(config.tmdbKey, info.type === 'tv' ? 'tv' : 'movie', info.tmdbId);
        send(res, 200, t ? { url: `https://www.youtube.com/watch?v=${encodeURIComponent(t.key)}`, name: t.name } : { none: true, reason: 'TMDB has no trailer for it.' });
      } catch (e) { send(res, 502, { error: e.message }); }
      void rec; return true;
    }

    // 10. quality progress
    if (p === '/api/library/quality' && method === 'GET') { send(res, 200, qJob ? { running: true, ...qJob } : { running: false }); return true; }

    // 12. new-episode alerts (per user)
    if (p === '/api/library/notices' && method === 'GET') { const d = ud(session.user); send(res, 200, { notices: (d.notices || []).filter(n => seeVideo(n.id)), enabled: d.prefs?.newEpisodeAlerts !== false }); return true; }
    if (p === '/api/library/notices' && method === 'POST') {
      const b = await readJson(req), d = ud(session.user);
      if ('enabled' in b) d.prefs.newEpisodeAlerts = !!b.enabled;
      if (b.clear) d.notices = [];
      if (b.dismiss) d.notices = (d.notices || []).filter(n => n.id !== b.dismiss);
      save('userdata.json', ctx.userdata);
      send(res, 200, { notices: (d.notices || []).filter(n => seeVideo(n.id)), enabled: d.prefs.newEpisodeAlerts !== false }); return true;
    }

    // 13. automatic tags (admin)
    if (p === '/api/library/autotags' && method === 'GET') { send(res, 200, { ...at(), running: tagJob ? { ...tagJob } : null, hasKey: !!config.tmdbKey, viaLogin: !config.tmdbKey && require('./mediadb').on(), hasMalKey: !!config.malClientId }); return true; }
    if (p === '/api/library/autotags' && method === 'POST') {
      if (!isAdmin(session.user)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      const b = await readJson(req);
      if ('enabled' in b) { at().enabled = !!b.enabled; save('config.json', config); }
      if (b.kinds && typeof b.kinds === 'object') { for (const k of ['genres', 'decade', 'cast']) if (k in b.kinds) at().kinds[k] = !!b.kinds[k]; save('config.json', config); }
      if (tagJob) { send(res, 409, { error: 'Already updating tags. Try again in a moment.', ...at() }); return true; }
      tagPass(!!b.lookUp && at().enabled).catch(e => console.warn(`[tags] ${e.message}`));
      send(res, 202, { ...at() }); return true;
    }
    return false;
  }

  return { handle, qualityOf };
}

module.exports = { createLibraryExtras };
