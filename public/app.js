'use strict';
// ---------- tiny helpers ----------
const $ = s => document.querySelector(s);
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(k));
  return e;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem('vb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('vb.' + k, JSON.stringify(v)); } catch {} },
};
async function api(url, opts = {}) {
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let data = {}; try { data = await res.json(); } catch {}
  if (res.status === 401 && !url.startsWith('/api/login')) { showAuth(false); throw new Error('Signed out'); }
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  return data;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}
const fmtSize = b => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(0) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
function fmtTime(s) {
  if (!s && s !== 0) return '';
  s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
const norm = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const pad2 = n => String(n).padStart(2, '0');

// ---------- state ----------
const state = {
  user: null, videos: [], byId: new Map(), dirs: [], groups: new Map(),
  view: store.get('view', 'all'), sort: store.get('sort', 'title'), search: '',
  tags: new Set(), folder: null, group: null,
  selected: new Set(), list: [], queue: [], current: null,
  externals: new Map(), tools: { ffmpeg: null }, pendingOpen: null,
};

// ---------- grouping: shows & movie series ----------
const isEpisode = v => v.parsed.season != null || v.parsed.episode != null;
const GROUPED_VIEWS = new Set(['shows', 'movies', 'anime', 'adult']);
const SECTION_NAMES = { none: 'Regular', anime: 'Anime', adult: 'Adult' };
// Adult videos only ever appear in the Adult section (or when browsing their folder directly)
const inPool = v => state.view === 'adult' ? v.category === 'adult' : (v.category !== 'adult' || !!state.folder);
// "Toy Story 3" / "Star Wars Episode IV - A New Hope" / "The Matrix Reloaded"? (needs override) -> series key
function movieSeriesName(title) {
  let t = title.split(/\s[-–:]\s|:\s/)[0];
  t = t.replace(/\s+(\d{1,2}|ii|iii|iv|v|vi|vii|viii|ix|x|part\s+\w+|chapter\s+\w+|episode\s+[\divx]+|vol(ume)?\.?\s*\w+)$/i, '');
  return t.trim();
}
function buildGroups() {
  const groups = new Map();
  const add = (type, name, v) => {
    const key = type[0] + ':' + norm(name);
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, type, name, items: [], manual: false });
    g.items.push(v); if (v.series) g.manual = true;
    v.groupKey = key;
  };
  for (const v of state.videos) {
    v.groupKey = null;
    if (v.series) add(isEpisode(v) ? 'show' : 'collection', v.series, v);
    else if (isEpisode(v)) add('show', v.parsed.title || 'Unknown show', v);
    else add('collection', movieSeriesName(v.parsed.title), v);
  }
  // A "collection" of one movie isn't a collection
  for (const [k, g] of groups) {
    if (g.type === 'collection' && g.items.length < 2 && !g.manual) { g.items.forEach(v => v.groupKey = null); groups.delete(k); }
    else g.items.sort(g.type === 'show' ? episodeOrder : movieOrder);
  }
  state.groups = groups;
  $('#seriesSuggestions').replaceChildren(...[...groups.values()].map(g => el('option', { value: g.name })));
}
function episodeOrder(a, b) {
  return (a.parsed.season ?? 0) - (b.parsed.season ?? 0) || (a.parsed.episode ?? 0) - (b.parsed.episode ?? 0) || a.name.localeCompare(b.name, undefined, { numeric: true });
}
function movieOrder(a, b) {
  return (a.parsed.year || 9999) - (b.parsed.year || 9999) || a.title.localeCompare(b.title, undefined, { numeric: true });
}
const epCode = v => v.parsed.season != null ? `S${pad2(v.parsed.season)}E${pad2(v.parsed.episode)}` : `Episode ${v.parsed.episode}`;

// ---------- auth ----------
let lockTimer, lockedUntil = 0;
async function boot() {
  const s = await api('/api/status');
  state.version = s.version;
  if (s.locked) return location.replace('/unlock.html'); // encrypted data needs the recovery key (lib/vault.js)
  if (s.user) { state.user = s.user; state.account = s.account; startApp(); } else showAuth(s.setupRequired);
}
function showAuth(setup) {
  closePlayer(true);
  $('#app').classList.add('hidden'); $('#player').classList.add('hidden'); $('#auth').classList.remove('hidden');
  $('#authForm').dataset.mode = setup ? 'setup' : 'login';
  $('#authIntro').textContent = setup ? 'Welcome! Create the first account to get started.' : 'Sign in to browse your videos.';
  $('#authConfirmWrap').classList.toggle('hidden', !setup);
  $('#authConfirm').required = setup;
  $('#authPass').autocomplete = setup ? 'new-password' : 'current-password';
  $('#authBtn').textContent = setup ? 'Create account' : 'Sign in';
  $('#authError').textContent = '';
  $('#authUser').focus();
  if (typeof accounts !== 'undefined') accounts.onAuthShown(setup); // profile grid on this PC
}
function showLock(until) {
  clearInterval(lockTimer); lockedUntil = until;
  const btn = $('#authBtn'); btn.disabled = true;
  const tick = () => {
    const left = until - Date.now();
    if (left <= 0) { clearInterval(lockTimer); btn.disabled = false; $('#authError').textContent = 'You can try again now.'; return; }
    $('#authError').textContent = `Too many wrong attempts — locked. Try again in ${fmtTime(left / 1000)}.`;
  };
  tick(); lockTimer = setInterval(tick, 1000);
}
$('#authForm').addEventListener('submit', async e => {
  e.preventDefault();
  const setup = e.target.dataset.mode === 'setup';
  const username = $('#authUser').value.trim(), password = $('#authPass').value;
  if (setup && password !== $('#authConfirm').value) return $('#authError').textContent = 'Passwords do not match.';
  $('#authBtn').disabled = true;
  try {
    const r = await api(setup ? '/api/setup' : '/api/login', { method: 'POST', body: { username, password, ...(typeof signin !== 'undefined' ? signin.extraLogin() : {}) } });
    if (r.needsCode) { $('#authPass').value = ''; return accounts.askCode(r.ticket); } // two-step sign-in from another device
    if (r.needsVerify) { $('#authPass').value = ''; return signin.askVerify(r.email, password); } // login server: the email isn't confirmed yet (signin.js)
    state.user = r.user; $('#authPass').value = $('#authConfirm').value = '';
    startApp();
  } catch (err) {
    $('#authPass').value = '';
    if (err.data?.lockedUntil) return showLock(err.data.lockedUntil);
    const left = err.data?.remaining;
    $('#authError').textContent = err.message + (left != null ? ` ${left} attempt${left === 1 ? '' : 's'} left before lockout.` : '');
  } finally { if (lockedUntil <= Date.now()) $('#authBtn').disabled = false; }
});
$('#logoutBtn').addEventListener('click', () => signOut());

// ---------- app ----------
function applyBlur() { document.body.classList.toggle('blur-adult', store.get('blurAdult', true)); $('#blurAdult').checked = store.get('blurAdult', true); }
$('#blurAdult').addEventListener('change', e => { store.set('blurAdult', e.target.checked); applyBlur(); });
async function startApp() {
  // an admin sees the data's new recovery key once, before anything else
  try { if ((await api('/api/status')).recoveryKeyPending) return location.replace('/recovery.html'); } catch {}
  applyBlur();
  $('#auth').classList.add('hidden'); $('#app').classList.remove('hidden');
  $('#whoami').textContent = state.user;
  $('#sort').value = state.sort;
  await onAppStart();
  await loadVideos();
  connectEvents(); loadTools();
  if (state.pendingOpen) { const v = state.pendingOpen; state.pendingOpen = null; openExternal(v); }
  else if (state.setupWizard && !wizard.onPhone()) wizard.open(); // first account just made (PC only): folders, keys, tools, prefs
  else if (!state.dirs.length) openSettings();
  desktopApi?.ready?.();
}
async function loadVideos() {
  const r = await api('/api/videos');
  state.videos = r.videos; state.dirs = r.dirs; state.lockedAdult = r.lockedAdult || 0; state.hiddenCount = r.hiddenCount || 0;
  state.byId = new Map(r.videos.map(v => [v.id, v]));
  for (const v of state.externals.values()) if (!state.byId.has(v.id)) state.byId.set(v.id, v);
  if (state.current) { const fresh = state.byId.get(state.current.id); if (fresh && fresh !== state.current) { state.current = fresh; renderPlayerInfo(); } }
  buildGroups(); render();
}

