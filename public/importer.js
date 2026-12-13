'use strict';
// Import videos + the watched inbox + the hidden library (server side: lib/importer.js). Loaded after encoder-extras.js.
//  - "＋ Import" in the top bar and drag & drop onto the window (desktop app: copies the files by path; elsewhere: uploads them)
//  - 📥 Import in the sidebar: what's being imported, "Needs a match" (pick or type the right title), recent imports
//  - Settings → Library & import (admin): where the library and the inbox are, move them, junk-file cleanup

const IM = { state: null, uploading: null };
const imEditor = () => state.account && !['restricted', 'kid'].includes(state.account.role);
async function imLoad() { try { IM.state = await api('/api/import'); } catch { IM.state = null; } return IM.state; }

// ---------------- top bar button + drag & drop ----------------
(function addImportButton() {
  // in the top bar, before the account menu (public/usermenu.js moves #settingsBtn into that menu)
  const bar = document.querySelector('.user-menu-wrap') || document.querySelector('#settingsBtn'); if (!bar) return;
  bar.parentNode.insertBefore(el('button', { id: 'importBtn', class: 'icon-btn hidden', type: 'button', title: 'Import videos', text: '＋', onclick: () => importDialog() }), bar);
})();
let imDragDepth = 0;
const imDropZone = el('div', { class: 'im-drop hidden' }, el('div', {}, el('b', { text: 'Drop videos to import them' }), el('div', { class: 'muted small', text: 'They’re named, sorted into the library and get their movie & show info.' })));
document.body.append(imDropZone);
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', e => { if (!hasFiles(e) || !imEditor() || !state.user) return; imDragDepth++; imDropZone.classList.remove('hidden'); });
window.addEventListener('dragleave', () => { if (--imDragDepth <= 0) { imDragDepth = 0; imDropZone.classList.add('hidden'); } });
window.addEventListener('dragover', e => { if (hasFiles(e) && imEditor()) e.preventDefault(); });
window.addEventListener('drop', e => {
  if (!hasFiles(e) || !imEditor()) return;
  e.preventDefault(); imDragDepth = 0; imDropZone.classList.add('hidden');
  const files = [...e.dataTransfer.files];
  const paths = window.desktop?.pathOf ? files.map(f => window.desktop.pathOf(f)).filter(Boolean) : [];
  if (paths.length) importPaths(paths, false); else uploadFiles(files);
});

