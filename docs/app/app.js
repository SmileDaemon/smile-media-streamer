'use strict';
// The iPhone web app: a launcher for the user's own PC, added to the Home Screen. It does nothing until paired.
//
// Pairing (public/webapp.js on the PC): the QR code opens this page with #p=<base64url JSON { v, n: PC name,
// a: [PC addresses], s: one-time secret }>. The fragment never reaches GitHub. This page keeps the name and the
// addresses (never the secret) in this web app's own storage, and opens the PC's page with #pair=<secret>; the PC
// trades that for a sign-in (with the two-step code if the account has it on). After that the PC's own sign-in
// cookie keeps the phone signed in, and opening this app just opens the library again.
//
// Why the PC's page opens at the top level instead of inside this one: this site is HTTPS, so a browser blocks
// http:// PC addresses inside it (no frame, fetch or video), and Safari blocks a framed page's cookies anyway.
// A Home Screen web app on iPhone keeps its own storage, apart from Safari's, so in Safari this page first asks for
// "Add to Home Screen": the icon's start address keeps the #p=… so the installed app finishes the pairing.
(function () {
  const KEY = 'sms-webapp-pc', USED = 'sms-webapp-used';
  const $ = s => document.querySelector(s);
  const show = id => { for (const s of ['unpaired', 'install', 'paired', 'notify']) $('#' + s).hidden = s !== id; };
  const store = { get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const iOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // ---- the pairing link ----
  // Only addresses a PC of this app can have: the home network, Tailscale, or this device (tests). A pairing link can
  // come from anyone, so it must not be able to send this page (and later the phone's sign-in) to some other site.
  const PC_HOST = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}$|^([a-z0-9-]+\.)+ts\.net$|^(localhost|127\.0\.0\.1)$/;
  function parse(hash) {
    const m = /#p=([A-Za-z0-9_-]{20,4000})$/.exec(hash || '');
    if (!m) return null;
    try {
      const j = JSON.parse(decodeURIComponent(escape(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')))));
      const addresses = (Array.isArray(j.a) ? j.a : []).map(a => { try { const u = new URL(a); return /^https?:$/.test(u.protocol) && !u.username && !u.password && PC_HOST.test(u.hostname) ? u.origin : null; } catch { return null; } }).filter(Boolean).slice(0, 12);
      if (j.v !== 1 || !addresses.length || typeof j.s !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(j.s)) return null;
      return { name: String(j.n || 'Your PC').replace(/[\u0000-\u001f]/g, '').slice(0, 60), addresses, secret: j.s };
    } catch { return null; }
  }
  const used = () => store.get(USED) || [];
  const markUsed = s => store.set(USED, [s.slice(0, 12), ...used()].slice(0, 20));

  // ---- choosing the address ----
  // HTTPS addresses (Tailscale "Share over HTTPS") can be checked from here; http:// ones can't (blocked inside an
  // HTTPS page), so the first of those is the guess unless the user picked another one last time.
  const isHttps = a => a.startsWith('https:');
  const isHome = a => { const h = new URL(a).hostname; return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.endsWith('.local'); };
  const kind = a => (isHttps(a) ? 'Tailscale (HTTPS): anywhere with Tailscale' : isHome(a) ? 'Home network' : /\.ts\.net$|^100\./.test(new URL(a).hostname) ? 'Tailscale: anywhere with Tailscale' : 'Address');
  async function reachable(a) {
    if (!isHttps(a)) return null; // can't tell from an HTTPS page (and this page's CSP allows only https: fetches)
    const c = new AbortController(), t = setTimeout(() => c.abort(), 3000);
    try { await fetch(a + '/manifest.webmanifest', { mode: 'no-cors', cache: 'no-store', signal: c.signal, credentials: 'omit' }); return true; } catch { return false; } finally { clearTimeout(t); }
  }
  function open(pc, a, secret) {
    pc.last = a; store.set(KEY, pc);
    if (secret) markUsed(secret);
    location.href = a + '/' + (secret ? '#pair=' + secret : '');
  }

  async function connect(pc, secret) {
    show('paired');
    for (const n of document.querySelectorAll('.pc-name')) n.textContent = pc.name;
    const status = $('#status'), list = $('#addresses');
    const order = [...pc.addresses].sort((x, y) => (y === pc.last) - (x === pc.last) || isHttps(y) - isHttps(x) || isHome(y) - isHome(x));
    const rows = new Map();
    list.replaceChildren(...order.map(a => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'addr';
      const l = document.createElement('span'); l.append(document.createTextNode(kind(a)));
      const sm = document.createElement('small'); sm.textContent = a.replace(/^https?:\/\//, ''); l.append(sm);
      const go = document.createElement('span'); go.className = 'go'; go.textContent = 'Open';
      b.append(l, go); b.onclick = () => open(pc, a, secret); rows.set(a, b); return b;
    }));
    $('#hint').textContent = 'Away from home? Turn on Tailscale on this phone first. Not working? Tap another address.';
    // the first address that answers, or the best guess. A new pairing (secret) waits for a tap on Open: the link could
    // have come from anyone, so this page never leaves for a PC on its own until the user has opened it once.
    const ask = () => { status.textContent = `Pair with ${pc.name}? Tap Open to finish.`; };
    status.textContent = secret ? `Finding ${pc.name}…` : `Opening ${pc.name}…`;
    for (const a of order) {
      const r = await reachable(a);
      if (r === true) { rows.get(a).classList.add('pick'); return secret ? ask() : open(pc, a, secret); }
      if (r === false) rows.get(a).querySelector('.go').textContent = 'Not reachable';
    }
    const guess = order.find(a => !isHttps(a));
    if (!guess) { status.textContent = `${pc.name} isn't answering. Is the desktop app open, and is this phone at home or on Tailscale?`; status.className = 'error'; return; }
    rows.get(guess).classList.add('pick');
    if (secret) return ask();
    status.textContent = `Opening ${pc.name} on ${kind(guess).split(':')[0].toLowerCase()}…`;
    setTimeout(() => open(pc, guess, secret), 900);
  }

  // ---- new-episode notifications (Web Push) ----
  // The PC's page (public/webapp.js) sends the phone here with #n=<base64url JSON { v, k: the PC's VAPID public key,
  // o: the PC address it came from }>. Only an address of the PC this app is paired with is accepted. A tap asks for
  // permission and subscribes (sw.js shows the notifications), then the subscription goes back to that address in
  // the fragment (#push=…), where the signed-in page stores it for this account. The PC sends the pushes itself.
  const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  function parseNotify(hash, pc) {
    const m = /^#n=([A-Za-z0-9_-]{20,1000})$/.exec(hash || '');
    if (!m || !pc?.addresses) return null;
    try {
      const j = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')));
      const o = new URL(String(j.o)).origin;
      if (j.v !== 1 || !pc.addresses.includes(o) || typeof j.k !== 'string' || unb64u(j.k).length !== 65) return null;
      if (typeof j.s !== 'string' || !/^[0-9a-f]{32}$/.test(j.s)) return null; // the PC page's one-time state, handed back
      return { key: j.k, origin: o, state: j.s };
    } catch { return null; }
  }
  const pushable = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  function notifySetup(pc, n) {
    show('notify');
    for (const x of document.querySelectorAll('.pc-name')) x.textContent = pc.name;
    const status = $('#notifyStatus'), on = $('#notifyOn');
    const say = (t, err) => { status.textContent = t; status.className = err ? 'error' : 'muted'; };
    $('#notifyBack').onclick = () => { location.href = n.origin + '/'; };
    on.hidden = false; say('');
    if (iOS && !standalone) { on.hidden = true; return say('Open Smile Media from your Home Screen first: a Safari tab can’t get notifications.', true); }
    if (!pushable()) { on.hidden = true; return say('This browser can’t get notifications. On an iPhone or iPad that needs iOS 16.4 or later, in the Home Screen app.', true); }
    if (Notification.permission === 'denied') { on.hidden = true; return say('Notifications are blocked for Smile Media. Turn them on in the iPhone’s Settings → Notifications → Smile Media, then try again.', true); }
    on.onclick = async () => {
      on.disabled = true;
      try {
        if (await Notification.requestPermission() !== 'granted') { on.disabled = false; return say('Notifications weren’t allowed.', true); }
        say('Turning them on…');
        await navigator.serviceWorker.register('sw.js');
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        const k = sub?.options?.applicationServerKey;
        if (sub && (!k || b64u(k) !== n.key)) { await sub.unsubscribe(); sub = null; } // made for another PC
        sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(n.key) });
        const j = sub.toJSON();
        pc.last = n.origin; store.set(KEY, pc);
        say(`Telling ${pc.name}…`);
        location.href = n.origin + '/#push=' + b64u(new TextEncoder().encode(JSON.stringify({ e: j.endpoint, p: j.keys.p256dh, a: j.keys.auth, s: n.state })));
      } catch (e) { on.disabled = false; say('That didn’t work: ' + (e && e.message || e), true); }
    };
  }
  async function unsubscribe() { try { const r = await navigator.serviceWorker?.getRegistration(); const s = await r?.pushManager.getSubscription(); await s?.unsubscribe(); } catch {} }

  // ---- start ----
  $('#forget').onclick = () => { if (confirm('Forget this PC? You can pair again from the desktop app.')) { try { localStorage.removeItem(KEY); } catch {} unsubscribe(); history.replaceState(null, '', location.pathname); show('unpaired'); } };
  $('#pasteForm').onsubmit = e => { e.preventDefault(); const u = $('#pasteLink').value.trim(); const i = u.indexOf('#'); if (i >= 0) { history.replaceState(null, '', location.pathname + u.slice(i)); start(); } else $('#pasteLink').setCustomValidity('That isn’t a pairing link.'); };
  $('#pasteLink').oninput = e => e.target.setCustomValidity('');

  function start() {
    if (/^#n=/.test(location.hash)) { // from the PC's page: turn on notifications (not a pairing)
      const saved = store.get(KEY), n = parseNotify(location.hash, saved);
      history.replaceState(null, '', location.pathname);
      if (n) return notifySetup(saved, n);
      return saved?.addresses?.length ? connect(saved, null) : show('unpaired');
    }
    const p = parse(location.hash);
    if (p) {
      const pc = { name: p.name, addresses: p.addresses, last: (store.get(KEY) || {}).last || null, pairedAt: Date.now() };
      if (used().includes(p.secret.slice(0, 12))) { const saved = store.get(KEY); return saved ? connect(saved, null) : show('unpaired'); } // the Home Screen start address: paired already (or forgotten since)
      if (iOS && !standalone) { // Safari: the Home Screen app has its own storage, so pair there
        show('install'); for (const n of document.querySelectorAll('.pc-name')) n.textContent = p.name;
        $('#useSafari').onclick = () => connect(pc, p.secret); // saved once Open is tapped
        return;
      }
      return connect(pc, p.secret); // saved once Open is tapped (open())
    }
    const pc = store.get(KEY);
    if (pc?.addresses?.length) return connect(pc, null);
    show('unpaired');
  }
  start();
  addEventListener('hashchange', start); // a pairing link opened while this page was already open
})();
