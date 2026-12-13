'use strict';
// Phone as a remote (and any device as a remote for any other): every signed-in window reports what it's playing,
// follows commands sent from the user's other devices, and offers the 📡 Remote screen to control them, including
// browsing the library and starting something on the other device. Server side: lib/remote.js.
(() => {
  // ---- this device's id (kept per browser / app) ----
  function deviceId() {
    let id = store.get('deviceId', null);
    if (!id) { id = Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 8)).join('-'); store.set('deviceId', id); }
    return id;
  }
  window.svvDeviceId = deviceId(); // localStorage 'vb.deviceId'; also used by watch-together / continue-on-another-device
  window.remoteQuery = () => '?device=' + encodeURIComponent(deviceId()) + (store.get('deviceName', '') ? '&name=' + encodeURIComponent(store.get('deviceName', '')) : '');

  let devices = [], target = null; // other connected devices; the one the remote screen controls
  const others = () => devices.filter(d => d.id !== deviceId());

  // ---- hook into the live-event connection (opened by app.js connectEvents) ----
  const connect = connectEvents;
  connectEvents = function () {
    connect.apply(this, arguments);
    if (!events || events.svvRemote) return;
    events.svvRemote = true;
    events.addEventListener('remote-devices', e => { devices = JSON.parse(e.data); onDevices(); });
    events.addEventListener('remote-state', e => {
      const { device, state: st } = JSON.parse(e.data);
      const d = devices.find(x => x.id === device); if (d) { d.state = st; d.stateAt = Date.now(); }
      if (dlg.open) renderDevices(), device === target && renderControls();
    });
    events.addEventListener('remote-command', e => onCommand(JSON.parse(e.data)));
  };

  // ---- reporting what this window plays (only while another device could be listening) ----
  const pl = $('#player');
  function snapshot() {
    const v = state.current;
    if (!v || pl.classList.contains('hidden')) return { idle: true };
    const i = state.queue.indexOf(v.id);
    const list = sel => sel && !sel.classList.contains('hidden') && sel.options.length > 1
      ? { options: [...sel.options].map(o => ({ value: o.value, label: o.textContent })), value: sel.value } : null;
    return {
      id: v.id, title: v.title, sub: v.series || (v.groupKey && state.groups.get(v.groupKey)?.name) || '',
      ep: isEpisode(v) ? epCode(v) : '', details: isDetails(), playing: !isDetails() && !pPaused(),
      time: Math.round(pTime() * 10) / 10, duration: Math.round(pDuration()), volume: P.volume,
      muted: P.mode === 'vlc' ? !!P.muted : video.muted, hasPrev: i > 0, hasNext: i >= 0 && i < state.queue.length - 1,
      subs: list($('#pSubs')), audio: list($('#pbAudio')),
    };
  }
  let lastSent = '', sendT = null, lastAt = 0;
  function report(force) {
    if (!state.user || !others().length) return;
    clearTimeout(sendT);
    sendT = setTimeout(() => {
      const s = snapshot(), key = JSON.stringify({ ...s, time: 0 });
      if (!force && key === lastSent && Date.now() - lastAt < 5000) return;
      lastSent = key; lastAt = Date.now();
      api('/api/remote/state', { method: 'POST', body: { device: deviceId(), state: s } }).catch(() => {});
    }, 150);
  }
  for (const ev of ['play', 'pause', 'seeked', 'volumechange', 'loadedmetadata', 'ended']) video.addEventListener(ev, () => report(true));
  video.addEventListener('timeupdate', () => report(false));
  new MutationObserver(() => report(true)).observe(pl, { attributes: true, attributeFilter: ['class'] });
  $('#pSubs').addEventListener('change', () => report(true));
  setInterval(() => { if (state.current && !pPaused()) report(false); }, 5000);

  // ---- following commands from the user's other devices ----
  let toldFrom = null;
  function onCommand(c) {
    if (c.from && c.from !== toldFrom) { toldFrom = c.from; toast(`📡 Controlled from ${c.from}`); }
    const pick = (sel, value) => { if (!sel) return; sel.value = value; sel.dispatchEvent(new Event('change', { bubbles: true })); };
    switch (c.cmd) {
      case 'open': {
        const v = state.byId.get(c.id);
        if (!v) return toast('📡 That video isn’t in this device’s library.');
        if (!pl.classList.contains('hidden')) closePlayer();
        openPlayer(v);
        break;
      }
      case 'play': if (state.current && isDetails()) playFromDetails(false); else pPlay(); break;
      case 'pause': pPause(); break;
      case 'toggle': if (state.current && isDetails()) playFromDetails(false); else pToggle(); break;
      case 'seek': if (isFinite(c.t)) pSeek(+c.t); break;
      case 'seekBy': if (isFinite(c.d)) pSeekBy(+c.d); break;
      case 'volume': if (isFinite(c.v)) pSetVolume(Math.max(0, Math.min(1, +c.v)), false); break;
      case 'mute': pToggleMute(); break;
      case 'next': step(1); break;
      case 'prev': step(-1); break;
      case 'subs': pick($('#pSubs'), c.value); break;
      case 'audio': pick($('#pbAudio'), c.value); break;
      case 'fullscreen': pFullscreen(); break;
      case 'stop': closePlayer(); break;
    }
    report(true);
  }

  // ---- the 📡 Remote screen ----
  const btn = el('button', { id: 'remoteBtn', class: 'icon-btn hidden', type: 'button', title: 'Remote: control your other devices', text: '📡' });
  (document.querySelector('.user-menu-wrap') || $('#settingsBtn')).before(btn); // a top-bar button: before the account menu (usermenu.js)
  const dlg = el('dialog', { id: 'remote', class: 'settings remote', 'aria-labelledby': 'remoteTitle' });
  document.body.append(dlg);
  btn.onclick = openRemote;

  function onDevices() {
    btn.classList.toggle('hidden', !others().length);
    if (target && !others().some(d => d.id === target)) target = null;
    report(true); // a device just connected: tell it what's playing here
    if (dlg.open) renderAll();
  }
  async function openRemote() {
    try { devices = (await api('/api/remote/devices')).devices; } catch {}
    if (!target || !others().some(d => d.id === target)) target = (others().find(d => d.state && !d.state.idle) || others()[0])?.id || null;
    renderAll();
    if (!dlg.open) dlg.showModal();
  }
  const send = cmd => api('/api/remote/command', { method: 'POST', body: { from: deviceId(), target, cmd } }).catch(e => toast(e.message));

  const icon = d => d.kind === 'desktop' ? '🖥' : d.kind === 'phone' ? '📱' : '🌐';
  const nowLine = s => !s || s.idle ? 'Nothing playing' : `${s.details ? 'Showing' : s.playing ? '▶ Playing' : '⏸ Paused'} ${s.title}${s.ep ? ' · ' + s.ep : ''}`;
  // the position, moved on by the time since it was reported while playing
  const liveTime = d => { const s = d.state; return !s || s.idle ? 0 : Math.min(s.duration || Infinity, s.time + (s.playing ? (Date.now() - (d.stateAt || Date.now())) / 1000 : 0)); };

  const devBox = el('div', { class: 'remote-devices' }), ctlBox = el('div', { class: 'remote-controls' }), browseBox = el('div', { class: 'remote-browse' });
  function renderAll() {
    dlg.replaceChildren(
      el('div', { class: 'settings-head' }, el('h2', { id: 'remoteTitle', text: '📡 Remote' }),
        el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Close', onclick: () => dlg.close() })),
      devBox, ctlBox, browseBox);
    renderDevices(); renderControls(); renderBrowse();
  }
  function renderDevices() {
    const list = others();
    devBox.replaceChildren(...(list.length ? list.map(d => el('button', { type: 'button', class: 'remote-dev' + (d.id === target ? ' on' : ''), onclick: () => { target = d.id; renderAll(); } },
      el('span', { class: 'rd-icon', text: icon(d) }),
      el('span', { class: 'rd-text' }, el('b', { text: d.name }), el('span', { class: 'small muted', text: nowLine(d.state) }))))
      : [el('p', { class: 'muted', text: 'None of your other devices are open right now. Open Smile Media Streamer on the PC (or another phone or browser), signed in to this account, and it shows up here.' })]));
  }
  let seekDragging = false;
  function renderControls() {
    const d = devices.find(x => x.id === target);
    if (!d) return ctlBox.replaceChildren();
    const s = d.state;
    if (!s || s.idle) return ctlBox.replaceChildren(el('p', { class: 'muted small', text: `Nothing is playing on ${d.name}. Pick something below to play it there.` }));
    if (seekDragging) return;
    const t = liveTime(d);
    const seek = el('input', { type: 'range', class: 'remote-seek', min: 0, max: Math.max(1, s.duration || 0), step: 1, value: Math.round(t), 'aria-label': 'Position' });
    const cur = el('span', { class: 'small muted', text: fmtTime(t) });
    seek.addEventListener('input', () => { seekDragging = true; cur.textContent = fmtTime(+seek.value); });
    seek.addEventListener('change', () => { seekDragging = false; send({ cmd: 'seek', t: +seek.value }); });
    const b = (text, title, cmd, extra = {}) => el('button', { class: 'btn remote-btn', type: 'button', text, title, 'aria-label': title, onclick: () => send(cmd), ...extra });
    const vol = el('input', { type: 'range', class: 'remote-vol', min: 0, max: 100, value: Math.round((s.volume ?? 1) * 100), 'aria-label': 'Volume' });
    vol.addEventListener('change', () => send({ cmd: 'volume', v: +vol.value / 100 }));
    const select = (info, cmd, label) => info ? el('label', { class: 'field remote-select' }, label,
      el('select', { onchange: e => send({ cmd, value: e.target.value }) }, ...info.options.map(o => el('option', { value: o.value, text: o.label, selected: o.value === info.value })))) : null;
    ctlBox.replaceChildren(
      el('div', { class: 'remote-now' }, el('b', { text: s.title }), el('span', { class: 'small muted', text: [s.sub, s.ep].filter(Boolean).join(' · ') })),
      el('div', { class: 'remote-seekrow' }, cur, seek, el('span', { class: 'small muted', text: fmtTime(s.duration) })),
      el('div', { class: 'remote-row' },
        b('⏮', 'Previous', { cmd: 'prev' }, { disabled: !s.hasPrev }),
        b('⏪ 10', 'Back 10 seconds', { cmd: 'seekBy', d: -10 }),
        b(s.playing ? '⏸' : '▶', s.playing ? 'Pause' : 'Play', { cmd: s.playing ? 'pause' : 'play' }, { class: 'btn primary remote-btn remote-main' }),
        b('10 ⏩', 'Forward 10 seconds', { cmd: 'seekBy', d: 10 }),
        b('⏭', 'Next', { cmd: 'next' }, { disabled: !s.hasNext })),
      el('div', { class: 'remote-row' },
        b(s.muted ? '🔇' : '🔊', s.muted ? 'Unmute' : 'Mute', { cmd: 'mute' }), vol,
        b('⛶', 'Fullscreen', { cmd: 'fullscreen' }), b('⏹', 'Stop', { cmd: 'stop' })),
      el('div', { class: 'remote-row' }, select(s.subs, 'subs', 'Subtitles'), select(s.audio, 'audio', 'Sound')));
  }
  setInterval(() => { if (dlg.open && !seekDragging) renderControls(); }, 1000); // keep the clock moving

  // browse the library and start something on the other device
  let browseKind = 'continue', browseQuery = '';
  function renderBrowse() {
    const d = devices.find(x => x.id === target);
    if (!d) return browseBox.replaceChildren();
    const chip = (k, label) => el('button', { type: 'button', class: 'chip' + (browseKind === k ? ' on' : ''), text: label, onclick: () => { browseKind = k; renderBrowse(); } });
    const q = el('input', { type: 'search', placeholder: 'Search the library', value: browseQuery, 'aria-label': 'Search the library' });
    q.addEventListener('input', () => { browseQuery = q.value; drawList(); });
    const list = el('div', { class: 'remote-list' });
    function drawList() {
      const words = norm(browseQuery).split(' ').filter(Boolean);
      let vids = state.videos.filter(v => v.category !== 'adult');
      if (browseKind === 'continue' && !words.length) vids = vids.filter(v => v.position > 10 && (!v.duration || v.position < v.duration - 30)).sort((a, b) => (b.watchedAt || 0) - (a.watchedAt || 0));
      else if (browseKind === 'shows') vids = vids.filter(v => isEpisode(v) && v.category !== 'anime');
      else if (browseKind === 'movies') vids = vids.filter(v => !isEpisode(v) && v.category !== 'anime');
      else if (browseKind === 'anime') vids = vids.filter(v => v.category === 'anime');
      if (words.length) vids = vids.filter(v => { const h = norm([v.title, v.series, v.name, v.folder, ...(v.tags || [])].join(' ')); return words.every(w => h.includes(w)); });
      if (browseKind !== 'continue' || words.length) vids = vids.slice().sort((a, b) => norm(a.title).localeCompare(norm(b.title)) || (a.parsed.season || 0) - (b.parsed.season || 0) || (a.parsed.episode || 0) - (b.parsed.episode || 0));
      list.replaceChildren(...(vids.length ? vids.slice(0, 60).map(v => el('button', { type: 'button', class: 'remote-item', onclick: () => { send({ cmd: 'open', id: v.id }); toast(`Opening on ${d.name}`); } },
        el('span', { class: 'ri-title', text: v.title }),
        el('span', { class: 'small muted', text: [v.series, isEpisode(v) ? epCode(v) : '', v.position > 10 && v.duration ? `${Math.round(v.position / v.duration * 100)}% watched` : '', v.duration ? fmtTime(v.duration) : ''].filter(Boolean).join(' · ') }),
        el('span', { class: 'ri-play', text: '▶' })))
        : [el('p', { class: 'muted small', text: browseKind === 'continue' && !words.length ? 'Nothing half-watched. Pick a section or search.' : 'Nothing found.' })]));
    }
    browseBox.replaceChildren(el('h4', { text: `Play on ${d.name}` }),
      el('div', { class: 'chips remote-chips' }, chip('continue', 'Continue'), chip('shows', 'Shows'), chip('movies', 'Movies'), chip('anime', 'Anime'), chip('all', 'All')),
      q, list);
    drawList();
  }

  // ---- "Play on…" on the details screen, when another device is connected ----
  const playOn = el('button', { id: 'dPlayOn', class: 'btn big hidden', type: 'button', text: '📡 Play on…', title: 'Play this on another of your devices' });
  $('#dRestart').after(playOn);
  playOn.onclick = async () => {
    const v = state.current; if (!v) return;
    const list = others();
    if (list.length === 1) { target = list[0].id; await send({ cmd: 'open', id: v.id }); return toast(`Playing on ${list[0].name}`); }
    await openRemote();
  };
  new MutationObserver(() => playOn.classList.toggle('hidden', !others().length || !isDetails())).observe(pl, { attributes: true, attributeFilter: ['class'] });
})();
