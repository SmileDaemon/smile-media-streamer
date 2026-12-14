'use strict';
// 📦 Repositories (server: lib/repos.js, lib/suwayomi.js): repositories people publish online and the files in them,
// files saved on this PC, and 📖 Read, which reads what Mihon extensions offer through the reader. Settings →
// Repositories (admins) adds repositories and sets up the reader. Adult entries follow the Adult lock.
const RP = { allowed: false, repos: [], canManage: false, adult: 'safe', tab: 'read', loaded: false, reader: null,
  q: '', lang: '', list: null, ext: null, read: { source: '', mode: 'popular', q: '', page: 1, mangas: [], more: false, sources: null, hiddenAdult: 0, busy: false } };
const rpOnTv = () => !!window.androidApp?.tv; // like Books: phones and desktops only
const rpEsc = s => String(s ?? '');
// iPhone and iPad (the iOS app, Safari, and iPads that call themselves a Mac) can't install Android apps, so those files
// get an "Android app" tag there instead of ⬇. Zips and .ipa files keep ⬇ (SideStore and AltStore install from Files).
const rpIos = () => document.body.classList.contains('ios-app') || /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const rpAndroidOnly = name => rpIos() && /\.(apk|apks|xapk|aab)$/i.test(name || '');
const rpAndroidTag = () => el('span', { class: 'rp-tag', text: 'Android app', title: 'An Android file: iPhone and iPad can’t install it.' });

async function loadRepos() {
  if (rpOnTv() || !state.account || !['admin', 'standard'].includes(state.account.role)) { RP.allowed = false; rpNav(); return; }
  try { Object.assign(RP, await api('/api/repos'), { allowed: true, loaded: true }); } catch { RP.allowed = false; rpNav(); return; }
  try { RP.reader = await api('/api/repos/reader/status'); } catch { RP.reader = null; }
  if (RP.tab !== 'read' && RP.tab !== 'saved' && !RP.repos.some(r => r.id === RP.tab)) RP.tab = 'read';
  rpNav(); if (state.view === 'repos') render();
}
function rpNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-repos]');
  if (!RP.allowed || (!RP.repos.length && !RP.canManage && !RP.reader?.installed)) { a?.remove(); if (state.view === 'repos') { state.view = 'all'; render(); } return; }
  if (!a) {
    a = el('a', { 'data-repos': '1', onclick: () => { state.view = 'repos'; state.group = null; state.folder = null; closeSidebar(); render(); loadRepos(); } }, el('span', { text: '📦 Repositories' }), el('span', { class: 'count' }));
    nav.insertBefore(a, [...nav.children].find(x => /Continue watching/.test(x.textContent)) || null);
  }
  a.classList.toggle('active', state.view === 'repos');
}
const rpAct = (fn, after) => async e => { if (e?.type === 'submit') e.preventDefault(); const b = e?.currentTarget?.tagName === 'BUTTON' ? e.currentTarget : null; if (b) b.disabled = true; try { await fn(); } catch (x) { toast(x.message); } finally { if (b) b.disabled = false; } after?.(); };
const rpUnlockNote = (n, what) => n ? el('p', { class: 'muted small' }, `${n} adult ${what} hidden. `, el('a', { href: '#', onclick: async e => { e.preventDefault(); if (await unlockAdult()) loadRepos(); } }, 'Unlock')) : null;

// ---------------- the view ----------------
function reposView() {
  const box = el('div', { class: 'rp-view' });
  const tabs = [['read', '📖 Read'], ...RP.repos.map(r => [r.id, r.name]), ['saved', '💾 Saved files']];
  box.append(el('div', { class: 'section-head rp-head' }, el('h3', { text: 'Repositories' }),
    ...tabs.map(([k, t]) => el('button', { class: 'btn small' + (RP.tab === k ? ' primary' : ' ghost'), type: 'button', text: t, onclick: () => { RP.tab = k; RP.q = ''; RP.lang = ''; RP.list = null; render(); } })),
    RP.canManage ? el('button', { class: 'btn small ghost', type: 'button', text: '⚙ Manage', onclick: () => openSettingsAt?.('Repositories') || openSettings() }) : null));
  const body = el('div', { class: 'rp-body' }); box.append(body);
  if (RP.tab === 'read') rpReadTab(body); else if (RP.tab === 'saved') rpSavedTab(body); else rpRepoTab(body, RP.repos.find(r => r.id === RP.tab));
  return box;
}