// ---------------- the import dialog ----------------
async function importDialog() {
  const s = await imLoad(); if (!s) return toast('Couldn’t reach the importer.');
  const move = el('input', { type: 'checkbox' });
  const fileIn = el('input', { type: 'file', multiple: true, accept: 'video/*,.mkv,.avi,.wmv,.flv,.ts,.m2ts,.srt,.vtt,.ass,.ssa,.pdf,.epub,.cbz,.cbr,.cb7,.cbt,.fb2,.mobi,.azw,.azw3,.djvu', class: 'hidden', onchange: e => { $('#modal').close(); uploadFiles([...e.target.files]); } });
  const desk = window.desktop?.pickImportFiles;
  modal('Import videos',
    el('p', { class: 'muted small', text: 'Each video is looked up online (TMDB, MyAnimeList for anime), renamed like “Movie (Year)” or “Show - S01E02 - Title”, and filed into the library with its subtitle files. Anything it can’t identify waits in 📥 Import → Needs a match.' }),
    desk ? el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary', type: 'button', text: 'Choose videos…', onclick: async () => { const p = await window.desktop.pickImportFiles(); if (p?.length) { $('#modal').close(); importPaths(p, move.checked); } } }),
      el('button', { class: 'btn', type: 'button', text: 'Choose a folder…', onclick: async () => { const p = await window.desktop.pickFolders(); if (p?.length) { $('#modal').close(); importPaths(p, move.checked); } } }),
      el('label', { class: 'check small' }, move, ' Move them (remove the originals)')) : null,
    el('div', { class: 'row-btns' }, el('button', { class: desk ? 'btn ghost' : 'btn primary', type: 'button', text: 'Upload from this device…', onclick: () => fileIn.click() }), fileIn),
    el('p', { class: 'muted small' }, 'You can also drag videos onto the window, or put them in the inbox folder', s.locations ? `: ${s.locations.inbox}` : '', '. The app picks them up by itself.'),
    window.desktop?.showInFolder && s.locations ? el('button', { class: 'btn ghost small', type: 'button', text: 'Open the inbox folder', onclick: () => window.desktop.showInFolder(s.locations.inbox) }) : null);
}
async function importPaths(paths, move) {
  try { const r = await api('/api/import/paths', { method: 'POST', body: { paths, move } }); toast(`Importing ${r.count} item${r.count === 1 ? '' : 's'}…`); }
  catch (e) { toast(e.message); }
}
// uploads one after another, with progress (XHR: fetch can't report upload progress)
async function uploadFiles(files) {
  const list = files.filter(f => /\.(mp4|m4v|webm|mkv|mov|ogv|avi|wmv|flv|mpg|mpeg|ts|m2ts|3gp|srt|vtt|ass|ssa|sub|idx|sup|pdf|epub|cbz|cbr|cb7|cbt|fb2|mobi|azw|azw3|djvu)$/i.test(f.name));
  if (!list.length) return toast('No videos, subtitles or books there.');
  const total = list.reduce((a, f) => a + f.size, 0); let sent = 0;
  const bar = el('div', { class: 'bar' }, el('div', { style: 'width:0%' })), label = el('div', { class: 'small', text: 'Uploading…' });
  const box = el('div', { class: 'w-handoff im-upload', role: 'status' }, el('div', {}, label, bar));
  document.body.append(box);
  const dir = `Upload ${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`;
  let ok = 0; const failed = [];
  for (const f of list) {
    label.textContent = `Uploading ${f.name} (${ok + 1} of ${list.length})`;
    const done = await new Promise(resolve => {
      const x = new XMLHttpRequest();
      x.open('POST', `/api/import/upload?name=${encodeURIComponent(f.name)}&dir=${encodeURIComponent(dir)}`);
      x.upload.onprogress = e => { bar.firstChild.style.width = `${Math.round((sent + e.loaded) / total * 100)}%`; };
      x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch {} resolve(x.status === 200 ? true : (toast(`${f.name}: ${j.error || x.statusText}`), false)); };
      x.onerror = () => { toast(`${f.name}: the upload failed`); resolve(false); };
      x.send(f);
    });
    sent += f.size; if (done) ok++; else failed.push(f);
  }
  if (!failed.length) { box.remove(); return toast(ok ? `Uploaded ${ok} file${ok === 1 ? '' : 's'}. Importing…` : 'Nothing was uploaded.'); }
  // some didn't make it (often a lost connection on mobile data): say which, and offer to send just those again
  box.replaceChildren(el('div', {},
    el('b', { text: `${failed.length} of ${list.length} file${list.length === 1 ? '' : 's'} didn’t upload` }),
    el('div', { class: 'muted small', text: failed.map(f => f.name).join(', ').slice(0, 200) + (ok ? ` · ${ok} uploaded and importing` : '') })),
    el('button', { class: 'btn primary small', type: 'button', text: 'Try again', onclick: () => { box.remove(); uploadFiles(failed); } }),
    el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Dismiss', onclick: () => box.remove() }));
}

