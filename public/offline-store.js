// Saving videos on this device for offline viewing (phones and tablets).
//
// Videos are fetched from the server in 16 MB pieces and kept in the browser's Cache Storage under
// /offline-media/<id>/…, together with a small description and the thumbnail. The service worker
// (sw.js) serves them back to the <video> element, including the byte ranges phones ask for, so
// they play with no connection at all. Saving in pieces means a download that stops (screen off,
// lost signal) picks up where it left off instead of starting over.
//
// Needs a "secure" address: the Tailscale HTTPS address (https://<pc>.<tailnet>.ts.net) or localhost.
// Over a plain http:// home-network address browsers don't allow it.
(function () {
  const CACHE = 'svv-media';
  const CHUNK = 16 * 1024 * 1024;
  const base = id => `/offline-media/${id}`;
  const supported = !!(window.caches && window.isSecureContext && 'serviceWorker' in navigator && window.ReadableStream);
  const listeners = new Set();
  const active = new Map(); // id -> { progress, controller, title }
  const emit = (id, info) => listeners.forEach(f => { try { f(id, info); } catch {} });

  async function open() { return caches.open(CACHE); }
  async function readJson(cache, url) { const r = await cache.match(url); return r ? r.json() : null; }
  async function writeJson(cache, url, obj) { await cache.put(url, new Response(JSON.stringify(obj), { headers: { 'Content-Type': 'application/json' } })); }

  async function list() {
    if (!supported) return [];
    const cache = await open();
    const keys = await cache.keys();
    const out = [];
    for (const k of keys) {
      const u = new URL(k.url);
      if (!/^\/offline-media\/[a-f0-9]{16}\/meta$/.test(u.pathname)) continue;
      const m = await readJson(cache, u.pathname);
      if (m) out.push({ ...m, downloading: active.has(m.id), progress: active.get(m.id)?.progress ?? (m.done ? 1 : m.partsDone / m.parts) });
    }
    return out.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  }
  async function get(id) { if (!supported) return null; const m = await readJson(await open(), `${base(id)}/meta`); return m && { ...m, downloading: active.has(id), progress: active.get(id)?.progress ?? (m.done ? 1 : m.partsDone / m.parts) }; }

  // v: a video from /api/videos. variant: 'phone' (the smaller 720p copy) or 'original'.
  async function save(v, variant = 'original') {
    if (!supported) throw new Error('This browser can’t save videos here. Open the app through its Tailscale HTTPS address.');
    if (active.has(v.id)) return;
    const controller = new AbortController();
    const job = { progress: 0, controller, title: v.title };
    active.set(v.id, job);
    try { await navigator.storage?.persist?.(); } catch {} // ask the browser not to clear it when space runs low
    const cache = await open();
    const src = `/download/${v.id}?offline=1${variant === 'phone' ? '&variant=phone' : ''}`;
    try {
      let m = await readJson(cache, `${base(v.id)}/meta`);
      if (m && m.variant !== variant) { await clear(cache, v.id); m = null; }
      // first piece tells us the total size (Content-Range: bytes 0-…/total)
      let total = m?.size;
      if (!m) {
        const head = await fetch(src, { headers: { Range: 'bytes=0-0' }, credentials: 'same-origin', signal: controller.signal });
        if (!head.ok) throw new Error(head.status === 401 ? 'Sign in again first.' : head.status === 403 ? 'This video can’t be saved for offline viewing.' : `The server said ${head.status}.`);
        total = +((head.headers.get('Content-Range') || '').split('/')[1]) || +head.headers.get('Content-Length');
        if (!total) throw new Error('The server didn’t say how big the file is.');
        const est = await navigator.storage?.estimate?.().catch(() => null);
        if (est && est.quota && est.quota - est.usage < total * 1.05) throw new Error(`Not enough space on this device (needs ${fmt(total)}, ${fmt(est.quota - est.usage)} free for this app).`);
        m = { id: v.id, title: v.title, sub: subtitle(v), category: v.category, duration: v.duration || null, variant,
          type: variant === 'phone' ? 'video/mp4' : (head.headers.get('Content-Type') || 'video/mp4'), ext: variant === 'phone' ? 'mp4' : v.ext,
          size: total, chunk: CHUNK, parts: Math.ceil(total / CHUNK), partsDone: 0, done: false, savedAt: Date.now() };
        if (v.hasThumb) try { const t = await fetch(`/thumb/${v.id}`, { credentials: 'same-origin', signal: controller.signal }); if (t.ok) { await cache.put(`${base(v.id)}/thumb`, t); m.thumb = true; } } catch {}
        await writeJson(cache, `${base(v.id)}/meta`, m);
      }
      emit(v.id, { progress: m.partsDone / m.parts });
      for (let i = m.partsDone; i < m.parts; i++) {
        const start = i * CHUNK, end = Math.min(total, start + CHUNK) - 1;
        let r, tries = 0;
        for (;;) { // a few retries for a flaky connection
          try {
            r = await fetch(src, { headers: { Range: `bytes=${start}-${end}` }, credentials: 'same-origin', signal: controller.signal });
            if (r.status !== 206) throw new Error(r.status === 200 ? 'The server ignored the byte range.' : `The server said ${r.status}.`);
            const range = /bytes (\d+)-(\d+)\/(\d+)/.exec(r.headers.get('Content-Range') || '');
            if (range && +range[3] !== total) throw Object.assign(new Error('The file changed on the PC while it was being saved. Start again.'), { fatal: true });
            const buf = await r.arrayBuffer();
            if (buf.byteLength !== end - start + 1) throw new Error('A piece arrived incomplete.');
            await cache.put(`${base(v.id)}/part/${i}`, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } }));
            break;
          } catch (e) {
            if (controller.signal.aborted || e.fatal || ++tries > 4) throw e;
            await new Promise(res => setTimeout(res, 1500 * tries));
          }
        }
        m.partsDone = i + 1; await writeJson(cache, `${base(v.id)}/meta`, m);
        job.progress = m.partsDone / m.parts; emit(v.id, { progress: job.progress });
      }
      m.done = true; m.savedAt = Date.now(); await writeJson(cache, `${base(v.id)}/meta`, m);
      emit(v.id, { done: true });
    } catch (e) {
      const msg = controller.signal.aborted ? 'Paused' : (e.name === 'QuotaExceededError' ? 'This device ran out of space for the app.' : e.message);
      emit(v.id, { error: msg, paused: controller.signal.aborted });
      if (!controller.signal.aborted) throw new Error(msg);
    } finally { active.delete(v.id); }
  }
  function pause(id) { active.get(id)?.controller.abort(); }
  async function clear(cache, id) {
    for (const k of await cache.keys()) if (new URL(k.url).pathname.startsWith(base(id) + '/')) await cache.delete(k);
  }
  async function remove(id) {
    pause(id);
    await clear(await open(), id);
    emit(id, { removed: true });
  }
  async function usage() { const e = await navigator.storage?.estimate?.().catch(() => null); return e ? { used: e.usage || 0, quota: e.quota || 0 } : null; }
  function subtitle(v) {
    const p = v.parsed || {};
    if (p.season != null && p.episode != null) return `${p.show || p.title || ''} · S${String(p.season).padStart(2, '0')}E${String(p.episode).padStart(2, '0')}`.trim();
    return p.year ? String(p.year) : '';
  }
  function fmt(n) { return n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB'; }

  // Watch positions from the offline player, sent to the server next time the app is online.
  const POS_KEY = 'svv-offline-positions';
  const positions = () => { try { return JSON.parse(localStorage.getItem(POS_KEY) || '{}'); } catch { return {}; } };
  function setPosition(id, t) { try { const p = positions(); p[id] = { t, at: Date.now() }; localStorage.setItem(POS_KEY, JSON.stringify(p)); } catch {} }
  function takePositions() { const p = positions(); try { localStorage.removeItem(POS_KEY); } catch {} return p; }

  let registered = null;
  function register() {
    if (!supported) return Promise.resolve(null);
    return registered ||= navigator.serviceWorker.register('/sw.js').catch(e => { console.warn('offline helper:', e); return null; });
  }

  window.OfflineStore = { supported, list, get, save, pause, remove, usage, register, setPosition, takePositions, positions,
    isActive: id => active.has(id), onChange: f => { listeners.add(f); return () => listeners.delete(f); }, fmt };
})();