function matchesSearch(v, terms) { return searchMatch(v, terms); } // see features.js for the search syntax
function filtered() {
  const terms = state.search.toLowerCase().match(/-?tag:"[^"]+"|-?"[^"]+"|\S+/g)?.map(t => t.replace(/"/g, '')) || [];
  return state.videos.filter(v => {
    if (!inPool(v)) return false;
    if (state.view === 'anime' && v.category !== 'anime') return false;
    if ((state.view === 'shows' || state.view === 'movies') && v.category !== 'none') return false;
    if (state.view === 'continue' && !(v.position > 10 && (!v.duration || v.position < v.duration - 15))) return false;
    if (state.view === 'favorites' && !v.favorite) return false;
    if (state.view === 'untagged' && v.tags.length) return false;
    if (state.view === 'shows' && !isEpisode(v)) return false;
    if (state.view === 'movies' && isEpisode(v)) return false;
    if (state.group && v.groupKey !== state.group) return false;
    if (state.folder && !(v.root === state.folder.root && (!state.folder.sub || v.folder === state.folder.sub || v.folder.startsWith(state.folder.sub + '\\') || v.folder.startsWith(state.folder.sub + '/')))) return false;
    for (const t of state.tags) if (!v.tags.includes(t)) return false;
    return matchesSearch(v, terms);
  });
}
const SORTS = {
  title: (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }),
  added: (a, b) => b.mtime - a.mtime,
  watched: (a, b) => (b.watchedAt || 0) - (a.watchedAt || 0),
  size: (a, b) => b.size - a.size,
  duration: (a, b) => (b.duration || 0) - (a.duration || 0),
  folder: (a, b) => (a.root + a.folder).localeCompare(b.root + b.folder) || SORTS.title(a, b),
  rating: (a, b) => (b.rating || 0) - (a.rating || 0) || (a.title || '').localeCompare(b.title || '', undefined, { numeric: true }),
};
// Sort group cards by their best member (name for title sort)
function groupSortValue(g, items) {
  const s = state.sort;
  if (s === 'title') return { title: g.name, mtime: 0 };
  const pick = (f) => items.reduce((m, v) => f(v) > f(m) ? v : m, items[0]);
  if (s === 'added') return { mtime: Math.max(...items.map(v => v.mtime)) };
  if (s === 'watched') return { watchedAt: Math.max(...items.map(v => v.watchedAt || 0)) };
  if (s === 'size') return { size: items.reduce((t, v) => t + v.size, 0) };
  if (s === 'duration') return { duration: items.reduce((t, v) => t + (v.duration || 0), 0) };
  return pick(v => -v.mtime);
}

// ---------- rendering ----------
let renderQueue = [], io, sentinelIo;
function render() {
  store.set('view', state.view); store.set('sort', state.sort);
  renderSidebar(); renderFilters();
  const grid = $('#grid'); grid.replaceChildren(); grid.className = 'grid';
  if (renderSpecialView()) return;
  const vids = filtered();
  let entries; // [{kind:'video'|'group'|'header', ...}]

  if (state.group) {
    const g = state.groups.get(state.group);
    entries = [];
    if (g?.type === 'show') {
      const seasons = new Map();
      for (const v of vids) { const s = v.parsed.season ?? 0; (seasons.get(s) || seasons.set(s, []).get(s)).push(v); }
      for (const [s, list] of [...seasons].sort((a, b) => a[0] - b[0])) {
        entries.push({ kind: 'header', text: s ? `Season ${s}` : 'Episodes', sub: `${list.length} episode${list.length > 1 ? 's' : ''}` });
        list.sort(episodeOrder).forEach(v => entries.push({ kind: 'video', v }));
      }
    } else vids.sort(movieOrder).forEach(v => entries.push({ kind: 'video', v }));
    state.list = entries.filter(e => e.kind === 'video').map(e => e.v);
  } else if (GROUPED_VIEWS.has(state.view)) {
    const byGroup = new Map(), loose = [];
    for (const v of vids) v.groupKey ? (byGroup.get(v.groupKey) || byGroup.set(v.groupKey, []).get(v.groupKey)).push(v) : loose.push(v);
    entries = [
      ...[...byGroup].map(([k, items]) => ({ kind: 'group', g: state.groups.get(k), items, sortAs: { ...groupSortValue(state.groups.get(k), items) } })),
      ...loose.map(v => ({ kind: 'video', v, sortAs: v })),
    ];
    entries.sort((a, b) => SORTS[state.sort]({ title: '', mtime: 0, size: 0, root: '', folder: '', ...a.sortAs }, { title: '', mtime: 0, size: 0, root: '', folder: '', ...b.sortAs }));
    state.list = entries.flatMap(e => e.kind === 'video' ? [e.v] : e.items);
  } else {
    vids.sort(SORTS[state.sort]);
    entries = vids.map(v => ({ kind: 'video', v }));
    state.list = vids;
  }

  const empty = $('#empty');
  if (!entries.length) {
    empty.classList.remove('hidden');
    empty.replaceChildren(...(state.dirs.length
      ? [el('h2', { text: state.videos.length ? 'Nothing matches' : 'No videos found' }), el('p', { text: state.videos.length ? 'Try a different search or clear the filters.' : 'Your library folders contain no video files yet. Add more folders in Settings.' })]
      : [el('h2', { text: 'Add a folder to get started' }), el('p', { text: 'Open Settings (⚙) and add the folders that contain your videos.' }), el('button', { class: 'btn primary', text: 'Open settings', onclick: openSettings })]));
  } else empty.classList.add('hidden');

  renderQueue = entries; appendMore();
  renderNextUp();
}
function appendMore() {
  const grid = $('#grid');
  grid.querySelector('.sentinel')?.remove();
  const batch = renderQueue.splice(0, 240);
  for (const e of batch) grid.append(e.kind === 'video' ? videoCard(e.v) : e.kind === 'group' ? groupCard(e.g, e.items) : sectionHeader(e));
  if (renderQueue.length) { const s = el('div', { class: 'sentinel' }); grid.append(s); sentinelIo.observe(s); }
}
function sectionHeader(e) { return el('div', { class: 'section-head' }, el('h3', { text: e.text }), el('span', { class: 'muted small', text: e.sub })); }

function thumbEl(v) {
  const t = el('div', { class: 'thumb', 'data-thumb': v?.id });
  if (v?.hasThumb) t.append(el('img', { src: `/thumb/${v.id}${v.thumbV ? '?' + v.thumbV : ''}`, loading: 'lazy', alt: '' }));
  else { t.append(el('span', { class: 'ph', text: (v?.ext || '').toUpperCase() })); if (v) io.observe(t); }
  return t;
}
function videoCard(v) {
  const inShow = state.group && isEpisode(v);
  const card = el('div', { class: 'card' + (state.selected.has(v.id) ? ' selected' : '') + (v.category === 'adult' ? ' adult' : ''), tabindex: 0, 'data-id': v.id });
  const th = thumbEl(v);
  if (v.duration) th.append(el('span', { class: 'badge', text: fmtTime(v.duration) }));
  if (!v.playable) th.append(el('span', { class: 'badge warn', text: 'may not play' }));
  if (v.duration && v.position > 5) th.append(el('div', { class: 'progress', style: `width:${Math.min(100, v.position / v.duration * 100)}%` }));
  if (v.favorite) th.append(el('span', { class: 'fav-badge', text: '★' }));
  th.append(el('span', { class: 'select-box', title: 'Select', text: state.selected.has(v.id) ? '✓' : '', onclick: ev => { ev.stopPropagation(); toggleSelect(v.id, card); } }));
  const g = v.groupKey && state.groups.get(v.groupKey);
  const title = inShow ? (epCode(v) + (v.parsed.episodeTitle ? ' · ' + v.parsed.episodeTitle : '')) : v.title;
  const sub = [
    v.parsed.year, v.parsed.date, v.folder || v.root.split(/[\\/]/).pop(), fmtSize(v.size),
  ].filter(Boolean).join(' · ');
  card.append(th, el('h3', { text: title, title: v.name }), el('div', { class: 'sub', text: sub }));
  if (v.tags.length) card.append(el('div', { class: 'chips' }, v.tags.slice(0, 4).map(t => el('span', { class: 'chip', text: t, onclick: ev => { ev.stopPropagation(); toggleTag(t); } }))));
  card.addEventListener('click', ev => {
    if (state.selected.size || ev.ctrlKey || ev.metaKey || ev.shiftKey) return toggleSelect(v.id, card);
    openDetails(v);
  });
  card.addEventListener('keydown', ev => { if (ev.key === 'Enter') openDetails(v); });
  decorateCard(card, th, v);
  return card;
}
function groupCard(g, items) {
  const all = g.items;
  const cover = all.find(v => v.hasThumb) || all.find(v => v.playable) || all[0];
  const card = el('div', { class: 'card group-card' + (cover.category === 'adult' ? ' adult' : ''), tabindex: 0 });
  const th = thumbEl(cover);
  const seasons = new Set(all.map(v => v.parsed.season).filter(s => s != null));
  const watched = all.filter(v => v.duration && v.position >= v.duration - 15).length;
  th.append(el('span', { class: 'badge', text: g.type === 'show' ? `${all.length} ep` : `${all.length} movies` }));
  if (watched) th.append(el('div', { class: 'progress', style: `width:${watched / all.length * 100}%` }));
  const years = all.map(v => v.parsed.year).filter(Boolean);
  const sub = g.type === 'show'
    ? [seasons.size > 1 ? `${seasons.size} seasons` : seasons.size ? `Season ${[...seasons][0]}` : null, `${all.length} episodes`, items.length < all.length ? `${items.length} match` : null]
    : [years.length ? (Math.min(...years) === Math.max(...years) ? years[0] : `${Math.min(...years)}–${Math.max(...years)}`) : null, `${all.length} movies`, items.length < all.length ? `${items.length} match` : null];
  card.append(th, el('h3', { text: g.name }), el('div', { class: 'sub', text: sub.filter(Boolean).join(' · ') }));
  const open = () => { state.group = g.key; $('.main').scrollTop = 0; render(); };
  card.addEventListener('click', open);
  card.addEventListener('keydown', ev => { if (ev.key === 'Enter') open(); });
  return card;
}

function renderSidebar() {
  const safe = state.videos.filter(v => v.category !== 'adult');
  const regular = safe.filter(v => v.category === 'none');
  const counts = {
    all: safe.length,
    shows: regular.filter(isEpisode).length,
    movies: regular.filter(v => !isEpisode(v)).length,
    anime: safe.filter(v => v.category === 'anime').length,
    adult: state.videos.length - safe.length + (state.lockedAdult || 0),
    continue: safe.filter(v => v.position > 10 && (!v.duration || v.position < v.duration - 15)).length,
    favorites: safe.filter(v => v.favorite).length,
    untagged: safe.filter(v => !v.tags.length).length,
  };
  const adultLocked = state.lockedAdult > 0;
  const views = [['all', 'All videos'], ['shows', 'Shows'], ['movies', 'Movies & collections'], ['anime', 'Anime'], ['adult', adultLocked ? 'Adult 🔒' : 'Adult 🔞'],
    ['continue', 'Continue watching'], ['favorites', 'Favorites'], ['untagged', 'Untagged'], ['device', '📱 Saved on this device'], ['stats', 'Library stats']]
    .filter(([k]) => (k !== 'adult' || counts.adult > 0) && (k !== 'anime' || counts.anime > 0 || state.view === 'anime')
      && (k !== 'device' || (window.OfflineStore?.supported && !window.desktop?.isDesktop && state.account?.role !== 'kid')));
  counts.stats = ''; counts.device = '';
  $('#views').replaceChildren(...views.map(([k, label]) => el('a', {
    class: state.view === k && !state.folder ? 'active' : '',
    onclick: async () => {
      if (k === 'adult' && adultLocked && !(await unlockAdult())) return;
      state.view = k; state.group = null; state.folder = null; closeSidebar(); render();
    },
  }, el('span', { text: label }), el('span', { class: 'count', text: counts[k] }))));
  renderCollections();

  const tagCounts = new Map();
  for (const v of state.videos) if (inPool(v)) for (const t of v.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const tags = [...tagCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  $('#tagList').replaceChildren(...(tags.length ? tags.map(([t, n]) => el('span', { class: 'chip' + (state.tags.has(t) ? ' on' : ''), onclick: () => toggleTag(t) }, t, el('span', { class: 'n', text: n })))
    : [el('span', { class: 'muted small', text: 'No tags yet — open a video to add some.' })]));
  $('#tagSuggestions').replaceChildren(...tags.map(([t]) => el('option', { value: t })));

  const folders = [];
  for (const root of state.dirs) {
    const inRoot = state.videos.filter(v => v.root === root);
    folders.push({ root, sub: null, label: root.split(/[\\/]/).filter(Boolean).pop() || root, n: inRoot.length, depth: 0 });
    const subs = new Map();
    for (const v of inRoot) { const top = v.folder.split(/[\\/]/)[0]; if (top) subs.set(top, (subs.get(top) || 0) + 1); }
    [...subs].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).forEach(([s, n]) => folders.push({ root, sub: s, label: s, n, depth: 1 }));
  }
  $('#folderList').replaceChildren(...folders.map(f => el('a', {
    class: state.folder && state.folder.root === f.root && state.folder.sub === f.sub ? 'active' : '',
    style: f.depth ? 'padding-left:24px' : null, title: f.sub ? f.root + '\\' + f.sub : f.root,
    onclick: () => { state.folder = { root: f.root, sub: f.sub, label: f.label }; state.view = 'all'; state.group = null; closeSidebar(); render(); },
  }, el('span', { text: f.label }), el('span', { class: 'count', text: f.n }))));
}
function renderFilters() {
  const box = $('#activeFilters'); box.replaceChildren();
  const g = state.group && state.groups.get(state.group);
  if (g) {
    const first = g.items.find(v => !(v.duration && v.position >= v.duration - 15)) || g.items[0];
    box.append(
      el('button', { class: 'btn ghost small', text: '← Back', onclick: () => { state.group = null; render(); } }),
      el('div', { class: 'group-title' }, el('h2', { text: g.name }), el('span', { class: 'muted', text: g.type === 'show' ? `${g.items.length} episodes` : `${g.items.length} movies · in release order` })),
      el('button', { class: 'btn primary small', text: (first.position > 10 ? '▶ Resume ' : '▶ Play ') + (g.type === 'show' ? epCode(first) : first.title), onclick: () => openPlayer(first) }),
      el('button', { class: 'btn small editor-only', text: 'Rename group', onclick: () => renameGroup(g) }),
      g.type === 'show' ? el('button', { class: 'btn small admin-only', text: 'Organize into folders…', onclick: () => organizeEpisodes(g.items.map(x => x.id)) }) : null,
    );
  }
  if (state.folder) box.append(el('span', { class: 'chip on', onclick: () => { state.folder = null; render(); } }, '📁 ' + state.folder.label, el('span', { class: 'x', text: '✕' })));
  for (const t of state.tags) box.append(el('span', { class: 'chip on', onclick: () => toggleTag(t) }, '# ' + t, el('span', { class: 'x', text: '✕' })));
  if (state.view === 'adult' && state.account?.adultUnlocked && state.account?.adultLock)
    box.append(el('button', { class: 'btn small', text: '🔒 Lock the Adult section', onclick: lockAdult }));
  if (state.tags.size + (state.folder ? 1 : 0) + (state.search ? 1 : 0) > 0 && !g)
    box.append(el('button', { class: 'btn ghost small', text: 'Clear filters', onclick: () => { state.tags.clear(); state.folder = null; state.search = ''; $('#search').value = ''; render(); } }));
}
async function renameGroup(g) {
  const name = prompt(`Name for this ${g.type === 'show' ? 'show' : 'collection'}:`, g.name);
  if (name == null || !name.trim()) return;
  await Promise.all(g.items.map(v => api(`/api/videos/${v.id}`, { method: 'PATCH', body: { series: name.trim() } }).then(r => Object.assign(v, r))));
  buildGroups(); state.group = [...state.groups.values()].find(x => x.items.includes(g.items[0]))?.key || null; render();
  toast('Group renamed');
}
function toggleTag(t) { state.tags.has(t) ? state.tags.delete(t) : state.tags.add(t); render(); }

// ---------- selection & bulk tags ----------
function toggleSelect(id, card) {
  state.selected.has(id) ? state.selected.delete(id) : state.selected.add(id);
  if (card) { card.classList.toggle('selected', state.selected.has(id)); card.querySelector('.select-box').textContent = state.selected.has(id) ? '✓' : ''; }
  updateBulk();
}
function updateBulk() {
  const n = state.selected.size;
  $('#bulkBar').classList.toggle('hidden', !n);
  $('#grid').classList.toggle('selecting', n > 0);
  $('#bulkCount').textContent = `${n} selected`;
}
async function bulk(kind) {
  const tag = $('#bulkTag').value.trim(); if (!tag) return $('#bulkTag').focus();
  const ids = [...state.selected];
  await api('/api/videos/bulk-tags', { method: 'POST', body: { ids, [kind]: [tag] } });
  await loadVideos(); toast(`${kind === 'add' ? 'Added' : 'Removed'} “${tag}” ${kind === 'add' ? 'to' : 'from'} ${ids.length} video(s)`);
}
$('#bulkAdd').onclick = () => bulk('add');
$('#bulkSection').addEventListener('change', async e => {
  const val = e.target.value; if (!val) return;
  const ids = [...state.selected];
  await api('/api/videos/bulk-tags', { method: 'POST', body: { ids, category: val === 'auto' ? null : val } });
  e.target.value = ''; await loadVideos();
  toast(`Moved ${ids.length} video(s) to ${val === 'auto' ? 'auto-detected sections' : SECTION_NAMES[val]}`);
});
$('#bulkRemove').onclick = () => bulk('remove');
$('#bulkClear').onclick = () => { state.selected.clear(); updateBulk(); render(); };
$('#bulkAll').onclick = () => { state.list.forEach(v => state.selected.add(v.id)); updateBulk(); render(); };
$('#bulkTag').addEventListener('keydown', e => { if (e.key === 'Enter') bulk('add'); });

// ---------- thumbnails (captured in-browser, no ffmpeg required) ----------
const thumbQueue = [], thumbFailed = new Set(); let thumbActive = 0;
io = new IntersectionObserver(entries => {
  for (const e of entries) if (e.isIntersecting) {
    io.unobserve(e.target);
    const v = state.byId.get(e.target.dataset.thumb);
    if (v && !v.hasThumb && v.playable && !thumbFailed.has(v.id) && !thumbQueue.includes(v)) { thumbQueue.push(v); pumpThumbs(); }
    else if (v && !v.hasThumb && !v.playable && state.tools.ffmpeg && !thumbFailed.has(v.id)) ffThumb(v);
  }
}, { rootMargin: '200px' });
sentinelIo = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) appendMore(); }, { rootMargin: '600px' });
function pumpThumbs() {
  while (thumbActive < 2 && thumbQueue.length) {
    const v = thumbQueue.shift(); thumbActive++;
    captureThumb(v).finally(() => { thumbActive--; pumpThumbs(); });
  }
}
function captureThumb(v) {
  return new Promise(resolve => {
    const vid = document.createElement('video');
    vid.muted = true; vid.preload = 'metadata';
    let done = false;
    const finish = ok => {
      if (done) return; done = true; clearTimeout(timer);
      vid.removeAttribute('src'); vid.load();
      if (!ok) thumbFailed.add(v.id);
      resolve();
    };
    const timer = setTimeout(() => finish(false), 20000);
    vid.onerror = () => finish(false);
    vid.onloadedmetadata = () => {
      if (isFinite(vid.duration) && !v.duration) { v.duration = vid.duration; api(`/api/videos/${v.id}`, { method: 'PATCH', body: { duration: vid.duration } }).catch(() => {}); updateBadges(v); }
      vid.currentTime = isFinite(vid.duration) ? Math.min(Math.max(vid.duration * 0.1, 1), 120) : 5;
    };
    vid.onseeked = () => {
      if (!vid.videoWidth) return finish(false); // audio-only or unsupported codec
      const c = document.createElement('canvas');
      c.width = 480; c.height = Math.round(480 * vid.videoHeight / vid.videoWidth);
      c.getContext('2d').drawImage(vid, 0, 0, c.width, c.height);
      c.toBlob(async blob => {
        if (!blob) return finish(false);
        try {
          await fetch(`/thumb/${v.id}`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
          v.hasThumb = true; v.thumbV = Date.now(); showThumb(v);
          finish(true);
        } catch { finish(false); }
      }, 'image/jpeg', 0.78);
    };
    vid.src = `/stream/${v.id}`;
  });
}
function showThumb(v) {
  document.querySelectorAll(`[data-thumb="${v.id}"]`).forEach(t => t.querySelector('.ph')?.replaceWith(el('img', { src: `/thumb/${v.id}?${v.thumbV}`, alt: '' })));
}
const ffQueue = []; let ffActive = 0;
function ffThumb(v) {
  if (ffQueue.includes(v)) return;
  ffQueue.push(v);
  (function pump() {
    while (ffActive < 2 && ffQueue.length) {
      const x = ffQueue.shift(); ffActive++;
      api(`/api/videos/${x.id}/ffthumb`, { method: 'POST', body: {} })
        .then(r => { Object.assign(x, r); x.thumbV = Date.now(); showThumb(x); if (x.duration) updateBadges(x); })
        .catch(() => thumbFailed.add(x.id))
        .finally(() => { ffActive--; pump(); });
    }
  })();
}
function updateBadges(v) {
  document.querySelectorAll(`.card[data-id="${v.id}"] .thumb`).forEach(t => { if (!t.querySelector('.badge:not(.warn)')) t.append(el('span', { class: 'badge', text: fmtTime(v.duration) })); });
}

// ---------- player ----------
const video = $('#video');
let lastSave = 0;

// ---------- playback engines ----------
//  'native'    the browser's own <video> player (default)
//  'transcode' VLC converts the file on the server and streams it into the same <video>; seeking restarts the stream
//  'vlc'       desktop app only: VLC plays the file itself, drawn over #vlcHost (a native window placed there)
const P = { mode: 'native', tc: null, vs: null, ended: false, poll: null, soundChecked: false, sticky: null, startAt: 0, lastT: 0,
  volume: store.get('volume', 1), muted: false };
const vlcApi = () => window.desktop?.vlc;
const canEmbed = () => !!(vlcApi() && state.tools.vlc);
const enginePref = () => store.get('playerEngine', 'builtin');
const fallbackEngine = () => enginePref() !== 'builtin' && canEmbed() ? 'vlc' : 'transcode';
function pickEngine(v) {
  if (P.sticky === 'vlc' && canEmbed()) return 'vlc';
  if (enginePref() === 'vlc' && canEmbed()) return 'vlc';
  if (!v.playable && state.tools.vlc) return fallbackEngine();
  return 'native';
}
function resumePoint(v) {
  if (state.resumeAt != null) { const t = state.resumeAt; state.resumeAt = null; return t; }
  if (v.position > 10 && (!v.duration || v.position < v.duration - 15)) { toast(`Resumed at ${fmtTime(v.position)}`); return v.position; }
  return 0;
}

function pTime() {
  if (P.mode === 'vlc') return P.vs ? vlcTime(P.vs) : P.startAt;
  if (P.mode === 'transcode') return P.tc.abs ? video.currentTime : P.tc.offset + video.currentTime;
  return video.currentTime || 0;
}
function pDuration() {
  if (P.mode === 'vlc') return P.vs?.length || state.current?.duration || 0;
  if (P.mode === 'transcode') return P.tc.length || state.current?.duration || 0;
  return isFinite(video.duration) ? video.duration : 0;
}
const pPaused = () => P.mode === 'vlc' ? !P.vs || P.vs.state !== 'playing' : video.paused;
const pEnded = () => P.mode === 'native' ? video.ended : P.ended;
function pPlay() { if (P.mode === 'vlc') vlcCmd('pl_forceresume'); else video.play().catch(() => {}); }
function pPause() { if (P.mode === 'vlc') vlcCmd('pl_forcepause'); else video.pause(); }
function pToggle() { pPaused() ? pPlay() : pPause(); }
function pSeek(t) {
  const d = pDuration(); t = Math.max(0, d ? Math.min(t, d - 0.5) : t);
  if (P.mode === 'vlc') { vlcCmd('seek', Math.round(t)); if (P.vs && d) P.vs.position = t / d; P.ended = false; renderBar(); }
  else if (P.mode === 'transcode') startTranscode(t, P.tc.mode);
  else video.currentTime = t;
}
let seekAcc = null, seekT, seekDragging = false;
function pSeekBy(delta) { // arrow keys: quick presses are combined so a VLC conversion restarts only once
  if (P.mode !== 'transcode') return pSeek(pTime() + delta);
  seekAcc = Math.max(0, (seekAcc ?? pTime()) + delta); showTimes(seekAcc);
  clearTimeout(seekT); seekT = setTimeout(() => { const t = seekAcc; seekAcc = null; pSeek(t); }, 450);
}
function pSetVolume(x, muted = P.muted) {
  P.volume = Math.max(0, Math.min(1, x)); P.muted = muted; store.set('volume', P.volume);
  if (P.mode === 'vlc') vlcCmd('volume', Math.round((muted ? 0 : P.volume) * 256));
  else { video.volume = P.volume; video.muted = muted; }
  renderBar();
}
const pToggleMute = () => pSetVolume(P.volume, !(P.mode === 'vlc' ? P.muted : video.muted));
function pFullscreen() {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (P.mode === 'native') video.requestFullscreen?.(); else $('.player-video').requestFullscreen?.();
}

function stopEngine() {
  clearInterval(P.poll); P.poll = null; clearTimeout(seekT); seekAcc = null;
  if (P.mode === 'vlc') { vlcApi()?.close(); document.body.classList.remove('vlc-mode'); }
  video.pause(); video.removeAttribute('src'); video.load();
  $('#vlcHost').classList.add('hidden'); $('#pbar').classList.add('hidden'); $('#soundHint').classList.add('hidden');
  video.classList.remove('hidden'); video.controls = true;
  P.tc = null; P.vs = null; P.ended = false; P.soundChecked = false; P.lastT = 0;
}
async function startEngine(mode, start = 0, tcMode = 'full') {
  const v = state.current; if (!v) return;
  stopEngine();
  P.mode = mode; $('#unsupported').classList.add('hidden');
  if (mode === 'native') {
    if (start > 0) state.resumeAt = start;
    video.src = window.streamUrlFor?.(v) || `/stream/${v.id}`; video.play().catch(() => {}); // adaptive (HLS) on phones: encoder-extras.js
  } else if (mode === 'transcode') {
    video.controls = false; video.volume = P.volume; video.muted = P.muted;
    $('#pbar').classList.remove('hidden');
    startTranscode(start, tcMode);
  } else await startVlc(start);
  renderBar(); renderEngineBtn();
}

// --- VLC conversion streamed into the <video> ---
function startTranscode(start, mode) {
  const v = state.current;
  P.tc = { offset: start, abs: false, mode, length: P.tc?.length || v.duration || 0, fixed: false };
  P.ended = false;
  video.src = `/transcode/${v.id}?t=${start.toFixed(1)}&mode=${mode}`;
  video.play().catch(() => {});
  renderBar();
}
function fixTranscodeBase() {
  // Usually the stream starts at 0 and the real position is offset + currentTime. Some streams (copied video,
  // WMV…) keep the file's own timestamps instead and start at t>0: then currentTime already is the real position,
  // and the browser has to be moved to the first data or it sits in the gap.
  // (WMV sometimes sends one stray packet at 0 first, so the buffered range looks like 0…start+: spot that by its end.)
  if (P.mode !== 'transcode' || P.tc.fixed || !video.buffered.length) return;
  const b = video.buffered.start(0), end = video.buffered.end(video.buffered.length - 1), off = P.tc.offset;
  if (end < 1) return; // wait for some real data
  P.tc.fixed = true;
  if (b > 0.5 || (off >= 3 && end >= off - 0.5)) {
    P.tc.abs = true;
    // copied video can only start at a keyframe (b, a little before the requested time); otherwise skip the gap
    const target = b > 0.5 ? (off >= b && off <= end ? off : b) : Math.min(end - 0.1, Math.max(off, end - 0.5));
    if (Math.abs(video.currentTime - target) > 0.2) video.currentTime = target;
  }
}
async function fetchTranscodeInfo() {
  const v = state.current; if (P.mode !== 'transcode' || !v || P.tc.length) return;
  if (Date.now() - (P.tc.asked || 0) < 2000) return; // VLC may not know the length yet; ask again later
  P.tc.asked = Date.now();
  try {
    const s = await api(`/api/transcode/${v.id}`);
    if (P.mode === 'transcode' && state.current === v && s.length) {
      P.tc.length = s.length; renderBar();
      if (Math.abs((v.duration || 0) - s.length) > 1) patchCurrent({ duration: s.length }).then(renderPlayerInfo).catch(() => {});
    }
  } catch {}
}

// --- VLC playing inside the app window (desktop) ---
async function startVlc(start) {
  const v = state.current;
  document.body.classList.add('vlc-mode');
  video.classList.add('hidden'); video.controls = false;
  $('#vlcHost').classList.remove('hidden'); $('#pbar').classList.remove('hidden');
  P.startAt = start; P.vs = null;
  sendVlcBounds();
  let r; try { r = await vlcApi().open({ id: v.id, start, volume: P.muted ? 0 : P.volume, night: !!store.get('nightMode', false) }); } catch (e) { r = { error: e.message }; } // night: VLC's compressor (watching.js)
  if (state.current !== v || P.mode !== 'vlc') return;
  if (!r?.ok) { toast(`VLC could not start${r?.error ? ': ' + r.error : ''}`); return startEngine(v.playable ? 'native' : 'transcode', start); }
  P.poll = setInterval(pollVlc, 500); pollVlc();
}
// VLC reports whole seconds plus a fraction of the length; the fraction is finer but can drift when the length
// is only an estimate (e.g. WMV), so use it only while it agrees with the seconds.
function vlcTime(s) {
  const p = s.length ? s.position * s.length : null;
  return p != null && Math.abs(p - s.time) < 1.5 ? p : s.time;
}
function vlcCmd(cmd, val) {
  vlcApi()?.cmd(cmd, val).then(s => { if (s && P.mode === 'vlc') { P.vs = s; renderBar(); } }).catch(() => {});
}
async function pollVlc() {
  const v = state.current; if (P.mode !== 'vlc' || !v) return;
  let s; try { s = await vlcApi().status(); } catch { return; }
  if (!s || P.mode !== 'vlc' || state.current !== v) return;
  P.vs = s;
  if (s.length && Math.abs((v.duration || 0) - s.length) > 1) patchCurrent({ duration: s.length }).then(renderPlayerInfo).catch(() => {});
  // VLC pauses on the last frame (--play-and-pause); "stopped" right after playing near the end also counts
  const t = vlcTime(s);
  const nearEnd = x => x >= s.length - 1.5 || s.position >= 0.995;
  const atEnd = s.length > 0 && ((s.state !== 'playing' && nearEnd(t)) || (s.state === 'stopped' && P.lastT >= s.length - 3));
  if (s.state === 'playing') P.lastT = t;
  if (atEnd && !P.ended) { P.ended = true; onEnded(); }
  renderBar(); savePosition(false); reportState(false);
}
function sendVlcBounds() {
  if (P.mode !== 'vlc') return;
  const r = $('#vlcHost').getBoundingClientRect();
  const visible = !$('#player').classList.contains('hidden') && r.width > 2 && r.height > 2;
  vlcApi()?.bounds(visible ? { x: r.left, y: r.top, width: r.width, height: r.height } : null);
}
new ResizeObserver(sendVlcBounds).observe($('#vlcHost'));
window.addEventListener('resize', sendVlcBounds);
document.addEventListener('fullscreenchange', () => { sendVlcBounds(); setTimeout(sendVlcBounds, 150); });
$('#vlcHost').addEventListener('click', pToggle);
$('#vlcHost').addEventListener('dblclick', pFullscreen);
vlcApi()?.onExit(() => {
  if (P.mode !== 'vlc' || !state.current) return;
  toast('VLC closed unexpectedly');
  const v = state.current, t = pTime();
  startEngine(v.playable ? 'native' : 'transcode', t);
});

// --- control bar for both VLC modes ---
function showTimes(t = pTime()) {
  const d = pDuration();
  $('#pbTime').textContent = fmtTime(t) || '0:00';
  $('#pbDur').textContent = d ? fmtTime(d) : '--:--';
  if (!seekDragging) $('#pbSeek').value = d ? Math.round(t / d * 1000) : 0;
}
let tracksKey = '';
function renderTracks() {
  const vs = P.mode === 'vlc' ? P.vs : null;
  const a = vs?.tracks.audio || [], sub = vs?.tracks.subtitle || [];
  $('#pbAudio').classList.toggle('hidden', a.length < 2);
  $('#pbSubs').classList.toggle('hidden', !sub.length);
  const key = JSON.stringify([a, sub]);
  if (key !== tracksKey) {
    tracksKey = key;
    $('#pbAudio').replaceChildren(...a.map(t => el('option', { value: t.id, text: '🔈 ' + t.label })));
    $('#pbSubs').replaceChildren(el('option', { value: -1, text: 'Subtitles off' }), ...sub.map(t => el('option', { value: t.id, text: t.label })));
  }
  if (vs && document.activeElement !== $('#pbAudio') && vs.audioTrack != null) $('#pbAudio').value = vs.audioTrack;
  if (vs && document.activeElement !== $('#pbSubs') && vs.subtitleTrack != null) $('#pbSubs').value = vs.subtitleTrack;
}
function renderBar() {
  if (P.mode === 'native') return;
  $('#pbPlay').textContent = pPaused() ? '▶' : '⏸';
  showTimes(seekAcc ?? undefined);
  const muted = P.mode === 'vlc' ? P.muted : video.muted;
  $('#pbMute').textContent = muted || !P.volume ? '🔇' : '🔊';
  $('#pbVol').value = Math.round(P.volume * 100);
  $('#pbEngine').textContent = P.mode === 'vlc' ? 'VLC' : 'Converted by VLC';
  $('#pbEngine').title = P.mode === 'vlc' ? 'Playing in VLC inside the app' : 'This file is converted on the fly by VLC (jumping restarts the conversion)';
  renderTracks();
}
$('#pbPlay').onclick = pToggle;
$('#pbMute').onclick = pToggleMute;
$('#pbFull').onclick = pFullscreen;
$('#pbVol').addEventListener('input', e => pSetVolume(e.target.value / 100, false));
$('#pbSeek').addEventListener('input', e => { seekDragging = true; const d = pDuration(); if (d) $('#pbTime').textContent = fmtTime(e.target.value / 1000 * d); });
$('#pbSeek').addEventListener('change', e => { seekDragging = false; const d = pDuration(); if (d) pSeek(e.target.value / 1000 * d); });
$('#pbAudio').addEventListener('change', e => vlcCmd('audio_track', e.target.value));
$('#pbSubs').addEventListener('change', e => vlcCmd('subtitle_track', e.target.value));
video.addEventListener('playing', () => { if (P.mode === 'transcode') { fixTranscodeBase(); setTimeout(fetchTranscodeInfo, 500); } });
video.addEventListener('progress', fixTranscodeBase);
video.addEventListener('timeupdate', () => { if (P.mode === 'transcode') { fixTranscodeBase(); fetchTranscodeInfo(); } });
['play', 'pause', 'timeupdate', 'volumechange'].forEach(ev => video.addEventListener(ev, renderBar));

function renderEngineBtn() {
  const b = $('#engineBtn'), v = state.current; if (!v) return;
  let label = null, target = null, title = '';
  if (P.mode === 'vlc') { target = v.playable ? 'native' : 'transcode'; label = 'Use built-in player'; }
  else if (canEmbed()) { target = 'vlc'; label = '▶ Play in VLC'; title = 'Play this video in VLC inside the app: every format, audio tracks and subtitles'; }
  else if (state.tools.vlc && P.mode === 'native') { target = 'transcode'; label = 'Play through VLC'; title = 'Let VLC convert it on the fly (fixes missing sound or picture)'; }
  else if (P.mode === 'transcode' && v.playable) { target = 'native'; label = 'Use built-in player'; }
  b.classList.toggle('hidden', !target); b.textContent = label || ''; b.title = title;
  b.onclick = () => { P.sticky = target === 'vlc' ? 'vlc' : null; startEngine(target, pTime(), video.videoWidth ? 'audio' : 'full'); };
  $('#miniBtn').disabled = P.mode !== 'native';
  $('#miniBtn').title = P.mode === 'native' ? 'Keep watching in a small always-on-top window' : 'Not available while VLC is playing';
}
function showSoundHint() {
  const box = $('#soundHint');
  box.replaceChildren(el('span', { text: 'No sound? Its audio format may not be supported here.' }),
    el('button', { class: 'btn primary small', text: 'Play sound through VLC', onclick: () => { box.classList.add('hidden'); startEngine(fallbackEngine(), pTime(), 'audio'); } }),
    el('button', { class: 'icon-btn', text: '✕', title: 'Dismiss', onclick: () => box.classList.add('hidden') }));
  box.classList.remove('hidden');
  clearTimeout(showSoundHint.t); showSoundHint.t = setTimeout(() => box.classList.add('hidden'), 15000);
}
function setQueue(v) {
  // Episodes and collection members play through their group in order; otherwise use the visible list
  const g = v.groupKey && state.groups.get(v.groupKey);
  state.queue = (g && (state.group || GROUPED_VIEWS.has(state.view)) ? g.items : state.list).map(x => x.id);
  if (!state.queue.includes(v.id)) state.queue = [v.id];
}
const isPlaying = () => $('#player').classList.contains('mode-playing');
const isDetails = () => $('#player').classList.contains('mode-details');
// Stop playback but keep the player overlay (used when going back to the details screen)
function stopPlayback() {
  onPlaybackStop();
  savePosition(true);
  stopEngine(); P.mode = 'native'; P.sticky = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  desktopApi?.playerState?.({ state: 'closed' });
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
}
// Details screen: everything about the file, shown before it plays
function openDetails(v, keepQueue) {
  if (isPlaying()) stopPlayback();
  if (!keepQueue) setQueue(v);
  state.current = v;
  const pl = $('#player');
  pl.classList.remove('hidden', 'mode-playing', 'idle'); pl.classList.add('mode-details');
  document.body.style.overflow = 'hidden';
  renderPlayerInfo();
  $('#dPlay').focus();
}
function renderHero() {
  const v = state.current; if (!v) return;
  const poster = $('#dPoster');
  poster.replaceChildren(v.hasThumb
    ? el('img', { src: `/thumb/${v.id}${v.thumbV ? '?' + v.thumbV : ''}`, alt: '' })
    : el('span', { class: 'ph', text: v.ext.toUpperCase() }));
  poster.dataset.thumb = v.id; // lets thumbnail capture fill it in
  poster.classList.toggle('adult', v.category === 'adult');
  if (!v.hasThumb && !thumbFailed.has(v.id)) {
    if (v.playable && !thumbQueue.includes(v)) { thumbQueue.unshift(v); pumpThumbs(); }
    else if (!v.playable && state.tools.ffmpeg) ffThumb(v);
  }
  const watched = v.duration && v.position >= v.duration - Math.min(15, v.duration * 0.1); // short clips need a smaller margin
  const resumable = v.position > 10 && !watched;
  if (v.duration && v.position > 5) poster.append(el('div', { class: 'progress', style: `width:${Math.min(100, v.position / v.duration * 100)}%` }));
  poster.append(el('button', { class: 'd-poster-play', title: 'Play', 'aria-label': 'Play', text: '▶', onclick: () => playFromDetails(false) }));
  $('#dPlay').textContent = resumable ? `▶ Resume from ${fmtTime(v.position)}` : watched ? '▶ Watch again' : '▶ Play';
  $('#dRestart').classList.toggle('hidden', !resumable);
  $('#dMeta').textContent = [
    v.duration ? fmtTime(v.duration) : null,
    resumable && v.duration ? `${fmtTime(v.duration - v.position)} left` : watched ? 'Watched' : null,
    v.ext.toUpperCase(), fmtSize(v.size),
    !v.playable ? (state.tools.vlc ? 'plays through VLC' : 'may not play — convert to MP4') : null,
  ].filter(Boolean).join(' · ');
  renderDetailsExtras(v);
}
function playFromDetails(fromStart) {
  const v = state.current; if (!v) return;
  if (fromStart) { v.position = 0; state.resumeAt = 0; }
  openPlayer(v, true);
}
$('#dPlay').onclick = () => playFromDetails(false);
$('#dRestart').onclick = () => playFromDetails(true);
$('#pBack').onclick = () => state.current && openDetails(state.current, true);
$('#pPrev').onclick = () => step(-1);
$('#pNext').onclick = () => step(1);
$('#pMini').onclick = () => $('#miniBtn').click();
$('#pClose').onclick = () => closePlayer();
// Playback bar hides after a moment without mouse movement
let idleT;
function wake() {
  const pl = $('#player'); pl.classList.remove('idle');
  clearTimeout(idleT);
  idleT = setTimeout(() => { if (isPlaying() && !(P.mode === 'native' && video.paused)) pl.classList.add('idle'); }, 2500);
}
$('#player').addEventListener('mousemove', wake);
video.addEventListener('pause', wake);
video.addEventListener('play', wake);

function openPlayer(v, keepQueue) {
  if (!keepQueue) setQueue(v);
  state.current = v;
  const pl = $('#player');
  pl.classList.remove('hidden', 'mode-details'); pl.classList.add('mode-playing');
  document.body.style.overflow = 'hidden';
  renderPlayerInfo(); wake();
  $('#unsupported').classList.add('hidden');
  const engine = pickEngine(v);
  startEngine(engine, engine === 'native' ? 0 : resumePoint(v));
  desktopApi?.closeMini?.();
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: v.title, artist: v.series || (v.groupKey && state.groups.get(v.groupKey)?.name) || 'Smile Media Streamer' });
  reportState(true);
  onPlaybackStart(v);
}
function renderPlayerInfo() {
  const v = state.current; if (!v) return;
  const g = v.groupKey && state.groups.get(v.groupKey);
  $('#pTitle').textContent = v.title;
  $('#pTitleEdit').classList.add('hidden'); $('#pTitle').classList.remove('hidden');
  $('#pSub').textContent = [g ? g.name : null, isEpisode(v) ? epCode(v) : null, v.parsed.year, v.duration ? fmtTime(v.duration) : null].filter(Boolean).filter((x, i, a) => x !== v.title).join(' · ');
  $('#favBtn').textContent = v.favorite ? '★' : '☆'; $('#favBtn').classList.toggle('on', v.favorite);
  $('#seriesLabel').textContent = isEpisode(v) ? 'Show' : 'Series / collection';
  $('#seriesInput').value = v.series || '';
  $('#sectionSelect').value = v.categoryManual ? v.category : 'auto';
  $('#sectionSelect').options[0].textContent = v.categoryManual ? 'Auto-detect' : `Auto-detect (${SECTION_NAMES[v.category]})`;
  $('#seriesInput').placeholder = (g ? g.name + ' (auto)' : 'None detected') + ' — type to override';
  $('#pTags').replaceChildren(...(v.tags.length ? v.tags.map(t => el('span', { class: 'chip' }, t, el('span', { class: 'x', text: '✕', title: 'Remove tag', onclick: () => setTags(v.tags.filter(x => x !== t)) })))
    : [el('span', { class: 'muted small', text: 'No tags yet.' })]));
  const i = state.queue.indexOf(v.id);
  $('#prevBtn').disabled = $('#pPrev').disabled = i <= 0;
  $('#nextBtn').disabled = $('#pNext').disabled = i < 0 || i >= state.queue.length - 1;
  $('#pFile').replaceChildren(
    el('dt', { text: 'File' }), el('dd', { text: v.name }),
    el('dt', { text: 'Folder' }), el('dd', { text: v.root + (v.folder ? '\\' + v.folder : '') }),
    el('dt', { text: 'Size' }), el('dd', { text: fmtSize(v.size) }),
    el('dt', { text: 'Modified' }), el('dd', { text: new Date(v.mtime).toLocaleString() }),
    el('dt', { text: 'Queue' }), el('dd', { text: i >= 0 ? `${i + 1} of ${state.queue.length}` : '—' }),
  );
  renderConvert(); renderEngineBtn(); renderHero(); renderPersonal(v);
}
function renderConvert() {
  const v = state.current, box = $('#convertBox'); if (!v) return;
  box.replaceChildren();
  if (v.converting != null) {
    box.append(el('div', { class: 'convert-progress' },
      el('div', { class: 'muted small', text: `Converting to MP4… ${Math.round(v.converting * 100)}%` }),
      el('div', { class: 'bar' }, el('div', { style: `width:${v.converting * 100}%` })),
      el('button', { class: 'btn ghost small', text: 'Cancel', onclick: () => api(`/api/videos/${v.id}/convert`, { method: 'DELETE' }) })));
  } else if (state.tools.ffmpeg && (!v.playable || v.ext !== 'mp4')) {
    box.append(el('button', { class: 'btn small', text: 'Convert to MP4', title: 'Make a widely playable H.264/AAC copy next to the original', onclick: () => startConvert(v) }));
  }
}
async function startConvert(v) {
  try {
    const r = await api(`/api/videos/${v.id}/convert`, { method: 'POST', body: {} });
    v.converting = 0; renderConvert(); toast(`Converting to ${r.output}…`);
    if (!$('#unsupported').classList.contains('hidden')) $('#unsupported').querySelector('button')?.setAttribute('disabled', '');
  } catch (err) { toast(err.message); }
}
async function patchCurrent(body) {
  const v = state.current;
  const r = await api(`/api/videos/${v.id}`, { method: 'PATCH', body });
  Object.assign(v, r);
  return v;
}
async function setTags(tags) { await patchCurrent({ tags }); renderPlayerInfo(); renderSidebar(); }
$('#tagForm').addEventListener('submit', async e => {
  e.preventDefault();
  const raw = $('#tagInput').value; if (!raw.trim()) return;
  await setTags([...state.current.tags, ...raw.split(',').map(s => s.trim()).filter(Boolean)]);
  $('#tagInput').value = '';
});
$('#favBtn').onclick = async () => { await patchCurrent({ favorite: !state.current.favorite }); renderPlayerInfo(); };
$('#pTitle').onclick = () => {
  $('#pTitle').classList.add('hidden');
  const inp = $('#pTitleEdit'); inp.classList.remove('hidden'); inp.value = state.current.title; inp.focus(); inp.select();
};
$('#pTitleEdit').addEventListener('keydown', async e => {
  if (e.key === 'Escape') { e.stopPropagation(); return renderPlayerInfo(); }
  if (e.key !== 'Enter') return;
  const val = e.target.value.trim();
  await patchCurrent({ title: val === state.current.parsed.display ? '' : val });
  renderPlayerInfo(); toast(val ? 'Title saved' : 'Title reset to auto-detected');
});
$('#pTitleEdit').addEventListener('blur', () => renderPlayerInfo());
$('#sectionSelect').addEventListener('change', async e => {
  await patchCurrent({ category: e.target.value === 'auto' ? null : e.target.value });
  renderPlayerInfo(); toast(`Section: ${SECTION_NAMES[state.current.category]}`);
});
$('#seriesInput').addEventListener('change', async e => {
  await patchCurrent({ series: e.target.value });
  buildGroups(); renderPlayerInfo(); toast(e.target.value.trim() ? `Grouped under “${e.target.value.trim()}”` : 'Back to auto-detected grouping');
});

