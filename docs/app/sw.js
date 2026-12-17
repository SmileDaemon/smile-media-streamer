'use strict';
// The iPhone web app's service worker: only for new-episode notifications sent by the user's own PC (Web Push,
// lib/webpush.js on the PC). It caches nothing and handles no requests. The message is encrypted for this phone;
// it has the show (t), the episode (b) and a tag, so a second notice for the same episode replaces the first.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch {}
  const text = (s, n) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, n);
  e.waitUntil(self.registration.showNotification(text(d.t, 120) || 'New episode', {
    body: text(d.b, 200), tag: d.tag ? 'ep-' + text(d.tag, 80) : undefined,
    icon: '../assets/img/icon-192.png', badge: '../assets/img/icon-192.png', data: { open: './' } }));
});

// Tapping it opens the web app, which opens the PC as usual.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const here = all.find(c => new URL(c.url).pathname.startsWith(new URL('./', self.registration.scope).pathname));
    if (here) { await here.focus(); return here.navigate ? here.navigate(self.registration.scope).catch(() => {}) : undefined; }
    return self.clients.openWindow(self.registration.scope);
  })());
});
