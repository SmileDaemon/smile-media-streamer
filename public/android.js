'use strict';
// Android integration, loaded after app.js and features.js.
//  - Inside the Android companion app (window.android is its bridge): back button, lock-screen / headphone
//    media controls, keep-the-screen-on while playing, and a "This phone app" part in Settings.
//    The iPhone / iPad app (its own repository, smile-media-streamer-ios) provides the same bridge, with
//    info().platform === 'ios' (body.ios-app).
//  - In a phone's browser reached over Tailscale: offer the app once ("Get the Android app").
//  - Desktop app → phone app: the desktop publishes its on-screen preferences, the phone app adopts them.
// ---- preferences the desktop app keeps in its own window (the account's settings live on the PC already) ----
const SYNC_PREFS = ['view', 'sort', 'volume', 'blurAdult'];
function desktopPrefs() {
  const o = {};
  for (const k of SYNC_PREFS) { const v = store.get(k, undefined); if (v !== undefined) o[k] = v; }
  return o;
}
// Run fn after each sign-in (startApp is app.js's "signed in, show the library").
function afterSignIn(fn) {
  const start = startApp;
  startApp = async function () { await start.apply(this, arguments); try { fn(); } catch {} };
}

(() => {
  const bridge = window.android && typeof window.android.info === 'function' ? window.android : null;
  let info = null;
  if (bridge) { try { info = JSON.parse(bridge.info()); } catch { info = {}; } }
  window.androidApp = info; // null outside the app

  // ---- touch screens: keep the field being typed in visible above the keyboard (settings) ----
  if (matchMedia('(pointer: coarse)').matches) {
    document.addEventListener('focusin', e => {
      if (!e.target.matches('input:not([type=radio]):not([type=checkbox]), textarea') || !e.target.closest('dialog, .w-menu')) return; // also the 👥 chat box
      setTimeout(() => e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }), 350); // after the keyboard is up
    });
  }

  // ---- touch screens: a tap on the video shows the playback bar, the next tap hides it (no hover on phones) ----
  if (matchMedia('(pointer: coarse)').matches) {
    const pl = $('#player'), stage = $('#player .stage');
    let barWasShown = false;
    stage.addEventListener('touchstart', () => { barWasShown = !pl.classList.contains('idle'); }, { passive: true });
    stage.addEventListener('click', e => {
      if (e.target.closest('button, select, a, input, .unsupported, .cast-bar')) return;
      wake(); // shows the bar and restarts its auto-hide timer
      if (barWasShown && isPlaying() && !pPaused()) pl.classList.add('idle');
    });
  }

  // ---- desktop app: publish its on-screen preferences to the account, so the phone app can adopt them ----
  if (window.desktop?.isDesktop) {
    let t, sent = null;
    const publish = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        const body = JSON.stringify(desktopPrefs());
        if (!state.user || body === sent) return;
        api('/api/device-prefs', { method: 'PUT', body: { prefs: JSON.parse(body) } }).then(() => { sent = body; }).catch(() => {});
      }, 1500);
    };
    const set = store.set;
    store.set = (k, v) => { set.call(store, k, v); if (SYNC_PREFS.includes(k)) publish(); };
    afterSignIn(publish);
  }

  if (!bridge) return offerApp();

  document.body.classList.add('android-app');
  // the iPhone / iPad app (smile-media-streamer-ios) provides this same bridge; info.platform tells them apart
  const ios = info.platform === 'ios';
  if (ios) document.body.classList.add('ios-app');
  { // "Match my device" reads better as the phone it is
    const sysPick = document.querySelector('#themePick input[value="system"]');
    if (sysPick?.parentElement.lastChild?.nodeType === 3) sysPick.parentElement.lastChild.textContent = ' 📱 Match my phone';
  }

  // ---- adopt the desktop app's preferences: on sign-in when they've changed (if kept in sync), or on request ----
  window.adoptDesktopPrefs = async manual => {
    let r; try { r = await api('/api/device-prefs'); } catch (e) { if (manual) toast(e.message); return; }
    const prefs = r.prefs || {};
    if (!Object.keys(prefs).length) {
      if (manual) toast('No settings from the desktop app yet. Open the desktop app once, signed in to this account.');
      return;
    }
    if (!manual && r.at <= store.get('adoptedAt', 0)) return;
    for (const [k, v] of Object.entries(prefs)) if (SYNC_PREFS.includes(k)) store.set(k, v);
    store.set('adoptedAt', r.at);
    if ('view' in prefs) { state.view = prefs.view; state.group = null; state.folder = null; }
    if ('sort' in prefs) { state.sort = prefs.sort; $('#sort').value = prefs.sort; }
    if ('volume' in prefs) pSetVolume(prefs.volume);
    if ('blurAdult' in prefs) applyBlur();
    render();
    toast('Using the desktop app\'s settings');
  };
  afterSignIn(() => { if (store.get('syncDesktopPrefs', true)) adoptDesktopPrefs(false); });
  // keep the PC's Wake-on-LAN details in the app, for when the PC is asleep
  afterSignIn(() => { if (bridge.saveWake) api('/api/wol').then(w => { bridge.saveWake(JSON.stringify(w)); renderWake(); }).catch(() => {}); });
  function renderWake() {
    const box = $('#androidWake'); if (!box) return;
    let w = null; try { w = JSON.parse(bridge.wakeInfo?.() || 'null'); } catch {}
    box.replaceChildren(
      el('p', { class: 'small', text: w?.cards?.length
        ? `Ready to wake ${w.name || 'the PC'} (${w.cards.map(c => `${c.name} ${c.mac}`).join(', ')}). When the PC is asleep, the app's "Can't reach your PC" screen shows Wake the PC.`
        : 'The PC hasn’t shared its network card details yet.' }),
      el('p', { class: 'muted small', text: 'It only works while this phone is on the same home network as the PC: Tailscale can’t carry the wake-up signal. On the PC, turn on Wake-on-LAN for its network card (Device Manager → the network adapter → Power Management: "Allow this device to wake the computer" and "Only allow a magic packet"; on the Advanced tab, "Wake on Magic Packet"), and in the PC’s BIOS/UEFI if it has the option. A cable connection is the most reliable; most Wi-Fi cards can’t be woken.' }));
  }

  // ---- in the background (and not playing), Android may freeze the page, so remote commands from the user's other
  // devices wouldn't arrive: leave the remote's device list until the app is opened again ----
  document.addEventListener('visibilitychange', () => {
    const playingNow = (state.current && !isDetails() && !pPaused()) || (typeof muActive === 'function' && muActive() && !muA().paused); // or music (music.js)
    if (document.hidden && !playingNow && events) { events.close(); events = null; }
    else if (!document.hidden && !events && state.user) connectEvents();
  });

  // ---- picture-in-picture (the phone's mini player): the app says when it goes in or out ----
  window.__androidPip = on => { document.body.classList.toggle('android-pip', !!on); if (!on) wake(); };

  // ---- back button: undo one step, the way Esc does on the desktop; false = nothing left, leave the app ----
  window.__androidBack = () => {
    if (typeof UM !== 'undefined' && UM.open) { closeUserMenu(); UM.trigger?.focus(); return true; } // the account menu (usermenu.js)
    const dlg = [...document.querySelectorAll('dialog[open]')].pop();
    if (dlg) { // like Esc: the dialog may refuse (e.g. a date of birth that must be given), so ask it first
      // Settings on a phone (settings-pages.js): from a page back to the list of pages first; side by side (wide) it closes
      const spBack = dlg.id === 'settings' && !dlg.classList.contains('sp-listing') ? dlg.querySelector('.sp-back') : null;
      if (spBack?.offsetParent) { spBack.click(); return true; }
      const ev = new Event('cancel', { cancelable: true });
      dlg.dispatchEvent(ev);
      if (!ev.defaultPrevented) dlg.close();
      return true;
    }
    if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return true; }
    if (typeof RD !== 'undefined' && RD) { // the book reader (books.js): its ⋯ options first, then the book
      if (RD.box.classList.contains('rd-more-on')) RD.box.classList.remove('rd-more-on'); else closeBook();
      return true;
    }
    if (typeof RPR !== 'undefined' && RPR) { rpCloseReader(); return true; } // 📦 the chapter reader (repos.js); then the view, below
    if ($('#sidebar').classList.contains('open')) { closeSidebar(); return true; }
    if (!$('#player').classList.contains('hidden')) {
      if (isDetails()) closePlayer(); else openDetails(state.current, true);
      return true;
    }
    if (state.selected.size) { state.selected.clear(); updateBulk(); render(); return true; }
    if (state.group) { state.group = null; render(); return true; }
    if (state.search) { $('#search').value = ''; state.search = ''; render(); return true; }
    if (state.folder || (state.view && state.view !== 'all')) { state.view = 'all'; state.folder = null; render(); return true; } // a special view (Upcoming, Up next, History…) → All videos
    return false;
  };

  // ---- media controls (notification, lock screen, Bluetooth / headphone buttons) ----
  window.__androidMedia = cmd => {
    if (!state.current) return;
    if (cmd === 'play') pPlay();
    else if (cmd === 'pause') pPause();
    else if (cmd === 'toggle') pToggle();
    else if (cmd === 'next') step(1);
    else if (cmd === 'prev') step(-1);
    else if (cmd === 'forward') pSeekBy(10);
    else if (cmd === 'rewind') pSeekBy(-10);
    else if (cmd.startsWith('seek:')) pSeek(+cmd.slice(5));
  };
  let last = '', lastAt = 0;
  function report(force) {
    const v = state.current;
    const playing = !!v && !isDetails() && !pPaused();
    const s = !v || isDetails() ? { state: 'closed' } : {
      state: playing ? 'playing' : 'paused', title: v.title || v.name || '',
      subtitle: v.series || (v.groupKey && state.groups.get(v.groupKey)?.name) || "Smile Media Streamer",
      position: Math.round(pTime() * 1000), duration: Math.round(pDuration() * 1000),
      hasPrev: state.queue.indexOf(v.id) > 0, hasNext: state.queue.indexOf(v.id) < state.queue.length - 1 && state.queue.indexOf(v.id) >= 0,
    };
    const key = JSON.stringify({ ...s, position: 0 });
    if (!force && key === last && Date.now() - lastAt < 5000) return;
    last = key; lastAt = Date.now();
    try { bridge.playerState(JSON.stringify(s)); bridge.keepScreenOn(playing); } catch {}
  }
  for (const ev of ['play', 'pause', 'ended', 'loadedmetadata', 'seeked']) video.addEventListener(ev, () => report(true));
  video.addEventListener('timeupdate', () => report(false));
  new MutationObserver(() => report(true)).observe($('#player'), { attributes: true, attributeFilter: ['class'] });
  setInterval(() => { if (state.current && P.mode !== 'native') report(false); }, 2000); // VLC conversion / other engines

  // ---- Settings → This phone app ----
  const settings = $('#settings');
  const box = el('div', { id: 'androidBox' },
    el('h3', { text: 'This phone app' }),
    el('p', { class: 'muted small', text: `Smile Media Streamer for ${ios ? info.device || 'iPhone' : 'Android'} ${info.version || ''} · connected to ${info.server || location.origin}` }),
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn', type: 'button', text: 'Change PC / address…', onclick: () => bridge.changeServer() }),
      ios ? null : el('button', { class: 'btn', type: 'button', text: 'Check for app update', onclick: () => bridge.checkUpdate(true) }), // iOS: updates come from where it was installed
      el('button', { class: 'btn', type: 'button', text: 'Open Tailscale', onclick: () => bridge.openTailscale() })),
    el('h4', { text: 'Wake the PC (Wake-on-LAN)' }),
    el('div', { id: 'androidWake' }),
    el('h4', { text: 'Settings from the desktop app' }),
    el('p', { class: 'muted small', text: 'Your account\'s settings (subtitles, playback, collections, ratings…) are the same everywhere already. This also brings over the desktop app\'s own choices: the section you were viewing, sort order, volume and blurring of Adult thumbnails.' }),
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn', type: 'button', text: 'Use the desktop app\'s settings now', onclick: () => adoptDesktopPrefs(true) })),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: store.get('syncDesktopPrefs', true),
      onchange: e => store.set('syncDesktopPrefs', e.target.checked) }), 'Keep in step: when they change on the desktop, use them here too'),
    el('p', { class: 'muted small', text: ios
      ? `Downloads (⬇ Download) go to the Files app (On My ${info.device || 'iPhone'} › Smile Media Streamer) and keep going with the app closed. 📷 Captures go to Photos.`
      : 'Downloads (⬇ Download) go to your phone\'s Downloads folder. 📱 Save on this device keeps a copy inside the app for watching offline (needs the Tailscale HTTPS address).' }));
  const head = settings.querySelector('.settings-body') || settings;
  const ref = [...settings.querySelectorAll('h3')].find(h => /Other devices/.test(h.textContent));
  const at = ref?.closest('.admin-only') || ref; // "Other devices" is in the admins' block; this part is for everyone on this phone
  at ? at.before(box) : head.append(box);

  // ---- new-episode alerts while the app is closed (AlertJobService checks the PC about hourly) ----
  if (bridge.setAlerts) {
    const alertsBox = el('div', { id: 'androidAlerts' });
    box.querySelector('h4')?.before(alertsBox);
    const renderAlerts = () => alertsBox.replaceChildren(
      el('h4', { text: 'New episodes when the app is closed' }),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: bridge.alertsOn(), onchange: e => setBgAlerts(e.target.checked) }),
        ios ? ' Check the PC for new episodes now and then (iOS picks when, at most about once an hour) and show a notification'
          : ' Check the PC for new episodes about once an hour and show a notification'),
      el('p', { class: 'muted small', text: 'Works whenever this phone can reach the PC (Tailscale connected, or on the home network). It uses a key that can only read the new-episode list; turning this off deletes it.' }));
    async function setBgAlerts(on) {
      try {
        const device = ios ? `${info.device || 'iPhone'} app${info.ios ? ' (iOS ' + info.ios + ')' : ''}` : `Android app${info.android ? ' (Android ' + info.android + ')' : ''}`;
        if (on) { const r = await api('/api/alert-token', { method: 'POST', body: { device } }); bridge.setAlerts(r.token); }
        else { const old = bridge.alertToken(); bridge.setAlerts(''); if (old) await api('/api/alert-token', { method: 'POST', body: { revoke: old } }); }
        renderAlerts(); return true;
      } catch (e) { toast(e.message); renderAlerts(); return false; }
    }
    renderAlerts();
    // on by default: the first time the app is signed in, turn it on (once)
    afterSignIn(async () => { // only counts as done once it actually worked (sign-in can be interrupted)
      if (store.get('bgAlertsSet', false)) return;
      if (bridge.alertsOn() || await setBgAlerts(true)) store.set('bgAlertsSet', true);
    });
  }

  // ---- a tapped notification opens that video ----
  // a tapped 📣 notification opens that page (e.g. 'announcements')
  window.__androidView = name => {
    let tries = 0;
    const go = () => { if (state.user) { if (typeof closeBook === 'function') closeBook(); closeSidebar(); state.view = name; state.group = null; state.folder = null; render(); } else if (++tries < 40) setTimeout(go, 250); };
    go();
  };
  window.__androidOpen = id => {
    let tries = 0;
    const go = () => { const v = state.user && state.byId.get(id); if (v) { if (typeof closeBook === 'function') closeBook(); closeSidebar(); openDetails(v); } else if (++tries < 40) setTimeout(go, 250); };
    go();
  };

  // ---- the phone's own player: sound-track choice and more formats ----
  if (bridge.playNative) {
    // kids: the phone's player isn't counted by screen time, so they always use the normal player (which checks it)
    // adaptive quality (HLS, see encoder-extras.js) in the phone's own player, which always plays HLS: unless turned off,
    // used when it's on, when this phone reaches the PC through Tailscale, or on mobile data
    const useHls = () => {
      const pref = store.get('adaptive', 'auto');
      if (pref === 'off') return false;
      return pref === 'on' || !!(typeof X !== 'undefined' && X.client?.tailscale) || navigator.connection?.type === 'cellular';
    };
    // forSound: opened to pick a sound track, so skip the adaptive stream (it carries only the first track)
    const playNative = async (v, start, forSound) => {
      if (state.account?.role === 'kid') return openPlayer(v);
      let audioCount = 0; try { audioCount = ((await api(`/api/videos/${v.id}/extras`)).audio || []).length; } catch {}
      bridge.playNative(JSON.stringify({ id: v.id, title: v.title, start: start || 0, hls: !forSound && useHls(), audioCount }));
    };
    // in the playback bar: switch to the phone's player at the same spot
    const pNative = el('button', { id: 'pNative', class: 'icon-btn', type: 'button', text: '🎧', title: 'Phone player: choose the sound track' });
    $('#pClose').before(pNative);
    pNative.onclick = () => { const v = state.current; if (!v) return; const t = pTime(); savePosition(true); pPause(); playNative(v, t); };
    // on the details screen: offered when the file has more than one sound track
    const dNative = el('button', { id: 'dNative', class: 'btn big hidden', type: 'button', text: '🎧 Choose sound track…', title: 'Play in the phone’s own player, which can switch sound tracks' });
    $('#dRestart').after(dNative);
    dNative.onclick = () => { const v = state.current; if (v) playNative(v, v.position > 10 && (!v.duration || v.position < v.duration - 15) ? v.position : 0, true); };
    new MutationObserver(async () => {
      const v = state.current;
      if (!v || !isDetails()) return dNative.classList.add('hidden');
      if (dNative.dataset.for === v.id) return;
      dNative.dataset.for = v.id; dNative.classList.add('hidden');
      try { const x = await api(`/api/videos/${v.id}/extras`); if (state.current?.id === v.id && (x.audio || []).length > 1) dNative.classList.remove('hidden'); } catch {}
    }).observe($('#player'), { attributes: true, attributeFilter: ['class'] });
    // back from the phone's player: save where it stopped, show the details again
    // a video from another PC (peers.js opens it in a pop-up with a plain <video>): offer the phone's own player too;
    // the same for a video in the cluster (cluster.js: /clusterstream/<key>), on app versions that take one (info.nativeCluster)
    new MutationObserver(() => {
      const pv = document.querySelector('#modal[open] video.peer-video');
      if (!pv || pv.dataset.native || state.account?.role === 'kid') return;
      pv.dataset.native = '1';
      const path = new URL(pv.src, location.href).pathname;
      const m = /\/peerstream\/([a-f0-9]{1,32})\/([a-f0-9]{16})$/.exec(path);
      const c = info.nativeCluster && /^\/clusterstream\/([^/]{1,300})$/.exec(path); // the key as the page encoded it
      if (!m && !c) return;
      pv.after(el('button', { class: 'btn small', type: 'button', text: '🎧 Phone player', title: 'Play it in the phone’s own player (more formats, sound tracks)', onclick: () => {
        const t = pv.currentTime || 0; pv.pause();
        const title = $('#modalTitle')?.textContent || '';
        bridge.playNative(JSON.stringify(c ? { cluster: c[1], title, start: t } : { id: m[2], peer: m[1], title, start: t }));
        $('#modal').close();
      } }));
    }).observe(document.body, { childList: true, subtree: true });
    window.__androidNativeDone = r => {
      if (r.cluster) { // a cluster video: r.id is its key as /clusterstream/ had it; ended = watched (the PC drops it past 95%)
        if (r.error) return toast(r.error);
        let key; try { key = decodeURIComponent(r.id); } catch { return; }
        return api('/api/cluster/progress', { method: 'POST', body: { key, t: r.ended && r.d ? r.d : r.t, d: r.d || 0 } }).catch(() => {});
      }
      const v = state.byId.get(r.id); if (!v) return;
      if (r.error) return toast(r.error);
      const pos = r.ended && v.duration ? v.duration : r.t;
      v.position = pos; v.watchedAt = Date.now();
      api(`/api/videos/${v.id}`, { method: 'PATCH', body: { position: pos } }).catch(() => {});
      if (state.current?.id === v.id) openDetails(v, true);
    };
  }

  // ---- Android TV: big, remote-friendly layout; the remote's arrows move between items ----
  if (info.tv) {
    document.body.classList.add('tv-app');
    const focusable = () => [...document.querySelectorAll('dialog[open] a, dialog[open] button, dialog[open] input, dialog[open] select, dialog[open] [tabindex]:not([tabindex="-1"])').values()]
      .concat(document.querySelector('dialog[open]') ? [] : [...document.querySelectorAll('a[href], a[onclick], nav a, button, input, select, textarea, [tabindex]:not([tabindex="-1"])')])
      .filter(e => e.offsetParent && !e.disabled && e.getBoundingClientRect().width > 0);
    const DIRS = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    document.addEventListener('keydown', e => {
      const d = DIRS[e.key]; if (!d) return;
      if (typeof UM !== 'undefined' && UM.open) return; // the account menu moves its own focus (↑/↓ in usermenu.js)
      const cur = document.activeElement;
      if (cur && /^(INPUT|TEXTAREA)$/.test(cur.tagName) && !['checkbox', 'radio', 'range', 'button', 'submit'].includes(cur.type) && d[0]) return; // ← → move the text cursor while typing
      // dropdowns are stepped over like buttons; OK opens them
      if (cur?.type === 'range' && d[0]) return; // sliders move with ← →
      const pl = $('#player'), barHidden = !pl.classList.contains('hidden') && !isDetails() && pl.classList.contains('idle');
      if (barHidden && d[0]) return;                                            // playing with the bar hidden: ← → jump (app.js)
      if (barHidden) { e.preventDefault(); wake(); $('#pBack')?.focus(); return; } // ▲ ▼ bring the playback bar up
      const from = cur && cur !== document.body ? cur.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
      const cx = from.left + from.width / 2, cy = from.top + from.height / 2;
      let best = null, bestScore = Infinity;
      for (const el2 of focusable()) {
        if (el2 === cur) continue;
        const r = el2.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        const dx = x - cx, dy = y - cy;
        const along = dx * d[0] + dy * d[1]; if (along <= 4) continue;           // must lie in that direction
        const across = Math.abs(dx * d[1]) + Math.abs(dy * d[0]);
        const score = along + across * 4; // strongly prefer what's straight ahead (same row / column)
        if (score < bestScore) { bestScore = score; best = el2; }
      }
      if (best) { e.preventDefault(); best.focus({ preventScroll: false }); best.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); }
    }, true);
    // OK on a focused link-like element (nav entries, chips) clicks it
    document.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      const a = document.activeElement;
      if (a && a.matches('nav a, .chip, [data-notices], .remote-dev, .remote-item') && !a.matches('button')) {
        e.preventDefault();
        const text = a.textContent, inNav = !!a.closest('nav');
        a.click();
        // the sidebar is redrawn: keep the remote's focus on the entry that was chosen
        if (inNav) setTimeout(() => [...document.querySelectorAll('nav a')].find(x => x.textContent === text)?.focus(), 50);
      }
    });
    // sidebar entries and chips are links without href: make them reachable with the remote
    const makeFocusable = () => document.querySelectorAll('nav a:not([href]):not([tabindex]), .chip:not(button):not([tabindex])').forEach(a => a.setAttribute('tabindex', '0'));
    new MutationObserver(makeFocusable).observe(document.body, { childList: true, subtree: true });
    makeFocusable();
    setTimeout(() => { if (document.activeElement === document.body) (document.querySelector('.card') || document.querySelector('nav a'))?.focus(); }, 1500);
  }
})();

// ---- in a phone's browser, over Tailscale: offer the app the first time ----
async function offerApp() {
  if (!/Android/i.test(navigator.userAgent)) return;
  if (store.get('androidPrompt', null)) return;
  let s; try { s = await (await fetch('/api/status', { cache: 'no-store' })).json(); } catch { return; }
  if (!s.client?.androidApp || !s.client.tailscale) return;
  const done = () => { store.set('androidPrompt', 'seen'); card.remove(); };
  const card = el('div', { class: 'android-offer', role: 'dialog', 'aria-label': 'Get the Android app' },
    el('div', { class: 'ao-text' },
      el('b', { text: '📱 Get the Android app' }),
      el('div', { class: 'small muted', text: `Smile Media Streamer ${s.client.androidApp.version} for Android: the same library and player as the desktop app, with lock-screen controls, landscape fullscreen and downloads. ${(s.client.androidApp.size / 1e6).toFixed(1)} MB.` })),
    el('div', { class: 'ao-btns' },
      el('a', { class: 'btn primary small', href: '/android/', onclick: () => store.set('androidPrompt', 'seen'), text: 'Get the app' }),
      el('button', { class: 'btn ghost small', type: 'button', onclick: done, text: 'Not now' })));
  document.body.append(card);
}
