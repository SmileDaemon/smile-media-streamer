'use strict';
// More library and player tools (loaded after library.js; server side is lib/encoder-extras.js):
//  1  nudge one episode's detected intro / credits        21  💬 Find a line (search inside subtitles)
//  9  🧩 Missing episodes overview (all shows)             22  📷 screenshot / clip / GIF from the player
// 10  sound badges and filters (is:5.1, is:atmos, audio:dts)  23  adaptive quality for phones (HLS)
// 32  rename files to a standard pattern                  33  chapter editor
// Wraps existing global functions instead of editing them (see MAINTAINING.md → "Watching extras").

const X = { settings: null, client: null, missing: null };
const xEditor = () => state.account && state.account.role !== 'restricted';
const xGet = id => state.byId.get(id);

// ======================= 10. sound badges + filters =======================
function audioBadge(v) {
  const a = v.q?.a; if (!a) return null;
  const txt = a.atmos ? 'Atmos' : a.fmt === 'DTS:X' ? 'DTS:X' : a.ch === '7.1' || a.ch === '5.1' ? a.ch : null;
  return txt ? el('span', { class: 'q-badge x-audio', title: [a.fmt, a.ch, a.atmos ? 'Dolby Atmos' : null].filter(Boolean).join(' · '), text: txt }) : null;
}
const _xDecorate = decorateCard;
decorateCard = function (card, th, v) { _xDecorate(card, th, v); const b = audioBadge(v); if (b) th.append(b); };
// is:5.1  is:7.1  is:stereo  is:mono  is:surround  is:atmos  is:dtsx  audio:dts / truehd / aac / dd+ / eac3 / flac …
function audioTerm(v, t) {
  const a = v.q?.a;
  if (/^is:(5\.1|7\.1|stereo|2\.0|mono|surround|atmos|dtsx|dts:x)$/.test(t)) {
    if (!a) return false;
    const k = t.slice(3);
    return { '5.1': a.ch === '5.1', '7.1': a.ch === '7.1', stereo: a.ch === '2.0', '2.0': a.ch === '2.0', mono: a.ch === '1.0', surround: a.ch === '5.1' || a.ch === '7.1', atmos: !!a.atmos, dtsx: a.fmt === 'DTS:X', 'dts:x': a.fmt === 'DTS:X' }[k];
  }
  if (t.startsWith('audio:')) {
    if (!a) return false;
    const want = t.slice(6).replace(/[^a-z0-9+]/g, '').replace(/^eac3$|^ddp$|^ddplus$/, 'dd+').replace(/^ac3$/, 'dd').replace(/^dolbydigital$/, 'dd');
    const have = [a.fmt, a.codec].map(s => String(s || '').toLowerCase().replace(/[^a-z0-9+]/g, ''));
    return have.some(h => h === want || h.startsWith(want)) || (want === 'atmos' && a.atmos);
  }
  return undefined;
}
const _xSearch = searchMatch;
searchMatch = function (v, terms) {
  const rest = [];
  for (const raw of terms) {
    const neg = raw.startsWith('-') && raw.length > 1, t = neg ? raw.slice(1) : raw;
    const r = audioTerm(v, t);
    if (r === undefined) { rest.push(raw); continue; }
    if (neg ? r : !r) return false;
  }
  return _xSearch(v, rest);
};

// ======================= sidebar views: Find a line, Missing episodes =======================
function xNav() {
  const nav = $('#views'); if (!nav) return;
  const add = (key, label) => {
    let a = nav.querySelector(`[data-x="${key}"]`);
    if (!a) { a = el('a', { 'data-x': key, onclick: () => { state.view = key; state.group = null; state.folder = null; closeSidebar(); render(); } }, el('span', { text: label })); nav.append(a); }
    a.classList.toggle('active', state.view === key);
  };
  add('subsearch', '💬 Find a line');
  add('missing', '🧩 Missing episodes');
}
const _xRenderSidebar = renderSidebar;
renderSidebar = function (...a) { const r = _xRenderSidebar.apply(this, a); xNav(); return r; };
const _xSpecial = renderSpecialView;
renderSpecialView = function () {
  if (state.view === 'subsearch') return renderSubSearch();
  if (state.view === 'missing') return renderMissingAll();
  return _xSpecial();
};
function xPage(title, ...kids) {
  $('#empty').classList.add('hidden'); state.list = [];
  $('#grid').className = 'stats-wrap';
  $('#grid').append(el('div', { class: 'device-view x-page' }, el('div', { class: 'section-head' }, el('h3', { text: title })), ...kids));
}

