'use strict';
// iPhone web app (docs/app/ on the website): pairing a phone with this PC, without an app.
//  - Settings → Your account → "Pair the iPhone web app" (grown-ups): a QR code that opens the website's web app with
//    this PC's name, its addresses and a one-time secret in the address fragment (#p=…). A fragment never reaches
//    GitHub. The secret works once, for 10 minutes, and signs the phone in as this account.
//  - The web app then opens this page with #pair=<secret>. Below, that is traded for a sign-in (/api/webapp/redeem),
//    with the two-step code if the account has it on, and removed from the address at once.
const WEBAPP_SITE = 'https://smiledaemon.github.io/smile-media-streamer/app/';
// iPhone or iPad (iPadOS Safari says "Macintosh" by default; a touch screen gives it away, as in repos.js rpIos())
const webappIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const webappSite = () => { try { const t = localStorage.getItem('svv-webapp-site'); if (t && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(t)) return t; } catch {} return WEBAPP_SITE; }; // a local copy of docs/, for tests only

// ---- arriving from the web app ----
(function redeemPairing() {
  const m = /^#pair=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search); // the secret leaves the address bar at once
  const secret = m[1];
  // a modal <dialog>: the page's own dialogs (e.g. the date-of-birth question) sit in the top layer, above any z-index
  const box = el('dialog', { class: 'webapp-pairing', 'aria-label': 'Pairing' });
  box.addEventListener('cancel', e => e.preventDefault()); // Esc doesn't dismiss it half-way
  const msg = el('p', { text: 'Pairing this phone…' });
  const card = el('div', { class: 'webapp-pairing-card' }, el('h2', { text: 'Smile Media Streamer' }), msg);
  box.append(card);
  // styled here (CSSOM, allowed by the page's CSP), so this feature needs nothing in style.css
  Object.assign(box.style, { position: 'fixed', inset: '0', width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', margin: '0', border: '0', display: 'grid', placeItems: 'center', background: 'var(--bg, #0f1115)', color: 'inherit', padding: '24px', boxSizing: 'border-box' });
  Object.assign(card.style, { maxWidth: '360px', width: '100%', textAlign: 'center', display: 'grid', gap: '12px' });
  const show = () => {
    document.body.append(box); box.showModal();
    // another dialog opened after this one would cover it: bring this one back on top while it's open
    new MutationObserver(recs => { if (box.isConnected && box.open && recs.some(r => r.target !== box && r.target.open)) { box.close(); box.showModal(); } })
      .observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  };
  if (document.body) show(); else document.addEventListener('DOMContentLoaded', show);
  const done = () => { try { localStorage.setItem('svv-webapp', '1'); } catch {} location.replace('/'); };
  const fail = text => { msg.textContent = text; box.querySelector('.webapp-pairing-card').append(el('button', { class: 'btn', type: 'button', text: 'Sign in with your password instead', onclick: () => box.remove() })); };
  (async () => {
    const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ ok: r.ok, j: await r.json().catch(() => ({})) }));
    // someone is signed in here already: ask before a pairing code replaces them (the code may have come from someone else)
    const now = await fetch('/api/status').then(x => x.json()).catch(() => ({}));
    if (now.user) {
      const yes = await new Promise(resolve => {
        msg.textContent = `Signed in here as ${now.user}. Switch to the account that made this pairing code?`;
        const row = el('div', { class: 'row' },
          el('button', { class: 'btn primary', type: 'button', text: 'Switch', onclick: () => { row.remove(); resolve(true); } }),
          el('button', { class: 'btn', type: 'button', text: `Stay as ${now.user}`, onclick: () => { row.remove(); resolve(false); } }));
        Object.assign(row.style, { justifyContent: 'center' });
        card.append(row);
      });
      if (!yes) return box.remove();
      msg.textContent = 'Pairing this phone…';
    }
    const r = await post('/api/webapp/redeem', { secret }).catch(() => ({ ok: false, j: { error: 'This PC didn’t answer.' } }));
    if (!r.ok) return fail(r.j.error || 'Pairing didn’t work.');
    if (!r.j.needsCode) return done();
    // two-step sign-in: the code from the authenticator app (or a recovery code)
    const code = el('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 9, 'aria-label': 'Code from your authenticator app', class: 'webapp-code' });
    const go = el('button', { class: 'btn primary', type: 'submit', text: 'Sign in' });
    msg.textContent = 'Enter the code from your authenticator app.';
    const form = el('form', { class: 'row' }, code, go);
    form.onsubmit = async e => {
      e.preventDefault(); go.disabled = true;
      const t = await post('/api/login/2fa', { ticket: r.j.ticket, code: code.value.trim() }).catch(() => ({ ok: false, j: {} }));
      go.disabled = false;
      if (t.ok) return done();
      msg.textContent = t.j.error || 'Wrong code.';
      if (t.j.restart || t.j.lockedUntil) { form.remove(); fail(msg.textContent); }
    };
    box.querySelector('.webapp-pairing-card').append(form); code.focus();
  })();
})();

// ---- new-episode notifications on the phone (Web Push; server.js pushNewEpisode, docs/app/sw.js) ----
// The subscription has to be made by the website's web app (its own origin, where the notifications belong), so
// "Get notifications on this phone" sends the phone there with #n=<this PC's public key and address>, and the web app
// comes back here with #push=<the subscription>, which is stored for the signed-in account. Only when this page sent
// the phone there: #n= carries a one-time state value kept here, and #push= has to bring it back, so a #push= link
// made by someone else can't add their own subscription to whoever is signed in (and get their notifications).
const PUSH_STATE = 'svv-webapp-push-state';
const webappB64u = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
(function arrivePush() {
  const m = /^#push=([A-Za-z0-9_-]{20,3000})$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  let sub = null;
  let state = null; try { state = localStorage.getItem(PUSH_STATE); localStorage.removeItem(PUSH_STATE); } catch {} // one use
  try { const j = JSON.parse(atob(m[1].replace(/-/g, '+').replace(/_/g, '/'))); if (state && j.s === state) sub = { endpoint: String(j.e), keys: { p256dh: String(j.p), auth: String(j.a) } }; } catch {}
  const tell = t => setTimeout(() => (typeof toast === 'function' ? toast(t) : alert(t)), 800); // after the page has drawn
  if (!sub) return tell('That notification link didn’t work. Turn notifications on again from Settings → Your account.');
  fetch('/api/webapp/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub }) })
    .then(async r => {
      const j = await r.json().catch(() => ({}));
      if (r.ok) { try { localStorage.setItem('svv-webapp-push', sub.endpoint); } catch {} return tell('New-episode notifications are on for this phone.'); }
      tell(r.status === 401 ? 'Sign in first, then turn notifications on again from Settings → Your account.' : j.error || 'Notifications couldn’t be turned on.');
    }).catch(() => tell('This PC didn’t answer.'));
})();
function webappPushRow() {
  let mine = null; try { mine = localStorage.getItem('svv-webapp-push'); } catch {}
  const row = el('div', { class: 'row' });
  const draw = () => row.replaceChildren(mine
    ? el('button', { class: 'btn small', type: 'button', text: 'Turn off notifications on this phone', onclick: async () => {
      try { await api('/api/webapp/push', { method: 'POST', body: { remove: mine } }); } catch (e) { return toast(e.message); }
      try { localStorage.removeItem('svv-webapp-push'); } catch {} mine = null; toast('Notifications are off for this phone.'); draw();
    } })
    : el('button', { class: 'btn small', type: 'button', text: 'Get new-episode notifications on this phone', onclick: async () => {
      let r; try { r = await api('/api/webapp/push'); } catch (e) { return toast(e.message); }
      const s = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
      try { localStorage.setItem(PUSH_STATE, s); } catch { return toast('This browser can’t keep the setting needed for that.'); }
      location.href = `${webappSite()}#n=${webappB64u(JSON.stringify({ v: 1, k: r.publicKey, o: location.origin, s }))}`;
    } }));
  draw();
  return row;
}

// ---- making a pairing (Settings → Your account) ----
async function renderWebappPair() {
  const acct = state?.account;
  if (!acct || acct.role === 'kid' || acct.role === 'guest' || !window.qrcode) return;
  const anchor = $('#securityBox'); if (!anchor) return;
  let box = $('#webappPairBox');
  if (!box) { box = el('div', { id: 'webappPairBox', class: 'webapp-pair' }); anchor.after(box); }
  const out = el('div', { class: 'webapp-pair-out' });
  const btn = el('button', { class: 'btn', type: 'button', text: 'Pair the iPhone web app' });
  let timer = null; // the shown code's countdown
  btn.onclick = async () => {
    btn.disabled = true;
    let r; try { r = await api('/api/webapp/pair', { method: 'POST', body: {} }); } catch (e) { btn.disabled = false; out.replaceChildren(el('p', { class: 'error', text: e.message })); return; }
    btn.disabled = false;
    clearInterval(timer); // every request gives a new code, and the PC stops the earlier one working
    btn.textContent = 'Make a new QR code';
    const payload = btoa(unescape(encodeURIComponent(JSON.stringify({ v: 1, n: r.name, a: r.addresses.map(a => a.url), s: r.secret })))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const link = `${webappSite()}#p=${payload}`;
    const qr = el('div', { class: 'webapp-qr', 'aria-label': 'QR code for pairing' });
    Object.assign(qr.style, { width: '220px', maxWidth: '100%', background: '#fff', padding: '8px', borderRadius: '8px', margin: '8px 0' });
    try { const q = qrcode(0, 'L'); q.addData(link); q.make(); qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch { qr.textContent = 'The QR code couldn’t be drawn; use the link.'; }
    const left = el('span');
    const tick = () => { const s = Math.max(0, Math.round((r.expires - Date.now()) / 1000)); left.textContent = s ? `Works once, for ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} more. Making a new QR code stops this one working.` : 'Expired. Make a new one.'; if (!s) { qr.remove(); clearInterval(timer); } };
    timer = setInterval(() => { if (!out.isConnected) return clearInterval(timer); tick(); }, 1000); tick();
    out.replaceChildren(qr,
      el('p', { class: 'muted small' }, 'Scan it with the iPhone’s Camera. Safari opens the web app: add it to the Home Screen (Share → Add to Home Screen) and open it from there to finish. ', left),
      el('div', { class: 'row' }, el('button', { class: 'btn small', type: 'button', text: 'Copy link', onclick: async () => { try { await navigator.clipboard.writeText(link); toast('Link copied. Send it only to your own phone.'); } catch { prompt('Copy this link:', link); } } })),
      el('p', { class: 'muted small', text: `It signs that phone in as ${state.user || 'you'}, like typing your password. Anyone with the code could do the same, so don't share it. The phone appears under Signed-in devices; "Sign out all other devices" signs it out.` }));
  };
  box.replaceChildren(
    el('h4', { text: 'iPhone web app' }),
    el('p', { class: 'muted small', text: 'Watch on an iPhone or iPad without installing an app: the website’s web app opens your library from this PC. It works on your home network, or anywhere with Tailscale on the phone.' }),
    el('div', { class: 'row' }, btn), out,
    // on the iPhone or iPad itself (Safari or the Home Screen web app, no app bridge): what works without the app
    ...(webappIos() && !window.android ? [
      el('p', { class: 'muted small', text: 'On this iPhone or iPad without the app: playback, the lock-screen controls, ⬇ Download (saved to Files) and new-episode notifications (from the Home Screen web app, iOS 16.4 or later) work. Saving shows for offline in the background and waking the PC (Wake-on-LAN) need the app.' }),
      webappPushRow()] : []));
}
{
  const sets = openSettings;
  openSettings = async function (...a) { const r = await sets.apply(this, a); renderWebappPair(); return r; };
}
