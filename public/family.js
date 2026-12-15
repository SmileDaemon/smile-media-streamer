// Family features (browser side; server side is lib/family.js):
//  - Screen time for kids: time left in the top bar, warnings 5 minutes before the end / bedtime, a "time's up"
//    screen with a parent override, and the admin's limits per kids profile (Settings → Users → Screen time…)
//  - Shared playlists: sidebar → 🎞 Playlists, "＋ Playlist" on the details screen and in the selection bar
//  - Guest passes (admin): Settings → Guest passes, and "Guest pass…" on a details screen
//  - Keyboard shortcut help (press ?) and a high-contrast mode (Settings → Appearance)
const family = (() => {
  const F = { st: null, warned: {}, lists: [], users: [], playing: null };
  const mins = s => Math.max(0, Math.ceil(s / 60));
  const fmtLeft = s => { if (s < 3600) return `${mins(s)} min`; const m = mins(s % 3600); return `${Math.floor(s / 3600)} h` + (m ? ` ${m} min` : ''); };
  const isKid = () => state.account?.role === 'kid';

  // ======================= screen time (kids) =======================
  const chip = el('span', { id: 'screenChip', class: 'screen-chip hidden', title: 'Screen time left today' });
  ($('.user-menu-wrap') || $('#logoutBtn'))?.before(chip); // in the top bar, left of the account menu (usermenu.js), not inside it
  function showStatus(st) {
    F.st = st;
    if (!isKid() || !st?.limited) { chip.classList.add('hidden'); return; }
    const parts = [];
    if (st.allowedUntil) parts.push(`⏳ extra time until ${new Date(st.allowedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    else if (st.blocked) parts.push(st.reason === 'bedtime' ? '🌙 Bedtime' : '⏳ Time’s up');
    else if (st.leftSec != null) parts.push(`⏳ ${fmtLeft(st.leftSec)} left`);
    else if (st.bedtimeInSec != null) parts.push(`🌙 Bedtime ${st.bedtime}`);
    chip.textContent = parts.join(' · '); chip.classList.toggle('hidden', !parts.length);
    // warnings, once each
    const soon = (k, cond, msg) => { if (cond && !F.warned[k]) { F.warned[k] = true; toast(msg); } else if (!cond) F.warned[k] = false; };
    soon('time', !st.allowedUntil && st.leftSec != null && st.leftSec > 0 && st.leftSec <= 300, `5 minutes of screen time left`);
    soon('bed', !st.allowedUntil && st.bedtimeInSec != null && st.bedtimeInSec <= 300, `Bedtime in ${mins(st.bedtimeInSec)} minutes`);
    soon('extra', st.allowedUntil && st.allowedUntil - Date.now() <= 300000, 'The extra time ends in 5 minutes');
    if (st.blocked && (isPlaying() || musicPlaying())) { if (isPlaying()) pPause(); window.musicPause?.(); timesUp(); }
  }
  async function refresh() { if (!isKid()) return showStatus(null); try { showStatus(await api('/api/screentime')); } catch {} }
  // 🎵 a song playing (music.js) counts like a video playing; a paused one doesn't
  function musicPlaying() { return !!window.musicPlaying?.(); }
  async function tick() { F.ticked = Date.now(); try { showStatus(await api('/api/screentime/tick', { method: 'POST', body: {} })); } catch {} }
  setInterval(async () => {
    if (!isKid()) return;
    const watching = (isPlaying() && !(P.mode === 'native' && video.paused)) || musicPlaying();
    if (watching) return tick();
    try { showStatus(await api('/api/screentime')); } catch {}
  }, 30000);
  // music.js calls this as a song plays, so listening is counted even when the timer above is slowed down (a phone
  // with its screen off keeps playing music)
  function listening() { if (isKid() && Date.now() - (F.ticked || 0) > 25000) tick(); }
  // music.js: is the kid out of time (as last heard), and a fresh look when a song is refused
  const blocked = () => isKid() && !!F.st?.blocked;
  async function check() {
    if (!isKid()) return false;
    try { const st = await api('/api/screentime'); showStatus(st); return !!st.blocked; } catch { return false; }
  }
  // A kid out of time or past bedtime gets the "time's up" screen instead of the player (otherwise the refused stream
  // would look like a file the browser can't play, and the player would try VLC).
  const _openPlayer = openPlayer;
  openPlayer = function (...args) {
    if (!isKid()) return _openPlayer.apply(this, args);
    api('/api/screentime').then(st => { showStatus(st); if (st.blocked) timesUp(); else _openPlayer.apply(this, args); })
      .catch(() => _openPlayer.apply(this, args));
  };
  // starting a video while out of time shows the screen right away
  video.addEventListener('play', () => { if (isKid() && F.st?.blocked) { video.pause(); timesUp(); } });
  function timesUp() {
    const st = F.st || {};
    const secret = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Parent’s password or PIN' });
    const minutes = el('select', { class: 'small-select' }, ...[15, 30, 60, 120].map(n => el('option', { value: n, text: `${n} more minutes`, selected: n === 30 })));
    const err = el('div', { class: 'error' });
    modal(st.reason === 'bedtime' ? '🌙 It’s bedtime' : '⏳ Screen time is up',
      el('div', { class: 'stack wide times-up' },
        el('p', { class: 'big-emoji', text: st.reason === 'bedtime' ? '😴' : '🎈' }),
        el('p', { text: st.reason === 'bedtime' ? `Videos and music can be played again from ${st.wake}.` : 'That’s all the videos and music for today. See you tomorrow!' }),
        el('details', {}, el('summary', { text: 'Grown-ups: allow more time' }),
          el('form', { class: 'stack', onsubmit: async e => {
            e.preventDefault(); err.textContent = '';
            try { showStatus(await api('/api/screentime/override', { method: 'POST', body: { secret: secret.value, minutes: +minutes.value } })); closeModal(); toast(`${minutes.value} more minutes allowed`); }
            catch (x) { err.textContent = x.message; secret.value = ''; }
          } }, secret, minutes, el('button', { class: 'btn primary', text: 'Allow' }), err))));
  }
  // admin: limits for one kids profile
  async function editScreenTime(u) {
    let st = {}; try { st = await api('/api/screentime?user=' + encodeURIComponent(u.name)); } catch {}
    const daily = el('select', { class: 'series-input' }, ...[[0, 'No daily limit'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours']]
      .map(([v, t]) => el('option', { value: v, text: t, selected: (st.daily || 0) === v })));
    const bed = el('input', { type: 'time', value: st.bedtime || '' }), wake = el('input', { type: 'time', value: st.wake || '07:00' });
    const err = el('div', { class: 'error' });
    modal(`Screen time for ${u.name}`, el('div', { class: 'stack wide' },
      el('p', { class: 'muted small', text: `Watched today: ${mins(st.usedSec || 0)} min.` + (st.allowedUntil ? ` Extra time until ${new Date(st.allowedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : '') }),
      el('label', { class: 'field' }, 'Daily allowance', daily),
      el('div', { class: 'field' }, 'Bedtime (no videos or music between these times; leave the first empty for none)', el('div', { class: 'row' }, bed, el('span', { class: 'muted', text: 'until' }), wake)),
      el('p', { class: 'muted small', text: 'They get a warning 5 minutes before. A parent can allow more time on the spot with an admin’s password or quick-switch PIN.' }), err),
      el('div', { class: 'row-btns' },
        el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
          try { await api('/api/screentime/settings', { method: 'PUT', body: { user: u.name, daily: +daily.value, bedtime: bed.value, wake: wake.value } }); closeModal(); toast('Screen time saved'); }
          catch (x) { err.textContent = x.message; }
        } }),
        el('button', { class: 'btn', type: 'button', text: '+30 min today', onclick: async () => {
          try { await api('/api/screentime/override', { method: 'POST', body: { user: u.name, minutes: 30 } }); closeModal(); toast(`${u.name} can watch 30 more minutes`); } catch (x) { err.textContent = x.message; }
        } })));
  }

  // ======================= shared playlists =======================
  async function loadLists() {
    try { const r = await api('/api/playlists'); F.lists = r.playlists; F.users = r.users; } catch { F.lists = []; }
    updateNav();
    if (state.view === 'playlists' || state.view?.startsWith?.('playlist:')) render();
  }
  function updateNav() {
    const nav = $('#views'); if (!nav) return;
    let a = nav.querySelector('[data-playlists]');
    if (!a) {
      a = el('a', { 'data-playlists': '1', onclick: () => { state.view = 'playlists'; state.group = null; state.folder = null; closeSidebar(); render(); } },
        el('span', { text: '🎞 Playlists' }), el('span', { class: 'count' }));
      const before = [...nav.children].find(x => /Library stats|Saved on this device/.test(x.textContent));
      nav.insertBefore(a, before || null);
    }
    a.classList.toggle('active', (state.view === 'playlists' || String(state.view).startsWith('playlist:')) && !state.folder);
    a.querySelector('.count').textContent = F.lists.length || '';
  }
  const listById = id => F.lists.find(l => l.id === id);
  const accessText = l => l.access === 'owner' ? (Object.keys(l.share || {}).length ? `Shared with ${Object.keys(l.share).length}` : 'Only you') : `${l.owner}’s · ${l.access === 'edit' ? 'you can edit' : 'view only'}`;
  async function newList(items = []) {
    const name = prompt('Name for the new playlist:'); if (!name) return null;
    try { const l = await api('/api/playlists', { method: 'POST', body: { name, items } }); await loadLists(); toast(`Playlist “${l.name}” created`); return l; } catch (e) { toast(e.message); return null; }
  }
  async function patch(l, body, msg) {
    try { await api(`/api/playlists/${l.id}`, { method: 'PATCH', body }); await loadLists(); if (msg) toast(msg); } catch (e) { toast(e.message); }
  }
  function listsView() {
    return el('div', { class: 'device-view w-upnext' },
      el('div', { class: 'section-head' }, el('h3', { text: 'Playlists' }), el('button', { class: 'btn primary small', type: 'button', text: '＋ New playlist', onclick: () => newList() })),
      el('p', { class: 'muted small', text: 'Lists of videos you can play in order and share with other accounts on this PC. Add videos from their details screen (＋ Playlist) or select several and use “＋ Playlist”.' }),
      ...(F.lists.length ? F.lists.map(l => el('div', { class: 'off-card', role: 'button', tabindex: 0, onclick: () => { state.view = 'playlist:' + l.id; render(); } },
        el('div', { class: 'off-thumb' }, (() => { const v = state.byId.get(l.items[0]); return v?.hasThumb ? el('img', { src: `/thumb/${v.id}`, alt: '' }) : el('span', { text: '🎞' }); })()),
        el('div', { class: 'off-info' }, el('b', { text: l.name }), el('div', { class: 'muted small', text: `${l.items.length} video${l.items.length === 1 ? '' : 's'} · ${accessText(l)}` })),
        el('div', { class: 'off-actions' }, el('button', { class: 'icon-btn', type: 'button', text: '▶', title: 'Play all', onclick: e => { e.stopPropagation(); playList(l); } }))))
        : [el('p', { class: 'muted', text: 'No playlists yet.' })]));
  }
  function playList(l, startId) {
    const ids = l.items.filter(id => state.byId.has(id));
    if (!ids.length) return toast('This playlist has nothing you can watch');
    state.queue = ids; F.playing = l.id;
    openPlayer(state.byId.get(startId && ids.includes(startId) ? startId : ids[0]), true);
  }
  video.addEventListener('ended', () => { // next video of the playlist (a show's next episode is already handled by app.js)
    if (!F.playing || !state.current) return;
    const i = state.queue.indexOf(state.current.id), next = state.byId.get(state.queue[i + 1]);
    if (next && !(next.groupKey && next.groupKey === state.current.groupKey)) { toast(`Next: ${next.title}`); setTimeout(() => step(1), 1500); }
  });
  function listView(l) {
    const items = l.items.map(id => state.byId.get(id)).filter(Boolean), canEdit = l.access !== 'view';
    const move = (i, d) => { const ids = [...l.items]; const [x] = ids.splice(i, 1); ids.splice(Math.max(0, Math.min(ids.length, i + d)), 0, x); patch(l, { items: ids }); };
    return el('div', { class: 'device-view w-upnext' },
      el('div', { class: 'section-head' },
        el('button', { class: 'btn ghost small', type: 'button', text: '← Playlists', onclick: () => { state.view = 'playlists'; render(); } }),
        el('h3', { text: l.name }),
        el('div', { class: 'row-btns' },
          items.length ? el('button', { class: 'btn primary small', type: 'button', text: '▶ Play all', onclick: () => playList(l) }) : null,
          l.access === 'owner' ? el('button', { class: 'btn small', type: 'button', text: 'Share…', onclick: () => share(l) }) : null,
          canEdit ? el('button', { class: 'btn ghost small', type: 'button', text: 'Rename', onclick: () => { const n = prompt('New name:', l.name); if (n) patch(l, { name: n }); } }) : null,
          el('button', { class: 'btn ghost small', type: 'button', text: l.access === 'owner' ? 'Delete' : 'Remove from my list', onclick: async () => {
            if (!confirm(l.access === 'owner' ? `Delete the playlist “${l.name}”? The videos stay in the library.` : `Stop seeing “${l.name}”?`)) return;
            try { await api(`/api/playlists/${l.id}`, { method: 'DELETE' }); state.view = 'playlists'; await loadLists(); } catch (e) { toast(e.message); }
          } }))),
      el('p', { class: 'muted small', text: accessText(l) + (l.hidden ? ` · ${l.hidden} video${l.hidden === 1 ? '' : 's'} you can’t see` : '') }),
      ...(items.length ? items.map((v, i) => el('div', { class: 'off-card' },
        el('div', { class: 'off-thumb' }, v.hasThumb ? el('img', { src: `/thumb/${v.id}`, alt: '' }) : el('span', { text: '🎬' })),
        el('div', { class: 'off-info' }, el('b', { text: `${i + 1}. ${v.title}` }), el('div', { class: 'muted small', text: [v.duration ? fmtTime(v.duration) : null, v.ext.toUpperCase()].filter(Boolean).join(' · ') })),
        el('div', { class: 'off-actions' },
          el('button', { class: 'icon-btn', type: 'button', text: '▶', title: 'Play from here', onclick: () => playList(l, v.id) }),
          canEdit ? el('button', { class: 'icon-btn', type: 'button', text: '↑', title: 'Move up', disabled: i === 0, onclick: () => move(i, -1) }) : null,
          canEdit ? el('button', { class: 'icon-btn', type: 'button', text: '↓', title: 'Move down', disabled: i === items.length - 1, onclick: () => move(i, 1) }) : null,
          canEdit ? el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Remove from the playlist', onclick: () => patch(l, { remove: [v.id] }) }) : null)))
        : [el('p', { class: 'muted', text: 'Nothing here yet.' })]));
  }
  function share(l) {
    const rows = F.users.map(u => {
      const sel = el('select', { class: 'small-select', 'data-user': u }, el('option', { value: '', text: 'Not shared' }), el('option', { value: 'view', text: 'Can watch' }), el('option', { value: 'edit', text: 'Can edit' }));
      sel.value = l.share?.[u] || '';
      return el('li', {}, el('span', { text: u }), sel);
    });
    modal(`Share “${l.name}”`, el('div', { class: 'stack wide' },
      el('p', { class: 'muted small', text: 'People only see the videos in it that their own account is allowed to see.' }),
      rows.length ? el('ul', { class: 'list' }, rows) : el('p', { class: 'muted', text: 'There are no other accounts on this PC yet.' })),
      el('div', { class: 'row-btns' }, el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
        const sh = {}; for (const s of $('#modalBody').querySelectorAll('select[data-user]')) if (s.value) sh[s.dataset.user] = s.value;
        await patch(l, { share: sh }, 'Sharing saved'); closeModal();
      } })));
  }
  function addTo(ids) {
    const editable = F.lists.filter(l => l.access !== 'view');
    modal('Add to a playlist', el('div', { class: 'stack wide' },
      ...editable.map(l => el('button', { class: 'btn', type: 'button', text: `${l.name} (${l.items.length})`, onclick: async () => { closeModal(); await patch(l, { add: ids }, `Added to “${l.name}”`); } })),
      el('button', { class: 'btn primary', type: 'button', text: '＋ New playlist…', onclick: async () => { closeModal(); await newList(ids); } })));
  }

  // ======================= guest passes (admin) =======================
  async function guestBox() {
    const box = $('#guestBox'); if (!box || !isAdminUser()) return;
    let r; try { r = await api('/api/guest/passes'); } catch { return; }
    const active = r.passes.filter(x => x.active);
    box.replaceChildren(
      el('p', { class: 'muted small', text: 'Let someone watch without an account: they open a link or scan a QR code on their phone or PC (on your home network or Tailscale). Guests never see the Adult section or any settings, and the pass stops working when it runs out or you end it.' }),
      el('button', { class: 'btn', type: 'button', text: '＋ New guest pass…', onclick: () => newPass() }),
      active.length ? el('ul', { class: 'list' }, ...active.map(x => el('li', {},
        el('span', {}, el('b', { text: x.label }), el('span', { class: 'muted small', text: ` · ${x.what} · until ${new Date(x.expires).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })} · opened ${x.uses}×` })),
        el('button', { class: 'btn ghost small', type: 'button', text: 'End now', onclick: async () => { await api(`/api/guest/passes/${x.id}`, { method: 'DELETE' }); toast('Guest pass ended'); guestBox(); } }))))
        : el('p', { class: 'muted small', text: 'No guest passes are active.' }));
  }
  async function newPass(scope) {
    const label = el('input', { placeholder: 'Who is it for? (e.g. Grandma)', maxlength: 60 });
    const hours = el('select', { class: 'small-select' }, ...[[2, '2 hours'], [6, '6 hours'], [24, '1 day'], [72, '3 days'], [168, '1 week']].map(([v, t]) => el('option', { value: v, text: t, selected: v === 24 })));
    const what = el('select', { class: 'series-input' }, el('option', { value: 'all', text: 'Everything except Adult' }),
      ...F.lists.filter(l => l.access === 'owner').map(l => el('option', { value: 'playlist:' + l.id, text: 'Playlist: ' + l.name })),
      ...(window.musicPassOptions?.() || []).map(o => el('option', o))); // 🎵 music playlists (music.js)
    if (scope?.type === 'video') { what.prepend(el('option', { value: 'video:' + scope.id, text: 'Only: ' + (state.byId.get(scope.id)?.title || 'this video') })); what.value = 'video:' + scope.id; }
    if (scope?.type === 'music') what.value = 'music:' + scope.id;
    const rating = el('select', { class: 'small-select', title: 'Highest age rating (for Everything)' }, el('option', { value: '', text: 'Any rating' }), ...['G', 'PG', 'PG-13', 'R'].map(x => el('option', { value: x, text: `Up to ${x}` })));
    what.addEventListener('change', () => rating.classList.toggle('hidden', what.value !== 'all'));
    rating.classList.toggle('hidden', what.value !== 'all');
    const err = el('div', { class: 'error' });
    modal('New guest pass', el('div', { class: 'stack wide' }, label, el('label', { class: 'field' }, 'What they can watch', what, rating), el('label', { class: 'field' }, 'Works for', hours), err),
      el('div', { class: 'row-btns' }, el('button', { class: 'btn primary', type: 'button', text: 'Create', onclick: async () => {
        const [type, id] = what.value.split(':');
        try {
          const r = await api('/api/guest/passes', { method: 'POST', body: { label: label.value, hours: +hours.value, scope: { type, id, maxRating: rating.value || undefined } } });
          showPass(r.pass, r.token); guestBox();
        } catch (x) { err.textContent = x.message; }
      } })));
    label.focus();
  }
  async function showPass(pass, token) {
    let urls = []; try { urls = (await api('/api/network')).urls || []; } catch {}
    const pick = urls.find(u => /Tailscale \(HTTPS\)/.test(u.label)) || urls.find(u => /Home network/.test(u.label)) || urls[0];
    const link = u => `${u.url.replace(/\/?$/, '/')}guest.html#${token}`;
    const linkBox = el('div', { class: 'stack wide' });
    const draw = u => linkBox.replaceChildren(qrCode(link(u)), el('code', { class: 'guest-link', text: link(u) }),
      el('button', { class: 'btn small', type: 'button', text: 'Copy link', onclick: async () => { try { await navigator.clipboard.writeText(link(u)); toast('Link copied'); } catch { toast('Select the link and copy it'); } } }));
    const body = el('div', { class: 'stack wide' },
      el('p', {}, el('b', { text: pass.label }), pass.scope?.type === 'music' ? ` can listen to the playlist “${pass.what.slice(7)}”` : ` can watch ${pass.what.toLowerCase().startsWith('only') ? pass.what.slice(6) : pass.what.toLowerCase()}`, ` until ${new Date(pass.expires).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`));
    if (pick) {
      if (urls.length > 1) body.append(el('select', { class: 'series-input', onchange: e => draw(urls[+e.target.value]) }, ...urls.map((u, i) => el('option', { value: i, text: u.label, selected: u === pick }))));
      body.append(linkBox); draw(pick);
      body.append(el('p', { class: 'muted small', text: 'This link is shown only now. Anyone who has it can watch until the pass ends, so send it only to the person it’s for.' }));
    } else body.append(el('p', { class: 'error', text: 'Other devices can’t reach this PC yet. Turn on the home network or Tailscale in Settings → Other devices, then make a new pass.' }));
    modal('Guest pass ready', body, el('div', { class: 'row-btns' }, el('button', { class: 'btn primary', type: 'button', text: 'Done', onclick: closeModal })));
  }

  // ======================= keyboard shortcuts & high contrast =======================
  const SHORTCUTS = [
    ['Anywhere', [['/', 'Search'], ['?', 'This list'], ['Esc', 'Close / go back / clear the selection'], ['Ctrl+O', 'Open a video file (desktop app)'], ['Enter', 'Open the focused video']]],
    ['Details screen', [['Enter or P', 'Play'], ['Shift+N / Shift+P', 'Next / previous video'], ['Esc', 'Back to the library']]],
    ['While playing', [['Space or K', 'Play / pause'], ['← / →', 'Back / forward 5 seconds'], ['F', 'Fullscreen'], ['M', 'Mute'], ['Shift+N / Shift+P', 'Next / previous video'],
      ['B', 'Bookmark this moment'], [', / .', 'One frame back / forward (paused)'], ['G / H', 'Subtitles earlier / later'], ['Esc', 'Back to the details screen']]],
    ['Media keys', [['⏯ ⏭ ⏮', 'Play/pause, next, previous (also from the taskbar thumbnail)']]],
  ];
  function showShortcuts() {
    modal('Keyboard shortcuts', el('div', { class: 'shortcut-help' }, ...SHORTCUTS.map(([h, rows]) => el('section', {}, el('h4', { text: h }),
      el('dl', {}, ...rows.flatMap(([k, d]) => [el('dt', {}, ...k.split(' ').map((w, i, all) => all.length > 1 && /^(or|\/)$/.test(w) ? ` ${w} ` : el('kbd', { text: w }))), el('dd', { text: d })]))))));
  }
  document.addEventListener('keydown', e => {
    if (e.key !== '?' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    if ($('#auth') && !$('#auth').classList.contains('hidden')) return;
    e.preventDefault(); showShortcuts();
  });
  const contrast = $('#highContrast');
  contrast?.addEventListener('change', () => { prefs.contrast = contrast.checked; window.theme?.setContrast(contrast.checked); savePrefs(); });
  $('#shortcutsBtn')?.addEventListener('click', showShortcuts);

  // ======================= hooks into the app =======================
  const _sidebar = renderSidebar;
  renderSidebar = function (...a) { const r = _sidebar.apply(this, a); updateNav(); return r; };
  const _special = renderSpecialView;
  renderSpecialView = function () {
    const pl = String(state.view).startsWith('playlist:') ? listById(state.view.slice(9)) : null;
    if (state.view === 'playlists' || pl || String(state.view).startsWith('playlist:')) {
      $('#empty').classList.add('hidden'); state.list = [];
      $('#grid').className = 'stats-wrap'; $('#grid').append(pl ? listView(pl) : listsView());
      return true;
    }
    return _special();
  };
  const _details = renderDetailsExtras;
  renderDetailsExtras = function (v) {
    _details(v);
    const acts = document.querySelector('#detailsHero .d-actions'); if (!acts) return;
    if (!acts.querySelector('.f-pl-btn')) acts.append(el('button', { class: 'btn big f-pl-btn', type: 'button', text: '＋ Playlist', title: 'Add to a playlist', onclick: () => addTo([state.current.id]) }));
    if (isAdminUser() && v.category !== 'adult' && v.playable && !acts.querySelector('.f-guest-btn'))
      acts.append(el('button', { class: 'btn big f-guest-btn', type: 'button', text: '🎟 Guest pass', title: 'Let someone without an account watch this video', onclick: () => newPass({ type: 'video', id: state.current.id }) }));
  };
  const _attach = attachFeatureEvents;
  attachFeatureEvents = function (es) {
    _attach(es);
    es.addEventListener('playlists', () => loadLists());
    es.addEventListener('screentime', e => showStatus(JSON.parse(e.data)));
  };
  const _stop = onPlaybackStop;
  onPlaybackStop = function () { _stop(); F.playing = null; };
  const bulkPl = $('#bulkPlaylist');
  bulkPl?.addEventListener('click', () => { if (state.selected.size) addTo([...state.selected]); });

  // called by features.js when the account is known, and when Settings opens
  function onAccount() {
    F.warned = {}; refresh(); loadLists();
    if (contrast) contrast.checked = !!prefs.contrast;
    if (prefs.contrast !== undefined) window.theme?.setContrast(!!prefs.contrast);
  }
  function renderSettings() { guestBox(); if (contrast) contrast.checked = !!(window.theme?.contrast); }
  window.newGuestPass = newPass; // 🎟 from a music playlist's page (music.js)

  return { onAccount, renderSettings, editScreenTime, showShortcuts, timesUp, blocked, check, listening }; // the last four: music.js
})();