// ---- 21. find a line ----
let xSubQ = '', xSubT = null;
function renderSubSearch() {
  const out = el('div', { class: 'x-results' }), info = el('p', { class: 'muted small' });
  const input = el('input', { type: 'search', class: 'x-subq', placeholder: 'A line you remember, e.g. “I’ll be back”', value: xSubQ, autocomplete: 'off' });
  const go = async () => {
    xSubQ = input.value.trim();
    if (xSubQ.length < 2) { out.replaceChildren(); info.textContent = 'Type at least two letters.'; return; }
    info.textContent = 'Searching…';
    let r; try { r = await api(`/api/subsearch?q=${encodeURIComponent(xSubQ)}`); } catch (e) { info.textContent = e.message; return; }
    const byVid = new Map(); for (const x of r.results) if (xGet(x.id)) (byVid.get(x.id) || byVid.set(x.id, []).get(x.id)).push(x);
    info.textContent = `${r.results.length ? `${r.results.length} line${r.results.length > 1 ? 's' : ''} in ${byVid.size} video${byVid.size > 1 ? 's' : ''}` : 'No matching lines'}. ${r.indexed} video${r.indexed === 1 ? ' has' : 's have'} searchable subtitles${r.running ? ` (still reading: ${r.running.done} of ${r.running.total})` : ''}.${r.embedded ? '' : ' Subtitles inside video files are only searched when an admin turns that on in Settings.'}`;
    const mark = text => { const i = text.toLowerCase().indexOf(xSubQ.toLowerCase()); return i < 0 ? text : [text.slice(0, i), el('mark', { text: text.slice(i, i + xSubQ.length) }), text.slice(i + xSubQ.length)]; };
    out.replaceChildren(...[...byVid].map(([id, lines]) => { const v = xGet(id); return el('div', { class: 'x-hit' },
      el('div', { class: 'x-hit-head' }, el('b', { text: v.title }), el('span', { class: 'muted small', text: ` ${[v.series, v.parsed?.season != null ? `S${pad2(v.parsed.season)}E${pad2(v.parsed.episode ?? 0)}` : null].filter(Boolean).join(' · ')}` })),
      ...lines.map(x => el('button', { class: 'x-line', type: 'button', title: 'Play from here', onclick: () => { state.resumeAt = Math.max(0, x.t - 2); v.position = state.resumeAt; openPlayer(v, false); } },
        el('span', { class: 'x-time', text: fmtTime(x.t) }), el('span', {}, mark(x.text))))); }));
  };
  input.addEventListener('input', () => { clearTimeout(xSubT); xSubT = setTimeout(go, 350); });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { clearTimeout(xSubT); go(); } });
  xPage('Find a line', el('p', { class: 'muted small', text: 'Searches the subtitles of your videos and jumps straight to the moment.' }), input, info, out);
  setTimeout(() => input.focus(), 50);
  if (xSubQ) go();
  return true;
}