video.addEventListener('loadedmetadata', () => {
  const v = state.current; if (!v || P.mode !== 'native') return;
  if (isFinite(video.duration) && Math.abs((v.duration || 0) - video.duration) > 1) patchCurrent({ duration: video.duration }).catch(() => {});
  if (state.resumeAt != null) { video.currentTime = state.resumeAt; state.resumeAt = null; }
  else if (v.position > 10 && v.position < video.duration - 15) { video.currentTime = v.position; toast(`Resumed at ${fmtTime(v.position)}`); }
  if (!video.videoWidth && video.duration) {
    if (state.tools.vlc) { toast('This video codec needs VLC — playing it through VLC'); return startEngine(fallbackEngine(), video.currentTime || 0); }
    $('#unsupported').classList.remove('hidden'), $('#unsupported').textContent = 'Playing audio only — this video codec isn\'t supported by your browser.';
  }
});
video.addEventListener('error', () => {
  const v = state.current; if (!v || !video.getAttribute('src')) return;
  if (P.mode === 'native' && state.tools.vlc) {
    toast(`.${v.ext} isn't supported by the built-in player — playing it through VLC`);
    return startEngine(fallbackEngine(), video.currentTime > 1 ? video.currentTime : resumePoint(v));
  }
  showUnsupported(v, P.mode === 'transcode');
});
function showUnsupported(v, vlcFailed) {
  const box = $('#unsupported'); box.classList.remove('hidden');
  box.replaceChildren(el('div', {},
    el('h3', { text: 'This file can\'t be played here' }),
    el('p', { text: vlcFailed ? 'VLC could not convert it either — the file may be damaged.' : `The .${v.ext} format (or the codec inside it) isn't supported by the built-in player.` }),
    !state.tools.vlc ? el('p', { class: 'small', text: 'Install VLC (videolan.org) and it will be used automatically for files like this.' }) : null,
    state.tools.ffmpeg
      ? el('p', {}, el('button', { class: 'btn primary', text: 'Convert to MP4', onclick: () => startConvert(v) }), el('span', { class: 'small muted', text: '  Creates a playable copy next to the original. Tags carry over.' }))
      : el('p', { class: 'small', text: 'Install ffmpeg (Settings → Tools) to convert it to MP4 from here.' }),
    el('p', { class: 'small muted', text: [v.root, v.folder, v.name].filter(Boolean).join('\\') })));
}
function savePosition(force) {
  const v = state.current, d = pDuration(); if (!v || !d) return;
  if (!force && Date.now() - lastSave < 5000) return;
  lastSave = Date.now();
  const pos = pEnded() ? d : pTime();
  v.position = pos; v.watchedAt = Date.now();
  api(`/api/videos/${v.id}`, { method: 'PATCH', body: { position: pos } }).catch(() => {});
}
video.addEventListener('timeupdate', () => savePosition(false));
video.addEventListener('pause', () => savePosition(true));
video.addEventListener('ended', onEnded);
video.addEventListener('timeupdate', () => {
  // A video that plays but never decodes any sound usually has AC3/DTS audio: offer VLC
  if (P.mode !== 'native' || P.soundChecked || video.currentTime < 3 || video.paused) return;
  P.soundChecked = true;
  if (video.webkitAudioDecodedByteCount === 0 && state.tools.vlc) showSoundHint();
});
function onEnded() {
  savePosition(true);
  const i = state.queue.indexOf(state.current.id);
  const next = state.byId.get(state.queue[i + 1]);
  if (next && next.groupKey && next.groupKey === state.current.groupKey) { toast(`Up next: ${isEpisode(next) ? epCode(next) : next.title}`); setTimeout(() => step(1), 1500); }
}
function step(d) {
  const i = state.queue.indexOf(state.current?.id);
  const v = state.byId.get(state.queue[i + d]);
  if (!v) return;
  if (isDetails()) return openDetails(v, true); // browsing details: show the neighbour's details
  savePosition(true); openPlayer(v, true);
}
$('#prevBtn').onclick = () => step(-1);
$('#nextBtn').onclick = () => step(1);
function closePlayer(silent) {
  if ($('#player').classList.contains('hidden')) return;
  if (!silent) savePosition(true);
  onPlaybackStop();
  stopEngine(); P.mode = 'native'; P.sticky = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('#player').classList.add('hidden'); $('#player').classList.remove('mode-playing', 'mode-details', 'idle');
  document.body.style.overflow = '';
  state.current = null;
  desktopApi?.playerState?.({ state: 'closed' });
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  if (!silent) render();
}
$('#closePlayer').onclick = () => closePlayer();