// ---- a repository's entries ----
async function rpRepoTab(body, r) {
  if (!r) return;
  const q = el('input', { type: 'search', placeholder: 'Search this repository', value: RP.q, 'aria-label': 'Search this repository' });
  const lang = el('select', { 'aria-label': 'Language' }, el('option', { value: '', text: 'All languages' }));
  const list = el('div', { class: 'rp-list' }, el('p', { class: 'muted', text: 'Loading…' }));
  const head = el('div', { class: 'rp-tools' }, q, lang,
    el('button', { class: 'btn small ghost', type: 'button', text: '↻ Refresh', title: 'Read the repository’s list again', onclick: rpAct(async () => { await api(`/api/repos/${r.id}/refresh`, { method: 'POST', body: {} }); toast('Refreshed'); RP.list = null; await loadRepos(); }) }));
  fillEl(body, el('p', { class: 'muted small', text: [r.kindLabel, `${r.count} entries`, r.fetched ? 'checked ' + new Date(r.fetched).toLocaleString() : null, r.error ? '⚠ ' + r.error : null].filter(Boolean).join(' · ') }),
    r.kind === 'fdroid' && rpIos() ? el('p', { class: 'muted small', text: 'These are Android apps, so iPhone and iPad can’t install them. Download them on an Android device.' }) : null,
    rpUnlockNote(r.hiddenAdult, 'entries are'), head, list);
  let t; q.oninput = () => { clearTimeout(t); t = setTimeout(() => { RP.q = q.value; load(0); }, 250); };
  lang.onchange = () => { RP.lang = lang.value; load(0); };
  const installed = new Set();
  if (r.kind === 'mihon' && RP.canManage && RP.reader?.installed) api('/api/repos/reader/extensions?installed=1').then(j => { j.extensions.forEach(e => installed.add(e.pkg)); RP.ext = installed; draw(); }).catch(() => {});
  let shown = [], total = 0;
  async function load(off) {
    try {
      const j = await api(`/api/repos/${r.id}/entries?` + new URLSearchParams({ q: RP.q, lang: RP.lang, offset: off, limit: 60 }));
      if (lang.options.length === 1) j.langs.forEach(l => lang.append(el('option', { value: l, text: l, selected: l === RP.lang })));
      shown = off ? shown.concat(j.entries) : j.entries; total = j.total; draw();
    } catch (e) { fillEl(list, el('p', { class: 'error', text: e.message })); }
  }
  function draw() {
    fillEl(list, shown.length ? shown.map(e => rpEntry(r, e, installed)) : el('p', { class: 'muted', text: RP.q || RP.lang ? 'Nothing matches.' : 'This repository is empty.' }),
      shown.length < total ? el('button', { class: 'btn small', type: 'button', text: `Show more (${total - shown.length} left)`, onclick: () => load(shown.length) }) : null);
  }
  load(0);
}
function rpEntry(r, e, installed) {
  const all = e.files || [], files = all.filter(f => !rpAndroidOnly(f.name)), androidOnly = all.length > files.length;
  const fileBtn = f => el('button', { class: 'btn small', type: 'button', title: f.checked ? 'The repository gives a checksum for this file; it’s checked when saved.' : '',
    text: `⬇ ${files.length > 1 ? f.name : 'Download'}${f.size ? ' · ' + fmtSize(f.size) : ''}`, onclick: rpAct(() => rpDownload(r, e, f)) });
  const reader = r.kind === 'mihon' && RP.canManage && RP.reader?.installed ? (installed.has(e.k)
    ? el('button', { class: 'btn small ghost', type: 'button', text: '✓ In the reader · Remove', onclick: rpAct(async () => { await api(`/api/repos/reader/extensions/${encodeURIComponent(e.k)}`, { method: 'POST', body: { uninstall: true } }); installed.delete(e.k); toast('Removed from the reader'); }, () => render()) })
    : el('button', { class: 'btn small primary', type: 'button', text: '📖 Add to reader', title: 'Installs this extension in the reader, so its sites can be read under 📖 Read. It runs on this PC.',
      onclick: rpAct(async () => { toast('Adding to the reader…'); await api(`/api/repos/reader/extensions/${encodeURIComponent(e.k)}`, { method: 'POST', body: { install: true } }); installed.add(e.k); RP.read.sources = null; toast(`${e.name} added to the reader`); }, () => render()) })) : null;
  return el('div', { class: 'rp-entry' + (e.adult ? ' adult' : '') },
    el('div', { class: 'rp-icon' }, e.icon ? el('img', { src: `/api/repos/${r.id}/icon?k=${encodeURIComponent(e.k)}`, alt: '', loading: 'lazy', onerror: ev => ev.target.remove() }) : null),
    el('div', { class: 'rp-main' },
      el('div', { class: 'rp-name' }, el('b', { text: e.name }), e.ver ? el('span', { class: 'muted small', text: ' ' + e.ver }) : null, e.pre ? el('span', { class: 'rp-tag', text: 'pre-release' }) : null,
        e.lang ? el('span', { class: 'rp-tag', text: e.lang }) : null, e.adult ? el('span', { class: 'rp-tag adult', text: '18+' }) : null),
      e.desc ? el('div', { class: 'muted small rp-desc', text: e.desc }) : null,
      e.sources?.length ? el('div', { class: 'muted small', text: 'Sites: ' + [...new Set(e.sources.map(s => s.name))].slice(0, 4).join(', ') + (e.sources.length > 4 ? '…' : '') }) : null,
      el('div', { class: 'rp-btns' }, reader, ...files.slice(0, 12).map(fileBtn), androidOnly ? rpAndroidTag() : null, files.length > 12 ? el('span', { class: 'muted small', text: `and ${files.length - 12} more files` }) : null)));
}
// Saves the file on the PC (once), then hands it to this device as a download.
async function rpDownload(r, e, f) {
  toast(f.saved ? 'Starting the download…' : 'Saving on the PC…');
  const j = await api(`/api/repos/${r.id}/save`, { method: 'POST', body: { k: e.k, file: f.name } });
  f.saved = true;
  const a = el('a', { href: `/api/repos/saved/${j.saved.id}/file`, download: j.saved.name }); document.body.append(a); a.click(); a.remove();
  toast(`${j.saved.name} is in 💾 Saved files on the PC`);
}