// ---------------- 📥 Import view ----------------
function imNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-im]');
  if (!imEditor()) { a?.remove(); return; }
  if (!a) { a = el('a', { 'data-im': '1', onclick: () => { state.view = 'import'; state.group = null; state.folder = null; closeSidebar(); render(); } }, el('span', { text: '📥 Import' }), el('span', { class: 'count' })); nav.append(a); }
  a.classList.toggle('active', state.view === 'import');
  const n = IM.state?.queue?.length || 0; a.querySelector('.count').textContent = n ? n : '';
}
const _imRenderSidebar = renderSidebar;
renderSidebar = function (...a) { const r = _imRenderSidebar.apply(this, a); imNav(); return r; };
const _imSpecial = renderSpecialView;
renderSpecialView = function () { if (state.view !== 'import') return _imSpecial(); renderImport(); return true; };
async function renderImport() {
  $('#empty').classList.add('hidden'); state.list = [];
  $('#grid').className = 'stats-wrap';
  const page = el('div', { class: 'device-view x-page' }, el('div', { class: 'section-head' }, el('h3', { text: 'Import' }),
    el('button', { class: 'btn primary small', type: 'button', text: '＋ Import videos', onclick: () => importDialog() })));
  $('#grid').append(page);
  const s = await imLoad(); if (!s || state.view !== 'import') return;
  fillEl(page, page.firstChild,
    s.running ? el('p', { class: 'small', text: `Importing… ${s.running.done} of ${s.running.total}${s.running.current ? `: ${s.running.current}` : ''}` }) : null,
    s.relocating ? el('p', { class: 'small', text: `Moving the library… ${s.relocating.done} of ${s.relocating.total} files` }) : null,
    el('p', { class: 'muted small' }, 'Inbox: ', el('code', { text: s.locations.inbox }), ' — anything put there is imported by itself.',
      window.desktop?.showInFolder ? el('button', { class: 'btn ghost small', type: 'button', text: 'Open', onclick: () => window.desktop.showInFolder(s.locations.inbox) }) : null,
      el('button', { class: 'btn ghost small', type: 'button', text: 'Check now', onclick: async () => { await api('/api/import/scan', { method: 'POST', body: {} }); toast('Checking the inbox…'); setTimeout(() => state.view === 'import' && render(), 2500); } })),
    s.hiddenAdult ? el('p', { class: 'muted small' }, `🔒 ${s.hiddenAdult} Adult item${s.hiddenAdult === 1 ? '' : 's'} hidden. Unlock to see ${s.hiddenAdult === 1 ? 'it' : 'them'}. `,
      el('button', { class: 'btn ghost small', type: 'button', text: 'Unlock', onclick: () => unlockAdult() })) : null,
    el('h4', { text: `Needs a match (${s.queue.length})` }),
    s.queue.length ? el('div', { class: 'im-queue' }, s.queue.map(matchCard)) : el('p', { class: 'muted small', text: 'Nothing waiting. 👍' }),
    el('h4', { text: 'Recently imported' }),
    s.log.length ? el('ul', { class: 'm-list small im-log' }, s.log.slice(0, 40).map(x => el('li', {},
      x.error ? el('span', { class: 'error', text: `${x.from}: ${x.error}` }) : [el('span', { class: 'muted', text: x.from }), ' → ', el('b', { text: x.to }), x.checked ? null : el('span', { class: 'muted', text: ' (not checked online)' })],
      el('span', { class: 'muted', text: ` · ${new Date(x.at).toLocaleString()}` })))) : el('p', { class: 'muted small', text: 'Nothing imported yet.' }));
  imNav();
}
function bookCard(q) { // a book that's already on the shelf
  const anyway = el('input', { type: 'checkbox' }), msg = el('div', { class: 'error small' });
  return el('div', { class: 'im-card' },
    el('div', {}, el('b', { text: q.rel }), el('div', { class: 'muted small', text: q.reason })),
    el('label', { class: 'check small' }, anyway, ' Import anyway (keep both)'), msg,
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary small', type: 'button', text: 'Import', onclick: async e => {
        e.target.disabled = true; msg.textContent = '';
        try { const r = await api('/api/import/match', { method: 'POST', body: { id: q.id, importAnyway: anyway.checked } }); toast(`Imported as ${r.to}`); render(); }
        catch (er) { msg.textContent = er.message; e.target.disabled = false; }
      } }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Leave it', onclick: async () => { await api('/api/import/skip', { method: 'POST', body: { id: q.id } }); render(); } })));
}
function matchCard(q) {
  if (q.book) return bookCard(q);
  const g = q.guess || {};
  const type = el('select', { class: 'small-select' }, el('option', { value: 'movie', selected: g.type !== 'tv', text: 'Movie' }), el('option', { value: 'tv', selected: g.type === 'tv', text: 'Episode' }));
  const title = el('input', { value: g.title || '', placeholder: 'Title' }), year = el('input', { value: g.year || '', placeholder: 'Year', inputmode: 'numeric', class: 'im-num' });
  const season = el('input', { value: g.season ?? '', placeholder: 'Season', inputmode: 'numeric', class: 'im-num' }), episode = el('input', { value: g.episode ?? '', placeholder: 'Ep.', inputmode: 'numeric', class: 'im-num' });
  const anyway = el('input', { type: 'checkbox' });
  const results = el('div', { class: 'im-results' }), msg = el('div', { class: 'error small' });
  const sync = () => { const tv = type.value === 'tv'; season.classList.toggle('hidden', !tv); episode.classList.toggle('hidden', !tv); year.placeholder = tv ? 'Year (optional)' : 'Year'; };
  type.onchange = sync; sync();
  const search = async () => {
    results.replaceChildren(el('span', { class: 'muted small', text: 'Searching…' }));
    const source = g.anime ? 'mal' : 'tmdb';
    try {
      const r = await api(`/api/info/search?source=${source}&type=${type.value}&q=${encodeURIComponent(title.value)}${year.value && type.value === 'movie' ? `&year=${encodeURIComponent(year.value)}` : ''}`);
      results.replaceChildren(...(r.results.length ? r.results.slice(0, 8).map(x => el('button', { class: 'btn ghost small', type: 'button', text: `${x.title}${x.year ? ` (${x.year})` : ''}`, onclick: () => { title.value = x.title; if (x.year) year.value = x.year; results.replaceChildren(); } }))
        : [el('span', { class: 'muted small', text: 'Nothing found. Type the title and year yourself.' })]));
    } catch (e) { results.replaceChildren(el('span', { class: 'error small', text: e.message })); }
  };
  return el('div', { class: 'im-card' },
    el('div', {}, el('b', { text: q.rel }), el('div', { class: 'muted small', text: q.reason })),
    el('div', { class: 'row im-fields' }, type, title, year, season, episode,
      el('button', { class: 'btn ghost small', type: 'button', text: '🔍 Search', onclick: search })),
    results,
    q.duplicate ? el('label', { class: 'check small' }, anyway, ' Import anyway (keep both)') : null,
    msg,
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary small', type: 'button', text: 'Import', onclick: async e => {
        e.target.disabled = true; msg.textContent = '';
        try {
          const r = await api('/api/import/match', { method: 'POST', body: { id: q.id, type: type.value, title: title.value, year: year.value, season: season.value, episode: episode.value, importAnyway: anyway.checked } });
          toast(r.to ? `Imported as ${r.to}` : r.needsMatch || 'Still needs a match'); render();
        } catch (er) { msg.textContent = er.message; e.target.disabled = false; }
      } }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Leave it', title: 'Keep the file where it is and stop asking (until it changes)', onclick: async () => { await api('/api/import/skip', { method: 'POST', body: { id: q.id } }); render(); } })));
}

