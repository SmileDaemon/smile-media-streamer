'use strict';
// features.js — accounts & privacy, smart collections, movie info, ratings, playback extras,
// other devices (network, Tailscale, casting, offline copies) and maintenance (backup, stats, updates).
// Loaded after app.js and uses its helpers ($, el, api, toast, state, video, P, ...).

// ===================== accounts & roles =====================
const isAdminUser = () => state.account?.role === 'admin';
const isRestricted = () => ['restricted', 'kid'].includes(state.account?.role); // kids can't change shared details either
const prefs = { subSize: 1, subLang: '', hoverPreview: true }; // per user, stored on the server
const infoCache = new Map(), extrasCache = new Map();

function applyRole() {
  document.body.classList.toggle('is-admin', isAdminUser());
  document.body.classList.toggle('is-restricted', isRestricted());
  if (typeof accounts !== 'undefined') accounts.onAccount(); // picture in the header, kid view, switch button
  if (typeof ageGate !== 'undefined') ageGate.apply(); // hides everything Adult unless the account's age allows it
}
async function refreshAccount() {
  const s = await api('/api/status');
  state.account = s.account; state.version = s.version; state.setupWizard = !!s.setupWizard;
  applyRole();
}
async function onAppStart() {
  await refreshAccount();
  try { Object.assign(prefs, await api('/api/prefs')); } catch {}
  if (prefs.theme) window.theme?.set(prefs.theme); // the account's day/night choice wins over this device's
  if (prefs.contrast !== undefined) window.theme?.setContrast?.(!!prefs.contrast);
  applyPrefs();
  try { state.collections = (await api('/api/collections')).collections; } catch { state.collections = []; }
  try { state.shows = await api('/api/shows'); } catch { state.shows = {}; }
  document.body.append($('#castBar')); // the cast controls float above everything
  $('#search').placeholder = 'Search…   tag:comedy   is:unwatched   rating>=4   longer:90m   added<7d';
  $('#search').title = SEARCH_HELP;
  startIdleWatch();
  checkForUpdate(); // also shows "What's new" once after an update
  if (!window.desktop?.isDesktop && window.OfflineStore?.supported) { window.OfflineStore.register(); syncOfflinePositions(); }
}
async function signOut(reason) {
  events?.close(); events = null;
  stopIdleWatch();
  try { await api('/api/logout', { method: 'POST', body: {} }); } catch {}
  state.user = null; state.account = null;
  infoCache.clear(); extrasCache.clear();
  showAuth(false);
  if (reason) $('#authError').textContent = reason;
}

// ---- auto sign-out when idle, and when Windows locks (desktop app) ----
let lastActivity = Date.now(), idleTimer = null;
for (const ev of ['mousemove', 'keydown', 'pointerdown', 'wheel', 'touchstart'])
  document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true });
function startIdleWatch() {
  stopIdleWatch();
  const mins = state.account?.idleMinutes;
  if (!mins) return;
  idleTimer = setInterval(() => {
    if (isPlaying() && !pPaused()) lastActivity = Date.now(); // watching counts as activity
    if (state.user && Date.now() - lastActivity > mins * 60000) signOut(`Signed out after ${mins} minutes without activity.`);
  }, 10000);
}
function stopIdleWatch() { clearInterval(idleTimer); idleTimer = null; }
window.desktop?.onSystemLock?.(() => {
  if (state.user && state.account?.lockOnSystemLock !== false) signOut('Signed out because Windows was locked.');
});

// ---- Adult section: PIN / password ----
const modalEl = $('#modal');
function modal(title, ...content) {
  $('#modalTitle').textContent = title;
  $('#modalBody').replaceChildren(...content.filter(Boolean));
  if (!modalEl.open) modalEl.showModal();
  return modalEl;
}
const closeModal = () => modalEl.close();
$('#modalClose').onclick = closeModal;

function unlockAdult() {
  return new Promise(resolve => {
    const usesPin = !!state.account?.hasPin;
    let done = false;
    const input = el('input', { type: 'password', inputmode: usesPin ? 'numeric' : null, placeholder: usesPin ? 'PIN' : 'Your password', autocomplete: 'off' });
    const err = el('div', { class: 'error' });
    const form = el('form', { class: 'stack', onsubmit: async e => {
      e.preventDefault();
      try {
        await api('/api/adult/unlock', { method: 'POST', body: { secret: input.value } });
        state.account.adultUnlocked = true; done = true; closeModal();
        await loadVideos(); resolve(true);
      } catch (x) { input.value = ''; err.textContent = x.message + (x.data?.remaining > 0 ? ` ${x.data.remaining} tries left.` : ''); input.focus(); }
    } },
      el('p', { class: 'muted', text: usesPin ? 'Enter your PIN to open the Adult section.' : 'Enter your password to open the Adult section. (You can set a PIN in Settings → Your account.)' }),
      input, el('button', { class: 'btn primary', text: 'Unlock' }), err);
    modal('Adult section 🔒', form).addEventListener('close', () => { if (!done) resolve(false); }, { once: true });
    input.focus();
  });
}
async function lockAdult() {
  await api('/api/adult/lock', { method: 'POST', body: {} });
  state.account.adultUnlocked = false;
  if (state.view === 'adult') state.view = 'all';
  await loadVideos(); toast('Adult section locked');
}

// ===================== search syntax & smart collections =====================
const SEARCH_HELP = `Search words match titles, file names, folders, tags and your notes.
tag:comedy · -tag:kids · -trailer (exclude)
section:anime | regular | adult
is:watched | unwatched | started | favorite | untagged | rated | bookmarked | episode | movie | unplayable
rating>=4 · year:2008 · year<2000 · longer:90m · shorter:30m · added<7d · added>1y · size>2gb · ext:mkv · folder:kids`;
const isWatchedV = v => v.duration && v.position >= v.duration - Math.min(15, v.duration * 0.1);
function cmpOp(a, op, b) {
  if (a == null) return false;
  return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : op === '<=' ? a <= b : a === b;
}
function searchMatch(v, terms) {
  const hay = [v.title, v.name, v.folder, v.series || '', v.tags.join(' '), v.note || ''].join(' ').toLowerCase();
  const term = t => {
    let m;
    if (t.startsWith('tag:')) return v.tags.some(x => x.startsWith(t.slice(4)));
    if (t.startsWith('section:')) { const s = t.slice(8); return s === 'regular' || s === 'none' ? v.category === 'none' : v.category.startsWith(s); }
    if (t.startsWith('is:')) {
      const k = t.slice(3), w = isWatchedV(v), started = v.position > 10 && !w;
      return { watched: !!w, unwatched: !w && !started, started, inprogress: started, favorite: v.favorite, fav: v.favorite, untagged: !v.tags.length,
        rated: v.rating > 0, bookmarked: !!v.bookmarks?.length, episode: isEpisode(v), movie: !isEpisode(v), unplayable: !v.playable, noted: !!v.note }[k] ?? false;
    }
    if (t.startsWith('ext:')) return v.ext === t.slice(4).replace('.', '');
    if (t.startsWith('folder:')) return (v.root + '\\' + v.folder).toLowerCase().includes(t.slice(7));
    if ((m = /^year(:|=|>=|<=|>|<)(\d{4})$/.exec(t))) return cmpOp(v.parsed.year, m[1] === ':' ? '=' : m[1], +m[2]);
    if ((m = /^rating(:|=|>=|<=|>|<)([0-5])$/.exec(t))) return cmpOp(v.rating || 0, m[1] === ':' ? '=' : m[1], +m[2]);
    if ((m = /^(longer|shorter)[:>]?(\d+)(m|min|h)?$/.exec(t))) { const s = +m[2] * (m[3] === 'h' ? 3600 : 60); return !!v.duration && (m[1] === 'longer' ? v.duration > s : v.duration < s); }
    if ((m = /^added(<|>|:)(\d+)(d|w|m|y)$/.exec(t))) { const days = +m[2] * { d: 1, w: 7, m: 30, y: 365 }[m[3]], age = (Date.now() - v.mtime) / 864e5; return m[1] === '>' ? age > days : age <= days; }
    if ((m = /^size(<|>)(\d+(?:\.\d+)?)(k|m|g)b?$/.exec(t))) { const b = +m[2] * { k: 1e3, m: 1e6, g: 1e9 }[m[3]]; return m[1] === '>' ? v.size > b : v.size < b; }
    return hay.includes(t);
  };
  return terms.every(raw => {
    const neg = raw.startsWith('-') && raw.length > 1;
    return neg ? !term(raw.slice(1)) : term(raw);
  });
}
function renderCollections() {
  const list = state.collections || [];
  $('#collectionsHead').classList.toggle('hidden', !list.length);
  $('#collectionList').replaceChildren(...list.map(c => el('a', {
    class: state.search === c.query && state.view === 'all' && !state.folder ? 'active' : '', title: c.query,
    onclick: () => applyQuery(c.query),
  }, el('span', { text: '☆ ' + c.name }), el('span', { class: 'count del', text: '✕', title: 'Delete this collection', onclick: ev => { ev.stopPropagation(); deleteCollection(c.id); } }))));
  $('#saveSearchBtn').classList.toggle('hidden', !state.search || list.some(c => c.query === state.search));
}
function applyQuery(q) {
  state.view = 'all'; state.group = null; state.folder = null; state.tags.clear();
  state.search = q; $('#search').value = q; closeSidebar(); render();
}
$('#saveSearchBtn').onclick = async () => {
  const name = prompt('Name for this smart collection (it updates itself as videos change):', state.search);
  if (!name) return;
  state.collections = (await api('/api/collections', { method: 'PUT', body: { collections: [...(state.collections || []), { name, query: state.search }] } })).collections;
  renderCollections(); toast('Smart collection saved');
};
async function deleteCollection(id) {
  if (!confirm('Delete this smart collection? The videos are not affected.')) return;
  state.collections = (await api('/api/collections', { method: 'PUT', body: { collections: state.collections.filter(c => c.id !== id) } })).collections;
  renderCollections();
}