// ---- 9. missing episodes across all shows ----
async function renderMissingAll() {
  const box = el('div', {}, el('p', { class: 'muted', text: 'Loading…' }));
  xPage('Missing episodes', box);
  let r; try { r = X.missing = await api('/api/library/missing-all'); } catch (e) { box.replaceChildren(el('p', { class: 'error', text: e.message })); return true; }
  const refresh = el('button', { class: 'btn small', type: 'button', disabled: !!r.running || !xEditor(), text: r.running ? `Checking… ${r.running.done} of ${r.running.total}` : 'Check all shows now',
    onclick: async () => { try { await api('/api/library/missing-all', { method: 'POST', body: {} }); toast('Checking every show… this takes a while for a big library.'); setTimeout(() => state.view === 'missing' && render(), 1500); } catch (e) { toast(e.message); } } });
  const shows = r.shows.filter(s => s.missingTotal > 0).sort((a, b) => b.missingTotal - a.missingTotal);
  const complete = r.shows.filter(s => s.missingTotal === 0).length, other = r.shows.filter(s => s.unsupported || s.error);
  fillEl(box,
    el('div', { class: 'row-btns' }, refresh),
    el('p', { class: 'muted small', text: r.at ? `Last checked ${new Date(r.at).toLocaleString()}: ${shows.length} show${shows.length === 1 ? '' : 's'} with gaps, ${complete} complete${other.length ? `, ${other.length} couldn’t be checked` : ''}. Episode lists from TMDB, and AniList for anime.` : 'Not checked yet. It also refreshes by itself once a week.' }),
    ...shows.map(s => el('details', { class: 'l-season' },
      el('summary', {}, el('b', { text: s.name }), ` · ${s.missingTotal} missing`, el('span', { class: 'muted small', text: ` (${s.source === 'anilist' ? 'AniList' : 'TMDB'})` })),
      ...s.seasons.filter(x => x.missing.length).map(x => el('div', { class: 'small' }, el('b', { text: `Season ${x.season}: ` }),
        x.missing.slice(0, 60).map(e => `E${pad2(e.episode)}${e.name ? ` ${e.name}` : ''}`).join(' · ') + (x.missing.length > 60 ? ` … and ${x.missing.length - 60} more` : ''),
        x.next ? el('span', { class: 'muted', text: ` · next airs ${x.next}` }) : null)),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Open show', onclick: () => { const v = xGet(s.ids[0]); if (v?.groupKey) { state.group = v.groupKey; state.view = 'shows'; render(); } } }))),
    other.length ? el('details', { class: 'l-season' }, el('summary', { class: 'muted', text: `${other.length} show${other.length > 1 ? 's' : ''} couldn’t be checked` }),
      el('ul', { class: 'small m-list' }, other.map(s => el('li', { text: `${s.name}: ${s.reason || s.error}` })))) : null);
  return true;
}

// ======================= show page: rename, intros tonight =======================
const _xRender = render;
render = function (...a) {
  const r = _xRender.apply(this, a);
  const g = state.group && state.groups.get(state.group);
  const bar = $('#grid .l-showbar');
  if (g?.type === 'show' && bar && !bar.querySelector('.x-showbtns')) {
    bar.append(el('span', { class: 'x-showbtns' },
      xEditor() && state.tools.ffmpeg && g.items.length > 1 ? el('button', { class: 'btn small ghost', type: 'button', text: '🌙 Find intros tonight', title: 'Listen for the intro and credits of every episode overnight', onclick: async () => {
        try { await api('/api/maint/night/add', { method: 'POST', body: { id: g.items[0].id, kind: 'intro', ids: g.items.map(x => x.id) } }); toast('Added to tonight’s list'); } catch (e) { toast(e.message); } } }) : null,
      isAdminUser() ? el('button', { class: 'btn small ghost', type: 'button', text: '✎ Rename files…', onclick: () => renameDialog(g.items.map(x => x.id)) }) : null));
  }
  xNav();
  return r;
};
// bulk bar: rename the selected videos
(function () {
  const bulk = $('#bulkClear'); if (!bulk) return;
  bulk.parentNode.insertBefore(el('button', { class: 'btn ghost small admin-only', id: 'bulkRename', type: 'button', text: 'Rename files…', onclick: () => renameDialog([...state.selected]) }), bulk);
})();

// ======================= 32. rename =======================
async function renameDialog(ids) {
  if (!ids.length) return toast('Choose some videos first.');
  const body = el('div', {}, el('p', { class: 'muted', text: 'Working out the new names…' }));
  modal('Rename files', body);
  let r; try { r = await api('/api/library/rename/preview', { method: 'POST', body: { ids } }); } catch (e) { body.replaceChildren(el('p', { class: 'error', text: e.message })); return; }
  if (!r.plan.length) { body.replaceChildren(el('p', { text: 'They already have standard names. 👍' })); return; }
  const ok = r.plan.filter(x => !x.conflict).length;
  body.replaceChildren(
    el('p', { class: 'small', text: 'Episodes become “Show - S01E02 - Title”, movies “Title (Year)”. Subtitle files next to them are renamed too, and tags, history and thumbnails stay with each video.' }),
    el('div', { class: 'x-rename' }, r.plan.map(x => el('div', { class: 'x-rn' + (x.conflict ? ' conflict' : '') },
      el('div', { class: 'muted small', text: x.from }), el('div', { text: `→ ${x.to}${x.conflict ? '  (a file with that name exists: skipped)' : ''}` })))),
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary', type: 'button', disabled: !ok, text: `Rename ${ok} file${ok === 1 ? '' : 's'}`, onclick: async e => {
        e.target.disabled = true; e.target.textContent = 'Renaming…';
        try { const a = await api('/api/library/rename/apply', { method: 'POST', body: { ids } }); $('#modal').close(); toast(`Renamed ${a.renamed} file${a.renamed === 1 ? '' : 's'}${a.errors.length ? ` (${a.errors.length} skipped)` : ''}`); state.selected?.clear?.(); await loadVideos(); }
        catch (er) { toast(er.message); e.target.disabled = false; }
      } }),
      el('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: () => $('#modal').close() })));
}

// ======================= 33. chapter editor =======================
const _xDetails = renderDetailsExtras;
renderDetailsExtras = function (v) {
  _xDetails(v);
  const acts = document.querySelector('#detailsHero .d-actions'); if (!acts) return;
  let b = acts.querySelector('.x-chapters');
  if (!b) acts.append(b = el('button', { class: 'btn big ghost x-chapters', type: 'button', text: '📑 Chapters' }));
  b.classList.toggle('hidden', !xEditor());
  b.onclick = () => chapterEditor(v);
  // more "tonight" jobs next to the ones maintenance.js adds
  const tonight = document.querySelector('#dExtra .m-tonight');
  if (tonight && !tonight.querySelector('.x-tn')) {
    const add = async kind => { try { await api('/api/maint/night/add', { method: 'POST', body: { id: v.id, kind } }); toast('Added to tonight’s list'); } catch (e) { toast(e.message); } };
    tonight.append(el('button', { class: 'btn ghost small x-tn', type: 'button', text: 'Seek previews', title: 'Make the seek-bar preview pictures overnight', onclick: () => add('storyboard') }),
      el('button', { class: 'btn ghost small x-tn', type: 'button', text: 'Quality check', title: 'Read the picture and sound details again', onclick: () => add('quality') }));
  }
};
const parseTime = s => { const p = String(s).trim().split(':').map(Number); if (p.some(n => !isFinite(n))) return NaN; return p.reduce((a, n) => a * 60 + n, 0); };
async function chapterEditor(v) {
  const body = el('div', {}, el('p', { class: 'muted', text: 'Loading…' }));
  modal(`Chapters: ${v.title}`, body);
  let c; try { c = await api(`/api/videos/${v.id}/chapters`); } catch (e) { body.replaceChildren(el('p', { class: 'error', text: e.message })); return; }
  let rows = c.chapters.map(x => ({ start: x.start, title: x.title }));
  const list = el('div', { class: 'x-chapter-list' }), msg = el('div', { class: 'error' });
  const draw = () => list.replaceChildren(...rows.map((r, i) => el('div', { class: 'x-ch' },
    el('input', { class: 'x-ch-time', value: fmtTime(r.start) || '0:00', title: 'Start (h:mm:ss or m:ss)', onchange: e => { const t = parseTime(e.target.value); if (isFinite(t)) r.start = t; else e.target.value = fmtTime(r.start) || '0:00'; } }),
    el('input', { class: 'x-ch-title', value: r.title, placeholder: `Chapter ${i + 1}`, oninput: e => { r.title = e.target.value; } }),
    el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Remove', onclick: () => { rows.splice(i, 1); draw(); } }))));
  draw();
  const playing = state.current?.id === v.id;
  fillEl(body,
    el('p', { class: 'muted small', text: c.edited ? 'These chapters were edited here (the file itself is unchanged).' : c.fromFile.length ? 'These are the chapters inside the file. Changes are saved in the app; the file stays as it is unless an admin writes them into it.' : 'This video has no chapters yet.' }),
    list,
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn small', type: 'button', text: playing ? '+ Add at the current moment' : '+ Add chapter', onclick: () => { const t = playing ? pTime() : (rows.at(-1)?.start ?? -300) + 300; rows.push({ start: Math.max(0, t), title: '' }); rows.sort((a, b) => a.start - b.start); draw(); } })),
    msg,
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => { try { await api(`/api/videos/${v.id}/chapters`, { method: 'PUT', body: { chapters: rows } }); toast('Chapters saved'); $('#modal').close(); renderDetailsExtras(v); } catch (e) { msg.textContent = e.message; } } }),
      c.edited ? el('button', { class: 'btn ghost', type: 'button', text: 'Use the file’s chapters', onclick: async () => { try { await api(`/api/videos/${v.id}/chapters`, { method: 'DELETE' }); toast('Back to the file’s chapters'); $('#modal').close(); } catch (e) { msg.textContent = e.message; } } }) : null,
      isAdminUser() && c.edited ? el('button', { class: 'btn ghost', type: 'button', text: 'Write into the file…', title: 'Copies the file with these chapters (no re-encoding) and replaces it', onclick: async e => {
        if (!confirm('Write these chapters into the video file itself? The file is copied with the new chapters (no quality loss) and then replaced.')) return;
        e.target.disabled = true; e.target.textContent = 'Writing…';
        try { await api(`/api/videos/${v.id}/chapters/write`, { method: 'POST', body: {} }); toast('Chapters written into the file'); } catch (er) { msg.textContent = er.message; } finally { e.target.disabled = false; e.target.textContent = 'Write into the file…'; }
      } }) : null));
}

// ======================= 1. nudge detected markers =======================
function addNudgeItem() {
  const menu = $('#pMarkersMenu'); if (!menu || menu.querySelector('[data-nudge]')) return;
  menu.append(el('button', { type: 'button', 'data-nudge': '1', text: '⏱ Adjust this episode’s markers…', onclick: e => { e.stopPropagation(); menu.classList.add('hidden'); nudgeDialog(); } }));
}
function nudgeDialog() {
  const v = state.current; if (!v) return;
  if (!xEditor()) return toast('Your account can’t change shared details.');
  const live = xGet(v.id) || v, d = video.duration || v.duration || 0;
  const mk = live.marks || {};
  const vals = { introStart: mk.intro?.start ?? null, introEnd: mk.intro?.end ?? null, credits: mk.credits ?? null };
  const msg = el('div', { class: 'error' }), rowsBox = el('div', { class: 'x-nudge' });
  const row = (key, label) => {
    const val = el('b', { class: 'x-nv', text: vals[key] == null ? '—' : fmtTime(vals[key]) });
    const set = t => { vals[key] = t == null ? null : Math.max(0, Math.min(d || Infinity, +t.toFixed(1))); val.textContent = vals[key] == null ? '—' : `${fmtTime(vals[key])}${vals[key] % 1 ? ` (+${(vals[key] % 1).toFixed(1)}s)` : ''}`; };
    set(vals[key]);
    const nb = n => el('button', { class: 'btn ghost small', type: 'button', text: (n > 0 ? '+' : '') + n + 's', onclick: () => set((vals[key] ?? pTime()) + n) });
    return el('div', { class: 'x-nrow' }, el('span', { class: 'x-nl', text: label }), val, nb(-5), nb(-1), nb(1), nb(5),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Now', title: 'Use the current moment', onclick: () => set(pTime()) }),
      el('button', { class: 'btn ghost small', type: 'button', text: '▶', title: 'Jump there to check', onclick: () => { if (vals[key] != null) pSeek(Math.max(0, vals[key] - 2)); } }));
  };
  rowsBox.append(row('introStart', 'Intro starts'), row('introEnd', 'Intro ends'), row('credits', 'Credits start'));
  modal('Adjust this episode’s markers', el('p', { class: 'muted small', text: 'Moves the detected intro and credits for this episode only, a few seconds at a time. ▶ jumps there so you can check.' }), rowsBox, msg,
    el('div', { class: 'row-btns' },
      el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
        const body = { intro: vals.introStart != null && vals.introEnd != null ? { start: vals.introStart, end: vals.introEnd } : null, credits: vals.credits };
        try { const r = await api(`/api/videos/${v.id}/marks`, { method: 'PATCH', body }); live.marks = r.marks; if (v !== live) v.marks = r.marks; toast('Markers saved for this episode'); $('#modal').close(); }
        catch (e) { msg.textContent = e.message; }
      } }),
      el('button', { class: 'btn ghost', type: 'button', text: 'Cancel', onclick: () => $('#modal').close() })));
}

