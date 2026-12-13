'use strict';
// 📚 Books, comics and manga (server side: lib/books.js): the shelf, a book's details, the reader, and Settings → Books.
const BK = { books: [], locked: 0, canEdit: false, filter: 'all', loaded: false };
const bkOnTv = () => !!window.androidApp?.tv; // books are for phones and desktops: the Android TV app leaves them out
const BK_KINDS = { book: 'Book', comic: 'Comic', manga: 'Manga' };
// A book on a linked PC (peers.js, lib/peerbooks.js) has its own address; those outside this shelf are in BK.peer.
BK.peer = new Map();
const bkBase = b => b.base || `/api/books/${b.id}`;
const bkTitle = b => b.title + (b.number != null ? ` ${b.kind === 'book' ? '' : '#'}${b.number}` : '');

async function loadBooks() {
  if (bkOnTv()) return;
  try { Object.assign(BK, await api('/api/books'), { loaded: true }); } catch { return; }
  if (state.account?.role === 'kid') try { BK.books.push(...(await api('/api/peerbooks')).books); } catch {} // books on linked PCs an admin here allowed
  bkNav(); if (state.view === 'books') render();
}
function bkNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-books]');
  if (bkOnTv() || !BK.books.length && !BK.canEdit && !BK.locked) { a?.remove(); return; }
  if (!a) {
    a = el('a', { 'data-books': '1', onclick: () => { state.view = 'books'; state.group = null; state.folder = null; closeSidebar(); render(); loadBooks(); } }, el('span', { text: '📚 Books' }), el('span', { class: 'count' }));
    nav.insertBefore(a, [...nav.children].find(x => /Continue watching/.test(x.textContent)) || null);
  }
  a.classList.toggle('active', state.view === 'books');
  a.querySelector('.count').textContent = BK.books.length || '';
}

// ---------------- the shelf ----------------
function bkCard(b) {
  const pic = el('div', { class: 'bk-cover' + (b.adult ? ' adult' : '') }, el('span', { class: 'bk-ph', text: b.kind === 'book' ? '📖' : '🗯' }), el('img', { src: `${bkBase(b)}/cover?${b.v}`, loading: 'lazy', alt: '', onerror: e => e.target.remove() }),
    b.done ? el('span', { class: 'bk-badge', text: '✓ Read' }) : b.frac > 0.005 ? el('div', { class: 'progress', style: `width:${Math.round(b.frac * 100)}%` }) : null, b.fav ? el('span', { class: 'fav-badge', text: '★' }) : null);
  const open = () => bookDetails(b.id);
  return el('div', { class: 'bk-card', tabindex: 0, role: 'button', 'data-book': b.id, onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); } }, pic,
    el('div', { class: 'bk-title', text: bkTitle(b) }), el('div', { class: 'muted small', text: [b.author, b.year].filter(Boolean).join(' · ') || BK_KINDS[b.kind] }));
}
function booksView() {
  const box = el('div', { class: 'bk-view' });
  const tests = { all: () => true, book: b => b.kind === 'book', comic: b => b.kind === 'comic', manga: b => b.kind === 'manga', reading: b => b.frac > 0.005 && !b.done, fav: b => b.fav };
  const tabs = [['all', 'All'], ['reading', 'Reading'], ['book', 'Books'], ['comic', 'Comics'], ['manga', 'Manga'], ['fav', 'Favorites']].filter(([k]) => k === 'all' || k === BK.filter || BK.books.some(tests[k]));
  box.append(el('div', { class: 'section-head bk-head' }, el('h3', { text: 'Books' }),
    ...tabs.map(([k, t]) => el('button', { class: 'btn small' + (BK.filter === k ? ' primary' : ' ghost'), type: 'button', text: t, onclick: () => { BK.filter = k; render(); } })),
    BK.canEdit ? el('label', { class: 'btn small' }, '＋ Add books', el('input', { type: 'file', multiple: true, hidden: true, accept: '.pdf,.epub,.cbz,.cbr,.cb7,.cbt,.txt,.md,.fb2,.mobi,.azw,.azw3,.djvu,.rtf,.docx', onchange: e => uploadBooks([...e.target.files]) })) : null));
  if (BK.locked) box.append(el('p', { class: 'muted small', text: `${BK.locked} Adult ${BK.locked > 1 ? 'books are' : 'book is'} hidden until you unlock the Adult section.` }));
  const q = norm2(state.search), list = BK.books.filter(tests[BK.filter]).filter(b => !q || norm2([b.title, b.author, b.folder, (b.info?.genres || []).join(' ')].join(' ')).includes(q));
  const sorts = { added: (a, b) => b.added - a.added, watched: (a, b) => b.readAt - a.readAt, size: (a, b) => b.size - a.size };
  list.sort(BK.filter === 'reading' ? sorts.watched : sorts[state.sort] || ((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }) || (a.number || 0) - (b.number || 0)));
  box.append(list.length ? el('div', { class: 'bk-grid' }, list.map(bkCard)) : el('p', { class: 'muted', text: !BK.loaded ? 'Loading…' : BK.books.length ? 'Nothing matches.' : 'No books yet. Add some here, or put them in the app’s Books folder (Settings → Books).' }));
  return box;
}
const norm2 = s => String(s || '').toLowerCase().trim();
async function uploadBooks(files) {
  let n = 0;
  for (const f of files) {
    toast(`Adding ${f.name}…`);
    try {
      const r = await fetch('/api/books/upload?name=' + encodeURIComponent(f.name), { method: 'POST', headers: { 'X-SVV-Upload': '1', 'Content-Type': 'application/octet-stream' }, body: f });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `Error ${r.status}`); n++;
    } catch (e) { toast(`${f.name}: ${e.message}`); }
  }
  if (n) toast(n > 1 ? `${n} books added` : 'Book added');
  loadBooks();
}
async function bkPatch(b, body, path = '', method = 'PATCH') { const r = await api(bkBase(b) + path, { method, body }); if (b.base) return Object.assign(b, r); const i = BK.books.findIndex(x => x.id === b.id); if (i >= 0) BK.books[i] = r; return r; }