// ===================== library: cards, Next up, stats, bulk edits, organize, duplicates =====================
function decorateCard(card, th, v) {
  if (v.rating) th.append(el('span', { class: 'rating-badge', text: '★'.repeat(v.rating) }));
  if (!(prefs.hoverPreview !== false && v.playable && matchMedia('(hover: hover)').matches)) return;
  let t, pv;
  card.addEventListener('mouseenter', () => {
    if (state.selected.size) return;
    t = setTimeout(() => {
      pv = el('video', { class: 'preview', muted: true, autoplay: true, loop: true, playsinline: true, src: `/stream/${v.id}#t=${v.duration ? Math.floor(v.duration * 0.25) : 20}` });
      pv.muted = true; th.append(pv); pv.play?.().catch(() => {});
    }, 650);
  });
  card.addEventListener('mouseleave', () => {
    clearTimeout(t);
    if (pv) { pv.pause(); pv.removeAttribute('src'); pv.load(); pv.remove(); pv = null; }
  });
}
function nextUpItems() {
  const out = [];
  for (const g of state.groups.values()) {
    if (g.type !== 'show') continue;
    let last = null;
    for (const v of g.items) if (v.watchedAt && (!last || v.watchedAt > last.watchedAt)) last = v;
    if (!last) continue;
    const next = isWatchedV(last) ? g.items[g.items.indexOf(last) + 1] : last;
    if (next && !isWatchedV(next)) out.push({ v: next, g, at: last.watchedAt });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 12);
}
function renderNextUp() {
  if (!['all', 'shows', 'anime'].includes(state.view) || state.group || state.folder || state.search || state.tags.size) return;
  const items = nextUpItems().filter(({ v }) => state.view === 'anime' ? v.category === 'anime' : state.view === 'shows' ? v.category === 'none' : v.category !== 'adult');
  if (!items.length) return;
  const cards = items.map(({ v, g }) => {
    const c = videoCard(v);
    c.querySelector('h3').textContent = `${g.name} – ${epCode(v)}`;
    c.classList.add('nextup-card');
    c.addEventListener('click', e => { if (state.selected.size) return; e.stopImmediatePropagation(); state.queue = g.items.map(x => x.id); openDetails(v, true); }, { capture: true });
    return c;
  });
  $('#empty').classList.add('hidden');
  $('#grid').prepend(el('div', { class: 'nextup' },
    el('div', { class: 'section-head' }, el('h3', { text: 'Next up' }), el('span', { class: 'muted small', text: 'the next episode of the shows you’re watching' })),
    el('div', { class: 'nextup-row' }, cards)));
}
function renderSpecialView() {
  if (state.view === 'device') {
    $('#empty').classList.add('hidden'); state.list = [];
    $('#grid').className = 'stats-wrap'; $('#grid').append(deviceView());
    return true;
  }
  if (state.view !== 'stats') return false;
  $('#empty').classList.add('hidden'); state.list = [];
  const box = el('div', { class: 'stats' }, el('p', { class: 'muted', text: 'Counting…' }));
  $('#grid').className = 'stats-wrap'; $('#grid').append(box);
  api('/api/stats').then(s => box.replaceChildren(...statsView(s))).catch(e => { box.textContent = e.message; });
  return true;
}
const fmtHours = s => s >= 3600 ? `${(s / 3600).toFixed(s >= 36000 ? 0 : 1)} h` : `${Math.round(s / 60)} min`;
function statsView(s) {
  const tile = (n, label) => el('div', { class: 'tile' }, el('div', { class: 'tile-n', text: n }), el('div', { class: 'muted small', text: label }));
  const pct = n => s.count ? Math.round(n / s.count * 100) : 0;
  const secName = { none: 'Shows & movies', anime: 'Anime', adult: 'Adult' };
  return [
    el('h2', { text: 'Library stats' }),
    el('div', { class: 'tiles' },
      tile(s.count.toLocaleString(), 'videos'), tile(fmtSize(s.totalSize), 'on disk'),
      tile(fmtHours(s.totalDuration), s.unknownDuration ? `of video (+${s.unknownDuration} not measured yet)` : 'of video'),
      tile(`${pct(s.watched)}%`, `watched by you (${s.watched})`), tile(String(s.started), 'started, not finished'), tile(String(s.unwatched), 'not watched yet')),
    el('div', { class: 'stat-cols' },
      el('div', {}, el('h3', { text: 'By section' }), el('table', { class: 'stat-table' },
        el('tr', {}, el('th', { text: 'Section' }), el('th', { text: 'Videos' }), el('th', { text: 'Size' }), el('th', { text: 'Length' })),
        ...Object.entries(s.bySection).map(([k, x]) => el('tr', {}, el('td', { text: secName[k] || k }), el('td', { text: x.count }), el('td', { text: fmtSize(x.size) }), el('td', { text: x.duration ? fmtHours(x.duration) : '—' }))))),
      el('div', {}, el('h3', { text: 'By file type' }), el('table', { class: 'stat-table' },
        el('tr', {}, el('th', { text: 'Type' }), el('th', { text: 'Videos' }), el('th', { text: 'Size' })),
        ...Object.entries(s.byExt).sort((a, b) => b[1].size - a[1].size).map(([k, x]) => el('tr', {}, el('td', { text: k.toUpperCase() }), el('td', { text: x.count }), el('td', { text: fmtSize(x.size) })))))),
    el('h3', { text: 'Biggest files' }),
    el('ol', { class: 'big-list' }, s.biggest.map(b => el('li', {}, el('a', { href: '#', text: b.title, onclick: e => { e.preventDefault(); const v = state.byId.get(b.id); if (v) openDetails(v); } }), el('span', { class: 'muted small', text: ` · ${fmtSize(b.size)} · ${b.ext.toUpperCase()}` })))),
    s.convertible ? el('p', { class: 'muted', text: `Converting ${s.convertible} non-MP4 video${s.convertible > 1 ? 's' : ''} to MP4 could save about ${fmtSize(s.savings)} (rough estimate at ~5 Mbit/s).` }) : null,
    el('p', { class: 'muted small', text: `${s.users} user${s.users > 1 ? 's' : ''} · ${s.dirs} library folder${s.dirs === 1 ? '' : 's'} · thumbnails use ${fmtSize(s.thumbsSize)}` }),
  ].filter(Boolean);
}

async function bulkEdit(body, msg) {
  const ids = [...state.selected];
  try { const r = await api('/api/videos/bulk-tags', { method: 'POST', body: { ids, ...body } }); await loadVideos(); toast(msg(r.changed ?? ids.length)); }
  catch (e) { toast(e.message); }
}
$('#bulkSeries').onclick = () => {
  const s = prompt('Series / show name for the selected videos (leave empty to go back to auto-detect):', '');
  if (s !== null) bulkEdit({ series: s }, n => `Updated ${n} video(s)`);
};
$('#bulkRename').onclick = () => {
  const f = prompt('Find this text in the selected titles:'); if (!f) return;
  const r = prompt(`Replace “${f}” with:`, ''); if (r === null) return;
  bulkEdit({ titleFind: f, titleReplace: r }, n => `Checked ${n} title(s)`);
};
$('#bulkResetTitles').onclick = () => { if (confirm('Reset the selected titles to the ones detected from the file names?')) bulkEdit({ resetTitles: true }, n => `Reset ${n} title(s)`); };
$('#bulkOrganize').onclick = () => organizeEpisodes([...state.selected]);

async function organizeEpisodes(ids) {
  let moves;
  try { ({ moves } = await api('/api/organize/preview', { method: 'POST', body: { ids } })); } catch (e) { return toast(e.message); }
  if (!moves.length) return toast('Nothing to move: these are already in Show / Season folders (or aren’t episodes).');
  const go = el('button', { class: 'btn primary', text: `Move ${moves.filter(m => !m.conflict).length} file(s)`, onclick: async () => {
    go.disabled = true;
    try {
      const r = await api('/api/organize/apply', { method: 'POST', body: { ids } });
      closeModal(); toast(`Moved ${r.moved} file(s)` + (r.errors.length ? ` · ${r.errors.length} skipped` : ''));
      if (r.errors.length) alert('Some files were not moved:\n\n' + r.errors.join('\n'));
      state.selected.clear(); updateBulk(); await loadVideos();
    } catch (e) { toast(e.message); go.disabled = false; }
  } });
  modal('Organize into folders',
    el('p', { text: 'These episodes will be moved into “Show / Season N” folders inside their library folder. Subtitle files next to them move too, and tags, titles and watch progress follow them.' }),
    el('ul', { class: 'move-list' }, moves.map(m => el('li', { class: m.conflict ? 'conflict' : '' },
      el('div', { class: 'small muted', text: m.from }),
      el('div', { class: 'small', text: '→ ' + m.to + (m.conflict ? '   (a file with that name is already there: skipped)' : '') })))),
    el('div', { class: 'row-btns' }, go, el('button', { class: 'btn ghost', text: 'Cancel', onclick: closeModal })));
}

async function showDuplicates() {
  const body = el('div', {}, el('p', { class: 'muted', text: 'Looking for duplicates…' }));
  modal('Duplicates', body);
  let groups;
  try { ({ groups } = await api('/api/duplicates')); } catch (e) { return body.replaceChildren(el('p', { class: 'error', text: e.message })); }
  if (!groups.length) return body.replaceChildren(el('p', { text: 'No duplicates found.' }));
  body.replaceChildren(
    el('p', { class: 'muted small', text: '“Identical files” have exactly the same content. “Same title” are probably the same movie or episode in different files (for example an AVI and its converted MP4). Hide keeps the file on disk but out of the library; Recycle moves it to the Recycle Bin.' }),
    ...groups.map(g => el('div', { class: 'dup-group' }, el('h4', { text: `${g.reason} · ${g.videos[0].title}` }), ...g.videos.map(dupRow))));
}
function dupRow(v) {
  const row = el('div', { class: 'dup-row' + (v.hidden ? ' is-hidden' : '') },
    el('div', { class: 'dup-file' }, el('div', { text: v.name }),
      el('div', { class: 'small muted', text: [[v.root, v.folder].filter(Boolean).join('\\'), fmtSize(v.size), v.ext.toUpperCase(), v.duration ? fmtTime(v.duration) : null, v.hidden ? 'hidden' : null].filter(Boolean).join(' · ') })),
    el('button', { class: 'btn small', text: v.hidden ? 'Unhide' : 'Hide', onclick: async () => {
      await api('/api/duplicates/hide', { method: 'POST', body: { id: v.id, hidden: !v.hidden } });
      v.hidden = !v.hidden; row.replaceWith(dupRow(v)); loadVideos();
    } }),
    el('button', { class: 'btn small danger', text: 'Recycle', onclick: async () => {
      if (!confirm(`Move this file to the Recycle Bin?\n\n${v.name}\n\nYou can restore it from the Recycle Bin later.`)) return;
      try { await api('/api/duplicates/delete', { method: 'POST', body: { id: v.id } }); row.remove(); toast('Moved to the Recycle Bin'); loadVideos(); }
      catch (e) { toast(e.message); }
    } }));
  return row;
}
$('#dupBtn').onclick = () => { $('#settings').close(); showDuplicates(); };
$('#statsBtn').onclick = () => { $('#settings').close(); state.view = 'stats'; state.group = null; state.folder = null; render(); };