document.addEventListener('keydown', e => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
  if (!$('#player').classList.contains('hidden')) {
    if (isDetails()) { // details screen: Esc → library, Enter/P → play, Shift+N/P → neighbour
      if (e.key === 'Escape' && !typing) return closePlayer();
      if (typing || e.target.tagName === 'BUTTON') return;
      if (e.key === 'Enter' || e.key === 'p') { e.preventDefault(); playFromDetails(false); }
      else if (e.key === 'N' && e.shiftKey) step(1);
      else if (e.key === 'P' && e.shiftKey) step(-1);
      return;
    }
    if (e.key === 'Escape' && !document.fullscreenElement) return openDetails(state.current, true);
    wake();
    if (typing) return;
    if (e.target.type === 'range' && /^Arrow/.test(e.key)) return;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); if (e.target.tagName !== 'BUTTON') pToggle(); }
    else if (e.key === 'ArrowRight' && e.target !== video) { pSeekBy(5); }
    else if (e.key === 'ArrowLeft' && e.target !== video) { pSeekBy(-5); }
    else if (e.key === 'f') pFullscreen();
    else if (e.key === 'm') pToggleMute();
    else if (e.key === 'N' && e.shiftKey) step(1);
    else if (e.key === 'P' && e.shiftKey) step(-1);
    else if (e.key === 'b') addBookmark();
    return;
  }
  if (e.key === '/' && !typing) { e.preventDefault(); $('#search').focus(); }
  if (e.key === 'Escape' && state.selected.size) { state.selected.clear(); updateBulk(); render(); }
  else if (e.key === 'Escape' && state.group && !typing) { state.group = null; render(); }
});

