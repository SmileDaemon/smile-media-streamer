// Service worker: plays videos saved on this device (see offline-store.js) and keeps the
// offline page available when there's no connection. Everything else goes to the server as usual.
const SHELL = 'svv-shell-v3';
const MEDIA = 'svv-media';
const SHELL_FILES = ['/offline.html', '/offline.js', '/offline-store.js', '/theme.js', '/branding.css', '/style.css', '/logo.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('svv-shell-') && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/offline-media/')) return e.respondWith(media(e.request, url));
  if (e.request.mode === 'navigate') {
    // no connection (or the PC is off): show the saved videos instead of an error page
    return e.respondWith(fetch(e.request).catch(async () => (await caches.match('/offline.html', { cacheName: SHELL })) || Response.error()));
  }
  if (SHELL_FILES.includes(url.pathname)) {
    // network first, so the app always gets fresh files; the cached copy is the fallback
    e.respondWith(fetch(e.request).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(url.pathname, copy)); }
      return r;
    }).catch(async () => (await caches.match(url.pathname, { cacheName: SHELL })) || Response.error()));
  }
});

async function media(req, url) {
  const m = /^\/offline-media\/([a-f0-9]{16})\/(video|thumb|meta)$/.exec(url.pathname);
  if (!m) return new Response('Not found', { status: 404 });
  const cache = await caches.open(MEDIA);
  if (m[2] !== 'video') return (await cache.match(url.pathname)) || new Response('Not found', { status: 404 });
  const metaRes = await cache.match(`/offline-media/${m[1]}/meta`);
  const meta = metaRes && await metaRes.json();
  if (!meta || !meta.done) return new Response('Not saved on this device', { status: 404 });
  const { size, chunk, type } = meta;
  const part = async i => { const r = await cache.match(`/offline-media/${m[1]}/part/${i}`); if (!r) throw new Error('missing piece ' + i); return r.blob(); };
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') || '');
  try {
    if (range) {
      let start = range[1] === '' ? size - +range[2] : +range[1];
      let end = range[1] !== '' && range[2] !== '' ? +range[2] : size - 1;
      end = Math.min(end, size - 1);
      if (!(start >= 0 && start <= end)) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      // answer from the piece(s) covering the range, at most ~2 pieces at a time; the player asks again for the rest
      const first = Math.floor(start / chunk);
      end = Math.min(end, (first + 2) * chunk - 1);
      const blobs = [];
      for (let i = first; i * chunk <= end; i++) {
        const b = await part(i), off = i * chunk;
        blobs.push(b.slice(Math.max(0, start - off), Math.min(b.size, end - off + 1)));
      }
      const body = new Blob(blobs, { type });
      return new Response(body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(body.size) } });
    }
    // whole file, streamed piece by piece
    let i = 0;
    const stream = new ReadableStream({
      async pull(ctrl) {
        if (i * chunk >= size) return ctrl.close();
        ctrl.enqueue(new Uint8Array(await (await part(i++)).arrayBuffer()));
      },
    });
    return new Response(stream, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  } catch (e) {
    return new Response('Saved copy is damaged: ' + e.message, { status: 500 });
  }
}