// ---------------- Settings: Library & import (admin) ----------------
const imSet = el('div');
(function injectSettings() {
  const anchor = $('#encoderSections') || $('#librarySections') || $('#maintSections');
  const parent = anchor?.parentNode || document.querySelector('#settings');
  parent.insertBefore(el('section', { id: 'importSection', class: 'm-section admin-only' }, el('h3', { text: 'Library & import' }), imSet), anchor || null);
})();
const _imOpenSettings = openSettings;
openSettings = async function (...a) { const r = await _imOpenSettings.apply(this, a); if (isAdminUser()) renderImportSettings(); return r; };
async function renderImportSettings() {
  const s = await imLoad(); if (!s) { imSet.textContent = 'Couldn’t reach the importer.'; return; }
  const L = s.locations, msg = el('div', { class: 'error' });
  const upd = async body => { try { IM.state = await api('/api/import/settings', { method: 'POST', body }); toast('Saved'); } catch (e) { msg.textContent = e.message; } };
  const loc = async base => {
    if (!confirm(base ? `Move the library to ${base}?\n\nIt becomes:\n  ${base}\\Smile Video Viewer   (the inbox: put videos here)\n  ${base}\\Smile Video Viewer\\Library   (hidden: the organized library)\n\nEvery file is copied and checked first; the old copies are removed only after that. Tags and history stay.` : 'Move the library back into the app’s own folder?')) return;
    try { await api('/api/import/location', { method: 'POST', body: { base } }); toast('Moving the library… you can keep using the app.'); } catch (e) { msg.textContent = e.message; }
  };
  const input = el('input', { value: L.custom ? L.base : '', placeholder: 'e.g. D:\\Media' });
  fillEl(imSet,
    el('p', { class: 'muted small', text: 'Imported videos are named, sorted into Movies / Shows / Anime folders and kept in a hidden library folder. Put new videos in the inbox (or use ＋ Import) and the app does the rest.' }),
    el('dl', { class: 'file-info small' }, el('dt', { text: 'Library (hidden)' }), el('dd', { text: L.library }), el('dt', { text: 'Inbox' }), el('dd', { text: L.inbox })),
    s.relocating ? el('p', { class: 'small', text: `Moving… ${s.relocating.done} of ${s.relocating.total} files` }) : el('form', { class: 'row', onsubmit: e => { e.preventDefault(); if (input.value.trim()) loc(input.value.trim()); } },
      el('span', { class: 'small', text: 'Keep it in' }), input,
      window.desktop?.pickFolders ? el('button', { class: 'btn ghost small', type: 'button', text: 'Browse…', onclick: async () => { const p = await window.desktop.pickFolders(); if (p?.[0]) { input.value = p[0]; loc(p[0]); } } }) : null,
      el('button', { class: 'btn small', text: 'Move here' }),
      L.custom ? el('button', { class: 'btn ghost small', type: 'button', text: 'Back to the app folder', onclick: () => loc(null) }) : null),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.settings.junk, onchange: e => upd({ junk: e.target.checked }) }), ' Also delete leftover junk (.nfo, small .txt, pictures, “sample” clips) from inbox folders a video was taken from. Books are never deleted.'),
    el('label', { class: 'row small' }, 'Largest upload from other devices', el('input', { type: 'number', min: 1, max: 2000, value: s.settings.maxUploadGB, class: 'small-input im-num', onchange: e => upd({ maxUploadGB: +e.target.value }) }), 'GB'),
    msg);
}