// ---------- top bar ----------
let searchT;
$('#search').addEventListener('input', e => { clearTimeout(searchT); searchT = setTimeout(() => { state.search = e.target.value.trim(); render(); }, 120); });
$('#sort').addEventListener('change', e => { state.sort = e.target.value; render(); });
$('#rescanBtn').onclick = async () => { $('#rescanBtn').disabled = true; try { const r = await api('/api/rescan', { method: 'POST', body: {} }); await loadVideos(); toast(`Found ${r.count} videos`); } finally { $('#rescanBtn').disabled = false; } };
$('#menuBtn').onclick = () => $('#sidebar').classList.toggle('open');
function closeSidebar() { $('#sidebar').classList.remove('open'); }

// ---------- settings ----------
async function openSettings() {
  if (isAdminUser()) { renderDirs(); await renderUsers(); }
  renderSettingsExtras();
  $('#dirError').textContent = $('#pwMsg').textContent = $('#userMsg').textContent = '';
  if (!$('#settings').open) $('#settings').showModal();
}
function renderDirs() {
  $('#dirList').replaceChildren(...(state.dirs.length ? state.dirs.map(d => el('li', {},
    el('span', {}, d, ' ', el('span', { class: 'muted', text: `${state.videos.filter(v => v.root === d).length} videos` })),
    el('button', { class: 'btn ghost small', text: 'Remove', onclick: async () => {
      if (!confirm(`Remove "${d}" from the library?\n\nThe files are not deleted — they just won't show here. Tags are kept if you add it back.`)) return;
      state.dirs = (await api('/api/dirs', { method: 'DELETE', body: { dir: d } })).dirs; await loadVideos(); renderDirs();
    } })))
    : [el('li', { class: 'muted', text: 'No folders yet. Paste a folder path below (tip: in Explorer, Shift+right-click a folder → Copy as path).' })]));
}
async function renderUsers() {
  const { users } = await api('/api/users');
  $('#userList').replaceChildren(...users.map(u => el('li', {},
    el('span', {}, u.name, u.name === state.user ? el('span', { class: 'muted', text: ' (you)' }) : null,
      u.locked ? el('span', { class: 'error', text: ` locked until ${new Date(u.locked).toLocaleTimeString()}` }) : null, typeof signin !== 'undefined' ? signin.userBadge(u) : null),
    el('span', { class: 'user-actions' },
      userRoleControls(u), typeof signin !== 'undefined' ? signin.userActions(u) : null,
      u.locked ? el('button', { class: 'btn small', text: 'Unlock', onclick: async () => { await api(`/api/users/${u.name}/unlock`, { method: 'POST', body: {} }); renderUsers(); } }) : null,
      u.name !== state.user ? el('button', { class: 'btn ghost small', text: 'Delete', onclick: async () => {
        if (!confirm(`Delete user "${u.name}"? They will no longer be able to sign in.`)) return;
        await api(`/api/users/${u.name}`, { method: 'DELETE' }); renderUsers();
      } }) : null))));
}
$('#settingsBtn').onclick = openSettings;
$('#closeSettings').onclick = () => $('#settings').close();
// ---------- desktop app extras (native folder picker, reveal file) ----------
const desktopApi = window.desktop;
if (desktopApi?.isDesktop) {
  document.body.classList.add('desktop');
  $('#browseBtn').classList.remove('hidden'); $('#revealBtn').classList.remove('hidden');
  $('#dirInput').placeholder = 'Paste a folder path, or click Browse…';
  $('#dirInput').required = false;
  $('#browseBtn').onclick = async () => {
    $('#dirError').textContent = '';
    const picked = await desktopApi.pickFolders();
    let added = 0;
    for (const dir of picked || []) {
      try { state.dirs = (await api('/api/dirs', { method: 'POST', body: { dir } })).dirs; added++; }
      catch (err) { $('#dirError').textContent = err.message; }
    }
    if (added) { await loadVideos(); renderDirs(); toast(`Added ${added} folder${added > 1 ? 's' : ''}`); }
  };
  $('#revealBtn').onclick = () => {
    const v = state.current; if (!v) return;
    desktopApi.showInFolder([v.root, v.folder, v.name].filter(Boolean).join('\\'));
  };
}
$('#dirForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#dirError').textContent = '';
  if (!$('#dirInput').value.trim()) return desktopApi?.isDesktop ? $('#browseBtn').click() : $('#dirInput').focus();
  try {
    state.dirs = (await api('/api/dirs', { method: 'POST', body: { dir: $('#dirInput').value } })).dirs;
    $('#dirInput').value = ''; await loadVideos(); renderDirs(); toast('Folder added');
  } catch (err) { $('#dirError').textContent = err.message; }
});
$('#pwForm').addEventListener('submit', async e => {
  e.preventDefault(); const msg = $('#pwMsg');
  try {
    await api('/api/password', { method: 'POST', body: { current: $('#pwCurrent').value, next: $('#pwNext').value } });
    e.target.reset(); msg.textContent = ''; toast('Password updated — other devices were signed out');
  } catch (err) { msg.textContent = err.message; }
});
$('#userForm').addEventListener('submit', async e => {
  e.preventDefault(); const msg = $('#userMsg');
  try {
    await api('/api/users', { method: 'POST', body: { username: $('#newUser').value.trim(), password: $('#newUserPw').value, role: $('#newUserRole').value, allow: readAllow($('#newUserAllow')), maxRating: $('#newUserRating')?.value, birthDate: $('#newUserBirth')?.value || undefined, ...(typeof signin !== 'undefined' ? signin.newUserExtra() : {}) } });
    $('#newUserRating')?.classList.add('hidden');
    e.target.reset(); $('#newUserAllow').classList.add('hidden'); msg.textContent = ''; renderUsers(); toast('User added');
  } catch (err) { msg.textContent = err.message; }
});

