'use strict';
// Phone and touch-screen handling for the newer screens (watching extras, accounts, maintenance), loaded last.
// The Android app's own integration is in android.js; the layout rules are in style.css ("phones: watching extras…").
(() => {
  const coarse = matchMedia('(pointer: coarse)').matches;
  const app = window.android && typeof window.android.info === 'function' ? window.android : null;

  // ---- iPhone and iPad in Safari or the Home Screen web app (docs/app/): no zooming in when a text field gets the
  // focus, like the iOS app (Bridge.swift adds the same). iOS still lets you pinch-zoom; on Android it wouldn't, so
  // it's iOS only. Its user agent may lack "Safari/" (the Home Screen web app), so this looks for iPhone/iPad. ----
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    const vp = document.querySelector('meta[name=viewport]');
    if (vp && !/maximum-scale/.test(vp.content)) vp.content += ', maximum-scale=1';
  }

  // ---- seek-bar previews while the finger drags (there's no hover on a touch screen) ----
  if (coarse && typeof showPreview === 'function') {
    const frac = (e, elx) => { const r = elx.getBoundingClientRect(); return { f: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), r }; };
    // our own timeline above the browser's controls: drag to see frames, let go to jump there
    let dragging = false;
    scrub.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') return; dragging = true; scrub.setPointerCapture(e.pointerId); const { f, r } = frac(e, scrub); showPreview(f, e.clientX, r); e.preventDefault(); });
    scrub.addEventListener('pointermove', e => { if (!dragging) return; const { f, r } = frac(e, scrub); showPreview(f, e.clientX, r); wake(); });
    const end = e => {
      if (!dragging) return; dragging = false; hidePreview();
      if (e.type === 'pointerup') { const { f } = frac(e, scrub); const d = pDuration(); if (d) pSeek(f * d); }
    };
    scrub.addEventListener('pointerup', end); scrub.addEventListener('pointercancel', end);
    scrub.addEventListener('click', e => { if (e.pointerType && e.pointerType !== 'mouse') e.stopImmediatePropagation(); }, true); // pointerup already jumped
    // the converted-playback bar's slider: show the frame under the finger while it moves
    const pb = $('#pbSeek');
    pb.addEventListener('pointermove', e => { if (e.pointerType !== 'mouse' && e.buttons) { const { f, r } = frac(e, pb); showPreview(f, e.clientX, r); } });
    for (const ev of ['pointerup', 'pointercancel', 'change']) pb.addEventListener(ev, hidePreview);
  }

  // ---- watch together: share the invite (Android share sheet in the app, the browser's share elsewhere) ----
  if (typeof partyMenu !== 'undefined') {
    partyMenu.list.addEventListener('open', () => {
      const pt = W.party; if (!pt || !(app?.share || navigator.share)) return;
      const link = `${location.origin}/#party=${pt.code}`;
      const text = `Watch with me in Smile Media Streamer: room ${pt.code}\n${link}`;
      const btn = el('button', { type: 'button', text: '📤 Share invite', onclick: () => {
        closeWMenus();
        if (app?.share) app.share('Watch together', text);
        else navigator.share({ title: 'Watch together', text, url: link }).catch(() => {});
      } });
      const copy = [...partyMenu.list.querySelectorAll('button')].find(b => /Copy code/.test(b.textContent));
      copy ? copy.before(btn) : partyMenu.list.append(btn);
    });
  }

  // ---- two-step sign-in: keep Verify above the keyboard; Android back from the code step goes to the password ----
  // (also the emailed-code boxes of signin.js: Create an account and Forgot password)
  if (coarse) $('#authForm')?.addEventListener('focusin', e => {
    if (e.target.matches('input[inputmode="numeric"]')) setTimeout(() => $('#authBtn').scrollIntoView({ block: 'end', behavior: 'smooth' }), 350);
  });
  if (app) {
    const back = window.__androidBack;
    window.__androidBack = () => {
      if (!$('#auth').classList.contains('hidden') && $('#authForm').dataset.step === 'code' && window.authStep) { window.authStep('password'); return true; }
      const back2 = $('#authForm .auth-back2'); // signin.js steps (create account, code, forgot password, Google): back to sign in
      if (!$('#auth').classList.contains('hidden') && back2?.offsetParent) { back2.click(); return true; }
      return back ? back() : false;
    };
  }

  // ---- keep the next episodes saved on this phone (offline-store.js), so they play with no connection ----
  // Setting per device: { on, count: 2|3, capGB, wifiOnly }. Episodes saved this way are listed in localStorage
  // 'vb.autoSaved' and removed again once watched, so they don't pile up. Saved by hand stays until removed by hand.
  const OS = window.OfflineStore;
  if (OS?.supported && (coarse || app)) {
    const cfg = () => ({ on: false, count: 2, capGB: 4, wifiOnly: true, ...store.get('autoOffline', {}) });
    const autoList = () => store.get('autoSaved', []);
    const setAutoList = l => store.set('autoSaved', l);
    let running = false;
    const watched = v => v && v.duration && v.position >= v.duration - 60;
    async function tidy() { // remove auto-saved episodes that have been watched
      const keep = [];
      for (const id of autoList()) { const v = state.byId.get(id); if (v && watched(v)) await OS.remove(id).catch(() => {}); else if (v) keep.push(id); }
      setAutoList(keep);
    }
    function nextEpisodes(v, n) {
      const g = v.groupKey && state.groups.get(v.groupKey);
      if (!g || g.type !== 'show') return [];
      const eps = g.items.slice().sort((a, b) => (a.parsed.season || 0) - (b.parsed.season || 0) || (a.parsed.episode || 0) - (b.parsed.episode || 0));
      const k = eps.findIndex(x => x.id === v.id);
      return k < 0 ? [] : eps.slice(k + 1).filter(x => !watched(x)).slice(0, n);
    }
    async function fill(v) {
      const c = cfg();
      if (!c.on || running || !v || v.category === 'adult' || !isEpisode(v)) return;
      if (state.account?.role === 'kid') return; // saved videos play offline, outside the kids' screen-time limits
      if (c.wifiOnly && navigator.connection?.type === 'cellular') return;
      running = true;
      try {
        await tidy();
        const saved = new Map((await OS.list()).map(m => [m.id, m]));
        let autoBytes = autoList().reduce((s, id) => s + (saved.get(id)?.size || 0), 0);
        for (const ep of nextEpisodes(v, c.count)) {
          if (saved.get(ep.id)?.done || ep.category === 'adult' || !ep.playable) continue;
          if (autoBytes + (ep.size || 0) > c.capGB * 1e9) { toast(`📱 Not saving more episodes: the ${c.capGB} GB limit for automatic saving is reached.`); break; }
          if (!autoList().includes(ep.id) && !saved.has(ep.id)) setAutoList([...autoList(), ep.id]);
          try { await OS.save(ep, 'original'); autoBytes += ep.size || 0; } catch (e) { if (!/Paused/.test(e.message)) toast(`📱 Couldn’t save ${ep.title}: ${e.message}`); break; }
        }
      } finally { running = false; }
    }
    // when an episode starts playing, make sure the next ones are on the phone
    let lastFor = null;
    new MutationObserver(() => {
      const v = state.current;
      if (!v || isDetails() || $('#player').classList.contains('hidden') || lastFor === v.id) return;
      lastFor = v.id;
      setTimeout(() => fill(v), 8000); // let playback settle first
    }).observe($('#player'), { attributes: true, attributeFilter: ['class'] });
    afterSignIn(() => { if (state.account?.role !== 'kid') setTimeout(tidy, 5000); }); // never by a kid's watch history

    // the setting, in Settings
    const box = el('div', { id: 'autoOfflineBox' });
    const ref = [...$('#settings').querySelectorAll('h3')].find(h => /Other devices/.test(h.textContent));
    const at = ref?.closest('.admin-only') || ref; // "Other devices" is in the admins' block; this setting is for everyone on this phone
    if ($('#androidBox')) $('#androidBox').after(box);
    else { const h = el('h3', { id: 'thisPhoneHead', text: 'This phone' }); if (at) at.before(h, box); else $('#settings').append(h, box); } // a phone's browser: a page of its own
    const render = () => {
      const c = cfg(), set = patch => { store.set('autoOffline', { ...cfg(), ...patch }); render(); if (patch.on && state.current) fill(state.current); };
      const sel = (val, opts, onchange, label) => el('label', { class: 'field inline' }, label, el('select', { onchange: e => onchange(e.target.value) }, ...opts.map(([v, t]) => el('option', { value: v, text: t, selected: String(val) === String(v) }))));
      box.replaceChildren(
        el('h4', { text: 'Keep the next episodes on this phone' }),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: c.on, onchange: e => set({ on: e.target.checked }) }),
          ' While you watch a show, save the next episodes here, so they play with no connection'),
        el('div', { class: 'row-btns' },
          sel(c.count, [[2, '2 episodes'], [3, '3 episodes']], v => set({ count: +v }), 'How many '),
          sel(c.capGB, [[2, '2 GB'], [4, '4 GB'], [8, '8 GB'], [16, '16 GB']], v => set({ capGB: +v }), 'Up to ')),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: c.wifiOnly, onchange: e => set({ wifiOnly: e.target.checked }) }), ' Only on Wi-Fi'),
        el('p', { class: 'muted small', text: 'Episodes saved this way are deleted again once you’ve watched them. Adult videos are never saved. They’re listed under 📱 Saved on this device.' }));
    };
    render();
  }

  // ---- Up next: hold a row, then drag it up or down (HTML drag-and-drop doesn't work with fingers) ----
  if (coarse && typeof saveUpNext === 'function') {
    let drag = null;
    document.addEventListener('pointerdown', e => {
      const row = e.pointerType !== 'mouse' && e.target.closest('.w-upnext .w-drag');
      if (!row || e.target.closest('button')) return;
      const timer = setTimeout(() => {
        drag = { row, from: +row.dataset.i, y: e.clientY, rows: [...document.querySelectorAll('.w-upnext .w-drag')] };
        row.classList.add('dragging'); navigator.vibrate?.(20);
      }, 450);
      const cancel = () => { clearTimeout(timer); document.removeEventListener('pointerup', cancel); document.removeEventListener('pointermove', early); };
      const early = ev => { if (!drag && Math.abs(ev.clientY - e.clientY) > 10) cancel(); }; // a scroll, not a hold
      document.addEventListener('pointerup', cancel); document.addEventListener('pointermove', early);
    });
    document.addEventListener('pointermove', e => {
      if (!drag) return;
      e.preventDefault();
      drag.row.style.transform = `translateY(${e.clientY - drag.y}px)`;
      // the row under the finger, not counting the one being dragged (it moves along under the finger)
      const hit = drag.rows.findIndex(r => { if (r === drag.row) return false; const b = r.getBoundingClientRect(); return e.clientY >= b.top && e.clientY <= b.bottom; });
      if (hit >= 0) drag.over = hit;
      drag.rows.forEach((r, i) => r.classList.toggle('drop-here', i === drag.over && i !== drag.from));
    }, { passive: false });
    document.addEventListener('pointerup', () => {
      if (!drag) return;
      const { from, over, row, rows } = drag; drag = null;
      row.style.transform = ''; row.classList.remove('dragging'); rows.forEach(r => r.classList.remove('drop-here'));
      if (over >= 0 && over !== from) { const ids = [...W.upnext]; const [x] = ids.splice(from, 1); ids.splice(over, 0, x); saveUpNext(ids); }
    });
    document.addEventListener('touchmove', e => { if (drag) e.preventDefault(); }, { passive: false }); // the page doesn't scroll while dragging
  }

  // ---- kids: saved videos are never deleted (on a shared phone they may be a grown-up's), but while a kid account
  // is the one signed in here they're hidden: the "📱 Saved on this device" section (app.js) and the offline page
  // (offline.js, which works without signing in, so it follows the last account signed in on this device) ----
  afterSignIn(() => {
    const kid = state.account?.role === 'kid';
    try { if (kid) localStorage.setItem('svv-kid-lock', '1'); else localStorage.removeItem('svv-kid-lock'); } catch {}
    if (kid && state.view === 'device') { state.view = 'all'; render(); }
  });

  // ---- Trakt (trakt.js): tap the device code to copy it, since on a phone you usually enter it on the same phone ----
  document.addEventListener('click', e => {
    const c = e.target.closest('#traktBox .trakt-usercode'); if (!c) return;
    const code = c.textContent.trim();
    const selectIt = () => { const r = document.createRange(); r.selectNodeContents(c); const s = getSelection(); s.removeAllRanges(); s.addRange(r); };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(() => toast(`Code ${code} copied`), () => { selectIt(); toast('Code selected: copy it, then paste it on trakt.tv'); });
    else { selectIt(); toast('Code selected: copy it, then paste it on trakt.tv'); }
  });

  // ---- other PCs (peers.js): a copy saved from a phone lands on the PC, not on the phone, so the wording says
  // "the PC" there (peers.js reads window.peerCopyWhere whenever it shows that wording, toasts included) ----
  if (coarse || app) window.peerCopyWhere = 'the PC';

  // ---- 📣 announcements (announce.js): in the app, an Android notification while it's in the background ----
  if (app?.notify && typeof annText === 'function') {
    const hook = () => {
      if (!events || events.svvAnn) return;
      events.svvAnn = true;
      events.addEventListener('announcement', e => {
        if (!document.hidden) return; // on screen, announce.js shows its own toast
        try { const t = annText(JSON.parse(e.data)); app.notify(`${t.icon} ${t.title}`, t.body || 'Tap to open the app.'); } catch {}
      });
    };
    const ce = connectEvents;
    connectEvents = function () { ce.apply(this, arguments); hook(); };
    hook();
  }

  // ---- 📚 the book reader (books.js) on phones and tablets: one-row bar with the rest behind ⋯, swipes and taps inside
  // EPUB chapters, pinch zoom on pages. Chapters stay in their closed-off frame (no scripts): the listeners below
  // belong to this page, so the frame's sandbox and CSP don't change. Android back: android.js. (Books aren't offered on TV.) ----
  if (typeof openBook === 'function') {
    const reader = () => (typeof RD !== 'undefined' ? RD : null);
    const sheetOpen = (r, on) => { r.box.classList.toggle('rd-more-on', on); r.more?.setAttribute('aria-expanded', String(on)); };
    const unzoom = r => { if (r) { r.zoom = 1; r.img?.removeAttribute('style'); } };
    // a tap: left edge = back, right edge = forward, middle = put ⋯ away, else hide or show the bar
    const tap = (r, x, turnAtEdges) => {
      if (r.box.classList.contains('rd-more-on')) return sheetOpen(r, false);
      if (turnAtEdges && x < 0.25) return rdTurn(-1);
      if (turnAtEdges && x > 0.75) return rdTurn(1);
      r.box.classList.toggle('rd-nobar');
    };

    function dressReader(r) {
      r.box.classList.add('rd-touch');
      const bar = r.box.querySelector('.rd-bar');
      const sheet = el('div', { class: 'rd-sheet' });
      sheet.append(r.tools, ...bar.querySelectorAll(':scope > .icon-btn'));
      r.more = el('button', { class: 'icon-btn rd-more', type: 'button', text: '⋯', title: 'Reading options', 'aria-label': 'Reading options', 'aria-expanded': 'false', onclick: () => sheetOpen(r, !r.box.classList.contains('rd-more-on')) });
      bar.append(r.more, sheet);
      // the pages' own handlers are on .rd-body; these run first
      let pinch = null;
      r.box.addEventListener('click', e => {
        if (!r.body.contains(e.target) || !r.mode) return;
        if (r.zoom > 1) { e.stopPropagation(); return unzoom(r); } // zoomed in: a tap goes back to the whole page
        const x = (e.clientX - r.body.getBoundingClientRect().left) / r.body.clientWidth;
        if (r.box.classList.contains('rd-more-on')) { e.stopPropagation(); return sheetOpen(r, false); }
        if (r.mode === 'pages') { if (x >= 0.35 && x <= 0.65) tap(r, x, false); } // the sides turn the page (books.js)
        else if (!getSelection().toString()) tap(r, x, true);
      }, true);
      r.box.addEventListener('touchend', e => { if (r.zoom > 1 && r.body.contains(e.target)) e.stopPropagation(); if (e.touches.length < 2) pinch = null; }, true); // zoomed in: dragging looks around, it doesn't turn
      const span = e => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      r.body.addEventListener('touchstart', e => {
        if (r.mode !== 'pages' || e.touches.length !== 2) return;
        if (!(r.zoom > 1)) { r.zoom = 1; r.baseW = r.img.getBoundingClientRect().width; }
        pinch = { d: span(e), z: r.zoom };
      }, { passive: true });
      r.body.addEventListener('touchmove', e => {
        if (!pinch || e.touches.length !== 2) return;
        e.preventDefault();
        const z = Math.max(1, Math.min(4, pinch.z * span(e) / pinch.d));
        if (z < 1.03) return unzoom(r);
        const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2, my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const a = r.img.getBoundingClientRect(), fx = (mx - a.left) / a.width, fy = (my - a.top) / a.height;
        r.zoom = z;
        r.img.style.cssText = `width:${Math.round(r.baseW * z)}px;height:auto;max-width:none;max-height:none;flex:none`;
        const b = r.img.getBoundingClientRect();
        r.body.scrollLeft += b.left + fx * b.width - mx; r.body.scrollTop += b.top + fy * b.height - my;
      }, { passive: false });
      // plain text: swipe sideways to move a screenful
      let sx = null, sy = 0;
      r.body.addEventListener('touchstart', e => { sx = r.mode === 'text' && e.touches.length === 1 ? e.touches[0].clientX : null; sy = e.touches[0].clientY; }, { passive: true });
      r.body.addEventListener('touchend', e => { if (sx == null) return; const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy; sx = null; if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) rdTurn(dx < 0 ? 1 : -1); }, { passive: true });
    }
    // EPUB: the chapter's own document gets the swipe and tap listeners each time one loads
    const epub0 = rdEpub;
    rdEpub = function () {
      epub0.apply(this, arguments);
      const r = reader(); if (!r || !coarse) return;
      r.frame.addEventListener('load', () => {
        let doc = null; try { doc = r.frame.contentDocument; } catch {}
        if (!doc?.body || doc.location.href === 'about:blank') return;
        let sx = null, sy = 0;
        doc.addEventListener('touchstart', e => { sx = e.touches.length === 1 ? e.touches[0].clientX : null; sy = e.touches[0].clientY; }, { passive: true });
        doc.addEventListener('touchend', e => {
          if (sx == null || reader() !== r) return;
          const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy; sx = null;
          if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && !doc.getSelection()?.toString()) rdTurn(dx < 0 ? 1 : -1);
        }, { passive: true });
        doc.addEventListener('click', e => {
          if (reader() !== r || e.target.closest?.('a') || doc.getSelection()?.toString()) return;
          tap(r, e.clientX / r.frame.clientWidth, true);
        });
      });
    };
    const turn0 = rdTurn;
    rdTurn = function () { unzoom(reader()); return turn0.apply(this, arguments); };

    const open0 = openBook;
    openBook = function () {
      const p = open0.apply(this, arguments), r = reader(); // the reader is on screen already; its pages are still loading
      if (r && (coarse || matchMedia('(max-width: 700px)').matches)) dressReader(r);
      return p;
    };
    const close0 = closeBook;
    closeBook = function () {
      const r = reader(), out = close0.apply(this, arguments);
      if (r) awake(false);
      return out;
    };
    // the screen stays on while you read, until 5 minutes pass without turning a page
    let sleepT;
    const awake = on => { clearTimeout(sleepT); try { app?.keepScreenOn(on); } catch {} if (on) sleepT = setTimeout(() => awake(false), 5 * 60e3); };
    const save0 = rdSave;
    rdSave = function (now) { if (app && reader() && !now) awake(true); return save0.apply(this, arguments); };
  }

  // ---- 📦 the chapter reader (repos.js) on phones and tablets: finger-sized bar, a tap on the pages hides or shows it,
  // pinch zoom on the page strip (a tap goes back to full width), the screen stays on while reading. Android back and
  // the iPhone's edge swipe: android.js. (Repositories aren't offered on TV.) ----
  if (typeof rpOpenChapter === 'function') {
    const touchy = () => coarse || matchMedia('(max-width: 700px)').matches;
    let sleepT;
    const awake = on => { clearTimeout(sleepT); try { app?.keepScreenOn(on); } catch {} if (on) sleepT = setTimeout(() => awake(false), 5 * 60e3); };
    function dressChapter(box) {
      const pages = box.querySelector('.rp-pages'); if (!pages) return;
      box.classList.add('rd-touch');
      let zoom = 1, pinch = null, still;
      const setZoom = (z, mx, my) => { // keeps the point between the fingers where it is
        const r = pages.getBoundingClientRect(), px = pages.scrollLeft + mx - r.left, py = pages.scrollTop + my - r.top, k = z / zoom;
        zoom = z;
        pages.classList.toggle('rp-zoomed', z > 1);
        pages.style.setProperty('--rpz', z);
        pages.scrollLeft = px * k - (mx - r.left); pages.scrollTop = py * k - (my - r.top);
      };
      const unzoom = () => { if (zoom === 1) return; const r = pages.getBoundingClientRect(); setZoom(1, r.left + r.width / 2, r.top + r.height / 2); };
      pages.addEventListener('click', e => {
        if (e.target.closest('button, a')) return; // "Next: …"
        if (zoom > 1) return unzoom();
        box.classList.toggle('rd-nobar');
      });
      const span = e => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      pages.addEventListener('touchstart', e => {
        if (e.touches.length !== 2) return;
        if (zoom === 1) pages.style.setProperty('--rpw', Math.min(pages.clientWidth, 900) + 'px'); // a page's width at 1×
        pinch = { d: span(e), z: zoom };
      }, { passive: true });
      pages.addEventListener('touchmove', e => {
        if (!pinch || e.touches.length !== 2) return;
        e.preventDefault();
        const z = Math.max(1, Math.min(4, pinch.z * span(e) / pinch.d));
        setZoom(z < 1.03 ? 1 : z, (e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2);
      }, { passive: false });
      pages.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });
      pages.addEventListener('scroll', () => { if (!app) return; clearTimeout(still); still = setTimeout(() => awake(true), 300); }, { passive: true });
      if (app) awake(true);
    }
    new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains('rd') && n.querySelector('.rp-pages') && touchy()) dressChapter(n); })
      .observe(document.body, { childList: true });
    const close0 = rpCloseReader;
    rpCloseReader = function () { const was = typeof RPR !== 'undefined' && RPR; const out = close0.apply(this, arguments); if (was) awake(false); return out; };
  }

  // ---- account menu (usermenu.js): "⌨ Keyboard shortcuts" means nothing on a touch phone (it stays on Android TV) ----
  if (coarse && !window.androidApp?.tv && typeof openUserMenu === 'function') {
    const openMenu = openUserMenu;
    openUserMenu = function () {
      const r = openMenu.apply(this, arguments);
      document.querySelectorAll('#userMenu .um-item').forEach(b => { if (/^⌨/.test(b.textContent.trim())) b.classList.add('hidden'); });
      return r;
    };
  }

  // ---- new-episode alerts: in the app, an Android notification when the app isn't on screen ----
  if (app?.notify && typeof announce === 'function') {
    const show = announce;
    announce = function (n) {
      show.apply(this, arguments);
      if (document.hidden && L.alerts !== false) app.notify(`New episode: ${n.show} ${n.code}`, `${n.title || ''} Tap to open the app.`.trim());
    };
  }
  // ---- links that open a new window (e.g. 🎞 Trailer): in the app, hand them to the phone (YouTube app, browser) ----
  if (app) {
    const open = window.open;
    window.open = function (url) {
      try { if (url && new URL(url, location.href).origin !== location.origin) { location.href = new URL(url, location.href).href; return null; } } catch {}
      return open.apply(window, arguments);
    };
  }

  // ---- "continue on another device": in the app, also tell the phone when it's in the background ----
  if (app?.notify && typeof showHandoff === 'function') {
    const attach = () => {
      if (!events || events.svvMobile) return;
      events.svvMobile = true;
      events.addEventListener('handoff', e => {
        if (!document.hidden) return;
        const d = JSON.parse(e.data), v = state.byId.get(d.videoId);
        if (v) app.notify(`Continue “${d.title || v.title}”?`, `From ${fmtTime(d.t)} · sent from ${d.from}. Tap to open the app.`);
      });
    };
    const ce = connectEvents;
    connectEvents = function () { ce.apply(this, arguments); attach(); };
    attach();
  }

  // ---- 🎵 music (music.js): the back button (and the iPhone's edge swipe) closes the ⋯ menu and the Now playing page
  // first, then goes from an album, artist, genre or playlist page back to the music library. The lock screen and
  // headphone buttons are in music.js (window.android.playerState with kind 'music'). Music isn't offered on TV. ----
  if (app && typeof MU !== 'undefined') {
    const back = window.__androidBack;
    window.__androidBack = () => {
      const quiet = !document.querySelector('dialog[open]') && $('#player').classList.contains('hidden') && !(typeof UM !== 'undefined' && UM.open);
      const menu = document.querySelector('.mu-menu');
      if (menu) { menu.remove(); return true; }
      if (quiet && MP.open) { muOpenQueue(false); return true; }
      if (quiet && state.view === 'music' && MU.page && !$('#sidebar').classList.contains('open')) { muGo(null); return true; }
      return back ? back() : false;
    };
  }
})();