// ---------------- a book's details ----------------
function bookDetails(id) {
  const b = BK.books.find(x => x.id === id) || BK.peer.get(id); if (!b) return;
  const act = fn => async () => { try { await fn(); } catch (e) { return toast(e.message); } bookDetails(id); if (state.view === 'books' || b.base) render(); };
  const started = b.frac > 0.005 && !b.done;
  modal(bkTitle(b), el('div', { class: 'bk-details' },
    el('img', { class: 'bk-big', src: `${bkBase(b)}/cover?${b.v}`, alt: '', onerror: e => e.target.remove() }),
    el('div', { class: 'bk-text' },
      el('p', { class: 'muted small', text: [b.author, b.year, BK_KINDS[b.kind], b.ext.toUpperCase(), b.size ? fmtSize(b.size) : null, b.info?.rating ? `★ ${b.info.rating}/10` : null].filter(Boolean).join(' · ') }),
      el('div', { class: 'row-btns' },
        b.readable ? el('button', { class: 'btn primary', type: 'button', text: started ? `📖 Continue (${Math.round(b.frac * 100)}%)` : b.done ? '📖 Read again' : '📖 Read', onclick: () => { closeModal(); openBook(b); } }) : null,
        b.ext !== 'images' && !b.base ? el('a', { class: 'btn', href: `/api/books/${b.id}/file`, download: '', text: '⬇ Download' }) : null,
        el('button', { class: 'btn ghost', type: 'button', text: b.fav ? '★ Favorite' : '☆ Favorite', onclick: act(() => bkPatch(b, { fav: !b.fav }, '/me', 'PUT')) }),
        el('button', { class: 'btn ghost', type: 'button', text: b.done ? 'Mark unread' : 'Mark as read', onclick: act(() => bkPatch(b, { done: !b.done }, '/me', 'PUT')) })),
      b.base ? window.peerBookTools?.(b) : null,
      b.readable ? null : el('p', { class: 'muted small', text: b.base ? 'This format can’t be read here.' : 'To read this format here, install Calibre (free) on the PC. You can download it meanwhile.' }),
      b.info?.genres?.length ? el('p', { class: 'small', text: b.info.genres.join(', ') }) : null,
      b.info?.overview ? el('p', { class: 'overview', text: b.info.overview }) : null,
      b.info ? el('p', { class: 'muted small' }, 'From ', /^https:\/\//.test(b.info.url) ? el('a', { href: b.info.url, target: '_blank', rel: 'noopener', text: b.info.source }) : b.info.source) : null,
      BK.canEdit && !b.base ? el('details', {}, el('summary', { class: 'small', text: 'Edit' }),
        el('form', { class: 'bk-edit', onsubmit: e => { e.preventDefault(); const f = e.target; act(() => bkPatch(b, { title: f.t.value, author: f.a.value }))(); } },
          el('input', { name: 't', value: b.title, placeholder: 'Title', 'aria-label': 'Title' }), el('input', { name: 'a', value: b.author, placeholder: 'Author', 'aria-label': 'Author' }), el('button', { class: 'btn small', text: 'Save' })),
        el('label', { class: 'field inline' }, 'Kind ', bkSelect(Object.entries(BK_KINDS), b.kind, v => act(() => bkPatch(b, { kind: v }))())),
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: b.adult, onchange: e => act(async () => { await bkPatch(b, { adult: e.target.checked }); loadBooks(); })() }), ' Adult'),
        isAdminUser() && !b.adult ? el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: b.kidOk, onchange: e => act(() => bkPatch(b, { kidOk: e.target.checked }))() }), ' OK for kids profiles') : null,
        el('div', { class: 'row-btns' }, el('button', { class: 'btn small', type: 'button', text: b.info ? 'Wrong match? Find it…' : 'Find book info…', onclick: () => bkFind(b) }),
          b.info ? el('button', { class: 'btn ghost small', type: 'button', text: 'Remove info', onclick: act(() => bkPatch(b, { clear: true }, '/match', 'POST')) }) : null)) : null)));
}
function bkSelect(opts, value, onpick) { const s = el('select', { class: 'small-select', onchange: e => onpick(e.target.value) }, opts.map(([k, t]) => el('option', { value: k, text: t }))); s.value = value; return s; }
function bkFind(b) {
  const q = el('input', { value: b.title, 'aria-label': 'Title' }), out = el('div', { class: 'match-results' });
  const go = async () => {
    out.replaceChildren(el('p', { class: 'muted', text: 'Searching…' }));
    try {
      const { results } = await api(`/api/books/${b.id}/search?q=${encodeURIComponent(q.value)}`);
      out.replaceChildren(...(results.length ? results.map(r => el('button', { class: 'match', type: 'button', onclick: async () => { try { await bkPatch(b, { ref: r.ref, q: q.value }, '/match', 'POST'); bookDetails(b.id); if (state.view === 'books') render(); } catch (e) { toast(e.message); } } },
        el('span', { class: 'match-text' }, el('b', { text: r.title + (r.year ? ` (${r.year})` : '') }), el('span', { class: 'small muted', text: [r.author, r.source, (r.overview || '').slice(0, 140)].filter(Boolean).join(' · ') })))) : [el('p', { class: 'muted', text: 'Nothing found. Try a shorter title, or change the kind (book, comic, manga).' })]));
    } catch (e) { out.replaceChildren(el('p', { class: 'error', text: e.message })); }
  };
  modal('Find book info', el('form', { class: 'row', onsubmit: e => { e.preventDefault(); go(); } }, q, el('button', { class: 'btn primary', text: 'Search' })), out);
  go();
}