// ---------- live updates (folder watching + conversions) ----------
let events = null, libraryReloadT;
function connectEvents() {
  if (events) return;
  events = new EventSource('/api/events' + (window.remoteQuery?.() || '')); // ?device=… (remote.js)
  attachFeatureEvents(events);
  events.addEventListener('library', () => {
    clearTimeout(libraryReloadT);
    libraryReloadT = setTimeout(async () => {
      const before = state.videos.length;
      await loadVideos();
      const diff = state.videos.length - before;
      toast(diff > 0 ? `${diff} new video${diff > 1 ? 's' : ''} added` : diff < 0 ? `${-diff} video${diff < -1 ? 's' : ''} removed` : 'Library updated');
    }, 400);
  });
  events.addEventListener('convert', e => {
    const d = JSON.parse(e.data);
    const v = state.byId.get(d.id);
    const conv = d.done || d.error ? null : d.progress;
    if (v) v.converting = conv;
    if (state.current?.id === d.id) state.current.converting = conv; // may be a different object after a reload
    document.querySelectorAll(`.card[data-id="${d.id}"] .thumb`).forEach(t => {
      let b = t.querySelector('.badge.conv');
      if (v?.converting == null) b?.remove();
      else { if (!b) t.append(b = el('span', { class: 'badge conv' })); b.textContent = `converting ${Math.round(v.converting * 100)}%`; }
    });
    if (state.current?.id === d.id) renderConvert();
    if (d.error) toast(d.error === 'Cancelled' ? 'Conversion cancelled' : `Conversion failed: ${d.error}`);
    if (d.done) {
      toast(`Converted: ${d.output}`);
      if (d.video) state.externals.set(d.video.id, d.video);
      loadVideos().then(async () => {
        const nv = state.byId.get(d.newId);
        if (state.current?.id === d.id && nv) isPlaying() ? openPlayer(nv) : openDetails(nv, true);
      });
    }
  });
  events.onerror = () => { /* EventSource reconnects by itself */ };
}

