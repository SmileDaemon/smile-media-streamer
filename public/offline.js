// The offline player: lists the videos saved on this device and plays them with no connection.
// It works on its own (no sign-in), because when it's needed the PC usually can't be reached.
(function () {
  const S = window.OfflineStore;
  const $ = s => document.querySelector(s);
  function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'text') n.textContent = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null) n.append(c);
    return n;
  }
  const fmtTime = s => { s = Math.floor(s || 0); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`; };
  let current = null;

  // "Online" means the PC answers, not just that the phone has a connection.
  async function setStatus() {
    let reachable = false;
    if (navigator.onLine) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 4000);
      try { reachable = (await fetch('/api/status', { cache: 'no-store', signal: ctl.signal })).ok; } catch {}
      clearTimeout(t);
    }
    $('#offStatus').textContent = reachable ? 'Connected to your PC' : navigator.onLine ? 'Can’t reach your PC right now: only the videos saved here can be played' : 'Offline: only the videos saved here can be played';
    $('#offLibrary').classList.toggle('hidden', !reachable);
    // in the Android app: wake a sleeping PC (Wake-on-LAN, home network only)
    const app = window.android;
    let wake = $('#offWake');
    if (!reachable && app?.canWake?.()) {
      if (!wake) {
        wake = el('button', { id: 'offWake', class: 'btn small primary', type: 'button', text: 'Wake the PC', onclick: () => {
          const local = app.wake();
          $('#offStatus').textContent = local ? 'Wake-up sent. Waiting for the PC to start…' : 'Wake-up sent, but this phone isn’t on Wi-Fi: it only works on the PC’s home network.';
          let tries = 0;
          const poll = setInterval(async () => {
            try { if ((await fetch('/api/status', { cache: 'no-store' })).ok) { clearInterval(poll); location.href = '/'; } } catch {}
            if (++tries >= 24) { clearInterval(poll); $('#offStatus').textContent = 'The PC didn’t answer. Check its Wake-on-LAN setting (Settings → This phone app).'; }
          }, 5000);
        } });
        $('#offLibrary').before(wake);
      }
    } else wake?.remove();
  }
  setInterval(setStatus, 30000);
  addEventListener('online', setStatus); addEventListener('offline', setStatus);

  async function render() {
    if (!S.supported) {
      $('#offList').replaceChildren(el('p', { class: 'muted', text: 'This browser can’t keep videos for offline viewing at this address. Open Smile Media Streamer through its Tailscale HTTPS address (https://…ts.net) and save videos from their details page.' }));
      return;
    }
    // a kids' profile was the last account signed in on this device: saved videos stay hidden (and can't be played)
    // until a grown-up signs in again (they aren't deleted; see mobile.js)
    let kidLock = false; try { kidLock = localStorage.getItem('svv-kid-lock') === '1'; } catch {}
    if (kidLock) {
      $('#offList').replaceChildren(el('p', { class: 'muted', text: 'Saved videos are hidden while a kids’ profile is signed in on this device. A grown-up can sign in to see them again.' }));
      return;
    }
    const items = await S.list();
    const pos = S.positions();
    $('#offList').replaceChildren(...(items.length ? items.map(m => card(m, pos[m.id]?.t)) :
      [el('p', { class: 'muted', text: 'Nothing saved yet. Open a video in the library and tap “Save on this device”.' })]));
    const u = await S.usage();
    $('#offUsage').textContent = u ? `Using ${S.fmt(u.used)} of the ${S.fmt(u.quota)} this browser allows.` : '';
  }
  function card(m, t) {
    const pct = Math.round((m.progress || 0) * 100);
    return el('div', { class: 'off-card' },
      el('div', { class: 'off-thumb' }, m.thumb ? el('img', { src: `/offline-media/${m.id}/thumb`, alt: '' }) : el('span', { text: '🎬' })),
      el('div', { class: 'off-info' },
        el('b', { text: m.title }),
        el('div', { class: 'muted small', text: [m.sub, S.fmt(m.size), m.variant === 'phone' ? 'phone copy' : null, t ? `stopped at ${fmtTime(t)}` : null].filter(Boolean).join(' · ') }),
        m.done ? null : el('div', { class: 'muted small', text: m.downloading ? `Saving… ${pct}%` : `Saving paused at ${pct}%. Open it in the library to continue.` })),
      el('div', { class: 'off-actions' },
        m.done ? el('button', { class: 'btn primary small', type: 'button', text: '▶ Play', onclick: () => play(m) }) : null,
        el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => {
          if (!confirm(`Remove “${m.title}” from this device?`)) return;
          await S.remove(m.id); render();
        } })));
  }
  function play(m) {
    current = m;
    const v = $('#offVideo');
    $('#offNow').textContent = m.title;
    $('#offPlayer').classList.remove('hidden');
    v.src = `/offline-media/${m.id}/video`;
    const t = S.positions()[m.id]?.t;
    v.onloadedmetadata = () => { if (t && t < v.duration - 10) v.currentTime = t; v.play().catch(() => {}); };
    scrollTo({ top: 0 });
  }
  let lastSave = 0;
  $('#offVideo').addEventListener('timeupdate', e => {
    if (!current || Date.now() - lastSave < 5000) return;
    lastSave = Date.now(); S.setPosition(current.id, e.target.currentTime);
  });
  $('#offVideo').addEventListener('pause', e => { if (current) S.setPosition(current.id, e.target.currentTime); });
  $('#offVideo').addEventListener('error', () => { if (current) $('#offNow').textContent = `${current.title}: this device can’t play this file type. Save the phone copy instead.`; });
  $('#offBack').onclick = () => { const v = $('#offVideo'); if (current) S.setPosition(current.id, v.currentTime); v.pause(); v.removeAttribute('src'); v.load(); current = null; $('#offPlayer').classList.add('hidden'); render(); };

  S.register();
  setStatus(); render();
})();