// ===================== details screen extras: info, ratings, notes, bookmarks, chapters, offline =====================
function renderPersonal(v) {
  $('#pRating').replaceChildren(el('span', { class: 'muted small', text: 'Your rating ' }),
    ...[1, 2, 3, 4, 5].map(n => el('button', { class: 'star' + (v.rating >= n ? ' on' : ''), type: 'button', title: `${n} star${n > 1 ? 's' : ''}`, text: v.rating >= n ? '★' : '☆',
      onclick: async () => { await patchCurrent({ rating: v.rating === n ? 0 : n }); renderPersonal(state.current); } })));
  if (document.activeElement !== $('#pNote')) $('#pNote').value = v.note || '';
}
$('#pNote').addEventListener('change', async e => { if (!state.current) return; await patchCurrent({ note: e.target.value }); toast('Note saved'); });

function renderDetailsExtras(v) {
  const box = $('#dExtra');
  box.dataset.id = v.id;
  const info = el('div', { class: 'd-info' }), marks = el('div', { class: 'd-marks' }), off = el('div', { class: 'd-offline' });
  box.replaceChildren(info, marks, off);
  renderInfo(v, info); renderMarks(v, marks); renderOffline(v, off);
}
const stillShowing = v => $('#dExtra').dataset.id === v.id;
async function renderInfo(v, box) {
  let r = infoCache.get(v.id);
  if (!r) {
    box.append(el('p', { class: 'muted small', text: 'Looking up movie & show info…' }));
    try { r = await api(`/api/info/${v.id}`); } catch (e) { r = { error: e.message }; }
    infoCache.set(v.id, r);
    if (!stillShowing(v)) return;
  }
  box.replaceChildren();
  const i = r.info;
  if (!i) {
    if (r.needsKey) {
      if (isAdminUser()) box.append(el('p', { class: 'muted small', text: r.needsKey === 'porndb'
        ? 'Tip: add a free ThePornDB API token in Settings → Movie & show info to see info for Adult videos here.'
        : 'Tip: add a free TMDB API key in Settings → Movie & show info to see posters, plots and cast here.' }));
      return;
    }
    if (r.error) box.append(el('p', { class: 'muted small', text: 'Movie info: ' + r.error }));
    if (!isRestricted()) box.append(el('button', { class: 'btn ghost small', text: `Find on ${sourceName(r.query?.source)}…`, onclick: () => fixMatch(v, r.query) }));
    return;
  }
  const site = sourceName(i.source);
  box.append(el('div', { class: 'info-card' },
    i.poster ? el('img', { class: 'info-poster' + (v.category === 'adult' ? ' adult' : ''), src: i.poster, alt: '' }) : null,
    el('div', { class: 'info-text' },
      el('h3', { text: `${i.title}${i.year ? ` (${i.year})` : ''}` }),
      i.originalTitle ? el('div', { class: 'muted small', text: i.originalTitle }) : null,
      el('div', { class: 'muted small', text: [i.studio || null, i.rating ? `★ ${i.rating}/10 on ${site}` : null, i.genres.join(', '), i.runtime ? `${i.runtime} min${i.source === 'mal' && i.type === 'tv' ? ' per episode' : ''}` : null,
        i.seasons ? `${i.seasons} season${i.seasons > 1 ? 's' : ''}` : null, i.type === 'tv' && i.episodes ? `${i.episodes} episode${i.episodes > 1 ? 's' : ''}` : null].filter(Boolean).join(' · ') }),
      el('p', { class: 'overview', text: i.overview || 'No description available.' }),
      i.cast.length ? el('p', { class: 'small cast' }, el('b', { text: 'Cast: ' }), i.cast.map(c => c.name + (c.character ? ` (${c.character})` : '')).join(', ')) : null,
      isRestricted() ? null : el('div', { class: 'row-btns' },
        el('button', { class: 'btn ghost small', text: 'Wrong match?', onclick: () => fixMatch(v, r.query) }),
        el('button', { class: 'btn ghost small', text: 'Refresh', onclick: async () => { infoCache.set(v.id, await api(`/api/info/${v.id}?refresh=1`)); renderDetailsExtras(v); } })))));
}
const sourceName = s => s === 'mal' ? 'MyAnimeList' : s === 'porndb' ? 'ThePornDB' : 'TMDB';
function fixMatch(v, q) {
  // ThePornDB (and adult MyAnimeList entries) only for videos in the Adult section; the server checks the account's age too.
  const adult = !!q?.adult && typeof ageGate !== 'undefined' && ageGate.adultOk();
  const source = el('select', { class: 'small-select', onchange: () => { showKind(); search(); } }, el('option', { value: 'tmdb', text: 'TMDB' }), el('option', { value: 'mal', text: 'MyAnimeList' }),
    adult ? el('option', { value: 'porndb', text: 'ThePornDB' }) : null);
  source.value = q?.source === 'porndb' && !adult ? 'tmdb' : q?.source || 'tmdb';
  const type = el('select', { class: 'small-select' }, el('option', { value: 'movie', text: 'Movie' }), el('option', { value: 'tv', text: 'TV show' }));
  type.value = q?.type || (isEpisode(v) ? 'tv' : 'movie');
  const kind = el('select', { class: 'small-select' }, el('option', { value: 'scene', text: 'Scene' }), el('option', { value: 'movie', text: 'Full movie' }));
  const showKind = () => { kind.classList.toggle('hidden', source.value !== 'porndb'); type.classList.toggle('hidden', source.value === 'porndb'); };
  showKind();
  const input = el('input', { value: (q?.query || v.parsed.title) + (q?.source === 'mal' && q.season > 1 ? ` Season ${q.season}` : ''), placeholder: 'Title' });
  const results = el('div', { class: 'match-results' });
  const choose = async x => {
    try {
      const r = await api(`/api/info/${v.id}/match`, { method: 'POST', body: { source: x.source, id: x.id, type: x.source === 'mal' ? x.type : type.value, kind: x.kind } });
      for (const [id, c] of infoCache) if (c.query?.key === q?.key) infoCache.delete(id); // same show/movie elsewhere
      infoCache.set(v.id, { info: r.info, query: q }); closeModal(); renderDetailsExtras(v); toast('Match saved');
    } catch (e) { toast(e.message); }
  };
  const search = async () => {
    results.replaceChildren(el('p', { class: 'muted', text: 'Searching…' }));
    try {
      const { results: rs } = await api(`/api/info/search?source=${source.value}&type=${type.value}&kind=${kind.value}${adult ? '&adult=1' : ''}&q=${encodeURIComponent(input.value)}`);
      results.replaceChildren(...(rs.length ? rs.map(x => el('button', { class: 'match', type: 'button', onclick: () => choose(x) },
        x.posterUrl ? el('img', { src: x.posterUrl, alt: '' }) : el('span', { class: 'match-ph' }),
        el('span', { class: 'match-text' }, el('b', { text: x.title + (x.year ? ` (${x.year})` : '') }), el('span', { class: 'small muted', text: (x.overview || '').slice(0, 160) })))) : [el('p', { class: 'muted', text: 'No results. Try a shorter title.' })]));
    } catch (e) { results.replaceChildren(el('p', { class: 'error', text: e.message })); }
  };
  modal('Find the right match',
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); search(); } }, source, type, kind, input, el('button', { class: 'btn primary', text: 'Search' })),
    results,
    el('button', { class: 'btn ghost small', type: 'button', text: 'This isn’t a movie or show (show no info)', onclick: async () => {
      await api(`/api/info/${v.id}/match`, { method: 'POST', body: { tmdbId: null } }); infoCache.delete(v.id); closeModal(); renderDetailsExtras(v);
    } }));
  search();
}
async function renderMarks(v, box) {
  let x = extrasCache.get(v.id);
  if (!x) {
    try { x = await api(`/api/videos/${v.id}/extras`); } catch { x = { subs: [], chapters: [] }; }
    extrasCache.set(v.id, x);
    if (!stillShowing(v)) return;
  }
  const jump = t => { state.resumeAt = t; v.position = t; openPlayer(v, true); };
  const parts = [];
  if (v.bookmarks?.length) parts.push(el('div', {}, el('h4', { text: 'Your bookmarks' }), el('div', { class: 'mark-list' },
    v.bookmarks.map((b, i) => el('span', { class: 'mark' },
      el('button', { class: 'btn small', type: 'button', text: `▶ ${fmtTime(b.t)}  ${b.label}`, onclick: () => jump(b.t) }),
      el('button', { class: 'icon-btn tiny', type: 'button', text: '✕', title: 'Delete bookmark', onclick: async () => { await patchCurrent({ bookmarks: v.bookmarks.filter((_, j) => j !== i) }); renderPlayerInfo(); } }))))));
  if (x.chapters?.length) parts.push(el('div', {}, el('h4', { text: 'Chapters' }), el('div', { class: 'mark-list' },
    x.chapters.map(c => el('button', { class: 'btn small ghost', type: 'button', text: `${fmtTime(c.start)}  ${c.title}`, onclick: () => jump(c.start) })))));
  const tech = [x.video ? `${x.video.width}×${x.video.height} ${x.video.codec}` : null,
    x.audio?.length ? `${x.audio.length} audio track${x.audio.length > 1 ? 's' : ''}` : null,
    x.subs?.length ? `Subtitles: ${x.subs.map(s => s.label).join(', ')}` : null].filter(Boolean).join(' · ');
  if (tech) parts.push(el('p', { class: 'muted small', text: tech }));
  box.replaceChildren(...parts);
}
async function renderOffline(v, box) {
  const phone = el('div', { class: 'phone-copy small' });
  box.replaceChildren(el('div', { class: 'row-btns' },
    el('a', { class: 'btn small', href: `/download/${v.id}`, download: '', text: '⬇ Download' }),
    el('button', { class: 'btn small', type: 'button', text: '📺 Cast to TV', onclick: () => castDialog(v, v.position > 10 && !isWatchedV(v) ? v.position : 0) }),
    window.desktop?.isDesktop && !isRestricted() ? el('button', { class: 'btn small', type: 'button', text: 'Copy to folder / USB…', onclick: () => copyTo(v, 'original') }) : null), phone,
    window.desktop?.isDesktop ? null : el('div', { class: 'device-save small', 'data-id': v.id }));
  let st = null;
  if (state.tools.ffmpeg) {
    st = await api(`/api/videos/${v.id}/offline`).catch(() => null);
    if (st && stillShowing(v)) renderPhone(v, phone, st);
  }
  if (!window.desktop?.isDesktop && stillShowing(v)) renderDeviceSave(v, st?.ready);
}

