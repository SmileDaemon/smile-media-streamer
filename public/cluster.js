// Clusters of PCs (server: lib/cluster.js; built on the linked PCs of peers.js).
//  - Sidebar "🖧 Cluster": every member's shared videos (and linked clusters') as one library. The same title on
//    several PCs shows once and plays from the fastest; titles that are on this PC too open here. Watch position is
//    kept per title. "⬇ Save a copy" takes pieces from every PC that has the same file, and says which ones.
//  - Settings → Cluster (admin): start or join a cluster (code, or ask and be approved), find PCs on the tailnet and
//    home network, members (remove, leave), links with other clusters (code; what they see; cut).
(() => {
  let info = null; // GET /api/cluster
  let lib = null, libErr = '', q = '', tab = 'videos';
  let books = null; // merged shelves of the members
  let copyT = null;
  const VIEW = 'cluster';
  const where = () => window.peerCopyWhere || 'this PC';
  const show = () => !!(info?.canBrowse && (info.cluster || info.links?.length));

  async function loadInfo() {
    try { info = await api('/api/cluster'); } catch { info = null; }
    updateNav();
    if (info?.copies?.some(j => ['queued', 'copying', 'checking'].includes(j.status))) watchCopies();
    return info;
  }
  async function loadLib(fresh) {
    libErr = '';
    try { lib = await api('/api/cluster/library' + (fresh ? '?refresh=1' : '')); } catch (e) { lib = null; libErr = e.message; }
    loadBooks(fresh);
    if (state.view === VIEW) render();
  }
  async function loadBooks(fresh) {
    if (typeof BK === 'undefined' || bkOnTv() || !info?.cluster) { books = null; return; }
    const seen = new Map(); let locked = 0;
    for (const m of info.cluster.members) {
      let r; try { r = await api(`/api/peerbooks/${m.id}${fresh ? '?refresh=1' : ''}`); } catch { continue; }
      locked += r.locked || 0;
      for (const b of r.books || []) { // the same book on several PCs shows once
        const k = `${(b.title || '').toLowerCase()}|${(b.author || '').toLowerCase()}|${b.number ?? ''}`;
        if (!seen.has(k)) { seen.set(k, b); BK.peer.set(b.id, b); }
      }
    }
    books = { books: [...seen.values()], locked };
    if (state.view === VIEW) render();
  }

  // ---------- copies ----------
  function watchCopies() {
    clearTimeout(copyT);
    copyT = setTimeout(async () => {
      try { info.copies = (await api('/api/cluster')).copies; } catch { return; }
      if (state.view === VIEW) drawCopies();
      if (info.copies.some(j => ['queued', 'copying', 'checking'].includes(j.status))) watchCopies();
      else if (info.copies.some(j => j.status === 'done')) loadVideos?.();
    }, 1500);
  }
  async function saveCopies(keys) {
    try {
      const r = await api('/api/cluster/copy', { method: 'POST', body: { keys } });
      info.copies = r.copies;
      toast(r.added ? (r.added === 1 ? `Saving a copy to ${where()}…` : `Saving ${r.added} copies to ${where()}…`) : 'Already saving');
      drawCopies(); watchCopies();
    } catch (e) { toast(e.message); }
  }
  const copyAction = (j, act) => api(`/api/cluster/copies/${j.id}/${act}`, { method: 'POST', body: {} }).then(loadInfo).then(drawCopies).catch(e => toast(e.message));
  function copiesPanel() {
    const list = info?.copies || [];
    if (!list.length) return el('div', { class: 'peer-copies cl-copies' });
    return el('div', { class: 'peer-copies cl-copies' }, el('h4', { text: `Copies to ${where()}` }),
      ...list.map(j => {
        const pct = j.size ? Math.floor(j.done / j.size * 100) : 0;
        const label = { queued: 'Waiting…', copying: `${pct}% of ${fmtSize(j.size)}`, checking: 'Checking the copy…', paused: `Paused at ${pct}% — ${j.error}`, failed: j.error, done: `✓ Saved as ${j.output}`, cancelled: 'Cancelled' }[j.status] || j.status;
        return el('div', { class: 'peer-copy ' + j.status },
          el('div', { class: 'peer-copy-text' }, el('b', { text: j.title }), el('span', { class: 'muted small', text: ` ${label}` }),
            el('div', { class: 'muted small', text: `From ${j.from.join(', ')}${j.status === 'copying' && j.active?.length ? ` · now from ${j.active.length}` : ''}` })),
          j.status === 'copying' ? el('progress', { max: 100, value: pct }) : null,
          el('span', { class: 'row-btns' },
            ['queued', 'copying'].includes(j.status) ? el('button', { class: 'btn ghost small', type: 'button', text: 'Cancel', onclick: () => copyAction(j, 'cancel') }) : null,
            ['paused', 'failed'].includes(j.status) ? el('button', { class: 'btn small', type: 'button', text: 'Resume', onclick: () => copyAction(j, 'resume') }) : null,
            ['done', 'failed', 'cancelled', 'paused'].includes(j.status) ? el('button', { class: 'btn ghost small', type: 'button', text: '✕', title: 'Remove from this list', onclick: () => copyAction(j, 'clear') }) : null));
      }));
  }
  function drawCopies() { const b = document.querySelector('.cl-view .cl-copies'); if (b) b.replaceWith(copiesPanel()); }

  // ---------- playing ----------
  function play(v) {
    if (v.local) { const lv = state.videos?.find(x => x.id === v.local); if (lv) return openPlayer(lv); }
    const canCopy = info.copyDir && v.sources.some(s => s.copies);
    const video = v.playable ? el('video', { src: `/clusterstream/${encodeURIComponent(v.key)}`, controls: true, autoplay: true, class: 'peer-video', preload: 'metadata' })
      : el('p', { class: 'muted', text: 'This format can’t play in the built-in player.' + (canCopy ? ` Save a copy to ${where()} to convert or open it there.` : '') });
    let last = 0;
    const savePos = () => { if (video.tagName !== 'VIDEO' || !video.duration) return; v.pos = video.currentTime; api('/api/cluster/progress', { method: 'POST', body: { key: v.key, t: video.currentTime, d: video.duration } }).catch(() => {}); };
    if (video.tagName === 'VIDEO') {
      // the spot as saved now (the phone's own player saves it as well, so v.pos may be old)
      const fresh = api(`/api/cluster/progress?key=${encodeURIComponent(v.key)}`).then(r => { v.pos = r.t || 0; }).catch(() => {});
      video.addEventListener('loadedmetadata', async () => { await fresh; if (v.pos > 5 && v.pos < video.duration - 10) video.currentTime = v.pos; }, { once: true });
      video.addEventListener('timeupdate', () => { if (Date.now() - last > 10e3) { last = Date.now(); savePos(); } });
      video.addEventListener('pause', savePos);
    }
    const dlg = modal(v.title, video,
      el('p', { class: 'muted small', text: `${fmtSize(v.size)} · on ${v.sources.map(s => s.from).join(', ')}` }),
      canCopy ? el('button', { class: 'btn small', type: 'button', text: `⬇ Save a copy to ${where()}`, onclick: () => saveCopies([v.key]) }) : null);
    dlg.addEventListener('close', () => { if (video.tagName === 'VIDEO') { savePos(); video.pause(); video.removeAttribute('src'); video.load(); } }, { once: true });
  }

  // ---------- the view ----------
  function view() {
    const wrap = el('div', { class: 'device-view peer-view cl-view' });
    const title = info?.cluster ? `🖧 ${info.cluster.name}` : '🖧 Cluster';
    wrap.append(el('div', { class: 'section-head' }, el('h3', { text: title }),
      el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Refresh', onclick: () => loadLib(true) })),
      el('p', { class: 'muted small', text: `Everything the PCs in this cluster${info?.links?.length ? ' and linked clusters' : ''} share with this one, as one library. A title on several PCs plays from the fastest.` }));
    if (!lib && !libErr) { wrap.append(el('p', { class: 'muted', text: 'Loading…' })); loadLib(); return wrap; }
    if (libErr) { wrap.append(el('p', { class: 'error', text: libErr })); return wrap; }
    for (const e of lib.errors || []) wrap.append(el('p', { class: 'muted small', text: `⚠ ${e}` }));
    if (lib.lockedAdult) wrap.append(el('p', { class: 'small' }, `🔒 ${lib.lockedAdult} Adult video${lib.lockedAdult > 1 ? 's are' : ' is'} hidden until you unlock the Adult section. `,
      el('button', { class: 'btn ghost small', type: 'button', text: 'Unlock', onclick: async () => { if (await unlockAdult()) loadLib(true); } })));
    const search = el('input', { type: 'search', placeholder: 'Search the cluster…', value: q, class: 'peer-search' });
    search.addEventListener('input', () => { q = search.value; const pos = search.selectionStart; render(); const s = document.querySelector('.cl-view .peer-search'); if (s) { s.focus(); s.setSelectionRange(pos, pos); } });
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hasBooks = !!(books && (books.books.length || books.locked)), inBooks = tab === 'books' && hasBooks;
    const vids = inBooks ? [] : lib.videos.filter(v => words.every(w => `${v.title} ${v.series || ''} ${v.sources.map(s => s.from).join(' ')}`.toLowerCase().includes(w)))
      .sort((a, b) => (a.series || a.title).localeCompare(b.series || b.title) || ((a.parsed.season ?? 0) - (b.parsed.season ?? 0)) || ((a.parsed.episode ?? 0) - (b.parsed.episode ?? 0)));
    const copyable = vids.filter(v => !v.local && v.sources.some(s => s.copies));
    wrap.append(el('div', { class: 'peer-tools' }, search,
      hasBooks ? el('div', { class: 'peer-tabs', role: 'tablist' },
        el('button', { class: 'btn small' + (!inBooks ? ' primary' : ' ghost'), type: 'button', text: 'Videos', onclick: () => { tab = 'videos'; render(); } }),
        el('button', { class: 'btn small' + (inBooks ? ' primary' : ' ghost'), type: 'button', text: `📚 Books (${books.books.length})`, onclick: () => { tab = 'books'; render(); } })) : null,
      info.copyDir && copyable.length ? el('button', { class: 'btn ghost small', type: 'button', text: `⬇ Save all shown that aren’t here (${copyable.length})`, onclick: () => {
        if (confirm(`Save copies of ${copyable.length} video${copyable.length > 1 ? 's' : ''} to ${where()}?`)) saveCopies(copyable.map(v => v.key));
      } }) : null));
    wrap.append(copiesPanel());
    if (inBooks) {
      const list = books.books.filter(b => words.every(w => `${b.title} ${b.author}`.toLowerCase().includes(w))).sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
      wrap.append(el('p', { class: 'muted small', text: `${list.length} of ${books.books.length} books` }), el('div', { class: 'bk-grid' }, list.slice(0, 600).map(bkCard)));
      return wrap;
    }
    wrap.append(el('p', { class: 'muted small', text: `${vids.length} of ${lib.videos.length} videos` }));
    wrap.append(el('div', { class: 'peer-grid' }, ...vids.slice(0, 600).map(v => {
      const canCopy = info.copyDir && !v.local && v.sources.some(s => s.copies);
      const pct = v.pos && v.duration ? Math.min(100, v.pos / v.duration * 100) : 0;
      return el('div', { class: 'peer-card' + (v.category === 'adult' ? ' adult' : ''), title: v.sources.map(s => s.from).join(', ') },
        el('button', { class: 'peer-open', type: 'button', onclick: () => play(v) },
          el('div', { class: 'peer-thumb' }, v.hasThumb ? el('img', { src: `/clusterthumb/${encodeURIComponent(v.key)}`, alt: '', loading: 'lazy' }) : el('span', { text: (v.ext || '').slice(1).toUpperCase() })),
          pct ? el('div', { class: 'cl-progress' }, el('span', { style: `width:${pct}%` })) : null,
          el('div', { class: 'peer-title', text: v.title }),
          el('div', { class: 'muted small', text: [v.duration ? fmtTime(v.duration) : null, fmtSize(v.size), v.local ? `also on ${where()}` : v.sources.length > 1 ? `on ${v.sources.length} PCs` : `on ${v.sources[0].from}`, v.playable ? null : 'can’t play here'].filter(Boolean).join(' · ') })),
        canCopy ? el('button', { class: 'peer-save icon-btn', type: 'button', text: '⬇', title: `Save a copy to ${where()} (from ${v.sources.filter(s => s.copies).map(s => s.from).join(', ')})`, onclick: () => saveCopies([v.key]) }) : null);
    })));
    if (vids.length > 600) wrap.append(el('p', { class: 'muted small', text: 'Showing the first 600. Search to narrow it down.' }));
    return wrap;
  }

  // ---------- sidebar ----------
  function updateNav() {
    const nav = $('#views'); if (!nav) return;
    let a = nav.querySelector('[data-cluster]');
    if (!show()) { a?.remove(); return; }
    if (!a) {
      a = el('a', { 'data-cluster': '1', onclick: () => { state.view = VIEW; state.group = null; state.folder = null; closeSidebar(); render(); } }, el('span', { class: 'cl-nav-name' }), el('span', { class: 'count' }));
      const before = nav.querySelector('[data-peer]') || [...nav.children].find(x => /Library stats|Find a line|Missing episodes/.test(x.textContent));
      nav.insertBefore(a, before || null);
    }
    a.querySelector('.cl-nav-name').textContent = `🖧 ${info.cluster?.name || 'Cluster'}`;
    a.classList.toggle('active', state.view === VIEW && !state.folder);
  }
  const _sidebar = renderSidebar;
  renderSidebar = function (...a) { const r = _sidebar.apply(this, a); updateNav(); return r; };
  const _special = renderSpecialView;
  renderSpecialView = function () {
    if (state.view === VIEW) { $('#empty').classList.add('hidden'); state.list = []; $('#grid').className = 'stats-wrap'; $('#grid').append(view()); return true; }
    return _special();
  };

  // ---------- Settings → Cluster (admin) ----------
  let box = null;
  (function inject() {
    const anchor = document.getElementById('peersBox'); if (!anchor) return;
    box = el('div', { id: 'clusterBox' });
    anchor.after(el('h3', { text: 'Cluster' }), box);
  })();
  const check = (label, checked, onchange, title) => el('label', { class: 'check small', title }, el('input', { type: 'checkbox', checked, onchange }), ' ', label);
  const grantChecks = (o, adult) => el('span', { class: 'peer-share' },
    check('Copies', o.copies, e => { o.copies = e.target.checked; }),
    adult ? check('Adult', o.adult, e => { o.adult = e.target.checked; }) : null,
    check('Hidden', o.hidden, e => { o.hidden = e.target.checked; }));
  let found = null;
  async function drawSettings() {
    if (!box || !isAdminUser()) return;
    await loadInfo(); if (!info) return;
    let adultOk = false; try { adultOk = !!(await api('/api/peers')).adultSettings; } catch {}
    const msg = el('div', { class: 'error' }), codeBox = el('div', { class: 'peer-invite' }), linkBox = el('div', { class: 'peer-invite' });
    const run = fn => async (...a) => { msg.textContent = ''; try { await fn(...a); } catch (x) { msg.textContent = x.message; } };
    const redraw = async () => { await loadInfo(); drawSettings(); };
    const showCode = (target, r, what) => target.replaceChildren(el('div', { class: 'peer-code', text: r.code.replace(/(.{4})(.{4})/, '$1 $2') }),
      el('p', { class: 'small', text: `${what} It works once, for 10 minutes, with one of these addresses:` }),
      r.addresses.length ? el('ul', { class: 'small' }, ...r.addresses.map(u => el('li', {}, el('code', { text: u })))) : el('p', { class: 'error', text: '“Other devices” is off on this PC, so other PCs can’t reach it. Turn it on above first.' }));
    const c = info.cluster, grant = { copies: true, adult: false, hidden: false }, lgrant = { copies: true, adult: false, hidden: false };
    const addr = el('input', { placeholder: 'Address of a PC in the cluster, e.g. http://den-pc:8420', 'aria-label': 'Address' });
    const code = el('input', { placeholder: 'Code', maxlength: 12, class: 'peer-code-in', 'aria-label': 'Code' });
    const laddr = el('input', { placeholder: 'Address of a PC in the other cluster', 'aria-label': 'Address' });
    const lcode = el('input', { placeholder: 'Code', maxlength: 12, class: 'peer-code-in', 'aria-label': 'Code' });
    const cname = el('input', { value: c?.name || '', maxlength: 60, 'aria-label': 'Cluster name' });
    box.replaceChildren(...[
      el('p', { class: 'muted small', text: 'A cluster links several PCs running Smile Media Streamer at once: a PC joins once and is then linked with every member, and everyone sees one library. What each PC shares stays its own choice (above), and home videos never leave their PC.' }),
      c ? el('form', { class: 'row', onsubmit: run(async e => { e.preventDefault(); await api('/api/cluster/name', { method: 'POST', body: { name: cname.value } }); toast('Saved'); redraw(); }) },
        el('label', { class: 'small', text: 'Cluster name' }), cname, el('button', { class: 'btn small', text: 'Save' })) : null,
      c ? el('ul', { class: 'list' }, el('li', {}, el('b', { text: `🖥 ${info.me.name}` }), el('span', { class: 'muted small', text: ' · this PC' })),
        ...info.members.map(m => el('li', {}, el('span', { text: `🖥 ${m.name}` }), el('span', { class: 'muted small', text: `${m.url ? ' · ' + m.url : ''}${m.pending ? ' · not linked yet (it may be off)' : ''}` }),
          ...(m.refused || []).map(t => el('div', { class: 'small', text: `⚠ ${t}` })),
          el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: run(async () => { if (!confirm(`Remove ${m.name} from the cluster? Every member stops sharing with it.`)) return; await api(`/api/cluster/members/${m.id}`, { method: 'DELETE' }); redraw(); }) })))) : null,
      c ? el('div', { class: 'row-btns' },
        el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Link missing members', onclick: run(async () => { await api('/api/cluster/sync', { method: 'POST', body: {} }); toast('Checked'); redraw(); }) }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Leave the cluster', onclick: run(async () => { if (!confirm('Leave the cluster? This PC stops sharing with its members and stops seeing theirs.')) return; await api('/api/cluster/leave', { method: 'POST', body: {} }); redraw(); updateNav(); }) })) : null,
      el('div', { class: 'peer-ways' },
        el('div', { class: 'peer-way' }, el('h4', { text: c ? 'Let a PC join' : 'Start a cluster' }),
          el('p', { class: 'muted small', text: 'Make a code for the PC that joins. Making it is the approval; this PC shares with it:' }),
          el('div', { class: 'small' }, grantChecks(grant, adultOk)),
          el('button', { class: 'btn small', type: 'button', text: 'Make a join code', onclick: run(async () => { const r = await api('/api/cluster/invite', { method: 'POST', body: grant }); showCode(codeBox, r, `On the other PC: Settings → Cluster → Join with a code.`); loadInfo(); }) }), codeBox),
        el('form', { class: 'peer-way stack', onsubmit: run(async e => { e.preventDefault(); await api('/api/cluster/join', { method: 'POST', body: { url: addr.value, code: code.value } }); toast('Joined the cluster'); addr.value = code.value = ''; redraw(); }) },
          el('h4', { text: 'Join with a code' }), el('p', { class: 'muted small', text: c ? 'Joining another cluster leaves this one.' : 'Got a code from an admin of a PC in the cluster?' }), addr, code,
          el('div', { class: 'row-btns' }, el('button', { class: 'btn small', text: 'Join' }),
            el('button', { class: 'btn ghost small', type: 'button', text: 'Ask to join instead', title: 'No code: that PC’s admin approves (Settings → Other PCs → Approve requests)', onclick: run(async () => { const r = await api('/api/cluster/ask', { method: 'POST', body: { url: addr.value } }); toast(`Asked ${r.name}; its admin approves`); }) })))),
      el('div', { class: 'row-btns' }, el('button', { class: 'btn ghost small', type: 'button', text: '🔎 Find PCs', title: 'Looks for PCs running Smile Media Streamer on your tailnet and home network. Finding one shares nothing.', onclick: run(async () => {
        found = 'searching'; drawFound(); found = (await api('/api/cluster/find', { method: 'POST', body: {} })).found; drawFound();
      }) })),
      el('div', { class: 'cl-found' }),
      el('h4', { text: 'Links with other clusters' }),
      el('p', { class: 'muted small', text: 'Two clusters can see each other’s combined library. Each side chooses what it gives, and either side can cut the link.' }),
      check('Share this PC’s videos with linked clusters', info.xlinkShare, run(async e => { await api('/api/cluster/xlink-share', { method: 'POST', body: { on: e.target.checked } }); toast('Saved'); })),
      el('div', { class: 'peer-ways' },
        el('div', { class: 'peer-way' }, el('h4', { text: 'Make a link code' }), el('p', { class: 'muted small', text: 'The other cluster gets:' }), el('div', { class: 'small' }, grantChecks(lgrant, adultOk)),
          el('button', { class: 'btn small', type: 'button', text: 'Make a link code', onclick: run(async () => { const r = await api('/api/cluster/link-invite', { method: 'POST', body: lgrant }); showCode(linkBox, r, 'On a PC of the other cluster: Settings → Cluster → Link with a code.'); }) }), linkBox),
        el('form', { class: 'peer-way stack', onsubmit: run(async e => { e.preventDefault(); const r = await api('/api/cluster/link', { method: 'POST', body: { url: laddr.value, code: lcode.value } }); toast(`Linked with ${r.name}`); laddr.value = lcode.value = ''; redraw(); }) },
          el('h4', { text: 'Link with a code' }), laddr, lcode, el('button', { class: 'btn small', text: 'Link' }))),
      info.links.length ? el('ul', { class: 'list' }, ...info.links.map(l => el('li', {}, el('span', { text: `🖧 ${l.name}` }), el('span', { class: 'muted small', text: ` · through ${l.gateway}${l.cut ? ' · cut by the other side' : ''}` }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Cut', onclick: run(async () => { if (!confirm(`Cut the link with ${l.name}? Neither cluster sees the other any more.`)) return; await api(`/api/cluster/links/${l.id}`, { method: 'DELETE' }); redraw(); }) })))) : null,
      info.linkClients.length ? el('h4', { text: 'Clusters that see this one' }) : null,
      info.linkClients.length ? el('ul', { class: 'list' }, ...info.linkClients.map(x => el('li', {}, el('span', { text: `🖧 ${x.name}` }), el('span', { class: 'muted small', text: ` · through ${x.via}` }),
        x.via === info.me.name ? el('span', { class: 'peer-share' }, ...['copies', ...(adultOk ? ['adult'] : []), 'hidden'].map(k => check(k[0].toUpperCase() + k.slice(1), x[k], run(async e => { await api(`/api/cluster/link-clients/${x.id}`, { method: 'POST', body: { [k]: e.target.checked } }); toast('Saved'); })))) : null,
        el('button', { class: 'btn ghost small', type: 'button', text: 'Cut', onclick: run(async () => { if (!confirm(`Cut the link with ${x.name}?`)) return; await api(`/api/cluster/link-clients/${x.id}`, { method: 'DELETE' }); redraw(); }) })))) : null,
      msg].filter(Boolean));
    drawFound();
    function drawFound() {
      const f = box.querySelector('.cl-found'); if (!f) return;
      if (!found) return f.replaceChildren();
      if (found === 'searching') return f.replaceChildren(el('p', { class: 'muted small', text: 'Looking on your tailnet and home network…' }));
      f.replaceChildren(found.length ? el('ul', { class: 'list' }, ...found.map(p => el('li', {},
        el('span', { text: `🖥 ${p.url}` }), el('span', { class: 'muted small', text: p.member ? ' · already linked' : ' · runs Smile Media Streamer' }),
        p.member ? null : el('button', { class: 'btn ghost small', type: 'button', text: 'Use this address', onclick: () => { addr.value = p.url; laddr.value = p.url; addr.focus(); } })))) : el('p', { class: 'muted small', text: 'No other PCs found. Is “Other devices” turned on there?' }));
    }
  }
  const settings = document.getElementById('settings');
  if (settings) new MutationObserver(() => { if (settings.open) drawSettings(); }).observe(settings, { attributes: true, attributeFilter: ['open'] });

  document.head.append(el('style', { text: `
    .cl-progress { height: 3px; background: rgba(255,255,255,.15); } .cl-progress span { display: block; height: 100%; background: var(--accent, #c0f); }
    .cl-found:not(:empty) { margin: 6px 0; }` }));

  const drop = () => { lib = null; books = null; };
  const _out = signOut; signOut = async function (...a) { drop(); info = null; return _out.apply(this, a); };
  const _lock = lockAdult; lockAdult = async function (...a) { const r = await _lock.apply(this, a); drop(); if (state.view === VIEW) render(); return r; };
  const _unlock = unlockAdult; unlockAdult = async function (...a) { const r = await _unlock.apply(this, a); if (r) drop(); return r; };
  const _onStart = onAppStart;
  onAppStart = async function (...a) { const r = await _onStart.apply(this, a); loadInfo(); return r; };
})();