// ---------------- events + start ----------------
const _imConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _imConnect();
  if (had || !events) return;
  events.addEventListener('import', async e => {
    const d = JSON.parse(e.data);
    await imLoad(); // this account's own list: the event says nothing about what's hidden from it
    const waiting = IM.state?.queue?.length || 0;
    if (d.done && (d.added || d.books)) toast(`📥 Imported ${[d.added ? `${d.added} video${d.added === 1 ? '' : 's'}` : '', d.books ? `${d.books} book${d.books === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ')}${waiting ? ` · ${waiting} need${waiting === 1 ? 's' : ''} a match` : ''}`);
    if (d.relocated) toast(`Library moved (${d.moved} files)`);
    if (d.relocateError) toast(`Moving the library failed: ${d.relocateError}. Nothing was lost; it stayed where it was.`);
    imNav();
    if (state.view === 'import') render();
    if ($('#settings').open && isAdminUser() && (d.relocated || d.relocateError || d.relocating)) renderImportSettings();
  });
};
// locking or unlocking the Adult section changes what the Import page may show
const imRefresh = async () => { IM.state = null; if (state.view === 'import') render(); await imLoad(); imNav(); };
const _imLock = lockAdult; lockAdult = async function (...a) { const r = await _imLock.apply(this, a); await imRefresh(); return r; };
const _imUnlock = unlockAdult; unlockAdult = async function (...a) { const r = await _imUnlock.apply(this, a); if (r) await imRefresh(); return r; };
const _imAppStart = onAppStart;
onAppStart = async function () {
  await _imAppStart();
  $('#importBtn')?.classList.toggle('hidden', !imEditor());
  await imLoad(); imNav();
};