// ---- save on this device (phones/tablets): kept inside the app and playable with no connection ----
const onTouchDevice = () => matchMedia('(pointer: coarse)').matches;
async function renderDeviceSave(v, phoneReady = v._phoneReady) {
  const box = document.querySelector(`.device-save[data-id="${v.id}"]`);
  if (!box) return;
  v._phoneReady = phoneReady;
  const S = window.OfflineStore;
  if (!S?.supported) {
    if (onTouchDevice()) box.replaceChildren(el('p', { class: 'muted', text: 'To save videos inside the app for watching offline, open Smile Media Streamer through its Tailscale HTTPS address (https://…ts.net). On this address you can still use ⬇ Download.' }));
    return;
  }
  if (v.category === 'adult') { box.replaceChildren(el('p', { class: 'muted', text: 'Adult videos can’t be saved on a device, because they could then be played without the PIN.' })); return; }
  if (state.account?.role === 'kid') { box.replaceChildren(); return; } // kids profiles can't save copies (screen time; refused by the server too)
  const m = await S.get(v.id);
  const btn = (text, onclick, cls = 'btn small') => el('button', { class: cls, type: 'button', text, onclick });
  const start = variant => S.save(v, variant).catch(e => toast(e.message));
  let kids;
  if (m?.done) kids = [el('span', { text: `📱 Saved on this device (${fmtSize(m.size)}${m.variant === 'phone' ? ', phone copy' : ''}) ` }),
    el('a', { class: 'btn small', href: '/offline.html', text: 'Saved videos' }),
    btn('Remove from device', async () => { await S.remove(v.id); renderDeviceSave(v); }, 'btn ghost small')];
  else if (S.isActive(v.id)) kids = [el('span', { class: 'muted', text: `Saving on this device… ${Math.round((m?.progress || 0) * 100)}% (keep this page open) ` }),
    btn('Pause', () => S.pause(v.id), 'btn ghost small')];
  else if (m) kids = [el('span', { class: 'muted', text: `Saving paused at ${Math.round(m.progress * 100)}% ` }),
    btn('Continue', () => start(m.variant)), btn('Remove', async () => { await S.remove(v.id); renderDeviceSave(v); }, 'btn ghost small')];
  else {
    const playsHere = ['mp4', 'm4v', 'webm', 'mov'].includes(v.ext);
    kids = [
      phoneReady ? btn('📱 Save phone copy on this device', () => start('phone'), 'btn primary small') : null,
      btn(phoneReady ? `Save original (${fmtSize(v.size)})` : `📱 Save on this device (${fmtSize(v.size)})`, () => start('original'), phoneReady ? 'btn ghost small' : 'btn small'),
      !playsHere && !phoneReady ? el('p', { class: 'muted', text: `Phones often can’t play .${v.ext} files. If it won’t play, make the smaller phone copy above first and save that.` }) : null];
  }
  box.replaceChildren(...kids.filter(Boolean));
}
window.OfflineStore?.onChange((id, info) => {
  if (state.current?.id === id && isDetails()) renderDeviceSave(state.current);
  if (info.done) toast('Saved on this device for offline viewing');
  else if (info.error && !info.paused) toast('Saving stopped: ' + info.error);
  if (state.view === 'device') render();
});
// Offline watch positions go back to the server once the app is online again.
async function syncOfflinePositions() {
  const S = window.OfflineStore; if (!S?.supported) return;
  const p = S.takePositions();
  for (const [id, x] of Object.entries(p)) {
    try { await api(`/api/videos/${id}`, { method: 'PATCH', body: { position: x.t } }); const v = state.videos?.find?.(y => y.id === id); if (v) v.position = x.t; }
    catch { S.setPosition(id, x.t); }
  }
}
function deviceView() {
  const S = window.OfflineStore;
  const box = el('div', { class: 'device-view' }, el('p', { class: 'muted', text: 'Loading…' }));
  S.list().then(async items => {
    const u = await S.usage();
    box.replaceChildren(
      el('div', { class: 'section-head' }, el('h3', { text: 'Saved on this device' }),
        el('a', { class: 'btn small', href: '/offline.html', text: 'Open offline player' })),
      el('p', { class: 'muted small', text: 'These play with no connection: open the offline player, or just open this app’s address when you’re offline. ' + (u ? `Using ${S.fmt(u.used)} of ${S.fmt(u.quota)} available.` : '') }),
      ...(items.length ? items.map(m => el('div', { class: 'off-card' },
        el('div', { class: 'off-thumb' }, m.thumb ? el('img', { src: `/offline-media/${m.id}/thumb`, alt: '' }) : el('span', { text: '🎬' })),
        el('div', { class: 'off-info' }, el('b', { text: m.title }),
          el('div', { class: 'muted small', text: [m.sub, fmtSize(m.size), m.done ? 'saved' : m.downloading ? `saving ${Math.round(m.progress * 100)}%` : `paused at ${Math.round(m.progress * 100)}%`].filter(Boolean).join(' · ') })),
        el('div', { class: 'off-actions' },
          !m.done && !m.downloading ? el('button', { class: 'btn small', type: 'button', text: 'Continue', onclick: () => { const v = state.videos?.find?.(y => y.id === m.id); if (v) S.save(v, m.variant).catch(e => toast(e.message)); else toast('That video is no longer in the library.'); } }) : null,
          m.downloading ? el('button', { class: 'btn ghost small', type: 'button', text: 'Pause', onclick: () => S.pause(m.id) }) : null,
          el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => { if (confirm(`Remove “${m.title}” from this device?`)) { await S.remove(m.id); render(); } } }))))
        : [el('p', { class: 'muted', text: 'Nothing saved yet. Open a video and tap “Save on this device”.' })]));
  });
  return box;
}
function renderPhone(v, box, st) {
  let kids;
  if (st.progress != null) kids = [el('span', { class: 'muted', text: `Making a phone-sized copy… ${Math.round(st.progress * 100)}% ` }),
    el('button', { class: 'btn ghost small', type: 'button', text: 'Cancel', onclick: () => api(`/api/videos/${v.id}/offline`, { method: 'DELETE' }) })];
  else if (st.ready) kids = [el('span', { class: 'muted', text: `Phone-sized copy ready (${fmtSize(st.size)}) ` }),
    el('a', { class: 'btn small', href: `/download/${v.id}?variant=phone`, download: '', text: '⬇ Download phone copy' }),
    window.desktop?.isDesktop && !isRestricted() ? el('button', { class: 'btn small', type: 'button', text: 'Copy to folder / USB…', onclick: () => copyTo(v, 'phone') }) : null,
    el('button', { class: 'btn ghost small', type: 'button', text: 'Delete copy', onclick: async () => { await api(`/api/videos/${v.id}/offline`, { method: 'DELETE' }); renderPhone(v, box, { ready: false }); } })];
  else kids = [el('button', { class: 'btn ghost small', type: 'button', text: 'Make a smaller copy for phones (720p)', onclick: async () => {
    try { await api(`/api/videos/${v.id}/offline`, { method: 'POST', body: {} }); renderPhone(v, box, { progress: 0 }); } catch (e) { toast(e.message); }
  } })];
  box.replaceChildren(...kids.filter(Boolean)); // the desktop-only button is null outside the app
}
async function copyTo(v, variant) {
  const dest = (await window.desktop.pickFolders())?.[0];
  if (!dest) return;
  try { const r = await api(`/api/videos/${v.id}/copy`, { method: 'POST', body: { dest, variant } }); toast('Copying to ' + r.target); } catch (e) { toast(e.message); }
}
function attachFeatureEvents(es) {
  es.addEventListener('tailscale', e => {
    const d = JSON.parse(e.data);
    tsLogin = null;
    if (d.ok) toast('Tailscale connected'); else if (d.error) toast('Tailscale: ' + d.error);
    if ($('#settings').open && isAdminUser()) renderNetwork();
  });
  es.addEventListener('offline', e => {
    const d = JSON.parse(e.data);
    if (state.current?.id === d.id && isDetails()) {
      const box = document.querySelector('.phone-copy');
      if (box) renderPhone(state.current, box, d.done ? { ready: true, size: d.size } : d.error ? { ready: false } : { progress: d.progress });
    }
    if (d.done) toast('Phone-sized copy is ready');
    if (d.error && d.error !== 'Cancelled') toast('Could not make the copy: ' + d.error);
  });
  es.addEventListener('copy', e => {
    const d = JSON.parse(e.data);
    toast(d.done ? `Copied to ${d.target}` : d.error ? `Copy failed: ${d.error}` : `Copying… ${Math.round(d.progress * 100)}%`);
  });
}