// ---------- tools (ffmpeg) ----------
async function loadTools(refresh) {
  try { state.tools = await api('/api/tools' + (refresh ? '?refresh=1' : '')); } catch { state.tools = { ffmpeg: null, vlc: null }; }
  renderTools();
}
function renderTools() {
  const f = state.tools.ffmpeg;
  $('#ffStatus').textContent = f
    ? `ffmpeg ${f.version} found: ${f.path}. Unplayable videos can be converted to MP4, and get thumbnails.`
      + (f.encoder ? (f.encoder.gpu ? ` Conversions use your graphics card (${f.encoder.name}).` : ' Conversions use the processor (no supported graphics card found).') : '')
    : 'ffmpeg not found. Install it to convert AVI/WMV/FLV files to MP4 and get thumbnails for them, e.g. in a terminal:  winget install ffmpeg  — then click “Check again”.';
  $('#ffPath').value = state.tools.ffmpegPath || '';
  const vl = state.tools.vlc;
  $('#vlcStatus').textContent = vl
    ? `VLC ${vl.version} found: ${vl.path}. Files the built-in player can't handle (AVI, WMV, FLV, AC3/DTS sound…) are played through VLC.`
    : 'VLC not found. Install VLC from videolan.org so AVI, WMV, FLV and files with AC3/DTS sound can play here — then click “Check again”.';
  $('#vlcPath').value = state.tools.vlcPath || '';
  $('#engineSelect').value = enginePref(); $('#engineSelect').disabled = !vl;
  if (state.current) renderEngineBtn();
  const here = state.tools.canSet !== false;
  for (const id of ['ffPath', 'vlcPath']) { $('#' + id).disabled = !here; $('#' + id).closest('form').querySelectorAll('button[type=submit]').forEach(b => b.disabled = !here); }
  $('#ffMsg').textContent = here ? '' : 'The program paths can only be changed in the app on the PC itself.';
}
$('#vlcForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#vlcMsg').textContent = '';
  try { await api('/api/tools', { method: 'POST', body: { vlcPath: $('#vlcPath').value } }); await loadTools(); toast('Saved'); }
  catch (err) { $('#vlcMsg').textContent = err.message; }
});
$('#vlcBrowse').onclick = async () => { const p = await window.desktop?.pickVlc?.(); if (p) { $('#vlcPath').value = p; $('#vlcForm').requestSubmit(); } };
$('#engineSelect').addEventListener('change', e => { store.set('playerEngine', e.target.value); toast('Saved'); });
$('#ffForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#ffMsg').textContent = '';
  try { await api('/api/tools', { method: 'POST', body: { ffmpegPath: $('#ffPath').value } }); await loadTools(); toast('Saved'); }
  catch (err) { $('#ffMsg').textContent = err.message; }
});
$('#ffCheck').onclick = async () => { await loadTools(true); toast(`ffmpeg ${state.tools.ffmpeg ? 'found' : 'not found'} · VLC ${state.tools.vlc ? 'found' : 'not found'}`); };
$('#ffBrowse').onclick = async () => { const p = await desktopApi?.pickFfmpeg(); if (p) { $('#ffPath').value = p; $('#ffForm').requestSubmit(); } };