// ---- saved files ----
async function rpSavedTab(body) {
  fillEl(body, el('p', { class: 'muted', text: 'Loading…' }));
  let j; try { j = await api('/api/repos/saved'); } catch (e) { return fillEl(body, el('p', { class: 'error', text: e.message })); }
  fillEl(body, el('p', { class: 'muted small', text: 'Files saved from repositories stay on the PC' + (j.folder ? ` (${j.folder})` : '') + '. The app never opens them: download one to the device that needs it.' }),
    rpUnlockNote(j.hiddenAdult, 'files are'),
    j.files.length ? el('div', { class: 'rp-list' }, j.files.map(f => el('div', { class: 'rp-entry' + (f.adult ? ' adult' : '') },
      el('div', { class: 'rp-main' },
        el('div', { class: 'rp-name' }, el('b', { text: f.name }), f.adult ? el('span', { class: 'rp-tag adult', text: '18+' }) : null, f.checked ? el('span', { class: 'rp-tag', text: '✓ checksum', title: 'Matched the checksum the repository gives' }) : null),
        el('div', { class: 'muted small', text: [f.entryName + (f.ver ? ' ' + f.ver : ''), f.repoName, fmtSize(f.size), new Date(f.at).toLocaleDateString()].filter(Boolean).join(' · ') }),
        el('div', { class: 'muted small rp-sha', text: 'SHA-256 ' + f.sha256 }),
        el('div', { class: 'rp-btns' }, rpAndroidOnly(f.name) ? rpAndroidTag() : el('a', { class: 'btn small', href: `/api/repos/saved/${f.id}/file`, download: f.name, text: '⬇ Download' }),
          RP.canManage ? el('button', { class: 'btn small ghost', type: 'button', text: 'Delete', onclick: rpAct(async () => { if (!confirm(`Delete ${f.name} from the PC?`)) return; await api(`/api/repos/saved/${f.id}`, { method: 'DELETE' }); toast('Deleted'); }, () => render()) }) : null))))) :
      el('p', { class: 'muted', text: 'Nothing saved yet. Download a file from a repository and it’s kept here.' }));
}