// ===================== playback extras: subtitles, speed, A–B loop, bookmarks, skip intro/credits =====================
let pb = { loopA: null, loopB: null, showKey: null };
async function onPlaybackStart(v) {
  pb = { loopA: null, loopB: null, showKey: null };
  $('#pLoop').textContent = 'A–B'; $('#pLoop').classList.remove('on');
  const native = P.mode === 'native';
  $('#pSpeed').disabled = $('#pLoop').disabled = !native;
  video.defaultPlaybackRate = video.playbackRate = native ? +$('#pSpeed').value : 1;
  const g = v.groupKey && state.groups.get(v.groupKey);
  pb.showKey = g && g.type === 'show' ? g.key : null;
  $('#pMarkers').classList.toggle('hidden', !pb.showKey || isRestricted() || !native);
  $('#pMarkersMenu').classList.add('hidden');
  for (const t of [...video.querySelectorAll('track')]) t.remove();
  const sel = $('#pSubs'); sel.classList.add('hidden'); sel.replaceChildren();
  if (!native) return;
  let x = extrasCache.get(v.id);
  if (!x) { try { x = await api(`/api/videos/${v.id}/extras`); extrasCache.set(v.id, x); } catch { return; } }
  if (state.current !== v || !x.subs?.length) return;
  for (const s of x.subs) video.append(el('track', { kind: 'subtitles', src: `/subs/${v.id}/${s.id}`, srclang: s.lang || 'und', label: s.label }));
  sel.append(el('option', { value: '', text: 'Subtitles off' }), ...x.subs.map((s, i) => el('option', { value: String(i), text: s.label })));
  sel.classList.remove('hidden');
  const want = (prefs.subLang || '').toLowerCase().slice(0, 2);
  setSubtitle(want ? x.subs.findIndex(s => (s.lang || '').toLowerCase().startsWith(want)) : -1);
}
function onPlaybackStop() {
  pb.loopA = pb.loopB = null;
  $('#skipBtn').classList.add('hidden'); $('#skipBtn').dataset.mode = '';
  $('#pMarkersMenu').classList.add('hidden');
}
function setSubtitle(idx) {
  const tracks = video.textTracks;
  for (let i = 0; i < tracks.length; i++) tracks[i].mode = i === idx ? 'showing' : 'disabled';
  $('#pSubs').value = idx >= 0 ? String(idx) : '';
}
$('#pSubs').addEventListener('change', e => setSubtitle(e.target.value === '' ? -1 : +e.target.value));
$('#pSpeed').addEventListener('change', e => { video.defaultPlaybackRate = video.playbackRate = +e.target.value; toast(`Speed ${e.target.value}×`); });
$('#pLoop').onclick = () => {
  const t = video.currentTime, b = $('#pLoop');
  if (pb.loopA == null) { pb.loopA = t; b.textContent = `A ${fmtTime(t)} → B?`; toast('Loop start set — click again at the end point'); }
  else if (pb.loopB == null && t > pb.loopA + 0.5) { pb.loopB = t; b.textContent = `⟲ ${fmtTime(pb.loopA)}–${fmtTime(t)}`; b.classList.add('on'); video.currentTime = pb.loopA; }
  else { pb.loopA = pb.loopB = null; b.textContent = 'A–B'; b.classList.remove('on'); toast('Loop off'); }
};
// markers detected for this episode (watching.js) come first, then the ones set by hand for the whole show
const showMarkers = () => window.episodeMarks?.() || (pb.showKey && state.shows?.[pb.showKey]) || null;
const hasNextInQueue = () => { const i = state.queue.indexOf(state.current?.id); return i >= 0 && i < state.queue.length - 1; };
video.addEventListener('timeupdate', () => {
  if (pb.loopB != null && video.currentTime >= pb.loopB) video.currentTime = pb.loopA;
  if (P.mode !== 'native' || !isPlaying()) return;
  const m = showMarkers(), t = video.currentTime, d = video.duration, btn = $('#skipBtn');
  let mode = '';
  if (m?.intro && t >= m.intro.start && t < m.intro.end - 1) mode = 'intro';
  else if (m?.credits && d && t >= d - m.credits && t < d - 1 && hasNextInQueue()) mode = 'next';
  if (btn.dataset.mode !== mode) {
    btn.dataset.mode = mode; btn.classList.toggle('hidden', !mode);
    btn.textContent = mode === 'intro' ? 'Skip intro ⏭' : 'Next episode ⏭';
  }
});
$('#skipBtn').onclick = () => {
  const m = showMarkers(), mode = $('#skipBtn').dataset.mode;
  if (mode === 'intro' && m?.intro) video.currentTime = m.intro.end;
  else if (mode === 'next') step(1);
};
$('#pMarkersBtn').onclick = () => $('#pMarkersMenu').classList.toggle('hidden');
$('#pMarkersMenu').addEventListener('click', async e => {
  const k = e.target.dataset.mark; if (!k || !pb.showKey) return;
  $('#pMarkersMenu').classList.add('hidden');
  const cur = state.shows[pb.showKey] || {}, t = Math.round(video.currentTime * 10) / 10, d = video.duration;
  let body;
  if (k === 'introStart') body = { intro: { start: t, end: cur.intro && cur.intro.end > t ? cur.intro.end : t + 60 } };
  else if (k === 'introEnd') body = { intro: { start: cur.intro && cur.intro.start < t ? cur.intro.start : 0, end: t } };
  else if (k === 'credits') body = { credits: d ? Math.round(d - t) : null };
  else body = { intro: null, credits: null };
  try {
    state.shows[pb.showKey] = await api(`/api/shows/${encodeURIComponent(pb.showKey)}`, { method: 'PUT', body });
    toast(k === 'clear' ? 'Markers cleared for this show' : 'Saved for every episode of this show');
  } catch (er) { toast(er.message); }
});
async function addBookmark() {
  const v = state.current; if (!v || !isPlaying()) return;
  const t = pTime();
  const label = prompt(`Bookmark at ${fmtTime(t)} — give it a name (optional):`, '');
  if (label === null) return;
  await patchCurrent({ bookmarks: [...(v.bookmarks || []), { t, label: label.trim() || `Bookmark ${fmtTime(t)}` }] });
  toast('Bookmark saved');
}
$('#pMark').onclick = addBookmark;

// ===================== casting =====================
// The PC casts (so this works the same from the desktop app, a browser or the Android app). What's casting is kept
// on the PC, so the cast bar shows on all of the user's devices: start on the phone, pause from the desktop.
let castSessions = [], castPollT = null, castSeeking = false;
async function castDialog(v, start) {
  const list = el('div', { class: 'device-list' }, el('p', { class: 'muted', text: 'Looking for TVs on your network… (takes a few seconds)' }));
  const subSel = el('select', { class: 'series-input', 'aria-label': 'Subtitles' }, el('option', { value: '', text: 'Off' }));
  const modeSel = el('select', { class: 'series-input', 'aria-label': 'How to send it' },
    el('option', { value: 'auto', text: 'Automatic: convert only if the TV can’t play the file' }),
    el('option', { value: 'direct', text: 'Send the original file' }),
    el('option', { value: 'convert', text: 'Always convert for the TV (works everywhere, uses the PC)' }));
  const resume = start > 10 ? el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: true }), ` Resume from ${fmtTime(start)}`) : null;
  modal('Cast to a TV', list,
    el('div', { class: 'cast-options' }, el('label', { class: 'field' }, 'Subtitles', subSel), el('label', { class: 'field' }, 'Format', modeSel), resume),
    el('p', { class: 'muted small', text: 'Works with Chromecast / Google TV and most smart TVs (DLNA). The TV must be on the same network as this PC: the PC sends the video, even when you cast from your phone. Files the TV can’t play are converted on the fly (needs ffmpeg).' }));
  api(`/api/videos/${v.id}/extras`).then(x => {
    for (const s of x.subs || []) subSel.append(el('option', { value: s.id, text: s.label }));
    const cur = $('#pSubs'); if (state.current?.id === v.id && cur?.value) subSel.value = cur.value; // keep the subtitles on screen
  }).catch(() => {});
  try {
    const { devices, ffmpeg } = await api('/api/cast/devices');
    if (!ffmpeg) modeSel.querySelector('[value=convert]').disabled = true;
    list.replaceChildren(...(devices.length ? devices.map(d => el('button', { class: 'device', type: 'button', onclick: async () => {
      list.replaceChildren(el('p', { class: 'muted', text: `Starting on ${d.name}…` }));
      try {
        const r = await api('/api/cast/play', { method: 'POST', body: { device: d.id, id: v.id, start: resume && !resume.querySelector('input').checked ? 0 : start, mode: modeSel.value, sub: subSel.value, queue: castQueue(v) } });
        if (state.current?.id === v.id && isPlaying()) pPause();
        closeModal(); toast(`Playing on ${d.name}${r.how === 'full' ? ' (converted for the TV)' : r.how === 'audio' ? ' (sound converted for the TV)' : ''}`);
        pollCast(true);
      } catch (e) { list.replaceChildren(el('p', { class: 'error', text: e.message }), el('button', { class: 'btn', text: 'Try again', onclick: () => castDialog(v, start) })); }
    } }, el('b', { text: (d.type === 'chromecast' ? '📺 ' : '🖵 ') + d.name + (d.busy ? ' (casting now)' : '') }),
      el('span', { class: 'small muted', text: `${d.type === 'chromecast' ? 'Chromecast / Google TV' : 'Smart TV (DLNA)'}${d.maker || d.model ? ' · ' + [d.maker, d.model].filter(Boolean).join(' ') : ''} · ${d.address}` })))
      : [el('p', { text: 'No TVs found. Check that the TV is on and connected to the same network as this PC, then search again.' }), el('button', { class: 'btn', text: 'Search again', onclick: () => castDialog(v, start) })]));
  } catch (e) { list.replaceChildren(el('p', { class: 'error', text: e.message })); }
}
// what plays on the TV after this one: the rest of the current queue (the season, or the list it was started from),
// else the following episodes of the same show
function castQueue(v) {
  const i = state.queue.indexOf(v.id);
  if (i >= 0 && i < state.queue.length - 1) return state.queue.slice(i + 1, i + 51);
  const g = v.groupKey && state.groups.get(v.groupKey);
  if (!g || g.type !== 'show') return [];
  const eps = g.items.slice().sort((a, b) => (a.parsed.season || 0) - (b.parsed.season || 0) || (a.parsed.episode || 0) - (b.parsed.episode || 0));
  const k = eps.findIndex(x => x.id === v.id);
  return k >= 0 ? eps.slice(k + 1, k + 51).map(x => x.id) : [];
}
// what's casting: poll every 2 s while something is, every 15 s otherwise
async function pollCast(soon) {
  clearTimeout(castPollT);
  if (!state.user) return;
  try { castSessions = (await api('/api/cast/status')).sessions || []; } catch { castSessions = []; }
  renderCastBar();
  castPollT = setTimeout(pollCast, soon || castSessions.length ? 2000 : 15000);
}
function renderCastBar() {
  const bar = $('#castBar');
  bar.classList.toggle('hidden', !castSessions.length);
  if (!castSessions.length || castSeeking) return;
  bar.replaceChildren(...castSessions.map(s => {
    const ctl = (action, value) => api('/api/cast/control', { method: 'POST', body: { device: s.device, action, value } }).then(() => pollCast(true)).catch(e => toast(e.message));
    const b = (text, title, fn, cls = '') => el('button', { class: 'btn small cast-btn ' + cls, type: 'button', text, title, 'aria-label': title, onclick: fn });
    const seek = el('input', { type: 'range', class: 'cast-seek', min: 0, max: Math.max(1, Math.round(s.duration || 0)), value: Math.round(s.time || 0), 'aria-label': 'Position', disabled: !s.duration });
    const cur = el('span', { class: 'small muted cast-time', text: `${fmtTime(s.time || 0)}${s.duration ? ' / ' + fmtTime(s.duration) : ''}` });
    seek.addEventListener('input', () => { castSeeking = true; cur.textContent = `${fmtTime(+seek.value)} / ${fmtTime(s.duration)}`; });
    seek.addEventListener('change', () => { castSeeking = false; ctl('seek', +seek.value); });
    const vol = el('input', { type: 'range', class: 'cast-vol', min: 0, max: 100, value: Math.round((s.volume ?? 0.5) * 100), 'aria-label': 'TV volume', title: 'TV volume', disabled: s.volume == null });
    vol.addEventListener('change', () => ctl('volume', +vol.value / 100));
    const playing = s.state === 'playing' || s.state === 'buffering';
    return el('div', { class: 'cast-session' },
      el('div', { class: 'cast-head' }, el('span', { class: 'cast-title', text: `📺 ${s.title} → ${s.name}` }),
        el('span', { class: 'small muted', text: s.error ? 'TV not answering' : s.state === 'buffering' ? 'Loading…' : s.how === 'full' ? 'converted' : s.how === 'audio' ? 'sound converted' : '' })),
      s.next ? el('div', { class: 'small muted cast-next', text: `Next: ${s.next.title}${s.queued > 1 ? ` (+${s.queued - 1} more)` : ''}` }) : null,
      el('div', { class: 'cast-row' }, cur, seek),
      el('div', { class: 'cast-row' },
        b('⏪', 'Back 10 seconds', () => ctl('seek', Math.max(0, (s.time || 0) - 10))),
        b(playing ? '⏸' : '▶', playing ? 'Pause' : 'Play', () => ctl(playing ? 'pause' : 'resume'), 'primary'),
        b('⏩', 'Forward 10 seconds', () => ctl('seek', (s.time || 0) + 10)),
        s.next ? b('⏭', `Next on the TV: ${s.next.title}`, () => ctl('next')) : null,
        el('span', { class: 'cast-volicon', text: '🔊' }), vol,
        s.hasSub && s.type === 'chromecast' ? b('CC', 'Subtitles on/off', () => { s.subOff = !s.subOff; ctl('subtitles', !s.subOff); }) : null,
        b('⏹', 'Stop casting', () => ctl('stop'))));
  }));
}
$('#pCast').onclick = () => state.current && castDialog(state.current, pTime());
setTimeout(() => pollCast(), 3000); // something may already be casting (started from another device)