// ======================= 22. capture =======================
(function addCaptureButton() {
  const anchor = $('#pMark'); if (!anchor) return;
  const menu = el('div', { class: 'pt-menu-list hidden x-capmenu' },
    el('button', { type: 'button', text: '📷 Screenshot (PNG)', onclick: () => doCapture('png') }),
    el('button', { type: 'button', text: '🎬 Clip: next 10 seconds', onclick: () => doCapture('clip', 10) }),
    el('button', { type: 'button', text: '🎬 Clip: next 30 seconds', onclick: () => doCapture('clip', 30) }),
    el('button', { type: 'button', text: '🖼 GIF: next 5 seconds', onclick: () => doCapture('gif', 5) }));
  const wrap = el('div', { class: 'pt-menu x-capture' }, el('button', { class: 'icon-btn', type: 'button', title: 'Save a screenshot or a clip', text: '📷', onclick: e => { e.stopPropagation(); menu.classList.toggle('hidden'); } }), menu);
  anchor.after(wrap);
  document.addEventListener('click', e => { if (!wrap.contains(e.target)) menu.classList.add('hidden'); });
})();
async function doCapture(kind, len) {
  const v = state.current; if (!v) return;
  $('.x-capmenu')?.classList.add('hidden');
  if (!state.tools.ffmpeg) return toast('Needs ffmpeg (Settings → Tools).');
  const at = pTime();
  toast(kind === 'png' ? 'Saving the screenshot…' : `Saving a ${len}-second ${kind === 'gif' ? 'GIF' : 'clip'}…`);
  try {
    const r = await api(`/api/videos/${v.id}/capture`, { method: 'POST', body: { at, kind, len } });
    document.querySelector('.x-captured')?.remove();
    const box = el('div', { class: 'w-handoff x-captured', role: 'status' },
      el('div', {}, el('b', { text: 'Saved' }), el('div', { class: 'muted small', text: r.name })),
      window.desktop?.showInFolder ? el('button', { class: 'btn small', type: 'button', text: 'Show in folder', onclick: () => window.desktop.showInFolder(r.file) })
        : el('a', { class: 'btn small', href: r.url, download: r.name, text: 'Download' }),
      el('button', { class: 'icon-btn', type: 'button', text: '✕', onclick: () => box.remove() }));
    document.body.append(box); setTimeout(() => box.remove(), 20000);
  } catch (e) { toast(e.message); }
}

