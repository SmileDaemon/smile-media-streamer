'use strict';
// 🎵 Music (server side: lib/music.js). Sidebar → 🎵 Music: Albums (cover grid), Artists, Songs, Genres and Playlists,
// and the top search finds albums, artists and songs. The player bar at the bottom keeps playing while you browse:
// a queue (Play next / Add to queue), shuffle and repeat, the next song preloaded in a second <audio> so songs follow
// on with no gap, media keys and the taskbar buttons on the desktop, lock-screen / headphone controls on phones
// (the browser's Media Session, and the phone apps' bridge: window.android.playerState with kind 'music'). Songs a
// player can't play are asked for as MP3 (/convert) when the PC has ffmpeg. Long tracks keep each person's place.
// Settings → Music (admin): the folders. Music isn't offered on TV.
const MU = { tracks: [], byId: new Map(), albums: new Map(), artists: new Map(), genres: new Map(), lists: [], users: [], me: { plays: {}, pos: {} },
  loaded: false, tab: store.get('muTab', 'albums'), page: null, sort: store.get('muSort', 'title'), shown: 300, long: 900 };
const muOnTv = () => !!window.androidApp?.tv;
const muCover = a => a?.c ? `/api/music/cover/${a.id}?${a.c}` : '';
const muArtist = t => t.a.length ? t.a.join(', ') : MU.albums.get(t.al)?.a || 'Unknown artist';
const muPlays = id => MU.me.plays[id]?.[0] || 0;
const muHit = (q, ...s) => norm(s.join(' ')).includes(q);
const muShuffled = l => { const a = l.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

async function loadMusic() {
  if (muOnTv() || !state.user) return;
  let r; try { r = await api('/api/music'); } catch { return; }
  Object.assign(MU, { tracks: r.tracks, me: r.me || { plays: {}, pos: {} }, canEdit: !!r.canEdit, kid: !!r.kid, convert: !!r.convert, long: r.long || 900, none: !!r.none, admin: r.dirs ? r : null, loaded: true });
  MU.byId = new Map(r.tracks.map(t => [t.id, t]));
  MU.albums = new Map(r.albums.map(a => [a.id, { ...a, tracks: [] }]));
  for (const t of r.tracks) MU.albums.get(t.al)?.tracks.push(t);
  for (const a of MU.albums.values()) {
    a.tracks.sort((x, y) => (x.d || 0) - (y.d || 0) || (x.n ?? 999) - (y.n ?? 999) || x.t.localeCompare(y.t, undefined, { numeric: true }));
    a.du = a.tracks.reduce((s, t) => s + (t.du || 0), 0);
  }
  MU.artists = new Map(); MU.genres = new Map();
  const artist = name => { const k = norm(name); if (!k) return null; let x = MU.artists.get(k); if (!x) MU.artists.set(k, x = { key: k, name, own: new Set(), on: new Set(), tracks: [] }); return x; };
  for (const a of MU.albums.values()) if (!/^(Various Artists|Unknown artist)$/.test(a.a)) artist(a.a)?.own.add(a.id);
  for (const t of r.tracks) {
    for (const n of t.a) { const x = artist(n); if (x) { x.tracks.push(t); x.on.add(t.al); } }
    for (const g of t.g) { const k = norm(g); if (!k) continue; let x = MU.genres.get(k); if (!x) MU.genres.set(k, x = { key: k, name: g, tracks: [], albums: new Set() }); x.tracks.push(t); x.albums.add(t.al); }
  }
  MU.adultSeen = !!state.account?.adultUnlocked;
  if (MP.q.length) { // songs that went away (deleted, or the Adult section was locked) leave the queue
    if (!muCurrent()) muStop();
    else { const cur = MP.q[MP.i]; MP.q = MP.q.filter(id => MU.byId.has(id)); MP.i = MP.q.indexOf(cur); if (MP.orig) MP.orig = MP.orig.filter(id => MU.byId.has(id)); MP.next = null; muBar(); }
  }
  muRestore();
  muNav(); if (state.view === 'music') render();
  loadMusicLists();
}
async function loadMusicLists() {
  if (muOnTv() || MU.none) return;
  try { const r = await api('/api/music/playlists'); MU.lists = r.playlists; MU.users = r.users || []; } catch { MU.lists = []; }
  if (state.view === 'music' && (MU.tab === 'playlists' || MU.page?.type === 'playlist')) render();
}
function muNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-music]');
  if (muOnTv() || MU.none || (!MU.tracks.length && !MU.admin)) { a?.remove(); return; }
  if (!a) {
    a = el('a', { 'data-music': '1', onclick: () => { state.view = 'music'; state.group = null; state.folder = null; MU.page = null; closeSidebar(); render(); } }, el('span', { text: '🎵 Music' }), el('span', { class: 'count' }));
    const books = nav.querySelector('[data-books]');
    nav.insertBefore(a, books ? books.nextSibling : [...nav.children].find(x => /Continue watching/.test(x.textContent)) || null);
  }
  a.classList.toggle('active', state.view === 'music');
  a.querySelector('.count').textContent = MU.tracks.length || '';
}

// ---------------- the library ----------------
const muGo = page => { MU.page = page; MU.shown = 300; render(); $('.main')?.scrollTo?.(0, 0); };
function muAlbumCard(a) {
  const open = () => muGo({ type: 'album', id: a.id });
  return el('div', { class: 'mu-card', tabindex: 0, role: 'button', onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); } },
    el('div', { class: 'mu-cover' }, el('span', { class: 'mu-ph', text: '🎵' }), a.c ? el('img', { src: muCover(a), loading: 'lazy', alt: '', onerror: e => e.target.remove() }) : null,
      el('button', { class: 'mu-cardplay', type: 'button', title: 'Play', 'aria-label': `Play ${a.t}`, text: '▶', onclick: e => { e.stopPropagation(); muPlay(a.tracks.map(t => t.id)); } })),
    el('div', { class: 'mu-title', text: a.t }), el('div', { class: 'muted small mu-sub', text: [a.a, a.y].filter(Boolean).join(' · ') }));
}
function muArtistCard(x) {
  const open = () => muGo({ type: 'artist', id: x.key }), a = MU.albums.get([...x.own, ...x.on].find(id => MU.albums.get(id)?.c));
  return el('div', { class: 'mu-card', tabindex: 0, role: 'button', onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); } },
    el('div', { class: 'mu-cover round' }, el('span', { class: 'mu-ph', text: '🎤' }), a ? el('img', { src: muCover(a), loading: 'lazy', alt: '', onerror: e => e.target.remove() }) : null),
    el('div', { class: 'mu-title', text: x.name }), el('div', { class: 'muted small', text: `${x.tracks.length || ''} song${x.tracks.length === 1 ? '' : 's'}`.trim() }));
}
const muAlbumSort = { title: (a, b) => a.t.localeCompare(b.t, undefined, { numeric: true }), artist: (a, b) => a.a.localeCompare(b.a) || (a.y || 0) - (b.y || 0), year: (a, b) => (b.y || 0) - (a.y || 0), added: (a, b) => b.ad - a.ad,
  plays: (a, b) => b.tracks.reduce((s, t) => s + muPlays(t.id), 0) - a.tracks.reduce((s, t) => s + muPlays(t.id), 0) };