// ---- Settings → Other devices → TVs can browse the library (DLNA media server, admin) ----
const dlnaBox = el('div', { id: 'dlnaBox', class: 'dlna-box' });
$('#netUrls').after(dlnaBox);
async function renderDlna() {
  if (!isAdminUser()) return dlnaBox.replaceChildren();
  let d; try { d = await api('/api/dlna'); } catch (e) { return dlnaBox.replaceChildren(el('p', { class: 'error', text: e.message })); }
  const s = d.settings, msg = el('div', { class: 'error' });
  const save = async body => { msg.textContent = ''; try { await api('/api/dlna', { method: 'POST', body }); renderDlna(); } catch (e) { msg.textContent = e.message; renderDlna(); } };
  const name = el('input', { value: s.name, placeholder: s.defaultName, maxlength: 60, 'aria-label': 'Name on the TV' });
  const section = (value, label) => el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.sections.includes(value),
    onchange: () => save({ sections: [...dlnaBox.querySelectorAll('[data-sec]:checked')].map(x => x.dataset.sec) }), 'data-sec': value }), ' ' + label);
  dlnaBox.replaceChildren(
    el('h4', { text: 'TVs can browse the library (DLNA)' }),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.on, onchange: e => save({ on: e.target.checked }) }),
      ' Show this library on smart TVs, game consoles and other DLNA players on the home network'),
    el('p', { class: 'muted small', text: d.on
      ? `On: look for “${d.name}” in the TV’s sources or media player (${d.videos} videos; port ${d.port}). Files the TV can’t play are also offered converted.`
      : 'TVs have no accounts, so anyone on the home network can then watch the sections ticked below. Adult and hidden videos are never shown.' }),
    el('div', { class: 'row' }, name, el('button', { class: 'btn', type: 'button', text: 'Rename', onclick: () => save({ name: name.value }) })),
    el('div', { class: 'row-btns' }, section('none', 'Shows & movies'), section('anime', 'Anime')),
    msg);
}
$('#settingsBtn').addEventListener('click', () => setTimeout(renderDlna, 50));

// ===================== settings: account, playback prefs, users, info, devices, backup, updates =====================
function applyPrefs() { document.documentElement.style.setProperty('--cue-size', String(prefs.subSize || 1)); }
async function savePrefs() { applyPrefs(); try { await api('/api/prefs', { method: 'PUT', body: prefs }); } catch {} }
$('#subSize').addEventListener('change', e => { prefs.subSize = +e.target.value; savePrefs(); });
$('#subLang').addEventListener('change', e => { prefs.subLang = e.target.value.trim().toLowerCase(); savePrefs(); });
$('#hoverPreview').addEventListener('change', e => { prefs.hoverPreview = e.target.checked; savePrefs(); render(); });
$('#wizardBtn').addEventListener('click', () => { $('#settings').close(); wizard.open(); });
$('#themePick').addEventListener('change', e => { prefs.theme = e.target.value; window.theme?.set(prefs.theme); savePrefs(); });

function renderSettingsExtras() {
  applyRole();
  if (typeof accounts !== 'undefined') accounts.renderSettings(); // picture, quick-switch PIN, two-step, sign-ins
  const a = state.account || {};
  $('#acctIdle').value = String(a.idleMinutes || 0);
  if (!$('#acctIdle').value) $('#acctIdle').value = '0';
  $('#acctSysLock').checked = a.lockOnSystemLock !== false;
  $('#acctAdultLock').checked = a.adultLock !== false;
  $('#acctHideAdult').checked = !!a.hideAdult;
  $('#acctPin').value = ''; $('#acctPw').value = ''; $('#acctMsg').textContent = '';
  $('#acctPin').placeholder = a.hasPin ? 'A PIN is set — type a new one to change it' : 'No PIN — your password is used';
  pinRemoveBtn.classList.toggle('hidden', !a.hasPin);
  $('#subSize').value = String(prefs.subSize || 1);
  $('#subLang').value = prefs.subLang || '';
  $('#hoverPreview').checked = prefs.hoverPreview !== false;
  const themeRadio = $(`#themePick input[value="${window.theme?.mode || 'night'}"]`); if (themeRadio) themeRadio.checked = true;
  $('#versionLine').replaceChildren(`Smile Media Streamer ${state.version || ''} · signed in as ${state.user} (${a.role || 'standard'}) · `,
    el('a', { href: BUG_REPORT_URL, target: '_blank', rel: 'noopener noreferrer', text: 'Report a bug' })); // opens in the system browser (desktop: electron/main.js setWindowOpenHandler)
  if (isAdminUser()) { loadTmdbStatus(); renderNetwork(); renderUpdate(); }
}
const pinRemoveBtn = el('button', { class: 'btn ghost small hidden', type: 'button', text: 'Remove PIN', onclick: async () => {
  try { await api('/api/account', { method: 'POST', body: { pin: '', currentPassword: $('#acctPw').value } }); await refreshAccount(); renderSettingsExtras(); toast('PIN removed — your password is used instead'); }
  catch (e) { $('#acctMsg').textContent = e.message; }
} });
$('#acctPin').closest('label').after(pinRemoveBtn);
$('#acctForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#acctMsg').textContent = '';
  const a = state.account;
  const body = { idleMinutes: +$('#acctIdle').value, lockOnSystemLock: $('#acctSysLock').checked, hideAdult: $('#acctHideAdult').checked, currentPassword: $('#acctPw').value };
  if ($('#acctAdultLock').checked !== (a.adultLock !== false)) body.adultLock = $('#acctAdultLock').checked;
  if ($('#acctPin').value) body.pin = $('#acctPin').value;
  try {
    await api('/api/account', { method: 'POST', body });
    await refreshAccount(); startIdleWatch(); await loadVideos(); renderSettingsExtras();
    toast('Account settings saved');
  } catch (err) { $('#acctMsg').textContent = err.message; }
});

// ---- users: roles and what restricted users may see ----
function allowEditor(allow = {}) {
  const secs = [['none', 'Shows & movies'], ['anime', 'Anime'], ['adult', 'Adult']];
  return el('div', { class: 'allow-editor' },
    el('div', { class: 'small muted', text: 'Sections they can see (none ticked = all sections):' }),
    el('div', { class: 'row' }, ...secs.map(([k, l]) => el('label', { class: 'check' }, el('input', { type: 'checkbox', 'data-sec': k, checked: (allow.sections || []).includes(k) }), ' ' + l))),
    el('label', { class: 'field' }, 'Only videos with one of these tags (comma-separated, optional)', el('input', { 'data-tags': '1', value: (allow.tags || []).join(', ') })));
}
function readAllow(box) {
  if (!box || box.classList.contains('hidden') || !box.querySelector('[data-sec]')) return undefined;
  return { sections: [...box.querySelectorAll('[data-sec]')].filter(c => c.checked).map(c => c.dataset.sec),
    tags: (box.querySelector('[data-tags]')?.value || '').split(',').map(s => s.trim()).filter(Boolean) };
}
$('#newUserRole').addEventListener('change', e => {
  const box = $('#newUserAllow'), r = e.target.value === 'restricted';
  box.classList.toggle('hidden', !r);
  if (r) box.replaceChildren(allowEditor({ sections: ['none'] }));
});
function userRoleControls(u) {
  const sel = el('select', { class: 'small-select', title: 'Role', onchange: async e => {
    try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { role: e.target.value } }); } catch (x) { toast(x.message); }
    renderUsers();
  } }, ...['admin', 'standard', 'restricted', 'kid'].map(r => el('option', { value: r, text: r[0].toUpperCase() + r.slice(1) })));
  sel.value = u.role;
  const parts = [accounts.avatarEl(u.name, u.avatar, 24), sel];
  if (u.role === 'kid') parts.push(...accounts.kidControls(u));
  parts.push(accounts.twoStepReset(u));
  if (u.role === 'restricted') {
    const summary = [u.allow?.sections?.length ? u.allow.sections.join(', ') : 'all sections', u.allow?.tags?.length ? 'tags: ' + u.allow.tags.join(', ') : null].filter(Boolean).join(' · ');
    parts.push(el('button', { class: 'btn ghost small', type: 'button', text: 'Can see…', title: summary, onclick: () => editAllow(u) }));
  }
  if (u.name !== state.user && !(state.cloud?.on && (u.cloud || u.invite || u.role === 'kid'))) parts.push(el('button', { class: 'btn ghost small', type: 'button', text: 'Reset password', onclick: async () => { // with a login server: Forgot password, on the sign-in screen
    const pw = prompt(`New password for ${u.name} (8+ characters):`); if (!pw) return;
    try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { password: pw } }); toast('Password changed — they were signed out'); } catch (x) { toast(x.message); }
  } }));
  return el('span', { class: 'role-ctl' }, ...parts);
}
function editAllow(u) {
  const wrap = el('div', {}, allowEditor(u.allow || {}));
  modal(`What ${u.name} can see`, wrap, el('div', { class: 'row-btns' }, el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
    try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { allow: readAllow(wrap) } }); closeModal(); renderUsers(); toast('Saved'); } catch (e) { toast(e.message); }
  } })));
}

