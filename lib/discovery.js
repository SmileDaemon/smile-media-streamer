'use strict';
// Discovery: what you watched, and what to watch next.
// 25. Recommendations: "Because you watched …", from your own library (genres, cast and ratings in the movie & show info)
// 27. Watch history and a "year in review": seconds actually watched per day per video, kept per user
//     (userdata[user].history = { 'YYYY-MM-DD': { videoId: seconds } }, last 400 days)
// server.js passes in what it owns as ctx; handle() returns true when it answered.

function createDiscovery(ctx) {
  const { send, getVideo, canSee, meta, save, ud, allVideos, infoCached, categoryOf } = ctx;
  const day = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const last = new Map(); // user -> { id, pos, at }
  const titleOf = v => meta[v.id]?.title || v.parsed?.display || v.name;
  const showOf = v => v.parsed && (v.parsed.season != null || v.parsed.episode != null) ? (meta[v.id]?.series || v.parsed.title) : null;
  let saveT = null;
  const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(() => save('userdata.json', ctx.userdata), 3000); };

  // Called by the PATCH /api/videos/:id route whenever a player reports its position (every ~5 s while playing).
  function onProgress(user, v, pos) {
    const now = Date.now(), prev = last.get(user);
    last.set(user, { id: v.id, pos, at: now });
    if (!prev || prev.id !== v.id) return;
    const dt = (now - prev.at) / 1000, dp = pos - prev.pos;
    if (dt <= 0 || dt > 120 || dp <= 0 || dp > dt * 2.5 + 3) return; // a jump or a pause, not watching
    const d = ud(user), h = d.history ||= {}, k = day(now);
    const rec = h[k] ||= {};
    rec[v.id] = Math.round((rec[v.id] || 0) + dp);
    const keys = Object.keys(h);
    if (keys.length > 400) for (const old of keys.sort().slice(0, keys.length - 400)) delete h[old];
    saveSoon();
  }

  // ---- 25. recommendations ----
  function recommend(session) {
    const d = ud(session.user), vids = allVideos().filter(v => canSee(session, v) && !meta[v.id]?.hidden && categoryOf(v) !== 'adult');
    const watchedIds = new Set(Object.entries(d.videos).filter(([id, x]) => {
      const dur = meta[id]?.duration; return x.watchedAt && (x.rating >= 3 || (dur ? x.position >= dur * 0.6 : x.position > 600));
    }).map(([id]) => id));
    const disliked = new Set(Object.entries(d.videos).filter(([, x]) => x.rating && x.rating <= 2).map(([id]) => id));
    const genre = new Map(), cast = new Map(), seed = new Map(); // weight per genre/actor; seed: genre/actor -> titles that gave it
    const add = (map, k, w, from) => { map.set(k, (map.get(k) || 0) + w); if (from) { const s = seed.get(k) || seed.set(k, new Map()).get(k); s.set(from, (s.get(from) || 0) + w); } };
    const seenKeys = new Set();
    for (const id of watchedIds) {
      const v = getVideo(id); if (!v) continue;
      const info = infoCached(v); if (!info) continue;
      const key = info.tmdbId || info.malId || titleOf(v);
      if (seenKeys.has(key)) continue; seenKeys.add(key); // a show counts once, not once per episode
      const w = 1 + Math.max(0, (d.videos[id].rating || 3) - 3) * 0.75;
      const from = showOf(v) || info.title || titleOf(v);
      for (const g of info.genres || []) add(genre, g.toLowerCase(), w, from);
      for (const c of (info.cast || []).slice(0, 5)) add(cast, c.name, w * 1.5, from);
    }
    if (!genre.size && !cast.size) return { items: [], reason: watchedIds.size ? 'nothing-to-compare' : 'watch-more' };
    // candidates: unwatched videos, one per show (its first unwatched episode)
    const byShow = new Map(), out = [];
    for (const v of vids) {
      if (watchedIds.has(v.id) || disliked.has(v.id) || (d.videos[v.id]?.position || 0) > 60) continue;
      const info = infoCached(v); if (!info) continue;
      const show = showOf(v);
      if (show) {
        const watchedThisShow = [...watchedIds].some(id => { const x = getVideo(id); return x && showOf(x) === show; });
        if (watchedThisShow) continue; // that's "Next up", not a recommendation
        const cur = byShow.get(show);
        const order = x => (x.parsed.season ?? 1) * 10000 + (x.parsed.episode ?? 0);
        if (cur && order(cur.v) <= order(v)) continue;
        byShow.set(show, { v, info });
      } else out.push({ v, info });
    }
    out.push(...byShow.values());
    const scored = out.map(({ v, info }) => {
      let score = 0; const reasons = new Map();
      for (const g of info.genres || []) { const w = genre.get(g.toLowerCase()) || 0; score += w; for (const [t, x] of seed.get(g.toLowerCase()) || []) reasons.set(t, (reasons.get(t) || 0) + x); }
      for (const c of (info.cast || []).slice(0, 8)) { const w = cast.get(c.name) || 0; score += w; for (const [t, x] of seed.get(c.name) || []) reasons.set(t, (reasons.get(t) || 0) + x * 1.5); }
      if (info.rating) score *= 0.8 + info.rating / 25; // well-rated titles first
      const because = [...reasons.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      return { id: v.id, score: +score.toFixed(2), because, show: showOf(v) };
    }).filter(x => x.score > 0.5).sort((a, b) => b.score - a.score);
    return { items: scored.slice(0, 18) };
  }

  // ---- 27. history and year in review ----
  function historyList(session, days) {
    const h = ud(session.user).history || {};
    return Object.keys(h).sort().reverse().slice(0, days).map(k => ({
      day: k,
      items: Object.entries(h[k]).map(([id, s]) => { const v = getVideo(id); return v && canSee(session, v) ? { id, seconds: s, title: titleOf(v), show: showOf(v) } : null; })
        .filter(Boolean).sort((a, b) => b.seconds - a.seconds),
    })).filter(x => x.items.length);
  }
  function yearReview(session, year) {
    const h = ud(session.user).history || {};
    const months = Array(12).fill(0), shows = new Map(), movies = new Map(), genres = new Map(), sections = new Map();
    let total = 0, daysWatched = 0, streak = 0, best = 0, prevDay = null, topDay = null;
    for (const k of Object.keys(h).filter(k => k.startsWith(year + '-')).sort()) {
      let dayTotal = 0;
      for (const [id, s] of Object.entries(h[k])) {
        const v = getVideo(id); if (!v || !canSee(session, v)) continue;
        dayTotal += s; total += s; months[+k.slice(5, 7) - 1] += s;
        const show = showOf(v);
        if (show) shows.set(show, (shows.get(show) || 0) + s); else movies.set(titleOf(v), (movies.get(titleOf(v)) || 0) + s);
        for (const g of infoCached(v)?.genres || []) genres.set(g, (genres.get(g) || 0) + s);
        const sec = categoryOf(v); sections.set(sec, (sections.get(sec) || 0) + s);
      }
      if (!dayTotal) continue;
      daysWatched++;
      if (!topDay || dayTotal > topDay.seconds) topDay = { day: k, seconds: dayTotal };
      const dd = new Date(k + 'T12:00:00');
      streak = prevDay && (dd - prevDay) / 864e5 < 1.5 ? streak + 1 : 1; best = Math.max(best, streak); prevDay = dd;
    }
    const top = (m, n = 5) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, seconds]) => ({ name, seconds }));
    const years = [...new Set(Object.keys(h).map(k => k.slice(0, 4)))].sort().reverse();
    return { year, years, total, daysWatched, longestStreak: best, topDay, months, topShows: top(shows), topMovies: top(movies), topGenres: top(genres), sections: top(sections, 3) };
  }

  async function handle(req, res, { url, p, method, session }) {
    if (p === '/api/discover/recommend' && method === 'GET') { send(res, 200, recommend(session)); return true; }
    if (p === '/api/discover/history' && method === 'GET') { send(res, 200, { days: historyList(session, Math.min(400, +url.searchParams.get('days') || 60)) }); return true; }
    if (p === '/api/discover/year' && method === 'GET') { send(res, 200, yearReview(session, String(+url.searchParams.get('year') || new Date().getFullYear()))); return true; }
    if (p === '/api/discover/history' && method === 'DELETE') { ud(session.user).history = {}; save('userdata.json', ctx.userdata); send(res, 200, { ok: true }); return true; }
    return false;
  }
  return { handle, onProgress };
}

module.exports = { createDiscovery };