const muSongSort = { title: (a, b) => a.t.localeCompare(b.t, undefined, { numeric: true }), artist: (a, b) => muArtist(a).localeCompare(muArtist(b)) || (MU.albums.get(a.al)?.t || '').localeCompare(MU.albums.get(b.al)?.t || '') || (a.n || 0) - (b.n || 0),
  year: (a, b) => (b.y || 0) - (a.y || 0), added: (a, b) => b.ad - a.ad, plays: (a, b) => muPlays(b.id) - muPlays(a.id) };
// A song row: a click plays the list from there; ⋯ has the rest
function muRow(t, list, i, { num, album = true, pl } = {}) {
  const al = MU.albums.get(t.al), cur = muCurrent();
  return el('div', { class: 'mu-row' + (cur?.id === t.id ? ' now' : ''), 'data-song': t.id, tabindex: 0, role: 'button', onclick: e => { if (!e.target.closest('button')) muPlay(list, i); }, onkeydown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) muPlay(list, i); } },
    el('span', { class: 'mu-n muted small', text: num ?? '' }),
    album ? el('span', { class: 'mu-thumb' }, al?.c ? el('img', { src: muCover(al), loading: 'lazy', alt: '', onerror: e => e.target.remove() }) : '🎵') : null,
    el('span', { class: 'mu-rt' }, el('span', { class: 'mu-rtitle', text: t.t }), el('span', { class: 'muted small mu-rsub', text: [muArtist(t), album ? al?.t : null].filter(Boolean).join(' · ') })),
    el('span', { class: 'muted small mu-du', text: t.du ? fmtTime(t.du) : '' }),
    el('button', { class: 'icon-btn mu-more', type: 'button', text: '⋯', title: 'More', 'aria-label': `More for ${t.t}`, onclick: e => { e.stopPropagation(); muMenu(e.currentTarget, t, pl); } }));
}
function muSongList(list, opts = {}) {
  const ids = list.map(t => t.id), shown = Math.min(list.length, opts.all ? list.length : MU.shown);
  const box = el('div', { class: 'mu-list' }, list.slice(0, shown).map((t, i) => muRow(t, ids, i, { num: opts.nums ? (t.n ?? '') : i + 1, ...opts })));
  if (shown < list.length) box.append(el('button', { class: 'btn ghost small mu-moreall', type: 'button', text: `Show more (${list.length - shown} more)`, onclick: () => { MU.shown += 600; render(); } }));
  return box;
}
function muPlayBtns(ids, extra = []) {
  return el('div', { class: 'row-btns mu-btns' },
    el('button', { class: 'btn primary', type: 'button', text: '▶ Play', disabled: !ids.length, onclick: () => muPlay(ids, 0, { shuffle: false }) }),
    el('button', { class: 'btn', type: 'button', text: '🔀 Shuffle', disabled: ids.length < 2, onclick: () => muPlay(ids, null, { shuffle: true }) }),
    el('button', { class: 'btn ghost', type: 'button', text: '＋ Queue', disabled: !ids.length, onclick: () => muEnqueue(ids) }),
    el('button', { class: 'btn ghost', type: 'button', text: '☰ Playlist…', disabled: !ids.length, onclick: () => muAddTo(ids) }), ...extra);
}
function musicView() {
  const box = el('div', { class: 'mu-view' });
  if (!MU.loaded) { box.append(el('p', { class: 'muted', text: 'Loading…' })); return box; }
  const q = norm(state.search);
  if (MU.page && !q) { box.append(muPage()); return box; }
  const tabs = [['albums', 'Albums'], ['artists', 'Artists'], ['songs', 'Songs'], ['genres', 'Genres'], ['playlists', 'Playlists']];
  const sortSel = el('select', { class: 'small-select', title: 'Sort', 'aria-label': 'Sort', onchange: e => { MU.sort = e.target.value; store.set('muSort', MU.sort); render(); } },
    [['title', 'Title A–Z'], ['artist', 'Artist'], ['year', 'Newest first'], ['added', 'Recently added'], ['plays', 'Most played']].map(([k, t]) => el('option', { value: k, text: t })));
  sortSel.value = MU.sort;
  box.append(el('div', { class: 'section-head mu-head' }, el('h3', { text: '🎵 Music' }),
    q ? el('span', { class: 'muted small', text: `Searching for “${state.search}”` }) : tabs.map(([k, t]) => el('button', { class: 'btn small' + (MU.tab === k ? ' primary' : ' ghost'), type: 'button', text: t, onclick: () => { MU.tab = k; store.set('muTab', k); MU.shown = 300; render(); } })),
    !q && ['albums', 'songs'].includes(MU.tab) ? sortSel : null,
    MU.tracks.length && !q ? el('button', { class: 'btn small', type: 'button', text: '🔀 Shuffle all', onclick: () => muPlay(MU.tracks.map(t => t.id), null, { shuffle: true }) }) : null));
  if (!MU.tracks.length) {
    box.append(el('p', { class: 'muted', text: MU.admin ? 'No music yet. Add the folders with your music in Settings → Music.' : 'No music yet.' }),
      MU.admin ? el('button', { class: 'btn primary', type: 'button', text: 'Open Settings → Music', onclick: () => typeof openSettingsAt === 'function' ? openSettingsAt('Music') : openSettings() }) : null);
    return box;
  }
  if (q) { // albums, artists and songs that match
    const albums = [...MU.albums.values()].filter(a => muHit(q, a.t, a.a, a.y || '')).sort(muAlbumSort.title);
    const artists = [...MU.artists.values()].filter(x => muHit(q, x.name)).sort((a, b) => a.name.localeCompare(b.name));
    const songs = MU.tracks.filter(t => muHit(q, t.t, muArtist(t), MU.albums.get(t.al)?.t || '', t.g.join(' '))).sort(muSongSort.title);
    if (!albums.length && !artists.length && !songs.length) box.append(el('p', { class: 'muted', text: 'Nothing matches.' }));
    if (artists.length) box.append(el('h4', { text: 'Artists' }), el('div', { class: 'mu-grid' }, artists.slice(0, 24).map(muArtistCard)));
    if (albums.length) box.append(el('h4', { text: 'Albums' }), el('div', { class: 'mu-grid' }, albums.slice(0, 48).map(muAlbumCard)));
    if (songs.length) box.append(el('h4', { text: `Songs (${songs.length})` }), muSongList(songs));
    return box;
  }
  if (MU.tab === 'albums') box.append(el('div', { class: 'mu-grid' }, [...MU.albums.values()].sort(muAlbumSort[MU.sort] || muAlbumSort.title).map(muAlbumCard)));
  else if (MU.tab === 'artists') box.append(el('div', { class: 'mu-grid' }, [...MU.artists.values()].sort((a, b) => a.name.localeCompare(b.name)).map(muArtistCard)));
  else if (MU.tab === 'songs') box.append(muSongList(MU.tracks.slice().sort(muSongSort[MU.sort] || muSongSort.title)));
  else if (MU.tab === 'genres') box.append(el('div', { class: 'mu-genres' }, [...MU.genres.values()].sort((a, b) => a.name.localeCompare(b.name)).map(g =>
    el('button', { class: 'chip mu-genre', type: 'button', onclick: () => muGo({ type: 'genre', id: g.key }) }, g.name, el('span', { class: 'n', text: g.tracks.length })))),
    MU.genres.size ? null : el('p', { class: 'muted', text: 'No genres in the songs’ tags.' }));
  else box.append(muPlaylistsTab());
  return box;
}
function muPlaylistsTab() {
  const smart = [['recent', '🆕 Recently added'], ['top', '🔥 Most played'], ['last', '🕘 Recently played']];
  return el('div', { class: 'mu-pls' },
    el('div', { class: 'row-btns' }, el('button', { class: 'btn primary small', type: 'button', text: '＋ New playlist', onclick: () => muNewList() })),
    el('div', { class: 'mu-pl-grid' },
      smart.map(([k, t]) => el('button', { class: 'mu-pl smart', type: 'button', onclick: () => muGo({ type: 'smart', id: k }) }, el('b', { text: t }), el('span', { class: 'muted small', text: muSmart(k).length + ' songs' }))),
      MU.lists.map(l => el('button', { class: 'mu-pl', type: 'button', onclick: () => muGo({ type: 'playlist', id: l.id }) }, el('b', { text: l.name }),
        el('span', { class: 'muted small', text: `${l.items.length} song${l.items.length === 1 ? '' : 's'}${l.owner !== state.user ? ` · from ${l.owner}` : Object.keys(l.share || {}).length ? ' · shared' : ''}` })))));
}
function muSmart(k) {
  if (k === 'recent') return MU.tracks.slice().sort((a, b) => b.ad - a.ad).slice(0, 100);
  if (k === 'top') return MU.tracks.filter(t => muPlays(t.id)).sort((a, b) => muPlays(b.id) - muPlays(a.id) || (MU.me.plays[b.id][1] - MU.me.plays[a.id][1])).slice(0, 100);
  return MU.tracks.filter(t => MU.me.plays[t.id]).sort((a, b) => MU.me.plays[b.id][1] - MU.me.plays[a.id][1]).slice(0, 100);
}
function muPage() {
  const pg = MU.page, back = el('button', { class: 'btn ghost small', type: 'button', text: '← Music', onclick: () => muGo(null) });
  const fmtLen = s => s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`;
  if (pg.type === 'album') {
    const a = MU.albums.get(pg.id); if (!a) return el('div', {}, back, el('p', { class: 'muted', text: 'This album is gone.' }));
    const discs = new Set(a.tracks.map(t => t.d || 1)), ids = a.tracks.map(t => t.id), list = el('div', { class: 'mu-list' });
    a.tracks.forEach((t, i) => {
      if (discs.size > 1 && (i === 0 || (a.tracks[i - 1].d || 1) !== (t.d || 1))) list.append(el('div', { class: 'mu-disc muted small', text: `Disc ${t.d || 1}` }));
      list.append(muRow(t, ids, i, { num: t.n ?? '', album: false }));
    });
    const art = MU.artists.get(norm(a.a));
    return el('div', { class: 'mu-page' }, back,
      el('div', { class: 'mu-hero' }, el('div', { class: 'mu-cover big' }, el('span', { class: 'mu-ph', text: '🎵' }), a.c ? el('img', { src: muCover(a), alt: '', onerror: e => e.target.remove() }) : null),
        el('div', { class: 'mu-herotext' }, el('p', { class: 'muted small', text: 'Album' }), el('h2', { text: a.t }),
          el('p', {}, art ? el('a', { href: '#', text: a.a, onclick: e => { e.preventDefault(); muGo({ type: 'artist', id: art.key }); } }) : a.a,
            el('span', { class: 'muted', text: ' · ' + [a.y, `${a.tracks.length} song${a.tracks.length === 1 ? '' : 's'}`, a.du ? fmtLen(a.du) : null, a.g.join(', ')].filter(Boolean).join(' · ') })),
          muPlayBtns(ids),
          MU.admin ? el('label', { class: 'check small' }, el('input', { type: 'checkbox', checked: a.kh, onchange: e => muKids({ album: a.id, hidden: e.target.checked }) }), ' Hidden from kids profiles') : null)),
      list);
  }
  if (pg.type === 'artist') {
    const x = MU.artists.get(pg.id); if (!x) return el('div', {}, back, el('p', { class: 'muted', text: 'Nothing by this artist here.' }));
    const own = [...x.own].map(id => MU.albums.get(id)).filter(Boolean).sort((a, b) => (b.y || 0) - (a.y || 0));
    const on = [...x.on].filter(id => !x.own.has(id)).map(id => MU.albums.get(id)).filter(Boolean);
    const songs = [...new Set([...own.flatMap(a => a.tracks), ...x.tracks])], hidden = (MU.admin?.kidsArtists || []).some(n => norm(n) === x.key);
    return el('div', { class: 'mu-page' }, back,
      el('div', { class: 'mu-hero small' }, el('div', { class: 'mu-herotext' }, el('p', { class: 'muted small', text: 'Artist' }), el('h2', { text: x.name }),
        el('p', { class: 'muted', text: `${own.length} album${own.length === 1 ? '' : 's'} · ${songs.length} song${songs.length === 1 ? '' : 's'}` }), muPlayBtns(songs.map(t => t.id)),
        MU.admin ? el('label', { class: 'check small' }, el('input', { type: 'checkbox', checked: hidden, onchange: e => muKids({ artist: x.name, hidden: e.target.checked }) }), ' Hidden from kids profiles') : null)),
      own.length ? [el('h4', { text: 'Albums' }), el('div', { class: 'mu-grid' }, own.map(muAlbumCard))] : null,
      on.length ? [el('h4', { text: 'Appears on' }), el('div', { class: 'mu-grid' }, on.map(muAlbumCard))] : null,
      el('h4', { text: 'Songs' }), muSongList(songs.slice().sort((a, b) => muPlays(b.id) - muPlays(a.id) || muSongSort.artist(a, b))));
  }
  if (pg.type === 'genre') {
    const g = MU.genres.get(pg.id); if (!g) return el('div', {}, back, el('p', { class: 'muted', text: 'No songs in this genre.' }));
    return el('div', { class: 'mu-page' }, back, el('h2', { text: g.name }), muPlayBtns(g.tracks.map(t => t.id)),
      el('h4', { text: 'Albums' }), el('div', { class: 'mu-grid' }, [...g.albums].map(id => MU.albums.get(id)).filter(Boolean).sort(muAlbumSort.title).map(muAlbumCard)),
      el('h4', { text: `Songs (${g.tracks.length})` }), muSongList(g.tracks.slice().sort(muSongSort.artist)));
  }
  if (pg.type === 'smart') {
    const names = { recent: '🆕 Recently added', top: '🔥 Most played', last: '🕘 Recently played' }, list = muSmart(pg.id);
    return el('div', { class: 'mu-page' }, back, el('h2', { text: names[pg.id] }), muPlayBtns(list.map(t => t.id)),
      list.length ? muSongList(list, { all: true }) : el('p', { class: 'muted', text: pg.id === 'recent' ? 'No songs yet.' : 'Nothing played yet. Songs count once you’ve listened to half of them.' }));
  }
  const l = MU.lists.find(x => x.id === pg.id); if (!l) return el('div', {}, back, el('p', { class: 'muted', text: 'This playlist is gone.' }));
  const songs = l.items.map(id => MU.byId.get(id)).filter(Boolean), canEdit = l.access !== 'view';
  const patch = async (body, msg) => { try { await api(`/api/music/playlists/${l.id}`, { method: 'PATCH', body }); await loadMusicLists(); if (msg) toast(msg); } catch (e) { toast(e.message); } };
  const box = el('div', { class: 'mu-list' }), ids = songs.map(t => t.id);
  songs.forEach((t, i) => {
    const row = muRow(t, ids, i, { num: i + 1, pl: canEdit ? l : null });
    if (canEdit) row.insertBefore(el('span', { class: 'mu-move' },
      el('button', { class: 'icon-btn', type: 'button', text: '↑', title: 'Move up', disabled: i === 0, onclick: e => { e.stopPropagation(); const o = ids.slice(); [o[i - 1], o[i]] = [o[i], o[i - 1]]; patch({ items: o }); } }),
      el('button', { class: 'icon-btn', type: 'button', text: '↓', title: 'Move down', disabled: i === songs.length - 1, onclick: e => { e.stopPropagation(); const o = ids.slice(); [o[i + 1], o[i]] = [o[i], o[i + 1]]; patch({ items: o }); } })), row.lastChild);
    box.append(row);
  });
  return el('div', { class: 'mu-page' }, back,
    el('h2', { text: l.name }),
    el('p', { class: 'muted small', text: [`${songs.length} song${songs.length === 1 ? '' : 's'}`, l.owner !== state.user ? `from ${l.owner}${canEdit ? ' (you can change it)' : ''}` : null, l.hidden ? `${l.hidden} not shown to you` : null].filter(Boolean).join(' · ') }),
    muPlayBtns(ids, [
      l.access === 'owner' ? el('button', { class: 'btn ghost', type: 'button', text: 'Rename', onclick: () => { const n = prompt('New name for the playlist:', l.name); if (n?.trim()) patch({ name: n.trim() }); } }) : null,
      l.access === 'owner' ? el('button', { class: 'btn ghost', type: 'button', text: '👥 Share…', onclick: () => muShare(l) }) : null,
      l.access === 'owner' && isAdminUser() && typeof window.newGuestPass === 'function' ? el('button', { class: 'btn ghost', type: 'button', text: '🎟 Guest pass', title: 'Let someone without an account listen to this playlist', onclick: () => window.newGuestPass({ type: 'music', id: l.id }) }) : null,
      el('button', { class: 'btn ghost', type: 'button', text: l.access === 'owner' ? 'Delete' : 'Leave', onclick: async () => {
        if (!confirm(l.access === 'owner' ? `Delete the playlist “${l.name}”? The songs stay in the library.` : `Stop seeing “${l.name}”?`)) return;
        try { await api(`/api/music/playlists/${l.id}`, { method: 'DELETE' }); MU.page = null; MU.tab = 'playlists'; await loadMusicLists(); render(); } catch (e) { toast(e.message); }
      } })]),
    songs.length ? box : el('p', { class: 'muted', text: 'No songs yet. Use ⋯ → Add to playlist on any song or album.' }));
}
async function muKids(body) { try { await api('/api/music/kids', { method: 'POST', body }); toast(body.hidden ? 'Hidden from kids profiles' : 'Shown to kids profiles'); await loadMusic(); } catch (e) { toast(e.message); } }

// ---------------- the ⋯ menu, playlists ----------------
function muMenu(btn, t, pl) {
  document.querySelector('.mu-menu')?.remove();
  const close = () => { m.remove(); document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc, true); };
  const item = (text, fn) => el('button', { type: 'button', text, onclick: () => { close(); fn(); } });
  const al = MU.albums.get(t.al), art = t.a.map(n => MU.artists.get(norm(n))).find(Boolean);
  const m = el('div', { class: 'mu-menu', role: 'menu' },
    item('▶ Play next', () => muEnqueue([t.id], true)), item('＋ Add to queue', () => muEnqueue([t.id])), item('☰ Add to playlist…', () => muAddTo([t.id])),
    al && MU.page?.type !== 'album' ? item('💿 Go to album', () => muGo({ type: 'album', id: al.id })) : null,
    art && !(MU.page?.type === 'artist' && MU.page.id === art.key) ? item('🎤 Go to artist', () => muGo({ type: 'artist', id: art.key })) : null,
    !MU.kid ? item('⬇ Download', () => { const a = el('a', { href: `/api/music/${t.id}/file`, download: '' }); document.body.append(a); a.click(); a.remove(); }) : null,
    pl ? item('✕ Remove from this playlist', async () => { try { await api(`/api/music/playlists/${pl.id}`, { method: 'PATCH', body: { remove: [t.id] } }); await loadMusicLists(); } catch (e) { toast(e.message); } }) : null);
  document.body.append(m);
  const r = btn.getBoundingClientRect();
  m.style.top = Math.min(r.bottom + 4, innerHeight - m.offsetHeight - 8) + 'px'; m.style.left = Math.max(8, Math.min(r.right - m.offsetWidth, innerWidth - m.offsetWidth - 8)) + 'px';
  m.querySelector('button')?.focus();
  const away = e => { if (!m.contains(e.target)) close(); }, esc = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); btn.focus(); } };
  setTimeout(() => { document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', esc, true); });
}
async function muNewList(ids = []) {
  const name = prompt('Name for the new playlist:'); if (!name?.trim()) return null;
  try { const l = await api('/api/music/playlists', { method: 'POST', body: { name: name.trim(), items: ids } }); await loadMusicLists(); toast(`Playlist “${l.name}” created${ids.length ? ` with ${ids.length} song${ids.length === 1 ? '' : 's'}` : ''}`); return l; } catch (e) { toast(e.message); return null; }
}
function muAddTo(ids) {
  const mine = MU.lists.filter(l => l.access !== 'view');
  modal('Add to a playlist', el('div', { class: 'stack wide' },
    ...mine.map(l => el('button', { class: 'btn', type: 'button', text: `${l.name} (${l.items.length})`, onclick: async () => {
      closeModal();
      try { await api(`/api/music/playlists/${l.id}`, { method: 'PATCH', body: { add: ids } }); await loadMusicLists(); toast(`Added to “${l.name}”`); } catch (e) { toast(e.message); }
    } })),
    el('button', { class: 'btn primary', type: 'button', text: '＋ New playlist…', onclick: async () => { closeModal(); await muNewList(ids); } })));
}
function muShare(l) {
  const rows = MU.users.map(u => {
    const s = el('select', { class: 'small-select', 'aria-label': `Access for ${u}` }, [['', 'No'], ['view', 'Can listen'], ['edit', 'Can change']].map(([v, t]) => el('option', { value: v, text: t })));
    s.value = l.share?.[u] || ''; return [u, s];
  });
  modal(`Share “${l.name}”`, el('div', { class: 'stack wide' },
    rows.length ? rows.map(([u, s]) => el('label', { class: 'field inline' }, u + ' ', s)) : el('p', { class: 'muted', text: 'There are no other accounts on this PC.' }),
    el('button', { class: 'btn primary', type: 'button', text: 'Save', onclick: async () => {
      const share = {}; for (const [u, s] of rows) if (s.value) share[u] = s.value;
      try { await api(`/api/music/playlists/${l.id}`, { method: 'PATCH', body: { share } }); closeModal(); await loadMusicLists(); toast('Sharing saved'); } catch (e) { toast(e.message); }
    } })));
}
window.musicPassOptions = () => MU.lists.filter(l => l.access === 'owner').map(l => ({ value: 'music:' + l.id, text: '🎵 Music: ' + l.name })); // family.js: guest passes

// ---------------- the player ----------------
const MP = { q: [], i: -1, orig: null, shuffle: store.get('muShuffle', false), repeat: store.get('muRepeat', 'off'), els: [], cur: 0, next: null, counted: false, tried: false, fails: 0, savedAt: 0, open: false };
for (let k = 0; k < 2; k++) { const a = el('audio', { preload: 'auto', hidden: true }); document.body.append(a); MP.els.push(a); }
const muA = () => MP.els[MP.cur], muB = () => MP.els[1 - MP.cur];
const muCurrent = () => MU.byId.get(MP.q[MP.i]) || null;
const muVideoBusy = () => !!state.current; // a video is open (also in the desktop's mini player): its keys, its taskbar
const muActive = () => !!muCurrent() && !muVideoBusy(); // media keys, taskbar and lock screen belong to music now
function muSrc(t, convert) {
  if (!convert && muA().canPlayType(t.m) !== '') return `/api/music/${t.id}/stream`;
  return MU.convert ? `/api/music/${t.id}/convert` : null;
}
// start: the song to begin with (a row that was clicked), or null for the first one (shuffled: any)
function muPlay(ids, start = null, { shuffle = MP.shuffle } = {}) {
  const first = start != null ? ids[start] : null;
  ids = ids.filter(id => MU.byId.has(id)); if (!ids.length) return;
  MP.shuffle = shuffle; store.set('muShuffle', shuffle);
  if (shuffle) { MP.orig = ids.slice(); MP.q = first ? [first, ...muShuffled(ids.filter(id => id !== first))] : muShuffled(ids); muLoad(0); }
  else { MP.orig = null; MP.q = ids; muLoad(first ? Math.max(0, ids.indexOf(first)) : 0); }
}
function muEnqueue(ids, next = false) {
  ids = ids.filter(id => MU.byId.has(id)); if (!ids.length) return;
  if (!muCurrent()) return muPlay(ids, 0, { shuffle: false });
  if (next) MP.q.splice(MP.i + 1, 0, ...ids); else MP.q.push(...ids);
  if (MP.orig) MP.orig.push(...ids);
  MP.next = null; muPreload(); muSave(); muBar(); muQueueRender();
  toast(next ? (ids.length > 1 ? `${ids.length} songs play next` : 'Plays next') : (ids.length > 1 ? `${ids.length} songs added to the queue` : 'Added to the queue'));
}
// 🧒 kids' screen time and bedtime (family.js) cover music: out of time, a song doesn't start and the "time's up"
// screen says why. The server refuses the song anyway (lib/family.js gate), this only keeps the page honest about it.
const muBlocked = () => typeof family !== 'undefined' && !!family.blocked?.();
const muTimesUp = () => { for (const a of MP.els) a.pause(); family.timesUp(); };
window.musicPlaying = () => !!muCurrent() && !muA().paused; // family.js: a song playing counts like a video playing
window.musicPause = () => { for (const a of MP.els) a.pause(); }; // family.js: time ran out or bedtime began while it played
function muLoad(i, { play = true, at = null } = {}) {
  const t = MU.byId.get(MP.q[i]); if (!t) return;
  if (play && muBlocked()) { muTimesUp(); play = false; } // the song waits in the bar, paused
  if (muVideoBusy() && play && !pPaused()) pPause(); // one thing plays at a time
  MP.i = i; MP.counted = false; MP.tried = false; MP.savedAt = 0;
  let a = muA();
  if (MP.next?.id === t.id && MP.next.ready) { a.pause(); MP.cur = 1 - MP.cur; a.removeAttribute('src'); a.load(); a = muA(); } // the preloaded one: no gap
  else {
    const src = muSrc(t);
    if (!src) { toast(`“${t.t}” can’t be played here. Download it instead.`); if (++MP.fails < 5 && i + 1 < MP.q.length) return muLoad(i + 1, { play }); return muBar(); }
    a.preload = play ? 'auto' : 'metadata'; // a queue restored after a reload waits without downloading the song
    a.src = src; a.load();
  }
  MP.next = null;
  const resume = at ?? (t.du >= MU.long ? MU.me.pos[t.id] : null);
  if (resume) { if (a.readyState >= 1) a.currentTime = resume; else a.addEventListener('loadedmetadata', () => { if (muA() === a) a.currentTime = resume; }, { once: true }); }
  else if (a.currentTime) a.currentTime = 0;
  a.volume = store.get('muVolume', 1);
  if (play) a.play().catch(() => {});
  muSave(); muBar(); muQueueRender(); muMeta(); muReport(true); muHighlight();
}
const muUpcoming = () => MP.repeat === 'one' ? null : MP.q[MP.i + 1] ?? (MP.repeat === 'all' && MP.q.length > 1 ? MP.q[0] : null);
function muPreload() { // the next song waits, fully loaded, in the second <audio>
  const id = muUpcoming(), t = id && MU.byId.get(id), b = muB();
  if (!t || MP.next?.id === id) return;
  const src = muSrc(t); if (!src) return;
  MP.next = { id, ready: false };
  b.src = src; b.preload = 'auto'; b.volume = muA().volume; b.load();
}
function muNext(auto) {
  if (!MP.q.length) return;
  let j = MP.i + 1;
  if (j >= MP.q.length) {
    if (MP.repeat !== 'all') { if (auto) { muA().pause(); muA().currentTime = 0; muBar(); muReport(true); } return; }
    j = 0;
  }
  muLoad(j);
}
function muPrev() {
  const a = muA(); if (!MP.q.length) return;
  if (a.currentTime > 3 || (MP.i === 0 && MP.repeat !== 'all')) { a.currentTime = 0; return; }
  muLoad(MP.i > 0 ? MP.i - 1 : MP.q.length - 1);
}
function muResume() { // every ▶ (the bar, media keys, the taskbar, the lock screen)
  const a = muA(); if (!muCurrent()) return;
  if (muBlocked()) return muTimesUp();
  if (a.error) return muLoad(MP.i, { at: a.currentTime || null }); // refused earlier (out of time, the PC was off…): ask again
  if (muVideoBusy() && !pPaused()) pPause();
  a.play().catch(() => {});
}
const muToggle = () => { const a = muA(); if (!muCurrent()) return; if (a.paused) muResume(); else a.pause(); };
function muSetShuffle(on) {
  const cur = MP.q[MP.i];
  if (on) { MP.orig = MP.q.slice(); MP.q = [...MP.q.slice(0, MP.i + 1), ...muShuffled(MP.q.slice(MP.i + 1))]; }
  else if (MP.orig) { const extra = MP.q.filter(id => !MP.orig.includes(id)); MP.q = [...MP.orig, ...extra]; MP.i = Math.max(0, MP.q.indexOf(cur)); MP.orig = null; }
  MP.shuffle = on; store.set('muShuffle', on); MP.next = null; muPreload(); muSave(); muBar(); muQueueRender();
}
function muSetRepeat() {
  MP.repeat = { off: 'all', all: 'one', one: 'off' }[MP.repeat] || 'off'; store.set('muRepeat', MP.repeat);
  MP.next = null; muPreload(); muBar(); muReport(true);
}
function muStop() {
  for (const a of MP.els) { a.pause(); a.removeAttribute('src'); a.load(); }
  Object.assign(MP, { q: [], i: -1, orig: null, next: null, open: false });
  muSave(); muBar(); muQueueRender(); muHighlight();
  if (!state.current) { window.desktop?.playerState?.({ state: 'closed' }); if ('mediaSession' in navigator) navigator.mediaSession.metadata = null; }
  muBridge(true);
}
function muCount() {
  const t = muCurrent(); if (!t || MP.counted) return; MP.counted = true;
  api(`/api/music/${t.id}/played`, { method: 'POST', body: {} }).then(r => { MU.me.plays[t.id] = r.plays; }).catch(() => {});
}
function muSavePos(force) {
  const t = muCurrent(), a = muA(); if (!t || !(t.du >= MU.long) || !a.currentTime) return;
  if (!force && Date.now() - MP.savedAt < 15000) return; MP.savedAt = Date.now();
  MU.me.pos[t.id] = Math.round(a.currentTime);
  api(`/api/music/${t.id}/pos`, { method: 'PUT', body: { t: a.currentTime } }).catch(() => {});
}
// the queue survives a reload (per account, on this device), paused
const muQKey = () => 'muQueue.' + state.user;
function muSave() { if (state.user) store.set(muQKey(), MP.q.length ? { q: MP.q.slice(0, 2000), i: MP.i, t: Math.round(muA().currentTime || 0) } : null); }
function muRestore() {
  if (muCurrent() || !state.user) return;
  const s = store.get(muQKey(), null); if (!s?.q?.length) return;
  MP.q = s.q.filter(id => MU.byId.has(id)); if (!MP.q.length) return;
  MP.i = Math.min(Math.max(0, MP.q.indexOf(s.q[s.i])), MP.q.length - 1);
  muLoad(MP.i, { play: false, at: s.t || null });
}
for (const a of MP.els) {
  a.addEventListener('timeupdate', () => {
    if (a !== muA()) return;
    const t = muCurrent(); if (!t) return;
    const d = a.duration || t.du || 0;
    if (!MP.counted && a.currentTime > 5 && d && a.currentTime >= Math.min(240, d * 0.5)) muCount();
    if (d && d - a.currentTime < 30 && !MP.next) muPreload(); // in case the first try didn't happen (e.g. it was converting)
    muSavePos(false); muTimes(); muReport(false); muBridge(false);
    if (Date.now() - (MP.qSaved || 0) > 5000) { MP.qSaved = Date.now(); muSave(); }
    if (!a.paused && typeof family !== 'undefined') family.listening?.(); // a kid's screen time counts while a song plays
  });
  a.addEventListener('playing', () => { if (a !== muA()) return; MP.fails = 0; muPreload(); });
  a.addEventListener('canplaythrough', () => { if (a === muB() && MP.next) MP.next.ready = true; });
  a.addEventListener('ended', () => {
    if (a !== muA()) return;
    muCount(); muSavePos(true);
    if (MP.repeat === 'one') { a.currentTime = 0; a.play().catch(() => {}); MP.counted = false; return; }
    muNext(true);
  });
  a.addEventListener('error', () => {
    if (!a.getAttribute('src')) return;
    if (a === muB()) { MP.next = null; return; }
    const t = muCurrent(); if (!t) return;
    const failed = () => {
      if (!MP.tried && MU.convert && !/\/convert$/.test(a.src)) { MP.tried = true; a.src = `/api/music/${t.id}/convert`; a.load(); a.play().catch(() => {}); return; } // the type was right, the file wasn't: try the PC's copy
      toast(`“${t.t}” couldn’t be played.`);
      if (++MP.fails < 5) setTimeout(() => { if (muCurrent() === t) muNext(true); }, 800);
    };
    // a kid out of time or past bedtime: the server refused the song. Say so (unless it was only a queue restored
    // after a reload) instead of trying the next songs.
    if (state.account?.role !== 'kid' || typeof family === 'undefined') return failed();
    const wanted = a.preload === 'auto';
    family.check().then(no => { if (muCurrent() !== t || muA() !== a) return; if (!no) return failed(); if (wanted) muTimesUp(); muBar(); muReport(true); muBridge(true); });
  });
  a.addEventListener('play', () => { if (a === muA() && muBlocked()) muTimesUp(); }); // started some other way (a phone's lock screen…)
  for (const ev of ['play', 'pause']) a.addEventListener(ev, () => { if (a !== muA()) return; if (ev === 'pause') { muSavePos(true); muSave(); } muBar(); muReport(true); muBridge(true); if ('mediaSession' in navigator && muActive()) navigator.mediaSession.playbackState = a.paused ? 'paused' : 'playing'; });
}
video.addEventListener('play', () => { if (!muA().paused) muA().pause(); }); // a video starting pauses the music

// ---------------- the bar and the queue ----------------
const muBarEl = el('div', { id: 'muBar', class: 'mu-bar hidden', role: 'region', 'aria-label': 'Music player' });
$('#app').append(muBarEl);
const muQueueEl = el('div', { id: 'muQueue', class: 'mu-queue hidden', role: 'dialog', 'aria-label': 'Now playing and queue' });
document.body.append(muQueueEl);
let muSeekDrag = false;
function muBar() {
  const t = muCurrent();
  muBarEl.classList.toggle('hidden', !t); document.body.classList.toggle('mu-on', !!t);
  if (!t) { muBarEl.replaceChildren(); muQueueEl.classList.add('hidden'); return; }
  const al = MU.albums.get(t.al);
  const vol = el('input', { type: 'range', class: 'mu-vol', min: 0, max: 1, step: 0.02, value: store.get('muVolume', 1), 'aria-label': 'Volume', title: 'Volume', oninput: e => { const v = +e.target.value; for (const x of MP.els) x.volume = v; store.set('muVolume', v); } });
  muBarEl.replaceChildren(
    el('div', { class: 'mu-now', role: 'button', tabindex: 0, title: 'Now playing and the queue', onclick: () => muOpenQueue(!MP.open), onkeydown: e => { if (e.key === 'Enter') muOpenQueue(!MP.open); } },
      el('span', { class: 'mu-thumb' }, al?.c ? el('img', { src: muCover(al), alt: '' }) : '🎵'),
      el('span', { class: 'mu-rt' }, el('span', { class: 'mu-rtitle', text: t.t }), el('span', { class: 'muted small mu-rsub', text: [muArtist(t), al?.t].filter(Boolean).join(' · ') }))),
    muCtlRow(), muPosRow(),
    el('div', { class: 'mu-side' }, vol, muBtn('☰', 'Queue', () => muOpenQueue(!MP.open), 'mu-tog' + (MP.open ? ' on' : '')), muBtn('✕', 'Stop and close', muStop)));
  if (MP.open) muQueueRender();
  muTimes();
}
const muBtn = (text, title, fn, cls = '') => el('button', { class: 'icon-btn ' + cls, type: 'button', text, title, 'aria-label': title, onclick: fn });
function muCtlRow() { // shuffle, previous, play/pause, next, repeat (the bar and the queue page)
  const a = muA();
  return el('div', { class: 'mu-ctl' },
    muBtn('🔀', MP.shuffle ? 'Shuffle is on' : 'Shuffle', () => muSetShuffle(!MP.shuffle), 'mu-tog' + (MP.shuffle ? ' on' : '')),
    muBtn('⏮', 'Previous', muPrev), muBtn(a.paused ? '▶' : '⏸', a.paused ? 'Play' : 'Pause', muToggle, 'mu-pp'), muBtn('⏭', 'Next', () => muNext(false)),
    muBtn(MP.repeat === 'one' ? '🔂' : '🔁', { off: 'Repeat', all: 'Repeat is on: the whole queue', one: 'Repeat is on: this song' }[MP.repeat], muSetRepeat, 'mu-tog' + (MP.repeat !== 'off' ? ' on' : '')));
}
function muPosRow() {
  const seek = el('input', { type: 'range', class: 'mu-seek', min: 0, max: 1000, value: 0, 'aria-label': 'Position',
    oninput: () => { muSeekDrag = true; muTimes(+seek.value / 1000); },
    onchange: () => { muSeekDrag = false; const a = muA(), d = a.duration || muCurrent()?.du; if (d) a.currentTime = +seek.value / 1000 * d; } });
  return el('div', { class: 'mu-pos' }, el('span', { class: 'mu-t1 small muted' }), seek, el('span', { class: 'mu-t2 small muted' }));
}
function muTimes(frac) {
  const t = muCurrent(); if (!t) return;
  const a = muA(), d = a.duration && isFinite(a.duration) ? a.duration : t.du || 0, now = frac != null ? frac * d : a.currentTime;
  for (const box of [muBarEl, muQueueEl]) {
    const s = box.querySelector('.mu-seek'); if (s && !muSeekDrag) s.value = d ? Math.round(now / d * 1000) : 0;
    const t1 = box.querySelector('.mu-t1'), t2 = box.querySelector('.mu-t2');
    if (t1) t1.textContent = fmtTime(now || 0); if (t2) t2.textContent = d ? fmtTime(d) : '';
  }
  muBarEl.style.setProperty('--mu-frac', d ? Math.min(1, now / d) : 0);
}
function muOpenQueue(open) { MP.open = open && !!muCurrent(); muQueueEl.classList.toggle('hidden', !MP.open); muBar(); if (MP.open) { muQueueRender(); muQueueEl.querySelector('button')?.focus(); } }
function muQueueRender() {
  if (!MP.open) return;
  const t = muCurrent(); if (!t) { muQueueEl.classList.add('hidden'); return; }
  const al = MU.albums.get(t.al), next = MP.q.slice(MP.i + 1);
  const move = (k, d) => { const j = MP.i + 1 + k, to = j + d; if (to <= MP.i || to >= MP.q.length) return; [MP.q[j], MP.q[to]] = [MP.q[to], MP.q[j]]; MP.next = null; muPreload(); muSave(); muQueueRender(); };
  muQueueEl.replaceChildren(
    el('div', { class: 'mu-qhead' }, el('h3', { text: 'Now playing' }), el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Close', 'aria-label': 'Close', onclick: () => muOpenQueue(false) })),
    el('div', { class: 'mu-qnow' }, el('div', { class: 'mu-cover big' }, el('span', { class: 'mu-ph', text: '🎵' }), al?.c ? el('img', { src: muCover(al), alt: '' }) : null),
      el('div', {}, el('b', { text: t.t }), el('div', { class: 'muted small', text: muArtist(t) }), al ? el('a', { href: '#', class: 'small', text: al.t, onclick: e => { e.preventDefault(); muOpenQueue(false); state.view = 'music'; state.group = null; state.folder = null; muGo({ type: 'album', id: al.id }); } }) : null)),
    el('div', { class: 'mu-qctl' }, muPosRow(), muCtlRow()),
    el('div', { class: 'mu-qhead' }, el('h4', { text: next.length ? `Up next (${next.length})` : 'Nothing up next' }), next.length ? el('button', { class: 'btn ghost small', type: 'button', text: 'Clear', onclick: () => { MP.q = MP.q.slice(0, MP.i + 1); if (MP.orig) MP.orig = MP.q.slice(); MP.next = null; muPreload(); muSave(); muQueueRender(); } }) : null),
    el('div', { class: 'mu-list mu-qlist' }, next.slice(0, 300).map((id, k) => { const x = MU.byId.get(id); return x && el('div', { class: 'mu-row', role: 'button', tabindex: 0, onclick: e => { if (!e.target.closest('button')) muLoad(MP.i + 1 + k); } },
      el('span', { class: 'mu-rt' }, el('span', { class: 'mu-rtitle', text: x.t }), el('span', { class: 'muted small mu-rsub', text: muArtist(x) })),
      el('span', { class: 'mu-move' }, el('button', { class: 'icon-btn', type: 'button', text: '↑', title: 'Move up', disabled: k === 0, onclick: () => move(k, -1) }), el('button', { class: 'icon-btn', type: 'button', text: '↓', title: 'Move down', disabled: k === next.length - 1, onclick: () => move(k, 1) })),
      el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Remove from the queue', onclick: () => { MP.q.splice(MP.i + 1 + k, 1); MP.next = null; muPreload(); muSave(); muQueueRender(); } })); })));
  muTimes();
}
function muHighlight() { const id = muCurrent()?.id; for (const r of document.querySelectorAll('.mu-row[data-song]')) r.classList.toggle('now', r.dataset.song === id); }
muQueueEl.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); muOpenQueue(false); } });

// ---------------- media keys, the taskbar, phones' lock screen ----------------
function muMeta() {
  if (!('mediaSession' in navigator) || !muActive()) return;
  const t = muCurrent(), al = MU.albums.get(t.al);
  try { navigator.mediaSession.metadata = new MediaMetadata({ title: t.t, artist: muArtist(t), album: al?.t || '', artwork: al?.c ? [{ src: new URL(muCover(al), location.href).href, sizes: '600x600', type: 'image/jpeg' }] : [] }); } catch {}
}
if ('mediaSession' in navigator) { // the same keys drive the video player or the music, whichever is in front
  const ms = navigator.mediaSession, set = (k, fn) => { try { ms.setActionHandler(k, fn); } catch {} };
  set('play', () => muActive() ? muResume() : pPlay());
  set('pause', () => muActive() ? muA().pause() : pPause());
  set('previoustrack', () => muActive() ? muPrev() : step(-1));
  set('nexttrack', () => muActive() ? muNext(false) : step(1));
  set('seekbackward', () => muActive() ? (muA().currentTime = Math.max(0, muA().currentTime - 10)) : pSeekBy(-10));
  set('seekforward', () => muActive() ? (muA().currentTime += 10) : pSeekBy(10));
  set('seekto', d => { if (muActive()) muA().currentTime = d.seekTime; else pSeek(d.seekTime); });
}
let muReported = 0;
function muReport(force) { // desktop app: taskbar thumbnail buttons and progress (electron/main.js)
  const dk = window.desktop; if (!dk?.isDesktop || !muActive()) return;
  if (!force && Date.now() - muReported < 1000) return; muReported = Date.now();
  const a = muA(), t = muCurrent(), d = a.duration || t.du || 0;
  dk.playerState({ state: a.paused ? 'paused' : 'playing', progress: d ? a.currentTime / d : 0, title: `${t.t} — ${muArtist(t)}`,
    hasPrev: MP.q.length > 1 || a.currentTime > 3, hasNext: MP.i < MP.q.length - 1 || (MP.repeat === 'all' && MP.q.length > 1) });
}
if (window.desktop?.isDesktop) window.desktop.onMediaCommand(cmd => { // app.js answers when a video is in front
  if (!muActive()) return;
  if (cmd === 'toggle') muToggle(); else if (cmd === 'pause') muA().pause(); else if (cmd === 'next') muNext(false); else if (cmd === 'prev') muPrev();
});
// Phone apps (android.js has the bridge; the iPhone app has the same one): the notification / lock screen shows the
// song, the artist and the cover; kind 'music' lets the app keep playing with the screen off (screen not kept on).
let muBridgeKey = '', muBridgeAt = 0;
function muBridge(force) {
  const b = window.android; if (!b?.playerState || !window.androidApp || muVideoBusy()) return;
  const t = muCurrent(), a = muA();
  const s = !t ? { state: 'closed' } : { state: a.paused ? 'paused' : 'playing', kind: 'music', title: t.t, subtitle: muArtist(t), album: MU.albums.get(t.al)?.t || '',
    artwork: MU.albums.get(t.al)?.c ? new URL(muCover(MU.albums.get(t.al)), location.href).href : '',
    position: Math.round((a.currentTime || 0) * 1000), duration: Math.round((a.duration || t.du || 0) * 1000), hasPrev: MP.q.length > 1, hasNext: MP.i < MP.q.length - 1 || MP.repeat === 'all' };
  const key = JSON.stringify({ ...s, position: 0 });
  if (!force && key === muBridgeKey && Date.now() - muBridgeAt < 5000) return;
  muBridgeKey = key; muBridgeAt = Date.now();
  try { b.playerState(JSON.stringify(s)); b.keepScreenOn?.(false); } catch {}
}
if (window.androidApp) {
  const media = window.__androidMedia;
  window.__androidMedia = cmd => {
    if (!muActive()) return media?.(cmd);
    const a = muA();
    if (cmd === 'play') muResume(); else if (cmd === 'pause') a.pause(); else if (cmd === 'toggle') muToggle();
    else if (cmd === 'next') muNext(false); else if (cmd === 'prev') muPrev();
    else if (cmd === 'forward') a.currentTime += 10; else if (cmd === 'rewind') a.currentTime = Math.max(0, a.currentTime - 10);
    else if (String(cmd).startsWith('seek:')) { const s = parseFloat(String(cmd).slice(5)); if (Number.isFinite(s) && s >= 0) a.currentTime = s; } // seconds (both phone apps send seconds), as android.js passes to pSeek for videos
  };
}
// the video player closing tells the desktop and the phone "nothing plays": music that still does says so again
new MutationObserver(() => setTimeout(() => { if (muActive()) { muMeta(); muReport(true); muBridge(true); } }, 60)).observe($('#player'), { attributes: true, attributeFilter: ['class'] });

// ---------------- Settings → Music (admin) ----------------
const muBox = el('section', { id: 'musicSettings', class: 'm-section admin-only' }, el('h3', { text: 'Music' }));
(function () { const after = $('#bookSettings'), h = [...document.querySelectorAll('#settings h3')].find(x => /^Movie & show info$/.test(x.textContent.trim())); if (after) after.after(muBox); else (h?.parentNode || $('#settings')).insertBefore(muBox, h || null); })();
async function renderMusicSettings() {
  await loadMusic();
  const s = MU.admin; if (!s) return;
  const set = async (body, msg) => { try { await api('/api/music/settings', { method: 'POST', body }); if (msg) toast(msg); setTimeout(renderMusicSettings, 600); } catch (e) { toast(e.message); } };
  const add = el('input', { placeholder: 'A folder with music, e.g. D:\\Music', 'aria-label': 'Music folder' });
  const addDir = d => set({ dirs: [...s.dirs, d] }, 'Folder added');
  const hidden = [...MU.albums.values()].filter(a => a.kh);
  fillEl(muBox, el('h3', { text: 'Music' }),
    el('p', { class: 'muted small', text: `Songs in these folders show up in 🎵 Music, and new ones appear by themselves. Formats: MP3, FLAC, M4A/AAC, OGG, Opus and WAV. ${s.ffmpeg ? 'ffmpeg is installed: songs a device can’t play are converted to MP3 as they’re played' + (s.ffprobe ? ', and tags are double-checked with ffprobe.' : '.') : 'Without ffmpeg, songs a device can’t play (for example Apple Lossless) can still be downloaded. Install ffmpeg (Tools) to convert them as they’re played.'}` }),
    s.dirs.length ? s.dirs.map(d => el('div', { class: 'row' }, el('span', { class: 'small', text: d }), el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: () => set({ dirs: s.dirs.filter(x => x !== d) }, 'Folder removed (its files stay)') }))) : el('p', { class: 'small', text: 'No music folders yet.' }),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); if (add.value.trim()) addDir(add.value.trim()); } }, add,
      window.desktop?.pickFolders ? el('button', { class: 'btn small', type: 'button', text: 'Choose…', onclick: async () => { const d = (await window.desktop.pickFolders())?.[0]; if (d) addDir(d); } }) : null,
      el('button', { class: 'btn small', text: 'Add folder' })),
    el('div', { class: 'row' }, el('span', { class: 'muted small', text: `${MU.tracks.length} song${MU.tracks.length === 1 ? '' : 's'} in ${MU.albums.size} album${MU.albums.size === 1 ? '' : 's'}${s.scanning ? ' · reading tags…' : ''}` }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Rescan', onclick: async e => { e.target.disabled = true; try { await api('/api/music/rescan', { method: 'POST', body: {} }); await renderMusicSettings(); toast('Music rescanned'); } catch (x) { toast(x.message); } e.target.disabled = false; } })),
    hidden.length || s.kidsArtists.length ? el('p', { class: 'small', text: 'Hidden from kids profiles: ' + [...hidden.map(a => `💿 ${a.t}`), ...s.kidsArtists.map(n => `🎤 ${n}`)].join(', ') + '. Change it on the album’s or artist’s page.' })
      : el('p', { class: 'muted small', text: 'Kids profiles see all music. To hide an album or an artist from them, open it in 🎵 Music.' }),
    el('p', { class: 'muted small', text: 'Music stays on this PC: it isn’t shared with linked PCs or TVs.' }));
}

// ---------------- hooks ----------------
{
  const special = renderSpecialView;
  renderSpecialView = function () {
    if (state.view !== 'music' || muOnTv()) return special();
    $('#empty').classList.add('hidden'); state.list = [];
    $('#grid').className = 'stats-wrap'; $('#grid').append(musicView());
    return true;
  };
  const side = renderSidebar; renderSidebar = function (...a) { const r = side.apply(this, a); muNav(); return r; };
  const sets = openSettings; openSettings = async function (...a) { const r = await sets.apply(this, a); if (isAdminUser() && !muOnTv()) renderMusicSettings(); return r; };
  const start = onAppStart; onAppStart = async function () { await start(); MU.tracks = []; MU.loaded = false; await loadMusic(); };
  const out = signOut; signOut = async function (...a) { muStop(); Object.assign(MU, { tracks: [], byId: new Map(), albums: new Map(), lists: [], loaded: false, page: null, admin: null }); muNav(); return out.apply(this, a); };
  const attach = attachFeatureEvents;
  attachFeatureEvents = function (es) {
    attach(es);
    let t; es.addEventListener('music', () => { clearTimeout(t); t = setTimeout(loadMusic, 500); });
    es.addEventListener('musicPlaylists', () => loadMusicLists());
  };
  window.addEventListener('pagehide', () => { muSavePos(true); muSave(); });
  if (typeof loadVideos === 'function') { // the Adult section opened or closed (features.js reloads the videos): music in Adult folders appears or goes
    const lv = loadVideos;
    loadVideos = async function (...a) { const r = await lv.apply(this, a); if (MU.loaded && !!state.account?.adultUnlocked !== MU.adultSeen) loadMusic(); return r; };
  }
}