// ---- movie & show info key ----
let tmdbHasKey = false, malHasKey = false;
async function loadTmdbStatus() {
  try { ({ hasKey: tmdbHasKey, hasMalKey: malHasKey } = await api('/api/tmdb')); } catch {}
  $('#tmdbKey').placeholder = tmdbHasKey ? 'Key saved — paste a new one to replace it' : 'TMDB API key or read-access token';
  $('#malKey').placeholder = malHasKey ? 'Client ID saved — paste a new one to replace it' : 'MyAnimeList Client ID (optional)';
}
$('#malForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#malMsg').textContent = '';
  const key = $('#malKey').value.trim();
  if (!key && malHasKey && !confirm('Remove the saved MyAnimeList Client ID? Anime info will then come from Jikan.')) return;
  if (!key && !malHasKey) return $('#malKey').focus();
  try {
    const r = await api('/api/mal/key', { method: 'POST', body: { key } });
    $('#malKey').value = ''; infoCache.clear(); loadTmdbStatus();
    toast(r.hasMalKey ? 'Client ID saved' : 'Client ID removed');
  } catch (x) { $('#malMsg').textContent = x.message; }
});
$('#tmdbForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#tmdbMsg').textContent = '';
  const key = $('#tmdbKey').value.trim();
  if (!key && tmdbHasKey && !confirm('Remove the saved TMDB key? Posters and plots already downloaded are kept.')) return;
  if (!key && !tmdbHasKey) return $('#tmdbKey').focus();
  try {
    const r = await api('/api/tmdb/key', { method: 'POST', body: { key } });
    $('#tmdbKey').value = ''; infoCache.clear(); loadTmdbStatus();
    toast(r.hasKey ? 'Key saved — open a video to see its info' : 'Key removed');
  } catch (x) { $('#tmdbMsg').textContent = x.message; }
});

// ---- other devices: home network, Tailscale, QR codes ----
function qrCode(text) {
  const wrap = el('div', { class: 'qr', title: 'Scan with your phone camera' });
  try { const q = qrcode(0, 'M'); q.addData(text); q.make(); wrap.innerHTML = q.createSvgTag({ cellSize: 3, margin: 2, scalable: true }); } catch {}
  return wrap;
}
async function renderNetwork(data) {
  let n = data;
  if (!n) { try { n = await api('/api/network'); } catch (e) { $('#netMsg').textContent = e.message; return; } }
  $('#netLan').checked = n.lan; $('#netTs').checked = n.tailscaleDirect && !n.lan; $('#netPort').value = n.port;
  const ts = n.tailscale || {};
  const serveToggle = el('input', { type: 'checkbox', checked: !!ts.serve?.on, onchange: async e => {
    const want = e.target.checked; e.target.disabled = true; $('#netMsg').textContent = want ? 'Turning on Tailscale HTTPS… (can take a few seconds)' : '';
    try { renderNetwork(await api('/api/network/serve', { method: 'POST', body: { on: want } })); $('#netMsg').textContent = ''; toast(want ? 'Shared over Tailscale (HTTPS)' : 'Tailscale sharing turned off'); }
    catch (x) { $('#netMsg').textContent = x.message; e.target.checked = !want; e.target.disabled = false; }
  } });
  renderTailscale(ts, serveToggle);
  $('#netUrls').replaceChildren(...(n.urls.length
    ? [el('p', { class: 'small muted', text: 'Open one of these on your phone (or scan the code with its camera) and sign in:' }),
      ...n.urls.map(u => el('div', { class: 'net-url' }, qrCode(u.url), el('div', {},
        el('div', { class: 'small muted', text: u.label }), el('a', { href: u.url, target: '_blank', rel: 'noopener', text: u.url }),
        el('div', {}, el('button', { class: 'btn ghost small', type: 'button', text: 'Copy', onclick: () => navigator.clipboard?.writeText(u.url).then(() => toast('Copied')) })))))]
    : [el('p', { class: 'muted small', text: 'Turn on one of the options above to get an address (and QR code) for your phone.' })]));
}
// ---- Tailscale manager: connect, sign in, unattended mode, devices — no need for the Tailscale tray app ----
let tsLogin = null, tsPoll = null; // sign-in address while waiting for it, and the timer that watches for it to finish
async function tsAction(action, body = {}, busyText) {
  $('#tsMsg') && ($('#tsMsg').textContent = busyText || 'Working…');
  try {
    const r = await api(`/api/tailscale/${action}`, { method: 'POST', body });
    if (r.authUrl) { tsLogin = r.authUrl; watchTsLogin(); }
    await renderNetwork();
    return r;
  } catch (e) { await renderNetwork(); $('#tsMsg') && ($('#tsMsg').textContent = e.message); return null; }
}
function watchTsLogin() {
  clearInterval(tsPoll);
  const until = Date.now() + 10 * 60e3;
  tsPoll = setInterval(async () => {
    if (Date.now() > until || !$('#settings').open) { clearInterval(tsPoll); return; }
    const ts = await api('/api/tailscale').catch(() => null);
    if (ts?.running) { clearInterval(tsPoll); tsLogin = null; toast('Tailscale connected'); renderNetwork(); }
  }, 3000);
}
function renderTailscale(ts, serveToggle) {
  const btn = (text, onclick, cls = 'btn small') => el('button', { class: cls, type: 'button', text, onclick });
  const msg = el('p', { id: 'tsMsg', class: 'error small' });
  const parts = [];
  const win = ts.platform === 'win32' || ts.service != null;
  if (!ts.installed) {
    parts.push(el('p', { class: 'muted small', text: 'Tailscale lets your phone reach this PC from anywhere, privately, without opening ports on your router. It needs to be installed on this PC once (and the Tailscale app on your phone).' }),
      el('div', { class: 'row-btns' },
        win ? btn('Install Tailscale', () => tsAction('install', {}, 'Installing Tailscale… Windows will ask for permission. This can take a minute.'), 'btn primary small') : null,
        el('a', { class: 'btn ghost small', href: 'https://tailscale.com/download', target: '_blank', rel: 'noopener', text: 'Download page' })));
  } else if (ts.service === 'stopped' || ts.service === 'missing') {
    parts.push(el('p', { class: 'muted small', text: 'The Tailscale background service on this PC is stopped.' }),
      btn('Start the Tailscale service', () => tsAction('service', {}, 'Starting… Windows will ask for permission.'), 'btn primary small'));
  } else if (ts.running) {
    const name = el('input', { value: ts.dnsName?.split('.')[0] || ts.hostName || '', class: 'small-input', maxlength: 63, title: 'This PC’s name on your tailnet' });
    parts.push(el('p', { class: 'small' }, el('span', { class: 'ts-dot on' }), ` Connected as `, el('b', { text: ts.dnsName || ts.ip }), ` (${ts.ip})${ts.tailnet ? ` on ${ts.tailnet}` : ''}.`),
      el('div', { class: 'row-btns' },
        btn('Disconnect', () => tsAction('disconnect', {}, 'Disconnecting…'), 'btn ghost small'),
        btn('Sign out of Tailscale…', () => { if (confirm('Sign this PC out of Tailscale? Your phone won’t reach it until you sign in again.')) tsAction('logout', {}, 'Signing out…'); }, 'btn ghost small')),
      el('form', { class: 'row', onsubmit: e => { e.preventDefault(); tsAction('hostname', { name: name.value }, 'Renaming…'); } },
        el('span', { class: 'small muted', text: 'Device name' }), name, el('button', { class: 'btn small', text: 'Rename' })),
      el('label', { class: 'check' }, serveToggle, ' Share over Tailscale with HTTPS (', el('code', { text: 'tailscale serve' }), '). Recommended for phones: it’s the address that lets them save videos for offline viewing. Works on its own, even with the options above off. Needs HTTPS certificates turned on for your tailnet in the Tailscale admin console.'));
    if (ts.peers?.length) parts.push(el('details', { class: 'ts-peers' }, el('summary', { class: 'small', text: `Devices on your tailnet (${ts.peers.filter(p => p.online).length} online of ${ts.peers.length})` }),
      el('ul', {}, ts.peers.map(p => el('li', { class: 'small' }, el('span', { class: 'ts-dot' + (p.online ? ' on' : '') }), ` ${p.name} `, el('span', { class: 'muted', text: [p.os, p.ip, !p.online && p.lastSeen ? `last seen ${new Date(p.lastSeen).toLocaleDateString()}` : null].filter(Boolean).join(' · ') }))))));
  } else if (ts.needsLogin || tsLogin || ts.authUrl) {
    const url = tsLogin || ts.authUrl;
    const key = el('input', { type: 'password', class: 'small-input', placeholder: 'tskey-auth-…', autocomplete: 'off' });
    parts.push(el('p', { class: 'small' }, el('span', { class: 'ts-dot' }), ' This PC isn’t signed in to Tailscale.'));
    if (url) parts.push(el('div', { class: 'net-url' }, qrCode(url), el('div', {},
      el('div', { class: 'small', text: 'Open this sign-in page (or scan it with your phone) and approve this PC. This screen updates by itself when you’re done.' }),
      el('a', { href: url, target: '_blank', rel: 'noopener', text: url }),
      el('div', { class: 'row-btns' }, btn('Cancel', () => { tsLogin = null; clearInterval(tsPoll); tsAction('cancel'); }, 'btn ghost small')))));
    else parts.push(btn('Sign in to Tailscale', async () => {
      const r = await tsAction('connect', {}, 'Getting a sign-in page…');
      if (r?.authUrl) window.open(r.authUrl, '_blank', 'noopener');
    }, 'btn primary small'));
    parts.push(el('details', {}, el('summary', { class: 'small muted', text: 'Use an auth key instead' }),
      el('form', { class: 'row', onsubmit: e => { e.preventDefault(); if (key.value.trim()) tsAction('connect', { authKey: key.value.trim() }, 'Connecting with the key…'); key.value = ''; } },
        key, el('button', { class: 'btn small', text: 'Connect' })),
      el('p', { class: 'muted small', text: 'Make one in the Tailscale admin console under Settings → Keys. It’s used once and not stored by this app.' })));
  } else {
    parts.push(el('p', { class: 'small' }, el('span', { class: 'ts-dot' }), ` Not connected. ${ts.state === 'NoState' || ts.state === 'Starting' ? 'The Tailscale service is waiting to be told to connect.' : ts.health || ''}`),
      btn('Connect', () => tsAction('connect', {}, 'Connecting…'), 'btn primary small'));
  }
  if (ts.installed && ts.service !== 'stopped' && ts.service !== 'missing') {
    const opts = [el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!ts.autoConnect, onchange: e => tsAction('autoconnect', { on: e.target.checked }, 'Saving…') }),
      ' Connect Tailscale automatically when Smile Media Streamer starts')];
    if (win && ts.unattended != null) opts.push(el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!ts.unattended, onchange: e => tsAction('unattended', { on: e.target.checked }, 'Saving…') }),
      ' Stay connected without the Tailscale tray app, even when no one is signed in to Windows (unattended mode)'));
    if (win && ts.trayAutostart != null) opts.push(el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!ts.trayAutostart, onchange: e => tsAction('tray', { autostart: e.target.checked }, 'Saving… Windows may ask for permission.') }),
      ' Start the Tailscale tray icon when Windows starts'));
    if (ts.tray) opts.push(el('div', { class: 'row-btns' }, el('span', { class: 'small muted', text: 'The Tailscale tray app is open. It isn’t needed while this app manages Tailscale.' }),
      btn('Close it', () => tsAction('tray', { close: true }, 'Closing…'), 'btn ghost small')));
    parts.push(el('div', { class: 'ts-opts' }, opts));
  }
  if (ts.version) parts.push(el('p', { class: 'muted small', text: `Tailscale ${ts.version}` }));
  parts.push(msg);
  $('#tsBox').replaceChildren(...parts.filter(Boolean));
}
$('#netLan').addEventListener('change', e => { if (e.target.checked) $('#netTs').checked = false; });
$('#netTs').addEventListener('change', e => { if (e.target.checked) $('#netLan').checked = false; });
$('#netApply').onclick = async () => {
  $('#netMsg').textContent = '';
  try {
    renderNetwork(await api('/api/network', { method: 'POST', body: { lan: $('#netLan').checked, tailscaleDirect: $('#netTs').checked, port: +$('#netPort').value } }));
    toast($('#netLan').checked || $('#netTs').checked ? 'Other devices can connect now' : 'Only this PC can connect now');
  } catch (x) { $('#netMsg').textContent = x.message; if (x.data?.urls) renderNetwork(x.data); }
};

