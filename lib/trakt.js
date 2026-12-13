'use strict';
// 28. Trakt and Letterboxd.
// Trakt (trakt.tv): every person links their own Trakt account with Trakt's device sign-in (a code entered on
// trakt.tv). Finished videos are scrobbled ("watched") and star ratings are synced (1–5 stars → 2–10 on Trakt).
// Trakt needs an app registered once by an admin (trakt.tv → Settings → Your API Apps): its Client ID (and Secret,
// for older apps: newer ones are public and have none, which device sign-in, refresh and revoke accept) live in config.trakt; each person's tokens in userdata[user].trakt. Both are only in the app's data folder.
// Letterboxd has no open API: GET /api/trakt/letterboxd.csv exports your watched movies in its import format.
const API = () => process.env.TRAKT_BASE || 'https://api.trakt.tv';
const OOB = 'urn:ietf:wg:oauth:2.0:oob';
const FINISHED = 0.9; // share of the video watched that counts as finished

function createTrakt(ctx) {
  const { send, readJson, config, ud, save, userdata, infoCached, meta, getVideo, userCanSee, categoryOf, isAdmin, allVideos } = ctx;
  const app = () => config.trakt || {};
  // the app's credentials for Trakt's sign-in calls; the secret only when the app has one
  const client = () => ({ client_id: app().clientId, ...(app().clientSecret ? { client_secret: app().clientSecret } : {}) });
  const pending = new Map(); // user -> { device_code, interval, expires, polling }
  const log = (...a) => console.log('[trakt]', ...a);

  async function call(pathname, { method = 'GET', body, token } = {}) {
    const r = await fetch(API() + pathname, {
      method, signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', 'trakt-api-version': '2', 'trakt-api-key': app().clientId || '',
        'user-agent': 'SmileMediaStreamer/1.4', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: r.status, json };
  }
  const saveUd = () => save('userdata.json', userdata);

  // A valid access token for this person (refreshed when it's about to run out), or null.
  async function tokenFor(user) {
    const t = ud(user).trakt; if (!t?.access_token) return null;
    if (t.expires_at && Date.now() < t.expires_at - 3600e3) return t.access_token;
    const r = await call('/oauth/token', { method: 'POST', body: { refresh_token: t.refresh_token, ...client(), redirect_uri: OOB, grant_type: 'refresh_token' } });
    if (r.status !== 200 || !r.json?.access_token) { log(`refresh failed for ${user} (${r.status})`); if (r.status === 401 || r.status === 400) { t.broken = true; saveUd(); } return null; }
    Object.assign(t, tokens(r.json), { broken: false }); saveUd();
    return t.access_token;
  }
  const tokens = j => ({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in || 86400) * 1000 });

  // TMDB entries in the info cache have no source field (only MyAnimeList / ThePornDB ones do).
  const fromTmdb = info => !!info && (info.source || 'tmdb') === 'tmdb' && !!info.tmdbId;
  // What Trakt should match a video to: { movie } or { show, episode }, from its movie & show info.
  function traktItem(v) {
    const info = infoCached(v), p = v.parsed || {}, ep = p.season != null || p.episode != null;
    const title = info?.title || meta[v.id]?.series || p.title, year = info?.year || p.year || undefined;
    const ids = fromTmdb(info) ? { tmdb: info.tmdbId } : {};
    if (ep) return { show: { title, ...(year ? { year } : {}), ids }, episode: { season: p.season ?? 1, number: p.episode ?? 1 } };
    return { movie: { title, ...(year ? { year } : {}), ids } };
  }
  const eligible = (user, v) => v && categoryOf(v) !== 'adult' && userCanSee(user, v); // Adult videos never go to Trakt

  // ---- hooks from server.js ----
  // Called on every progress save. Scrobbles once when the video passes 90%.
  async function onProgress(user, v, position) {
    const t = ud(user).trakt; if (!t?.access_token || t.scrobble === false || !eligible(user, v)) return;
    const dur = meta[v.id]?.duration || 0; if (!dur || position / dur < FINISHED) return;
    t.done ||= {};
    if (t.done[v.id] && Date.now() - t.done[v.id] < 6 * 3600e3) return; // already sent for this viewing
    t.done[v.id] = Date.now(); saveUd();
    try {
      const token = await tokenFor(user); if (!token) return;
      const r = await call('/scrobble/stop', { method: 'POST', token, body: { ...traktItem(v), progress: Math.min(100, Math.round(position / dur * 100)) } });
      if (r.status === 201 || r.status === 409) log(`${user}: watched ${v.name}`);
      else { log(`${user}: scrobble ${v.name} → ${r.status}`); if (r.status === 404) t.unmatched = [...new Set([v.id, ...(t.unmatched || [])])].slice(0, 50); }
      t.last = { at: Date.now(), ok: r.status === 201 || r.status === 409, what: v.name }; saveUd();
    } catch (e) { log(`${user}: ${e.message}`); }
  }
  // Called when someone rates (1–5) or clears a rating (0).
  async function onRating(user, v, stars) {
    const t = ud(user).trakt; if (!t?.access_token || t.ratings === false || !eligible(user, v)) return;
    try {
      const token = await tokenFor(user); if (!token) return;
      const it = traktItem(v), key = it.movie ? 'movies' : 'episodes';
      // Episodes are rated through their show: { shows: [{ ...show, seasons: [{ number, episodes: [{ number, rating }] }] }] }
      const body = it.movie ? { movies: [{ ...it.movie, ...(stars ? { rating: stars * 2 } : {}) }] }
        : { shows: [{ ...it.show, seasons: [{ number: it.episode.season, episodes: [{ number: it.episode.number, ...(stars ? { rating: stars * 2 } : {}) }] }] }] };
      const r = await call(stars ? '/sync/ratings' : '/sync/ratings/remove', { method: 'POST', token, body });
      log(`${user}: ${stars ? `rated ${v.name} ${stars * 2}/10` : `cleared rating of ${v.name}`} → ${r.status} (${key})`);
    } catch (e) { log(`${user}: ${e.message}`); }
  }

  // ---- Letterboxd CSV (movies you've finished) ----
  const csvCell = s => { s = String(s ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  function letterboxdCsv(user) {
    const d = ud(user).videos || {}, rows = [['Title', 'Year', 'tmdbID', 'WatchedDate', 'Rating']];
    for (const [id, x] of Object.entries(d)) {
      const v = getVideo(id); if (!v || !eligible(user, v)) continue;
      const p = v.parsed || {}; if (p.season != null || p.episode != null) continue; // movies only
      const dur = meta[id]?.duration || 0, done = dur && (x.position || 0) / dur >= FINISHED;
      if (!done && !x.rating) continue;
      const info = infoCached(v);
      if (info && info.type && info.type !== 'movie') continue;
      rows.push([info?.title || meta[id]?.title || p.title, info?.year || p.year || '', fromTmdb(info) ? info.tmdbId : '',
        done && x.watchedAt ? new Date(x.watchedAt).toISOString().slice(0, 10) : '', x.rating || '']);
    }
    return rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  }

  async function poll(user) {
    const pd = pending.get(user); if (!pd || pd.polling) return;
    pd.polling = true;
    try {
      while (pending.get(user) === pd && Date.now() < pd.expires) {
        await new Promise(r => setTimeout(r, pd.interval * 1000));
        const r = await call('/oauth/device/token', { method: 'POST', body: { code: pd.device_code, ...client() } });
        if (r.status === 200 && r.json?.access_token) {
          const t = ud(user).trakt = { ...tokens(r.json), scrobble: true, ratings: true };
          const me = await call('/users/settings', { token: t.access_token }).catch(() => null);
          t.username = me?.json?.user?.username || '';
          saveUd(); pending.delete(user); log(`${user} linked Trakt account ${t.username}`);
          return;
        }
        if (r.status === 429) pd.interval += 1;
        else if (r.status !== 400) { pd.error = { 404: 'The code wasn’t recognised.', 409: 'That code was already used.', 410: 'The code expired. Try again.', 418: 'You declined on trakt.tv.' }[r.status] || `Trakt error ${r.status}`; return; }
      }
      if (pending.get(user) === pd) pd.error = 'The code expired. Try again.';
    } catch (e) { pd.error = e.message; } finally { pd.polling = false; }
  }

  const status = user => {
    const t = ud(user).trakt, pd = pending.get(user);
    return { configured: !!app().clientId, linked: !!t?.access_token, username: t?.username || '', broken: !!t?.broken,
      scrobble: t?.scrobble !== false, ratings: t?.ratings !== false, last: t?.last || null,
      pending: pd && !pd.error ? { user_code: pd.user_code, verification_url: pd.verification_url, expires: pd.expires } : null, error: pd?.error || null };
  };

  async function handle(req, res, { p, method, session }) {
    if (!p.startsWith('/api/trakt')) return false;
    const user = session.user;
    if (p === '/api/trakt' && method === 'GET') { send(res, 200, status(user)); return true; }
    if (p === '/api/trakt/app' && method === 'POST') { // admin: the Trakt app's Client ID (+ Secret, if it has one)
      if (!isAdmin(user)) { send(res, 403, { error: 'Only an admin can do that.' }); return true; }
      const b = await readJson(req), clientId = String(b.clientId || '').trim(), clientSecret = String(b.clientSecret || '').trim();
      if (!clientId && !clientSecret) { delete config.trakt; save('config.json', config); send(res, 200, status(user)); return true; }
      // Trakt's IDs have changed format over time (older apps: 64 hex characters), so accept any plain token
      const TOKEN = /^[A-Za-z0-9_-]{8,200}$/;
      if (!TOKEN.test(clientId)) { send(res, 400, { error: 'That doesn’t look like a Trakt Client ID. Copy it from trakt.tv → Settings → Your API Apps.' }); return true; }
      if (clientSecret && !TOKEN.test(clientSecret)) { send(res, 400, { error: 'That doesn’t look like a Trakt Client Secret. New Trakt apps don’t have one: leave it empty.' }); return true; }
      config.trakt = { clientId, ...(clientSecret ? { clientSecret } : {}) }; save('config.json', config);
      send(res, 200, status(user)); return true;
    }
    if (p === '/api/trakt/connect' && method === 'POST') {
      if (!app().clientId) { send(res, 400, { error: 'An admin needs to add the Trakt app’s keys first.' }); return true; }
      const r = await call('/oauth/device/code', { method: 'POST', body: { client_id: app().clientId } });
      if (r.status !== 200 || !r.json?.device_code) { send(res, 502, { error: r.status === 401 || r.status === 403 ? 'Trakt rejected the app’s Client ID.' : `Trakt error ${r.status}` }); return true; }
      pending.set(user, { device_code: r.json.device_code, user_code: r.json.user_code, verification_url: r.json.verification_url, interval: r.json.interval || 5, expires: Date.now() + (r.json.expires_in || 600) * 1000 });
      poll(user);
      send(res, 200, status(user)); return true;
    }
    if (p === '/api/trakt/cancel' && method === 'POST') { pending.delete(user); send(res, 200, status(user)); return true; }
    if (p === '/api/trakt/options' && method === 'POST') {
      const t = ud(user).trakt, b = await readJson(req);
      if (t) { if ('scrobble' in b) t.scrobble = !!b.scrobble; if ('ratings' in b) t.ratings = !!b.ratings; saveUd(); }
      send(res, 200, status(user)); return true;
    }
    if (p === '/api/trakt/disconnect' && method === 'POST') {
      const t = ud(user).trakt;
      if (t?.access_token) call('/oauth/revoke', { method: 'POST', body: { token: t.access_token, ...client() } }).catch(() => {});
      delete ud(user).trakt; saveUd(); pending.delete(user);
      send(res, 200, status(user)); return true;
    }
    if (p === '/api/trakt/letterboxd.csv' && method === 'GET') {
      send(res, 200, letterboxdCsv(user), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="letterboxd-import.csv"' });
      return true;
    }
    return false;
  }
  return { handle, onProgress, onRating, letterboxdCsv };
}

module.exports = { createTrakt };