// ---------------- the reader ----------------
let RD = null; // { b, mode, n, i, spine, names, body, ... }
const rdUrl = (b, n) => `${bkBase(b)}/epub/${n.split('/').map(encodeURIComponent).join('/')}`;
async function openBook(b) {
  closeBook();
  const body = el('div', { class: 'rd-body', tabindex: -1 }), pos = el('span', { class: 'rd-pos muted small' }), tools = el('span', { class: 'rd-tools' });
  const box = el('div', { id: 'bookReader', class: 'rd', role: 'dialog', 'aria-modal': 'true', 'aria-label': bkTitle(b) },
    el('div', { class: 'rd-bar' }, el('button', { class: 'btn ghost small', type: 'button', text: '← Back', title: 'Close (Esc)', onclick: () => closeBook() }), el('span', { class: 'rd-title', text: bkTitle(b) }), tools, pos,
      el('button', { class: 'icon-btn', type: 'button', text: '‹', title: 'Back a page', 'aria-label': 'Left', onclick: () => rdTurn(-1) }), el('button', { class: 'icon-btn', type: 'button', text: '›', title: 'Forward a page', 'aria-label': 'Right', onclick: () => rdTurn(1) }), el('button', { class: 'icon-btn', type: 'button', text: '⛶', title: 'Full screen (F)', onclick: rdFull })), body);
  RD = { b, box, body, pos, tools, i: 0, s: 0 };
  document.body.append(box); document.body.style.overflow = 'hidden';
  body.append(el('p', { class: 'muted rd-msg', text: 'Opening…' }));
  const mine = RD;
  try {
    const r = await api(bkBase(b) + '/open'); if (RD !== mine) return;
    Object.assign(RD, r); RD.i = b.done ? 0 : b.at?.p || 0; RD.s = b.done ? 0 : b.at?.s || 0;
    if (b.done) bkPatch(b, { done: false }, '/me', 'PUT').catch(() => {});
    ({ pages: rdPages, epub: rdEpub, text: rdText })[r.mode]();
  } catch (e) { if (RD === mine) body.replaceChildren(el('p', { class: 'error rd-msg', text: e.message })); }
}
function closeBook() {
  if (!RD) return;
  rdSave(true); const r = RD; RD = null;
  r.box.remove(); document.body.style.overflow = '';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}