// ---- backup & restore ----
$('#restoreFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!confirm(`Restore from “${f.name}”?\n\nThis REPLACES all current users, tags, titles, watch history, collections and settings with the ones in the backup. Other signed-in devices will be signed out.`)) return;
  const msg = $('#backupMsg'); msg.textContent = 'Restoring…';
  try {
    const body = await f.text(), send = rk => fetch('/api/restore', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(rk ? { 'X-Recovery-Key': rk } : {}) }, body });
    let r = await send(), j = await r.json().catch(() => ({}));
    while (!r.ok && j.needsRecoveryKey) { // encrypted backup from another installation
      const rk = prompt(`${j.error}\n\nRecovery key of the installation that made the backup:`);
      if (!rk) { msg.textContent = 'Restore cancelled.'; return; }
      r = await send(rk.trim()); j = await r.json().catch(() => ({}));
    }
    if (!r.ok) throw new Error(j.error || r.statusText);
    msg.textContent = ''; toast('Backup restored');
    if (j.signedOut) { $('#settings').close(); return showAuth(false); }
    await refreshAccount(); await loadVideos(); openSettings();
  } catch (x) { msg.textContent = x.message; }
});

// ---- updates ----
// Where bug reports go (Settings, next to the version). If the source repository goes private, point this at the public one.
const BUG_REPORT_URL = 'https://github.com/SmileDaemon/smile-media-streamer/issues/new?template=bug_report.yml';
async function renderUpdate(info) {
  let r = info;
  if (!r) { try { r = await api('/api/update/check'); } catch (e) { r = { error: e.message }; } }
  $('#updFeed').value = r.feed || '';
  const from = r.source === 'github' ? ' Updates come from the Smile Media Streamer releases on GitHub; to use your own source instead, enter a shared folder or a web address with a latest.json file.' : '';
  $('#updStatus').textContent = !r.configured ? `You have version ${state.version}. To get updates automatically, enter where new versions are published (a shared folder or a web address with a latest.json file).`
    : r.error ? `Couldn’t check for updates: ${r.error}${from}`
    : (r.newer ? `Version ${r.latest} is available (you have ${r.current}).` : `You’re up to date (version ${r.current}).`) + from;
  showUpdateBanner(r);
}
$('#updForm').addEventListener('submit', async e => {
  e.preventDefault(); $('#updMsg').textContent = '';
  try { renderUpdate(await api('/api/update/config', { method: 'POST', body: { feed: $('#updFeed').value } })); } catch (x) { $('#updMsg').textContent = x.message; }
});
// The update check runs for everyone: admins get the banner (and can install), others a one-time note per version.
// Release notes come from outside (GitHub or the update feed), so they're only ever set as text: never as HTML.
async function checkForUpdate() {
  const shown = await showWhatsNew();
  let r; try { r = await api('/api/update/check'); } catch { return; }
  if (isAdminUser()) return showUpdateBanner(r);
  if (!r?.newer || shown) return;
  const KEY = 'sms-update-noted';
  let noted = ''; try { noted = localStorage.getItem(KEY) || ''; } catch {}
  if (noted === r.latest || !(await noDialogOpen()) || !state.user) return;
  try { localStorage.setItem(KEY, r.latest); } catch {}
  updateDialog(r, false);
}
function showUpdateBanner(r) {
  const b = $('#updateBanner');
  b.classList.toggle('hidden', !r?.newer);
  if (!r?.newer) return;
  b.textContent = `⬆ Update to ${r.latest}`; b.title = shortNotes(r.notes);
  b.onclick = () => updateDialog(r, true);
}
async function installUpdate(r) {
  if (window.desktop?.installUpdate) {
    if (!confirm(`Install Smile Media Streamer ${r.latest} now?\n\nThe app will close and the new version will be installed.`)) return;
    try { const res = await window.desktop.installUpdate({ setup: r.setup, portable: r.portable, version: r.latest }); if (res?.message) alert(res.message); }
    catch (x) { toast(x.message || String(x)); }
  } else if (/^https:/i.test(r.setup || '')) window.open(r.setup, '_blank', 'noopener');
  else toast(`The new version is at: ${r.setup || r.portable}`);
}
// The phone apps (Android, iPhone: body.android-app) and phone/tablet browsers only show where the update is: the
// installer is a Windows .exe, useless on the phone, so it's installed on the PC (routine_iOS, 2026-12-17).
const onPhone = () => document.body.classList.contains('android-app') || /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function updateDialog(r, admin) {
  const canGet = admin && (r.setup || r.portable) && (window.desktop?.installUpdate || !onPhone());
  modal(`Version ${r.latest} is available`,
    el('p', { class: 'muted small', text: `You have version ${r.current}.` + (!admin ? ' Ask whoever runs Smile Media Streamer on the PC to install it.' : canGet ? '' : ' Install it on the PC: open Smile Media Streamer there and click ⬆ Update.') }),
    r.notes ? notesView(r.notes) : null,
    el('div', { class: 'motd-actions' },
      canGet ? el('button', { class: 'btn primary', type: 'button', text: window.desktop?.installUpdate ? 'Install now' : 'Download', onclick: () => { closeModal(); installUpdate(r); } }) : null,
      notesLink(r.url),
      el('button', { class: 'btn ghost', type: 'button', text: canGet ? 'Later' : 'OK', onclick: closeModal })));
}
// "What's new": once per version on each device (this browser, the desktop window, the phone app), the first time it
// opens after the PC updated. Shown only when there are notes for the running version.
async function showWhatsNew() {
  const KEY = 'sms-whatsnew-seen';
  let w; try { w = await api('/api/whatsnew'); } catch { return false; }
  if (!w?.version || !w.notes || state.setupWizard) return false;
  let seen = ''; try { seen = localStorage.getItem(KEY) || ''; } catch {}
  if (seen === w.version) return false;
  if (!(await noDialogOpen()) || !state.user) return false; // another prompt is up for long: show it next time instead
  try { localStorage.setItem(KEY, w.version); } catch {}
  // a release text that starts with its own "What's new in X" heading would repeat the title
  const notes = w.notes.replace(/^\s*#{1,6}\s+[^\n]*\b(what.?s new|v?\d+\.\d+\.\d+)\b[^\n]*\n/i, '');
  // the phone apps have their own version number, so say whose version this is
  modal(document.body.classList.contains('android-app') ? `What’s new on your PC (${w.version})` : `What’s new in ${w.version}`, notesView(notes),
    el('div', { class: 'motd-actions' }, notesLink(w.url), el('button', { class: 'btn primary', type: 'button', text: 'Got it', onclick: closeModal })));
  return true;
}
// These messages never open on top of another prompt (the birthday question, PIN, the setup wizard…): they wait,
// up to two minutes, until no dialog is open. False if one is still open by then.
async function noDialogOpen() {
  for (let i = 0; i < 240; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (i >= 3 && !document.querySelector('dialog[open]')) return true; // 2 s first, so the other start-up prompts (the birthday question opens after 0.8 s) go first, as signin.js whenFree
  }
  return false;
}
const notesLink = url => /^https:\/\/github\.com\//.test(url || '') ? el('a', { class: 'btn ghost', href: url, target: '_blank', rel: 'noopener noreferrer', text: 'Full notes' }) : null;
const shortNotes = t => String(t || '').replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
// Minimal markdown as DOM text: "#" headings, "-"/"*"/"1." list items, **bold**, `code`, [text](link) shown as its text.
function notesView(text) {
  const box = el('div', { class: 'motd-notes' });
  let list = null;
  const inline = s => {
    const p = document.createDocumentFragment();
    s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '');
    for (const part of s.split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
      if (!part) continue;
      if (/^\*\*.+\*\*$/.test(part)) p.append(el('strong', { text: part.slice(2, -2) }));
      else if (/^`.+`$/.test(part)) p.append(el('code', { text: part.slice(1, -1) }));
      else p.append(document.createTextNode(part));
    }
    return p;
  };
  for (const raw of String(text).split('\n').slice(0, 120)) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    const h = line.match(/^#{1,6}\s+(.*)$/), li = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (li) { if (!list) box.append(list = el('ul')); const x = el('li'); x.append(inline(li[1])); list.append(x); continue; }
    list = null;
    const x = el(h ? 'h3' : 'p'); x.append(inline(h ? h[1] : line)); box.append(x);
  }
  return box;
}
