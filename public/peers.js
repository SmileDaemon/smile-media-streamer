// 34. Several PCs (server: lib/peers.js).
//  - Sidebar: one "🖥 <PC name>" view per linked PC: its library (search, play, "Hidden" apart if it shares hidden
//    videos), and "⬇ Save a copy to this PC" (one, or all shown) with progress, pause/resume and cancel.
//  - Settings → Other PCs (admin): this PC's name, the folder for copies, what this PC shares (copies on by
//    default; Adult and hidden off), a pairing code, the PCs it shares with (each with its own choices, and
//    "Stop sharing"), share requests waiting for approval, and adding another PC's library with a code.
//  - Settings → Libraries on other PCs (everyone who can see other PCs): ask another PC to share with you.
(() => {
  let info = null; // GET /api/peers
  const libs = new Map(); // peerId -> { data, error }
  const filter = new Map(); // peerId -> search text
  const tab = new Map(); // peerId -> 'all' | 'hidden' | 'books'
  const shelves = new Map(); // peerId -> { books, locked } (books.js draws and opens them)
  let copyT = null;
  // Where copies go, in the wording: "this PC" here; phones/the app can set window.peerCopyWhere = 'the PC'.
  // Elements with this wording also carry data-copy-label, so they can be found without matching the text.
  const where = () => window.peerCopyWhere || 'this PC';

  async function loadInfo() {
    try { info = await api('/api/peers'); } catch { info = null; }
    renderSidebar();
    drawAsk();
    if (info?.copies?.some(j => ['queued', 'copying'].includes(j.status))) watchCopies();
    return info;
  }

  // ---------- copies ----------
  function watchCopies() {
    clearTimeout(copyT);
    copyT = setTimeout(async () => {
      try { info.copies = (await api('/api/peers')).copies; } catch { return; }
      if (typeof state.view === 'string' && state.view.startsWith('peer:')) drawCopies();
      if (info.copies.some(j => ['queued', 'copying'].includes(j.status))) watchCopies();
      else if (info.copies.some(j => j.status === 'done')) loadVideos?.(); // finished copies appear in the library
    }, 1500);
  }
  async function saveCopies(peerId, ids) {
    try {
      const r = await api(`/api/peers/${peerId}/copy`, { method: 'POST', body: { ids } });
      info.copies = r.copies;
      toast(r.added ? (r.added === 1 ? `Saving a copy to ${where()}…` : `Saving ${r.added} copies to ${where()}…`) : 'Already saving');
      drawCopies(); watchCopies();
    } catch (e) { toast(e.message); }
  }
  const copyAction = (j, act) => api(`/api/peers/copies/${j.id}/${act}`, { method: 'POST', body: {} }).then(loadInfo).then(drawCopies).catch(e => toast(e.message));
  function copiesPanel(peerId) {
    const list = (info?.copies || []).filter(j => j.peerId === peerId);
    if (!list.length) return el('div', { class: 'peer-copies' });
    return el('div', { class: 'peer-copies' }, el('h4', { 'data-copy-label': 'heading', text: `Copies to ${where()}` }),
      ...list.map(j => {
        const pct = j.size ? Math.floor(j.done / j.size * 100) : 0;
        const label = { queued: 'Waiting…', copying: `${pct}% of ${fmtSize(j.size)}`, paused: `Paused at ${pct}% — ${j.error}`, failed: j.error, done: `✓ Saved as ${j.output}`, cancelled: 'Cancelled' }[j.status] || j.status;
        return el('div', { class: 'peer-copy ' + j.status },
          el('div', { class: 'peer-copy-text' }, el('b', { text: j.title }), el('span', { class: 'muted small', text: ` ${label}` })),
          j.status === 'copying' ? el('progress', { max: 100, value: pct }) : null,
          el('span', { class: 'row-btns' },
            ['queued', 'copying'].includes(j.status) ? el('button', { class: 'btn ghost small', type: 'button', text: 'Cancel', onclick: () => copyAction(j, 'cancel') }) : null,
            ['paused', 'failed'].includes(j.status) ? el('button', { class: 'btn small', type: 'button', text: 'Resume', onclick: () => copyAction(j, 'resume') }) : null,
            ['done', 'failed', 'cancelled', 'paused'].includes(j.status) ? el('button', { class: 'btn ghost small', type: 'button', text: '✕', title: 'Remove from this list', onclick: () => copyAction(j, 'clear') }) : null));
      }));
  }
  function drawCopies() {
    const box = document.querySelector('.peer-view .peer-copies'), id = state.view.slice(5);
    if (box) box.replaceWith(copiesPanel(id));
  }

  // ---------- the library view of another PC ----------
  async function loadShelf(id, fresh) {
    if (typeof BK === 'undefined' || bkOnTv()) return;
    let r; try { r = await api(`/api/peerbooks/${id}${fresh ? '?refresh=1' : ''}`); } catch { r = { books: [], locked: 0 }; }
    for (const k of BK.peer.keys()) if (k.startsWith(id + '-')) BK.peer.delete(k);
    for (const b of r.books) BK.peer.set(b.id, b);
    shelves.set(id, r);
    if (state.view === 'peer:' + id) render();
  }
  // Under a linked PC's book (books.js bookDetails): copy it here; admins can allow it for kids.
  window.peerBookTools = b => {
    const copy = b.canCopy ? el('button', { class: 'btn', type: 'button', 'data-copy-label': 'book', text: `⬇ Save a copy to ${where()}`, onclick: async () => {
      copy.disabled = true; toast('Copying the book…');
      try { const r = await api(b.base + '/copy', { method: 'POST', body: {} }); toast(`Saved as ${r.name}`); loadBooks(); } catch (e) { toast(e.message); }
      copy.disabled = false;
    } }) : null;
    const kids = isAdminUser() && !b.adult ? check('OK for kids profiles here', b.kidOk, async e => {
      try { b.kidOk = (await api(b.base + '/kids', { method: 'POST', body: { on: e.target.checked } })).kidOk; toast('Saved'); } catch (x) { e.target.checked = !e.target.checked; toast(x.message); }
    }) : null;
    return el('div', {}, b.from ? el('p', { class: 'muted small', text: `On ${b.from}` }) : null, copy || kids ? el('div', { class: 'row-btns' }, copy, kids) : null);
  };
  function booksPart(id, words) {
    const s = shelves.get(id), part = el('div', { class: 'bk-view' });
    if (s.locked) part.append(el('p', { class: 'muted small', text: `${s.locked} Adult ${s.locked > 1 ? 'books are' : 'book is'} hidden until you unlock the Adult section. ` }, el('button', { class: 'btn ghost small', type: 'button', text: 'Unlock', onclick: async () => { if (await unlockAdult()) loadLib(id, true); } })));
    const list = s.books.filter(b => words.every(w => `${b.title} ${b.author} ${(b.info?.genres || []).join(' ')}`.toLowerCase().includes(w)))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }) || (a.number || 0) - (b.number || 0));
    part.append(el('p', { class: 'muted small', text: `${list.length} of ${s.books.length} books` }), el('div', { class: 'bk-grid' }, list.slice(0, 600).map(bkCard)));
    if (list.length > 600) part.append(el('p', { class: 'muted small', text: 'Showing the first 600. Search to narrow it down.' }));
    return part;
  }
  async function loadLib(id, fresh) {
    loadShelf(id, fresh);
    libs.set(id, { loading: true, ...(libs.get(id) || {}) });
    try { libs.set(id, { data: await api(`/api/peers/${id}/library${fresh ? '?refresh=1' : ''}`) }); }
    catch (e) { libs.set(id, { error: e.message }); }
    if (state.view === 'peer:' + id) render();
  }
  function play(peerId, v, canCopy) {
    const peerName = info.peers.find(x => x.id === peerId)?.name || 'the other PC';
    const video = v.playable ? el('video', { src: `/peerstream/${peerId}/${v.id}`, controls: true, autoplay: true, class: 'peer-video', preload: 'metadata' })
      : el('p', { class: 'muted', 'data-copy-label': 'cant-play', text: 'This format can’t play in the built-in player.' + (canCopy ? ` Save a copy to ${where()} to convert or open it there.` : '') });
    const dlg = modal(v.title, video,
      el('p', { class: 'muted small', text: `${v.name} · ${fmtSize(v.size)} · from ${peerName}` }),
      canCopy ? el('button', { class: 'btn small', type: 'button', 'data-copy-label': 'player', text: `⬇ Save a copy to ${where()}`, onclick: () => saveCopies(peerId, [v.id]) }) : null);
    dlg.addEventListener('close', () => { if (video.tagName === 'VIDEO') { video.pause(); video.removeAttribute('src'); video.load(); } }, { once: true });
  }
  function view(id) {
    const peer = info?.peers.find(x => x.id === id);
    const wrap = el('div', { class: 'device-view peer-view' });
    if (!peer) { wrap.append(el('p', { class: 'muted', text: 'This PC isn’t linked any more.' })); return wrap; }
    const L = libs.get(id), q = filter.get(id) || '', t = tab.get(id) || 'all';
    wrap.append(el('div', { class: 'section-head' }, el('h3', { text: `🖥 ${peer.name}` }),
      el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Refresh', onclick: () => loadLib(id, true) })),
      el('p', { class: 'muted small', 'data-copy-label': 'intro', text: 'Videos and books on another PC, shared with this one. They open from there, through this PC.' }));
    if (!L || (L.loading && !L.data)) { wrap.append(el('p', { class: 'muted', text: 'Loading…' })); if (!L) loadLib(id); return wrap; }
    if (L.error) { wrap.append(el('p', { class: 'error', text: L.error })); return wrap; }
    const d = L.data, canCopy = !!d.copies && !!info.copyDir;
    const shelf = shelves.get(id), hasBooks = !!(shelf && (shelf.books.length || shelf.locked)), inBooks = t === 'books' && hasBooks;
    const hiddenCount = d.videos.filter(v => v.hidden).length;
    if (d.lockedAdult) wrap.append(el('p', { class: 'small' }, `🔒 ${d.lockedAdult} Adult video${d.lockedAdult > 1 ? 's are' : ' is'} hidden until you unlock the Adult section. `,
      el('button', { class: 'btn ghost small', type: 'button', text: 'Unlock', onclick: async () => { if (await unlockAdult()) loadLib(id, true); } })));
    if (d.copies && !info.copyDir && !inBooks) wrap.append(el('p', { class: 'muted small', text: isAdminUser() ? 'To save copies here, choose a folder for them in Settings → Other PCs.' : 'Saving copies needs an admin to choose a folder for them first.' }));
    const search = el('input', { type: 'search', placeholder: `Search ${peer.name}…`, value: q, class: 'peer-search' });
    search.addEventListener('input', () => { filter.set(id, search.value); const pos = search.selectionStart; render(); const s = document.querySelector('.peer-search'); if (s) { s.focus(); s.setSelectionRange(pos, pos); } });
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const vids = inBooks ? [] : d.videos.filter(v => (t === 'hidden') === !!v.hidden)
      .filter(v => words.every(w => `${v.title} ${v.name} ${v.series || ''}`.toLowerCase().includes(w)))
      .sort((a, b) => (a.series || a.title).localeCompare(b.series || b.title) || ((a.parsed.season ?? 0) - (b.parsed.season ?? 0)) || ((a.parsed.episode ?? 0) - (b.parsed.episode ?? 0)));
    const total = vids.reduce((n, v) => n + (v.size || 0), 0);
    wrap.append(el('div', { class: 'peer-tools' }, search,
      hiddenCount || hasBooks ? el('div', { class: 'peer-tabs', role: 'tablist' },
        el('button', { class: 'btn small' + (t !== 'hidden' && !inBooks ? ' primary' : ' ghost'), type: 'button', text: 'Videos', onclick: () => { tab.set(id, 'all'); render(); } }),
        hasBooks ? el('button', { class: 'btn small' + (inBooks ? ' primary' : ' ghost'), type: 'button', text: `📚 Books (${shelf.books.length})`, onclick: () => { tab.set(id, 'books'); render(); } }) : null,
        hiddenCount ? el('button', { class: 'btn small' + (t === 'hidden' ? ' primary' : ' ghost'), type: 'button', text: `Hidden (${hiddenCount})`, onclick: () => { tab.set(id, 'hidden'); render(); } }) : null) : null,
      canCopy && vids.length ? el('button', { class: 'btn ghost small', type: 'button', 'data-copy-label': 'save-all', text: `⬇ Save all shown (${vids.length}, ${fmtSize(total)})`, onclick: () => {
        if (confirm(`Save copies of ${vids.length} video${vids.length > 1 ? 's' : ''} (${fmtSize(total)}) to ${info.copyDir} on ${where()}?`)) saveCopies(id, vids.map(v => v.id));
      } }) : null));
    wrap.append(copiesPanel(id));
    if (inBooks) { wrap.append(booksPart(id, words)); return wrap; }
    wrap.append(el('p', { class: 'muted small', text: `${vids.length} of ${d.videos.filter(v => (t === 'hidden') === !!v.hidden).length} videos` }));
    wrap.append(el('div', { class: 'peer-grid' }, ...vids.slice(0, 600).map(v => el('div', { class: 'peer-card' + (v.category === 'adult' ? ' adult' : ''), title: v.name },
      el('button', { class: 'peer-open', type: 'button', onclick: () => play(id, v, canCopy) },
        el('div', { class: 'peer-thumb' }, v.hasThumb ? el('img', { src: `/peerthumb/${id}/${v.id}`, alt: '', loading: 'lazy' }) : el('span', { text: v.ext.slice(1).toUpperCase() })),
        el('div', { class: 'peer-title', text: v.title }),
        el('div', { class: 'muted small', text: [v.duration ? fmtTime(v.duration) : null, fmtSize(v.size), v.playable ? null : 'can’t play here'].filter(Boolean).join(' · ') }),
        v.leaving ? el('div', { class: 'small peer-leaving', text: `🗑 Leaving ${new Date(v.leaving).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}` }) : null),
      canCopy ? el('button', { class: 'peer-save icon-btn', type: 'button', 'data-copy-label': 'card', text: '⬇', title: `Save a copy to ${where()}`, onclick: () => saveCopies(id, [v.id]) }) : null))));
    if (vids.length > 600) wrap.append(el('p', { class: 'muted small', text: 'Showing the first 600. Search to narrow it down.' }));
    return wrap;
  }

  // ---------- sidebar entries ----------
  function updateNav() {
    const nav = $('#views'); if (!nav) return;
    nav.querySelectorAll('[data-peer]').forEach(a => { if (!info?.peers.some(x => x.id === a.dataset.peer)) a.remove(); });
    for (const p of info?.peers || []) {
      let a = nav.querySelector(`[data-peer="${p.id}"]`);
      if (!a) {
        a = el('a', { 'data-peer': p.id, onclick: () => { state.view = 'peer:' + p.id; state.group = null; state.folder = null; closeSidebar(); render(); } },
          el('span', { class: 'peer-nav-name' }), el('span', { class: 'count' }));
        const before = [...nav.children].find(x => /Library stats|Find a line|Missing episodes/.test(x.textContent));
        nav.insertBefore(a, before || null);
      }
      a.querySelector('.peer-nav-name').textContent = `🖥 ${p.name}`;
      a.classList.toggle('active', state.view === 'peer:' + p.id && !state.folder);
    }
  }
  const _sidebar = renderSidebar;
  renderSidebar = function (...a) { const r = _sidebar.apply(this, a); updateNav(); return r; };
  const _special = renderSpecialView;
  renderSpecialView = function () {
    if (typeof state.view === 'string' && state.view.startsWith('peer:')) {
      $('#empty').classList.add('hidden'); state.list = [];
      $('#grid').className = 'stats-wrap'; $('#grid').append(view(state.view.slice(5)));
      return true;
    }
    return _special();
  };

  // ---------- Settings → Libraries on other PCs (everyone who can see other PCs) ----------
  const askBox = document.getElementById('peerAskBox');
  function drawAsk() {
    if (!askBox) return;
    askBox.closest('.peer-ask-wrap')?.classList.toggle('hidden', !info?.canBrowse);
    if (!info?.canBrowse) return askBox.replaceChildren();
    const ADDR = 'Other PC’s address, e.g. http://living-room.tail1234.ts.net:8420';
    const addr = el('input', { placeholder: ADDR, 'aria-label': 'Other PC’s address' });
    const note = el('input', { placeholder: 'A note for them (optional)', maxlength: 200, 'aria-label': 'Note' });
    const addr2 = el('input', { placeholder: ADDR, 'aria-label': 'Other PC’s address' });
    const code = el('input', { placeholder: 'Code', maxlength: 12, 'aria-label': 'Code', class: 'peer-code-in' });
    const msg = el('div', { class: 'error' });
    const status = { pending: 'waiting for approval', approved: '✓ approved — it’s in your sidebar', declined: 'declined', expired: 'expired' };
    askBox.replaceChildren(...[
      el('p', { class: 'muted small', text: 'Show the library of another PC running Smile Media Streamer here. Both PCs need to be on the same tailnet or home network, with “Other devices” turned on there.' }),
      el('div', { class: 'peer-ways' },
        el('form', { class: 'peer-way stack', onsubmit: async e => {
          e.preventDefault(); msg.textContent = '';
          try { const r = await api('/api/peers/ask', { method: 'POST', body: { url: addr.value, message: note.value } }); toast(`Request sent to ${r.name}`); await loadInfo(); }
          catch (x) { msg.textContent = x.message; }
        } }, el('h4', { text: 'Ask to share' }), el('p', { class: 'muted small', text: 'Its admin decides whether, and what, to share.' }), addr, note, el('button', { class: 'btn small', text: 'Ask to share' })),
        el('form', { class: 'peer-way stack', onsubmit: async e => {
          e.preventDefault(); msg.textContent = '';
          try { const r = await api('/api/peers/add', { method: 'POST', body: { url: addr2.value, code: code.value } }); toast(`Added ${r.name}`); addr2.value = code.value = ''; await loadInfo(); if (settings?.open && isAdminUser()) drawSettings(); }
          catch (x) { msg.textContent = x.message; }
        } }, el('h4', { text: 'Enter a code' }), el('p', { class: 'muted small', text: 'Got a code from that PC’s admin? It works once, for 10 minutes.' }), addr2, code, el('button', { class: 'btn small', text: 'Add' }))),
      msg,
      info.requests?.some(q => q.status === 'pending') ? el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Check now', onclick: async () => {
        try { await api('/api/peers/ask/check', { method: 'POST', body: {} }); await loadInfo(); } catch (x) { toast(x.message); }
      } }) : null,
      info.requests?.length ? el('ul', { class: 'list' }, ...info.requests.map(q => el('li', {},
        el('span', { text: `${q.name || q.url}` }), el('span', { class: 'muted small', text: ` · ${status[q.status] || q.status}${isAdminUser() && q.user !== state.user ? ` · asked by ${q.user}` : ''}` }),
        el('button', { class: 'btn ghost small', type: 'button', text: q.status === 'pending' ? 'Cancel' : '✕', onclick: async () => { await api(`/api/peers/ask/${q.rid}`, { method: 'DELETE' }); loadInfo(); } })))) : null].filter(Boolean));
  }

  // ---------- Settings → Other PCs (admin) ----------
  const box = document.getElementById('peersBox');
  const check = (label, checked, onchange, cls, title) => el('label', { class: 'check small' + (cls ? ' ' + cls : ''), title }, el('input', { type: 'checkbox', checked, onchange }), ' ', label);
  function shareChecks(o, save, { adult = info.adultSettings } = {}) {
    return el('span', { class: 'peer-share' },
      check('Copies', o.copies, e => save({ copies: e.target.checked })),
      adult ? check('Adult', o.adult, e => save({ adult: e.target.checked }), 'adult-only') : null,
      check('Hidden', o.hidden, e => save({ hidden: e.target.checked })),
      check('Info lookups', o.lookups !== false, e => save({ lookups: e.target.checked }), null, 'Lets that PC get movie, show, anime and comic info with this PC’s API keys (the keys themselves stay here)'));
  }
  function drawSettings() {
    if (!box || !info || !isAdminUser()) return;
    const msg = el('div', { class: 'error' });
    const name = el('input', { value: info.me.name, maxlength: 60, 'aria-label': 'This PC’s name' });
    const codeBox = el('div', { class: 'peer-invite' });
    const grant = { copies: info.share.copies, adult: false, hidden: false }; // what the next code shares
    const dirs = state.dirs || [];
    const folder = el('select', { class: 'series-input', 'aria-label': 'Folder for copies', onchange: async e => {
      try { info.copyDir = (await api('/api/peers/copydir', { method: 'POST', body: { dir: e.target.value } })).copyDir; toast(info.copyDir ? 'Copies will be saved there' : 'Copies turned off here'); } catch (x) { toast(x.message); }
    } }, el('option', { value: '', text: dirs.length ? '— choose a library folder —' : 'Add a library folder first' }), ...dirs.map(d => el('option', { value: d, text: d, selected: d === info.copyDir })));
    const saveDefaults = async o => { try { info.share = (await api('/api/peers/share', { method: 'POST', body: o })).share; toast('Saved'); drawSettings(); } catch (x) { toast(x.message); } };
    box.replaceChildren(...[
      el('p', { class: 'muted small', text: 'Show the library of another PC running Smile Media Streamer here, or share this one, over Tailscale or your home network. Turn on “Other devices” (above) on the PC that shares.' }),
      el('form', { class: 'row', onsubmit: async e => { e.preventDefault(); try { info.me = (await api('/api/peers/name', { method: 'POST', body: { name: name.value } })).me; toast('Saved'); } catch (x) { toast(x.message); } } },
        el('label', { class: 'small', text: 'This PC’s name' }), name, el('button', { class: 'btn small', text: 'Save' })),
      el('label', { class: 'field small' }, 'Save copies from other PCs into', folder),
      info.lookupsVia?.length ? el('p', { class: 'muted small', text: `Movie & show info: this PC has no key of its own for ${info.lookupsVia.join(', ')}, so a linked PC looks those up with its key.` }) : null,

      el('h4', { text: 'Share this library with another PC' }),
      el('div', { class: 'small' }, 'For PCs without their own choice, share: ', shareChecks(info.share, saveDefaults)),
      el('p', { class: 'muted small', text: 'Copies: they can save a copy of a video. Adult and hidden videos are only shared if you tick them, and Adult ones still follow the other PC’s Adult lock and age rules.' }),
      el('p', { class: 'muted small', text: '🏠 Home videos (no match on TMDB, MyAnimeList or the Adult source) stay on this PC. A video is shared once it has a match, e.g. after “Wrong match?”.' }),
      el('div', { class: 'peer-ways' },
        el('div', { class: 'peer-way' }, el('h4', { text: 'Make a code' }),
          el('p', { class: 'muted small', text: 'Give it to someone on the other PC. Making it is the approval, so choose what it shares:' }),
          el('div', { class: 'small' }, shareChecks(grant, o => Object.assign(grant, o))),
          el('button', { class: 'btn small', type: 'button', text: 'Make a code', onclick: async () => {
            try {
              const r = await api('/api/peers/invite', { method: 'POST', body: grant });
              const g = [r.grants.copies ? 'copies' : null, r.grants.adult ? 'Adult videos' : null, r.grants.hidden ? 'hidden videos' : null].filter(Boolean);
              codeBox.replaceChildren(el('div', { class: 'peer-code', text: r.code.replace(/(.{4})(.{4})/, '$1 $2') }),
                el('p', { class: 'small', text: `Shares the library${g.length ? ', with ' + g.join(', ') : ''}. On the other PC: Settings → Libraries on other PCs → Enter a code, with one of these addresses. It works once, for 10 minutes.` }),
                r.addresses.length ? el('ul', { class: 'small' }, ...r.addresses.map(a => el('li', {}, el('code', { text: a.url }), ` (${a.label})`)))
                  : el('p', { class: 'error', text: '“Other devices” is off on this PC, so the other PC can’t reach it. Turn it on above first.' }));
            } catch (x) { msg.textContent = x.message; }
          } }), codeBox),
        el('div', { class: 'peer-way peer-requests' }, el('h4', { text: `Approve requests${info.incoming?.length ? ` (${info.incoming.length})` : ''}` }),
          info.incoming?.length ? null : el('p', { class: 'muted small', text: 'No requests waiting. Someone on another PC can ask from their Settings → Libraries on other PCs → Ask to share.' }),
          ...(info.incoming || []).map(r => {
          const opts = { copies: info.share.copies, adult: false, hidden: false };
          return el('div', { class: 'peer-request' },
            el('div', {}, el('b', { text: r.fromName }), el('span', { text: ` — says they’re “${r.user}”` }),
              el('span', { class: 'muted small', text: ` · from ${r.ip} · ${new Date(r.created).toLocaleString()}` })),
            r.message ? el('div', { class: 'small', text: `“${r.message}”` }) : null,
            r.cluster ? el('div', { class: 'small', text: `🖧 Asks to JOIN this PC’s cluster: once approved it is linked with every member of the cluster, not only this PC, and each member shares with it as set there. This PC shares:` }) : null,
            el('div', { class: 'small' }, 'Share: ', shareChecks(opts, o => Object.assign(opts, o))),
            el('div', { class: 'row-btns' },
              el('button', { class: 'btn small primary', type: 'button', text: r.cluster ? 'Approve: join the cluster' : 'Approve', onclick: async () => { try { await api(`/api/peers/requests/${r.rid}/approve`, { method: 'POST', body: r.cluster ? { ...opts, cluster: true } : opts }); toast(r.cluster ? `${r.fromName} joins the cluster` : `Sharing with ${r.fromName}`); await loadInfo(); drawSettings(); } catch (x) { toast(x.message); } } }),
              el('button', { class: 'btn ghost small', type: 'button', text: 'Decline', onclick: async () => { await api(`/api/peers/requests/${r.rid}/decline`, { method: 'POST', body: {} }); await loadInfo(); drawSettings(); } })));
        }))),

      info.clients?.length ? el('h4', { text: 'PCs this library is shared with' }) : null,
      info.clients?.length ? el('ul', { class: 'list peer-clients' }, ...info.clients.map(c => el('li', {},
        el('span', { text: `${c.name} can see this library` }), el('span', { class: 'muted small', text: c.lastSeen ? ` · last seen ${new Date(c.lastSeen).toLocaleDateString()}` : '' }),
        shareChecks(c, async o => { try { await api(`/api/peers/clients/${c.id}`, { method: 'POST', body: o }); toast('Saved'); await loadInfo(); drawSettings(); } catch (x) { toast(x.message); } }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Stop sharing', onclick: async () => { if (!confirm(`Stop sharing this library with ${c.name}?`)) return; await api(`/api/peers/clients/${c.id}`, { method: 'DELETE' }); await loadInfo(); drawSettings(); } })))) : null,

      msg,
      el('h4', { text: 'Libraries shown here' }),
      el('p', { class: 'muted small', text: info.peers.length ? 'To add another: Settings → Libraries on other PCs (Ask to share, or Enter a code).' : 'None yet. Add one in Settings → Libraries on other PCs (Ask to share, or Enter a code).' }),
      info.peers.length ? el('ul', { class: 'list' }, ...info.peers.map(p => el('li', {},
        el('span', { text: `🖥 ${p.name}` }), el('span', { class: 'muted small', text: ` · ${p.url}` }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => { if (!confirm(`Stop showing ${p.name}’s library here?`)) return; await api(`/api/peers/${p.id}`, { method: 'DELETE' }); if (state.view === 'peer:' + p.id) state.view = 'all'; await loadInfo(); drawSettings(); render(); } })))) : null].filter(Boolean));
  }
  const settings = document.getElementById('settings');
  if (settings) new MutationObserver(() => { if (settings.open) loadInfo().then(drawSettings); }).observe(settings, { attributes: true, attributeFilter: ['open'] });

  // ---------- share request notices (admins) ----------
  let toldRequests = false;
  function noticeRequests() {
    if (toldRequests || !isAdminUser() || !info?.incoming?.length) return;
    toldRequests = true;
    toast(`🖥 ${info.incoming.length} share request${info.incoming.length > 1 ? 's' : ''} waiting — see Settings → Other PCs`);
  }
  const _connect = connectEvents;
  connectEvents = function (...a) {
    const r = _connect.apply(this, a);
    try { events?.addEventListener('peerrequest', e => { const d = JSON.parse(e.data); toast(`🖥 ${d.fromName} (says they’re “${d.user}”) asks to see this library — Settings → Other PCs`); if (settings?.open) loadInfo().then(drawSettings); }); } catch {}
    return r;
  };

  document.head.append(el('style', { text: `
    .peer-view .peer-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 4px 0 8px; }
    .peer-view .peer-search { max-width: 360px; }
    .peer-tabs { display: flex; gap: 4px; }
    .peer-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; }
    .peer-card { position: relative; background: var(--panel, rgba(255,255,255,.04)); border-radius: 10px; overflow: hidden; }
    .peer-card:hover { outline: 2px solid var(--accent, #c0f); }
    .peer-open { display: block; width: 100%; background: none; border: 0; padding: 0 0 8px; color: inherit; text-align: left; cursor: pointer; font: inherit; }
    .peer-save { position: absolute; top: 6px; right: 6px; background: rgba(0,0,0,.6); color: #fff; border-radius: 999px; }
    .peer-thumb { aspect-ratio: 16/9; background: #000; display: flex; align-items: center; justify-content: center; color: #888; font-weight: 700; }
    .peer-thumb img { width: 100%; height: 100%; object-fit: cover; }
    body.blur-adult .peer-card.adult .peer-thumb img { filter: blur(18px); }
    body.blur-adult .peer-card.adult:hover .peer-thumb img { filter: none; }
    .peer-title { padding: 6px 8px 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .peer-open .small { padding: 0 8px; }
    .peer-leaving { color: #fb3; }
    .peer-copies:not(:empty) { margin: 8px 0 12px; padding: 8px 12px; border-radius: 10px; background: var(--panel, rgba(255,255,255,.04)); }
    .peer-copies h4 { margin: 0 0 6px; }
    .peer-copy { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 4px 0; }
    .peer-copy-text { flex: 1 1 260px; min-width: 0; }
    .peer-copy progress { flex: 0 1 160px; }
    .peer-copy.failed .muted, .peer-copy.paused .muted { color: var(--danger, #f77); }
    .peer-video { width: 100%; max-height: 70vh; background: #000; border-radius: 8px; }
    .peer-code { font: 600 1.8em/1.4 ui-monospace, Consolas, monospace; letter-spacing: .15em; margin: 8px 0; }
    .peer-code-in { max-width: 140px; text-transform: uppercase; }
    .peer-share { display: inline-flex; flex-wrap: wrap; gap: 10px; margin: 0 8px; }
    .peer-share .check { margin: 0; }
    .peer-requests { margin: 0; }
    .peer-ways { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin: 8px 0; }
    .peer-way { padding: 10px 12px; border-radius: 10px; background: var(--panel, rgba(255,255,255,.04)); display: grid; gap: 6px; align-content: start; }
    .peer-way h4 { margin: 0; }
    .peer-way p { margin: 0; }
    .peer-request { padding: 8px 10px; border-radius: 8px; background: var(--panel, rgba(255,255,255,.04)); margin-bottom: 6px; display: grid; gap: 4px; }` }));

  // Nothing of one person's (or of the unlocked Adult section) stays on screen for the next one.
  const dropLists = () => { libs.clear(); shelves.clear(); if (typeof BK !== 'undefined') BK.peer.clear(); };
  const _out = signOut; signOut = async function (...a) { dropLists(); info = null; return _out.apply(this, a); };
  const _lock = lockAdult; lockAdult = async function (...a) { const r = await _lock.apply(this, a); dropLists(); if (typeof state.view === 'string' && state.view.startsWith('peer:')) render(); return r; };
  const _unlock = unlockAdult; unlockAdult = async function (...a) { const r = await _unlock.apply(this, a); if (r) dropLists(); return r; };

  // Linked PCs appear in the sidebar once signed in; admins hear about waiting share requests.
  const _onStart = onAppStart;
  onAppStart = async function (...a) { const r = await _onStart.apply(this, a); loadInfo().then(noticeRequests); return r; };
})();