// ---- 📖 Read ----
async function rpReadTab(body) {
  const st = RP.reader, R = RP.read;
  if (!st?.installed) {
    return fillEl(body, el('div', { class: 'rp-empty' },
      el('p', { text: 'Read lets you read what Mihon / Tachiyomi extensions offer: each extension reads one site, page by page, only when you open something.' }),
      RP.canManage ? el('p', { class: 'muted small', text: 'Set it up in Settings → Repositories. It downloads a helper program (Suwayomi, about ' + (st?.downloadMB || 344) + ' MB) that runs the extensions on this PC.' }) : el('p', { class: 'muted small', text: 'An admin can set it up in Settings → Repositories.' }),
      RP.canManage ? el('button', { class: 'btn primary', type: 'button', text: '⚙ Set up the reader', onclick: () => openSettingsAt?.('Repositories') || openSettings() }) : null));
  }
  const pick = el('select', { 'aria-label': 'Site' }), q = el('input', { type: 'search', placeholder: 'Search this site', value: R.mode === 'search' ? R.q : '', 'aria-label': 'Search this site' });
  const grid = el('div', { class: 'bk-grid rp-grid' }), recent = el('div', { class: 'rp-recent' });
  const modeBtn = (k, t) => el('button', { class: 'btn small' + (R.mode === k ? ' primary' : ' ghost'), type: 'button', text: t, onclick: () => { R.mode = k; R.page = 1; R.mangas = []; render(); } });
  fillEl(body, recent, el('div', { class: 'rp-tools' }, pick, modeBtn('popular', 'Popular'), modeBtn('latest', 'Latest'),
    el('form', { class: 'rp-search', onsubmit: ev => { ev.preventDefault(); if (!q.value.trim()) return; R.mode = 'search'; R.q = q.value.trim(); R.page = 1; R.mangas = []; render(); } }, q, el('button', { class: 'btn small', text: 'Search' }))),
    el('div', { class: 'rp-note muted small' }), grid);
  const note = body.querySelector('.rp-note');
  if (!R.sources) {
    fillEl(grid, el('p', { class: 'muted', text: st.running ? 'Loading…' : 'Starting the reader… the first time can take a minute.' }));
    try { const j = await api('/api/repos/reader/sources'); R.sources = j.sources; R.hiddenAdult = j.hiddenAdult; RP.reader.running = true; } catch (e) { return fillEl(grid, el('p', { class: 'error', text: e.message })); }
  }
  if (!R.sources.length) {
    fillEl(body, el('p',{ class: 'muted', text: RP.canManage ? 'No extensions in the reader yet. Open a Mihon repository’s tab above and press 📖 Add to reader on the sites you want.' : 'No sites have been added to the reader yet. Ask an admin.' }));
    return;
  }
  const langs = new Set(R.sources.map(s => s.lang)), multi = langs.size > 1;
  R.sources.slice().sort((a, b) => a.name.localeCompare(b.name) || a.lang.localeCompare(b.lang)).forEach(s => pick.append(el('option', { value: s.id, text: (multi ? s.display : s.name) + (s.adult ? ' (18+)' : ''), selected: s.id === R.source })));
  if (!R.sources.some(s => s.id === R.source)) { // first time: a site in this device's language, else the first
    const want = (navigator.language || 'en').toLowerCase(), base = want.split('-')[0];
    R.source = (R.sources.find(s => s.lang.toLowerCase() === want) || R.sources.find(s => s.lang.toLowerCase().split('-')[0] === base) || { id: pick.value }).id;
    pick.value = R.source;
  }
  pick.onchange = () => { R.source = pick.value; R.page = 1; R.mangas = []; render(); };
  const src = R.sources.find(s => s.id === R.source);
  if (R.mode === 'latest' && !src.latest) R.mode = 'popular';
  if (R.hiddenAdult) note.append(rpUnlockNote(R.hiddenAdult, 'sites are'));
  api('/api/repos/reader/recent').then(j => { if (j.recent.length) fillEl(recent, el('h4', { text: 'Continue reading' }), el('div', { class: 'rp-row' }, j.recent.slice(0, 12).map(x =>
    el('button', { class: 'rp-cont' + (x.adult ? ' adult' : ''), type: 'button', onclick: () => rpOpenChapter(x.manga, x.chapter, x.title, x.page) },
      el('img', { src: `/api/repos/reader/thumb/${x.manga}`, alt: '', loading: 'lazy', onerror: ev => ev.target.remove() }), el('span', { class: 'rp-cont-t', text: x.title }), el('span', { class: 'muted small', text: x.chapterName }))))); }).catch(() => {});
  const card = m => el('div', { class: 'bk-card', tabindex: 0, role: 'button', onclick: () => rpManga(m.id), onkeydown: ev => { if (ev.key === 'Enter') rpManga(m.id); } },
    el('div', { class: 'bk-cover' + (src.adult ? ' adult' : '') }, el('span', { class: 'bk-ph', text: '🗯' }), m.thumb ? el('img', { src: `/api/repos/reader/thumb/${m.id}`, loading: 'lazy', alt: '', onerror: ev => ev.target.remove() }) : null),
    el('div', { class: 'bk-title', text: m.title }));
  const draw = () => fillEl(grid, R.mangas.length ? R.mangas.map(card) : el('p', { class: 'muted', text: R.busy ? 'Loading from the site…' : 'Nothing found.' }),
    R.more ? el('button', { class: 'btn small rp-more', type: 'button', text: 'More', onclick: () => { R.page++; fetchPage(); } }) : null);
  async function fetchPage() {
    R.busy = true; draw();
    try {
      const j = await api('/api/repos/reader/browse?' + new URLSearchParams({ source: R.source, type: R.mode, q: R.mode === 'search' ? R.q : '', page: R.page }));
      R.mangas = R.page > 1 ? R.mangas.concat(j.mangas) : j.mangas; R.more = j.hasNext;
    } catch (e) { toast(e.message); R.more = false; }
    R.busy = false; if (state.view === 'repos' && RP.tab === 'read') draw();
  }
  if (R.mangas.length) draw(); else fetchPage();
}
async function rpManga(id) {
  modal('Loading…', el('p', { class: 'muted', text: 'Loading from the site…' }));
  let j; try { j = await api(`/api/repos/reader/manga/${id}`); } catch (e) { return modal('Couldn’t open it', el('p', { class: 'error', text: e.message })); }
  const m = j.manga, read = new Map(); try { const r = await api('/api/repos/reader/recent'); r.recent.filter(x => x.manga === id).forEach(x => read.set(x.chapter, x)); } catch {}
  const last = [...read.values()][0], first = j.chapters[j.chapters.length - 1];
  modal(m.title, el('div', { class: 'bk-details' },
    m.thumb ? el('img', { class: 'bk-big' + (m.adult ? ' rp-adult-img' : ''), src: `/api/repos/reader/thumb/${id}`, alt: '', onerror: ev => ev.target.remove() }) : null,
    el('div', { class: 'bk-text' },
      el('p', { class: 'muted small', text: [m.author, m.artist && m.artist !== m.author ? m.artist : null, m.source, m.status && m.status !== 'UNKNOWN' ? m.status.toLowerCase() : null].filter(Boolean).join(' · ') }),
      m.genre?.length ? el('p', { class: 'muted small', text: m.genre.slice(0, 12).join(', ') }) : null,
      el('div', { class: 'row-btns' },
        last ? el('button', { class: 'btn primary', type: 'button', text: '▶ Continue', onclick: () => rpOpenChapter(id, last.chapter, m.title, last.page) }) : null,
        first ? el('button', { class: 'btn' + (last ? '' : ' primary'), type: 'button', text: 'Start from chapter 1', onclick: () => rpOpenChapter(id, first.id, m.title, 0) }) : null,
        m.link ? el('a', { class: 'btn ghost', href: m.link, target: '_blank', rel: 'noopener noreferrer', text: 'Open the site' }) : null,
        el('button', { class: 'btn ghost', type: 'button', text: '↻ Check for chapters', onclick: rpAct(async () => { await api(`/api/repos/reader/manga/${id}?refresh=1`); rpManga(id); }) })),
      m.description ? el('p', { class: 'rp-desc-long', text: m.description }) : null)),
    el('h4', { text: `${j.chapters.length} chapter${j.chapters.length === 1 ? '' : 's'}` }),
    el('div', { class: 'rp-chapters' }, j.chapters.map(c => el('button', { class: 'rp-ch' + (read.has(c.id) ? ' read' : ''), type: 'button', onclick: () => rpOpenChapter(id, c.id, m.title, 0) },
      el('span', { text: c.name }), el('span', { class: 'muted small', text: [c.by, c.date ? new Date(c.date).toLocaleDateString() : null].filter(Boolean).join(' · ') })))));
  RP.cur = { manga: id, title: m.title, chapters: j.chapters };
}
// The chapter reader: pages one under another, loaded as they come near.
let RPR = null;
async function rpOpenChapter(manga, chapter, title, startPage = 0) {
  closeModal(); rpCloseReader();
  if (RP.cur?.manga !== manga) { try { const j = await api(`/api/repos/reader/manga/${manga}`); RP.cur = { manga, title: j.manga.title, chapters: j.chapters }; } catch (e) { return toast(e.message); } }
  const list = RP.cur.chapters, i = list.findIndex(c => c.id === chapter), ch = list[i] || { name: '' };
  const prev = list[i + 1], next = list[i - 1]; // newest first
  const body = el('div', { class: 'rd-body rp-pages', tabindex: -1 }), pos = el('span', { class: 'rd-pos muted small' });
  const go = c => c && rpOpenChapter(manga, c.id, title, 0);
  const box = el('div', { class: 'rd', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    el('div', { class: 'rd-bar' }, el('button', { class: 'btn ghost small', type: 'button', text: '← Back', title: 'Close (Esc)', onclick: () => rpCloseReader() }),
      el('span', { class: 'rd-title', text: `${title} · ${ch.name}` }),
      el('button', { class: 'icon-btn', type: 'button', text: '‹', title: 'Previous chapter', 'aria-label': 'Previous chapter', disabled: !prev, onclick: () => go(prev) }), pos,
      el('button', { class: 'icon-btn', type: 'button', text: '›', title: 'Next chapter', 'aria-label': 'Next chapter', disabled: !next, onclick: () => go(next) })), body);
  RPR = { box, manga, chapter }; const mine = RPR;
  document.body.append(box); document.body.style.overflow = 'hidden'; body.focus();
  body.append(el('p', { class: 'muted rd-msg', text: 'Loading the chapter from the site…' }));
  let info; try { info = await api(`/api/repos/reader/chapter/${chapter}`); } catch (e) { if (RPR === mine) fillEl(body, el('p', { class: 'error rd-msg', text: e.message })); return; }
  if (RPR !== mine) return;
  const imgs = Array.from({ length: info.pages }, (_, n) => el('img', { class: 'rp-page', alt: `Page ${n + 1}`, loading: 'lazy', decoding: 'async', 'data-n': n, src: `/api/repos/reader/page/${chapter}/${n}`, onload: e => e.target.classList.add('ok') }));
  fillEl(body, imgs, next ? el('button', { class: 'btn primary rp-next', type: 'button', text: `Next: ${next.name} ›`, onclick: () => go(next) }) : el('p', { class: 'muted rd-msg', text: 'That’s the newest chapter.' }));
  let cur = 0, saveT;
  const report = () => api('/api/repos/reader/progress', { method: 'POST', body: { manga, chapter, page: cur, title, chapterName: ch.name } }).catch(() => {});
  const obs = new IntersectionObserver(es => { for (const e of es) if (e.isIntersecting) { cur = +e.target.dataset.n; pos.textContent = `${cur + 1} / ${info.pages}`; } clearTimeout(saveT); saveT = setTimeout(report, 1500); }, { root: body, threshold: 0.5 });
  imgs.forEach(im => obs.observe(im)); RPR.obs = obs; pos.textContent = `1 / ${info.pages}`; report();
  if (startPage > 0 && imgs[startPage]) setTimeout(() => imgs[startPage].scrollIntoView(), 50);
  RPR.keys = ev => { if (ev.key === 'Escape') rpCloseReader(); else if (ev.key === 'ArrowRight' && ev.altKey) go(next); else if (ev.key === 'ArrowLeft' && ev.altKey) go(prev); };
  document.addEventListener('keydown', RPR.keys);
}
function rpCloseReader() {
  if (!RPR) return;
  RPR.obs?.disconnect(); if (RPR.keys) document.removeEventListener('keydown', RPR.keys);
  RPR.box.remove(); RPR = null; document.body.style.overflow = '';
  if (state.view === 'repos' && RP.tab === 'read') render();
}

// ---------------- Settings → Repositories (admins) ----------------
const rpSetBody = el('div', { class: 'rp-setbody' }); // the heading stays put: Settings pages and openSettingsAt hold on to it
const rpBox = el('section', { id: 'repoSettings', class: 'm-section admin-only' }, el('h3', { text: 'Repositories' }), rpSetBody);
(function () { const h = [...document.querySelectorAll('#settings h3')].find(x => /^Movie & show info$/.test(x.textContent.trim())); (h?.parentNode || $('#settings')).insertBefore(rpBox, h || null); })();
async function renderRepoSettings() {
  await loadRepos(); if (!RP.allowed) return;
  const url = el('input', { type: 'url', placeholder: 'https://… repository address', 'aria-label': 'Repository address', required: true });
  const st = RP.reader || {};
  const pct = st.phase === 'downloading' ? ` ${Math.round((st.progress || 0) * 100)}%` : '';
  const readerLine = { none: 'Not set up.', downloading: 'Downloading…' + pct, unpacking: 'Unpacking…', ready: 'Set up (starts when someone opens 📖 Read, stops after 20 idle minutes).', starting: 'Starting…', running: 'Running.', error: '⚠ ' + (st.error || 'Something went wrong.') }[st.phase] || '';
  fillEl(rpSetBody,
    el('p', { class: 'muted small', text: 'Add repositories people publish online: Mihon / Tachiyomi and Aniyomi extension repositories, F-Droid repositories, or a GitHub project (its releases). Everyone except kids, guests and restricted accounts can browse them under 📦 Repositories and download their files; entries marked adult stay behind the Adult lock. Lists are only read when added or refreshed.' }),
    ...RP.repos.map(r => el('div', { class: 'row rp-set' }, el('span', { class: 'small' }, el('b', { text: r.name }), ` · ${r.kindLabel} · ${r.count} entries`, r.error ? el('span', { class: 'error', text: ' ⚠ ' + r.error }) : null, el('br'), el('span', { class: 'muted', text: r.url })),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Refresh', onclick: rpAct(async () => { await api(`/api/repos/${r.id}/refresh`, { method: 'POST', body: {} }); toast('Refreshed'); }, renderRepoSettings) }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: rpAct(async () => { if (!confirm(`Remove ${r.name}? Files already saved from it stay.`)) return; await api(`/api/repos/${r.id}`, { method: 'DELETE' }); toast('Removed'); }, renderRepoSettings) }))),
    el('form', { class: 'row', onsubmit: rpAct(async () => { const v = url.value.trim(); if (!v) return; toast('Reading the repository…'); const j = await api('/api/repos', { method: 'POST', body: { url: v } }); toast(`${j.repo.name} added (${j.repo.count} entries)`); }, renderRepoSettings) },
      url, el('button', { class: 'btn small', text: 'Add repository' })),
    el('h4', { text: '📖 The reader' }),
    el('p', { class: 'muted small', text: 'The reader reads what Mihon / Tachiyomi extensions offer (pages are fetched from each site only when someone opens them). Extensions are Android code, so they run in Suwayomi, a free helper program (Suwayomi-Server ' + (st.version || '') + ', about ' + (st.downloadMB || 344) + ' MB from its official GitHub release, checked before it’s used). It only listens on this PC, behind a password the app makes each time.' }),
    el('p', { class: 'small rp-warn', text: '⚠ Every extension you add to the reader is someone else’s code running on this PC with your Windows account’s access. Add only extensions you trust. Many sites in these repositories publish manga without the publishers’ permission; what you read is your responsibility.' }),
    el('p', { class: 'small', text: 'Status: ' + readerLine }),
    el('div', { class: 'row-btns' },
      !st.installed && !['downloading', 'unpacking'].includes(st.phase) ? el('button', { class: 'btn primary small', type: 'button', text: `Set up the reader (download ${st.downloadMB || 344} MB)`, onclick: rpAct(async () => { RP.reader = await api('/api/repos/reader/install', { method: 'POST', body: {} }); rpWatchInstall(); }, renderRepoSettings) }) : null,
      st.running ? el('button', { class: 'btn ghost small', type: 'button', text: 'Stop it now', onclick: rpAct(async () => { RP.reader = await api('/api/repos/reader/stop', { method: 'POST', body: {} }); RP.read.sources = null; }, renderRepoSettings) }) : null,
      st.installed ? el('button', { class: 'btn ghost small', type: 'button', text: 'Remove the reader', onclick: rpAct(async () => { if (!confirm('Remove the reader and everything in it (its extensions and what it has stored)? It can be set up again later.')) return; RP.reader = await api('/api/repos/reader/remove', { method: 'POST', body: {} }); RP.read.sources = null; toast('Reader removed'); }, renderRepoSettings) }) : null));
}
let rpInstallT;
function rpWatchInstall() {
  clearTimeout(rpInstallT);
  rpInstallT = setTimeout(async () => {
    try { RP.reader = await api('/api/repos/reader/status'); } catch { return; }
    if ($('#settings')?.open) renderRepoSettings();
    if (['downloading', 'unpacking'].includes(RP.reader.phase)) rpWatchInstall();
    else { toast(RP.reader.phase === 'ready' ? 'The reader is set up' : RP.reader.error || 'Setup stopped'); rpNav(); }
  }, 1500);
}

// ---------------- hooks ----------------
{
  const special = renderSpecialView;
  renderSpecialView = function () {
    if (state.view !== 'repos' || rpOnTv()) return special();
    $('#empty').classList.add('hidden'); state.list = [];
    $('#grid').className = 'stats-wrap'; $('#grid').append(reposView());
    return true;
  };
  const side = renderSidebar; renderSidebar = function (...a) { const r = side.apply(this, a); rpNav(); return r; };
  const sets = openSettings; openSettings = async function (...a) { const r = await sets.apply(this, a); if (isAdminUser() && !rpOnTv()) renderRepoSettings(); return r; };
  const start = onAppStart; onAppStart = async function () { await start(); await loadRepos(); };
  const out = signOut; signOut = async function (...a) { rpCloseReader(); Object.assign(RP, { allowed: false, repos: [], loaded: false, list: null, reader: null }); RP.read = { ...RP.read, sources: null, mangas: [] }; return out.apply(this, a); };
  const unlock = unlockAdult; unlockAdult = async function (...a) { const r = await unlock.apply(this, a); if (r) { RP.read.sources = null; RP.read.mangas = []; loadRepos(); } return r; };
  const lock = lockAdult; lockAdult = async function (...a) { rpCloseReader(); closeModal(); const r = await lock.apply(this, a); RP.read.sources = null; RP.read.mangas = []; loadRepos(); return r; };
}