// ---------- desktop: open files, media keys, taskbar, mini player ----------
function openExternal(v) {
  if (!state.byId.has(v.id)) { state.externals.set(v.id, v); state.byId.set(v.id, v); }
  const known = state.byId.get(v.id);
  state.queue = [known.id];
  openPlayer(known, true);
}
let lastReport = 0;
function reportState(force) {
  if (!desktopApi?.isDesktop) return;
  const v = state.current; if (!v) return;
  if (!force && Date.now() - lastReport < 1000) return;
  lastReport = Date.now();
  const i = state.queue.indexOf(v.id);
  const d = pDuration();
  desktopApi.playerState({ state: pPaused() ? 'paused' : 'playing', progress: d ? pTime() / d : 0,
    title: v.title, hasPrev: i > 0, hasNext: i >= 0 && i < state.queue.length - 1 });
}
video.addEventListener('play', () => reportState(true));
video.addEventListener('pause', () => reportState(true));
video.addEventListener('timeupdate', () => reportState(false));
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', pPlay);
  ms.setActionHandler('pause', pPause);
  ms.setActionHandler('previoustrack', () => step(-1));
  ms.setActionHandler('nexttrack', () => step(1));
  ms.setActionHandler('seekbackward', () => pSeekBy(-10));
  ms.setActionHandler('seekforward', () => pSeekBy(10));
}
if (desktopApi?.isDesktop) {
  desktopApi.onOpenVideo(v => { if (state.user) { closePlayer(); openExternal(v); } else state.pendingOpen = v; });
  desktopApi.onMediaCommand(cmd => {
    if (!state.current) return;
    if (cmd === 'toggle') pToggle();
    else if (cmd === 'pause') pPause();
    else if (cmd === 'next') step(1);
    else if (cmd === 'prev') step(-1);
  });
  desktopApi.onMiniExpand(({ id, time }) => {
    const v = state.byId.get(id); if (!v) return;
    v.position = time; state.resumeAt = time; closePlayer(true);
    openPlayer(v, state.queue.includes(id));
  });
  $('#openFileBtn').onclick = () => desktopApi.openVideoFile();
  document.addEventListener('keydown', e => { if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); desktopApi.openVideoFile(); } });
  $('#miniBtn').onclick = async () => {
    const v = state.current; if (!v) return;
    const ids = state.queue.length ? state.queue : [v.id];
    const items = ids.map(id => state.byId.get(id)).filter(Boolean).map(x => ({ id: x.id, title: x.title }));
    const time = pTime();
    savePosition(true);
    closePlayer();
    await desktopApi.openMini({ items, index: Math.max(0, items.findIndex(x => x.id === v.id)), time });
  };
}

// Start once every script on the page (app.js + features.js) has run
window.addEventListener('DOMContentLoaded', () => boot().catch(err => { document.body.textContent = 'Could not reach the Smile Media Streamer server: ' + err.message; }));