const rdFull = () => document.fullscreenElement ? document.exitFullscreen() : RD?.box.requestFullscreen?.().catch(() => {});
let rdT;
function rdSave(now) {
  const r = RD; if (!r?.mode) return;
  const frac = r.mode === 'pages' ? (r.n > 1 ? r.i / (r.n - 1) : 1) : r.mode === 'epub' ? (r.i + r.s) / r.spine.length : r.s;
  const go = () => bkPatch(r.b, { at: { p: r.i, s: r.s }, frac }, '/me', 'PUT').then(() => { if (!RD && (state.view === 'books' || r.b.base)) render(); }).catch(() => {});
  lastActivity = Date.now(); // reading counts as activity for the automatic sign-out
  clearTimeout(rdT); if (now) go(); else rdT = setTimeout(go, 900);
}
// --- pages (PDF, comics, picture folders) ---
const rdRtl = () => store.get('rdRtl', {})[RD.b.id] ?? RD.b.kind === 'manga';
function rdPages() {
  const r = RD; r.i = Math.min(r.i, r.n - 1);
  const draw = () => {
    const fit = store.get('rdFit', 'page'), rtl = rdRtl();
    r.img = el('img', { class: 'rd-page ' + fit, alt: '', draggable: 'false', onerror: () => { if (RD === r) r.body.replaceChildren(el('p', { class: 'error rd-msg', text: 'This page couldn’t be shown.' })); } });
    r.body.replaceChildren(r.img);
    r.tools.replaceChildren(
      el('button', { class: 'btn ghost small', type: 'button', text: fit === 'page' ? 'Whole page' : 'Full width', title: 'How the page fits the screen', onclick: () => { store.set('rdFit', fit === 'page' ? 'wide' : 'page'); draw(); } }),
      r.b.ext !== 'pdf' ? el('button', { class: 'btn ghost small', type: 'button', text: rtl ? '← Right to left' : 'Left to right →', title: 'Reading direction', onclick: () => { store.set('rdRtl', { ...store.get('rdRtl', {}), [r.b.id]: !rtl }); draw(); } }) : '');
    show();
  };
  const show = r.show = () => {
    r.img.src = `${bkBase(r.b)}/page/${r.i}?${r.b.v}`; r.body.scrollTop = 0;
    r.pos.textContent = `${r.i + 1} / ${r.n}`;
    if (r.i + 1 < r.n) new Image().src = `${bkBase(r.b)}/page/${r.i + 1}?${r.b.v}`;
    rdSave();
  };
  r.body.onclick = e => { const x = (e.clientX - r.body.getBoundingClientRect().left) / r.body.clientWidth; if (x < 0.35) rdTurn(-1); else if (x > 0.65) rdTurn(1); };
  let tx = null, ty = 0;
  r.body.ontouchstart = e => { tx = e.touches.length === 1 ? e.touches[0].clientX : null; ty = e.touches[0].clientY; };
  r.body.ontouchend = e => { if (tx == null) return; const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty; tx = null; if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && (window.visualViewport?.scale || 1) < 1.05) rdTurn(dx < 0 ? 1 : -1); };
  draw();
}
// dir: 1 = the right side of the screen, -1 = the left (for manga the left side goes forward)
function rdTurn(dir) {
  const r = RD; if (!r?.mode) return;
  if (r.mode === 'pages') { const to = r.i + (rdRtl() && r.b.ext !== 'pdf' ? -dir : dir); if (to >= 0 && to < r.n) { r.i = to; r.show(); } return; }
  if (r.mode === 'text') { r.body.scrollBy({ top: dir * r.body.clientHeight * 0.9 }); return; }
  const w = r.frame?.contentWindow, d = r.frame?.contentDocument?.documentElement; if (!d) return;
  const max = d.scrollHeight - w.innerHeight;
  if (dir > 0 ? w.scrollY < max - 4 : w.scrollY > 4) w.scrollBy({ top: dir * w.innerHeight * 0.9 });
  else if (r.spine[r.i + dir]) { r.i += dir; r.s = dir > 0 ? 0 : 1; r.go(); }
}
const rdSize = d => { store.set('rdSize', Math.max(70, Math.min(220, store.get('rdSize', 110) + d))); RD?.style?.(); };
const rdSizeBtns = () => [el('button', { class: 'btn ghost small', type: 'button', text: 'A−', title: 'Smaller text', onclick: () => rdSize(-10) }), el('button', { class: 'btn ghost small', type: 'button', text: 'A+', title: 'Larger text', onclick: () => rdSize(10) })];
const rdColors = () => { const c = getComputedStyle(document.body); return { bg: c.backgroundColor, fg: c.color }; };
// --- EPUB: each chapter in a closed-off frame (no scripts, no outside connections) ---
function rdEpub() {
  const r = RD; r.i = Math.min(r.i, r.spine.length - 1);
  r.frame = el('iframe', { class: 'rd-frame', sandbox: 'allow-same-origin', title: bkTitle(r.b) });
  const toc = el('select', { class: 'small-select rd-toc', 'aria-label': 'Chapter', onchange: e => { r.i = +e.target.value; r.s = 0; r.go(); } }, r.spine.map((h, i) => el('option', { value: i, text: r.names[h] || `Part ${i + 1}` })));
  r.tools.replaceChildren(toc, ...rdSizeBtns());
  r.style = () => {
    const doc = r.frame.contentDocument; if (!doc?.head) return;
    let st = doc.getElementById('svv-style'); if (!st) { st = doc.createElement('style'); st.id = 'svv-style'; doc.head.append(st); }
    const c = rdColors();
    st.textContent = `html{font-size:${store.get('rdSize', 110)}%!important;background:${c.bg}!important}body{max-width:44em;margin:0 auto!important;padding:24px 18px 60px!important;line-height:1.6;background:${c.bg}!important}body,body *:not(img):not(svg):not(svg *){color:${c.fg}!important;background-color:transparent!important}img,svg{max-width:100%!important;height:auto}a{text-decoration:underline}`;
  };
  r.go = () => { r.frame.src = rdUrl(r.b, r.spine[r.i]); };
  r.frame.onload = () => {
    if (RD !== r) return;
    const w = r.frame.contentWindow; let doc = null; try { doc = r.frame.contentDocument; } catch {}
    if (!doc || !doc.body || doc.location.href === 'about:blank') return;
    const base = `${bkBase(r.b)}/epub/`, here = decodeURIComponent(doc.location.pathname).slice(base.length), at = r.spine.indexOf(here);
    if (at >= 0 && at !== r.i) { r.i = at; r.s = 0; } // followed a link inside the book
    r.style();
    toc.value = r.i;
    const d = doc.documentElement, max = () => Math.max(1, d.scrollHeight - w.innerHeight);
    const note = () => { r.s = Math.min(1, w.scrollY / max()); r.pos.textContent = `${Math.round((r.i + r.s) / r.spine.length * 100)}%`; rdSave(); };
    if (!doc.location.hash && r.s > 0) w.scrollTo(0, r.s * max());
    note();
    w.addEventListener('scroll', note, { passive: true });
    doc.addEventListener('keydown', rdKey, true);
    doc.addEventListener('click', e => { const a = e.target.closest?.('a[href]'); if (a && !/^(#|$)/.test(a.getAttribute('href')) && a.origin !== location.origin) e.preventDefault(); }); // links out of the book do nothing
  };
  r.body.replaceChildren(r.frame); r.go();
}
// --- plain text ---
function rdText() {
  const r = RD, t = el('div', { class: 'rd-text' }, r.text.split(/\n{2,}/).map(p => el('p', { text: p })));
  r.tools.replaceChildren(...rdSizeBtns());
  r.style = () => { t.style.fontSize = store.get('rdSize', 110) + '%'; };
  r.style(); r.body.replaceChildren(t); r.text = null;
  const max = () => Math.max(1, r.body.scrollHeight - r.body.clientHeight);
  r.body.scrollTop = r.s * max();
  const note = () => { r.s = r.body.scrollHeight <= r.body.clientHeight + 2 ? 1 : Math.min(1, r.body.scrollTop / max()); r.pos.textContent = `${Math.round(r.s * 100)}%`; rdSave(); };
  r.body.onscroll = note; note();
}
function rdKey(e) {
  if (!RD || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
  if (document.querySelector('dialog[open]')) return;
  const k = e.key;
  if (k === 'Escape') { if (!document.fullscreenElement) closeBook(); }
  else if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && e.target.tagName !== 'BUTTON')) { e.preventDefault(); rdTurn(k === 'ArrowRight' || RD.mode !== 'pages' || !rdRtl() ? 1 : -1); }
  else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); rdTurn(k === 'ArrowLeft' || RD.mode !== 'pages' || !rdRtl() ? -1 : 1); }
  else if (k === 'f') rdFull();
  else if (k === '+' || k === '-') rdSize(k === '+' ? 10 : -10);
  else if (RD.mode === 'pages' && (k === 'Home' || k === 'End')) { RD.i = k === 'Home' ? 0 : RD.n - 1; RD.show(); }
  if (k !== 'Tab' && k !== 'Enter') e.stopPropagation(); // the library's own shortcuts stay quiet while reading
}
document.addEventListener('keydown', rdKey, true);

// ---------------- Settings → Books (admin) ----------------
const bkBox = el('section', { id: 'bookSettings', class: 'm-section admin-only' }, el('h3', { text: 'Books' }));
(function () { const h = [...document.querySelectorAll('#settings h3')].find(x => /^Movie & show info$/.test(x.textContent.trim())); (h?.parentNode || $('#settings')).insertBefore(bkBox, h || null); })();
async function renderBookSettings() {
  await loadBooks();
  let keys = {}; try { keys = await api('/api/builtin-keys'); } catch {}
  const set = async (body, msg) => { try { await api('/api/books/settings', { method: 'POST', body }); if (msg) toast(msg); renderBookSettings(); } catch (e) { toast(e.message); } };
  const add = el('input', { placeholder: 'Another folder with books, e.g. D:\\Comics', 'aria-label': 'Book folder' }), key = el('input', { type: 'password', autocomplete: 'off', placeholder: keys.comicVineKey === 'builtin' ? 'Using the built-in key' : BK.comicVine ? 'Key saved (enter a new one to replace it)' : 'Comic Vine key (for comic info)', 'aria-label': 'Comic Vine key' });
  const addDir = d => set({ dirs: [...(BK.dirs || []), d] }, 'Folder added');
  fillEl(bkBox, el('h3', { text: 'Books' }),
    el('p', { class: 'muted small', text: `Books in ${BK.home} show up by themselves, and so do book files in your video folders. Formats: PDF, EPUB, CBZ, CBR, CB7, CBT, TXT, FB2, folders of pictures${BK.calibre ? ', and MOBI, AZW3 and DJVU through Calibre' : '. MOBI, AZW3 and DJVU can be downloaded, and read here too if Calibre (free) is installed'}.` }),
    ...(BK.dirs || []).map(d => el('div', { class: 'row' }, el('span', { class: 'small', text: d }), el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: () => set({ dirs: BK.dirs.filter(x => x !== d) }, 'Folder removed (its files stay)') }))),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); if (add.value.trim()) addDir(add.value.trim()); } }, add, window.desktop?.pickFolders ? el('button', { class: 'btn small', type: 'button', text: 'Choose…', onclick: async () => { const d = (await window.desktop.pickFolders())?.[0]; if (d) addDir(d); } }) : null, el('button', { class: 'btn small', text: 'Add folder' })),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: BK.lookup, onchange: e => set({ lookup: e.target.checked }) }), ' Look up book info by itself (Open Library for books, AniList for manga, Comic Vine for comics; never for Adult ones)'),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); set({ comicVineKey: key.value.trim() }, key.value.trim() ? 'Key saved' : 'Key removed'); } }, key, el('button', { class: 'btn small', text: 'Save key' })));
}
// Which services run on a key that came with the program
async function renderBuiltinKeys() {
  let k; try { k = await api('/api/builtin-keys'); } catch { return; }
  const names = { tmdbKey: 'TMDB', opensubsKey: 'OpenSubtitles', malClientId: 'MyAnimeList', comicVineKey: 'Comic Vine', trakt: 'Trakt' }, on = Object.keys(names).filter(x => k[x] === 'builtin').map(x => names[x]);
  let p = $('#builtinKeys'); const h = [...document.querySelectorAll('#settings h3')].find(x => /^Movie & show info$/.test(x.textContent.trim()));
  if (!h) return;
  if (!p) h.after(p = el('p', { id: 'builtinKeys', class: 'muted small' }));
  p.textContent = on.length ? `Built-in keys in use: ${on.join(', ')}. You don’t need your own; one you save replaces it.` : '';
}

// ---------------- hooks ----------------
{
  const special = renderSpecialView;
  renderSpecialView = function () {
    if (state.view !== 'books' || bkOnTv()) return special();
    $('#empty').classList.add('hidden'); state.list = [];
    $('#grid').className = 'stats-wrap'; $('#grid').append(booksView());
    return true;
  };
  const side = renderSidebar; renderSidebar = function (...a) { const r = side.apply(this, a); bkNav(); return r; };
  const sets = openSettings; openSettings = async function (...a) { const r = await sets.apply(this, a); if (isAdminUser()) { if (!bkOnTv()) renderBookSettings(); renderBuiltinKeys(); } return r; };
  const start = onAppStart; onAppStart = async function () { await start(); BK.books = []; await loadBooks(); };
  const out = signOut; signOut = async function (...a) { closeBook(); Object.assign(BK, { books: [], loaded: false }); return out.apply(this, a); };
  const unlock = unlockAdult; unlockAdult = async function (...a) { const r = await unlock.apply(this, a); if (r) loadBooks(); return r; };
  const lock = lockAdult; lockAdult = async function (...a) { if (RD?.b.adult) closeBook(); const r = await lock.apply(this, a); BK.books = BK.books.filter(b => !b.adult); loadBooks(); return r; };
}