// ======================= 23. adaptive quality (HLS) for phones =======================
// 'auto': on phones that play HLS themselves, when connected through Tailscale (usually mobile data / away from home)
const xCanHls = () => !!document.createElement('video').canPlayType('application/vnd.apple.mpegurl');
window.streamUrlFor = v => {
  const pref = store.get('adaptive', 'auto');
  if (pref === 'off' || !xCanHls() || !v || P.mode !== 'native') return null;
  if (pref === 'auto' && !(X.client?.tailscale && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent))) return null;
  return `/api/hls/${v.id}/master.m3u8`;
};

// ======================= Settings: these tools =======================
const xSet = el('div'), xAdapt = el('div');
(function injectSettings() {
  const anchor = $('#librarySections') || $('#maintSections');
  const parent = anchor?.parentNode || document.querySelector('#settings');
  // "Streaming on mobile data" is for everyone, so it goes just before the admin-only block (like #notifySections in
  // library.js); settings-pages.js shows it under Other devices. The admin tools stay in #encoderSections.
  const adapt = el('section', { id: 'adaptSection', class: 'm-section' }, el('h3', { text: 'Streaming on mobile data' }), xAdapt);
  const adminBlock = anchor?.closest('.admin-only');
  if (adminBlock) adminBlock.parentNode.insertBefore(adapt, adminBlock); else parent.insertBefore(adapt, anchor || null);
  parent.insertBefore(el('div', { id: 'encoderSections' },
    el('section', { class: 'm-section admin-only' }, el('h3', { text: 'Intros, subtitle search and captures' }), xSet)), anchor || null);
})();
const _xOpenSettings = openSettings;
openSettings = async function (...a) {
  const r = await _xOpenSettings.apply(this, a);
  renderAdaptSettings(); if (isAdminUser()) renderXSettings();
  return r;
};
function renderAdaptSettings() {
  const pref = store.get('adaptive', 'auto');
  const opt = (val, text) => el('option', { value: val, selected: pref === val, text });
  fillEl(xAdapt,
    el('label', { class: 'field' }, 'Adaptive quality (this device)',
      el('select', { class: 'series-input', onchange: e => { store.set('adaptive', e.target.value); toast('Saved: used from the next video'); } },
        opt('auto', 'Automatic: on phones connected through Tailscale'), opt('on', 'Always (when this device supports it)'), opt('off', 'Off: always the original file'))),
    el('p', { class: 'muted small', text: xCanHls() ? 'Picks 1080p, 720p or 480p as the connection allows, so videos keep playing on a slow or mobile connection. The PC converts each few seconds as they’re needed.' : 'This browser can’t play adaptive streams by itself (phones and Safari can), so it always gets the original file.' }));
}
async function renderXSettings() {
  let s; try { s = X.settings = await api('/api/extras2/settings'); } catch (e) { xSet.textContent = e.message; return; }
  const upd = async body => { try { X.settings = await api('/api/extras2/settings', { method: 'POST', body }); toast('Saved'); renderXSettings(); } catch (e) { toast(e.message); } };
  const dir = el('input', { value: s.capturesDir || '', placeholder: s.defaultCapturesDir });
  fillEl(xSet,
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.autoIntro, onchange: e => upd({ autoIntro: e.target.checked }) }), ' Find intros and credits by themselves when new episodes arrive'),
    el('p', { class: 'muted small', text: 'Needs at least two episodes of the show. You can still start it by hand from the player’s Intro… menu, or add it to tonight’s list from a show’s page.' }),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.subEmbedded, onchange: e => upd({ subEmbedded: e.target.checked }) }), ' “Find a line” also reads subtitles inside video files'),
    el('p', { class: 'muted small', text: `Subtitle files next to videos and downloaded ones are always searchable. Reading the ones inside MKV/MP4 files goes through each file once (slow for a big library).${s.subIndex ? ` Reading now: ${s.subIndex.done} of ${s.subIndex.total}.` : ''}` }),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); upd({ capturesDir: dir.value }); } },
      el('span', { class: 'small', text: 'Screenshots and clips go to' }), dir,
      window.desktop?.pickFolders ? el('button', { class: 'btn ghost small', type: 'button', text: 'Browse…', onclick: async () => { const p = await window.desktop.pickFolders(); if (p?.[0]) { dir.value = p[0]; upd({ capturesDir: p[0] }); } } }) : null,
      el('button', { class: 'btn small', text: 'Save' })));
}

// ======================= events + start =======================
const _xConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _xConnect();
  if (had || !events) return;
  events.addEventListener('missing', e => { const d = JSON.parse(e.data); if (d.done && state.view === 'missing') render(); });
  events.addEventListener('introdetect', e => { const d = JSON.parse(e.data); if (d.done && d.marks) for (const [id, mk] of Object.entries(d.marks)) { const v = xGet(id); if (v) v.marks = mk; } });
};
const _xAppStart = onAppStart;
onAppStart = async function () {
  await _xAppStart();
  try { X.client = (await api('/api/status')).client; } catch {}
  addNudgeItem();
  xNav();
};
