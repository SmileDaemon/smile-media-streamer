// Delete after watching (server: lib/autodelete.js).
//  - Settings → After watching: keep (default) / delete the ones I mark / delete every video I finish; admins also
//    choose who may delete files. Lists what you removed (Put back) and deletions waiting for others (Keep).
//  - Details screen: "🗑 Delete after I finish" for this video; for others, "Leaving on …" with a download link.
// Kids profiles never see any of it.
(() => {
  let st = null;
  async function load() { try { st = await api('/api/autodelete'); } catch { st = null; } draw(); return st; }
  const when = t => new Date(t).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const WAIT = { streaming: 'someone is watching it now', converting: 'it’s being converted', transcoding: 'someone is watching it now', busy: 'it’s in use' };

  // ---------- Settings ----------
  const box = document.getElementById('autoDelBox');
  function draw() {
    if (!box) return;
    box.closest('.autodel-wrap')?.classList.toggle('hidden', !st?.available);
    if (!st?.available) return box.replaceChildren();
    const mode = el('select', { class: 'series-input', 'aria-label': 'After I finish a video', onchange: async e => {
      try { st.mode = (await api('/api/autodelete/pref', { method: 'POST', body: { mode: e.target.value } })).mode; toast('Saved'); draw(); } catch (x) { toast(x.message); }
    } }, ...[['off', 'Keep it'], ['chosen', 'Delete the videos I mark (“Delete after I finish”)'], ['all', 'Delete every video I finish']]
      .map(([v, t]) => el('option', { value: v, text: t, selected: st.mode === v })));
    const parts = [
      el('label', { class: 'field' }, 'After I finish watching a video', mode),
      el('p', { class: 'muted small', text: st.deletes
        ? 'It leaves your library right away. The file goes to the Recycle Bin once nobody else needs it: 24 hours after anyone else last watched it, or right away if nobody else has. Others get a notice first, so they can save a copy.'
        : 'It leaves your library only. The file stays for everyone else.' }),
    ];
    if (isAdminUser()) parts.push(el('label', { class: 'field' }, 'Who can delete files this way',
      el('select', { class: 'series-input', onchange: async e => {
        try { st.whoDeletes = (await api('/api/autodelete/config', { method: 'POST', body: { whoDeletes: e.target.value } })).whoDeletes; toast('Saved'); load(); } catch (x) { toast(x.message); }
      } }, el('option', { value: 'everyone', text: 'Every account except kids profiles', selected: st.whoDeletes === 'everyone' }),
        el('option', { value: 'admins', text: 'Admins only (others just remove it from their own library)', selected: st.whoDeletes === 'admins' }))));
    if (st.pending.length) parts.push(el('h4', { text: 'Waiting to be deleted' }), el('ul', { class: 'list' }, ...st.pending.map(r => el('li', {},
      el('span', { text: r.title }),
      el('span', { class: 'muted small', text: ` · ${r.deadline > Date.now() ? `on ${when(r.deadline)}` : 'soon'}${r.waiting ? ` (waiting: ${WAIT[r.waiting] || r.waiting})` : ''}${r.owner !== state.user ? ` · by ${r.owner}` : ''}${r.error ? ` · ${r.error}` : ''}` }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Keep it', onclick: () => restore(r.id) })))));
    if (st.removed.length) parts.push(el('h4', { text: 'Removed from your library' }), el('ul', { class: 'list' }, ...st.removed.map(r => el('li', {},
      el('span', { text: r.title }), el('span', { class: 'muted small', text: ` · ${when(r.at)}` }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Put back', onclick: () => restore(r.id) })))));
    box.replaceChildren(...parts);
  }
  async function restore(id) {
    try { await api('/api/autodelete/restore', { method: 'POST', body: { id } }); toast('Back in your library'); await load(); loadVideos(); } catch (x) { toast(x.message); }
  }

  // ---------- details screen ----------
  function detailsRow(v) {
    if (!st?.available) return null;
    const leaving = st.leaving?.[v.id];
    const row = el('div', { class: 'autodel-row' });
    if (leaving) row.append(el('div', { class: 'autodel-leaving' },
      el('span', { text: `🗑 Leaving the library ${leaving > Date.now() ? `on ${when(leaving)}` : 'soon'}.` }),
      el('a', { class: 'btn ghost small', href: `/download/${v.id}`, download: '', text: '⬇ Download a copy' })));
    else {
      const on = st.flagged.includes(v.id);
      const willGo = st.mode === 'all' || on;
      row.append(el('button', { class: 'btn ghost small' + (on ? ' active' : ''), type: 'button',
        text: st.mode === 'all' ? '🗑 Goes when you finish (Settings → After watching)' : on ? '✓ Delete after I finish' : '🗑 Delete after I finish',
        disabled: st.mode === 'all', title: st.deletes ? 'When you finish it, it leaves your library; the file goes once nobody else needs it' : 'When you finish it, it leaves your library (the file stays for others)',
        onclick: async () => {
          try { await api('/api/autodelete/flag', { method: 'POST', body: { id: v.id, on: !on } }); await load(); renderDetailsExtras(v); toast(on ? 'Kept' : 'It goes when you finish it'); } catch (x) { toast(x.message); }
        } }));
      if (willGo && st.mode !== 'all') row.append(el('span', { class: 'muted small', text: st.deletes ? ' Leaves your library when you finish it.' : ' Leaves your library when you finish it; the file stays.' }));
    }
    return row;
  }
  const _details = renderDetailsExtras;
  renderDetailsExtras = function (v, ...a) {
    const r = _details.call(this, v, ...a);
    const row = detailsRow(v);
    if (row) $('#dExtra')?.prepend(row);
    return r;
  };

  document.head.append(el('style', { text: `
    .autodel-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 10px; }
    .autodel-row .btn.active { outline: 1px solid var(--accent, #c0f); }
    .autodel-leaving { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 6px 10px; border-radius: 8px; background: rgba(255,170,0,.12); }` }));

  // live: the server says a video left this account's library, or a deletion is waiting
  const _connect = connectEvents;
  connectEvents = function (...a) {
    const r = _connect.apply(this, a);
    try { events?.addEventListener('autodelete', e => { const d = JSON.parse(e.data); toast(d.pending ? 'Finished — it left your library' : 'Finished — removed from your library'); load(); loadVideos(); }); } catch {}
    return r;
  };
  const settings = document.getElementById('settings');
  if (settings) new MutationObserver(() => { if (settings.open) load(); }).observe(settings, { attributes: true, attributeFilter: ['open'] });
  const _onStart = onAppStart;
  onAppStart = async function (...a) { const r = await _onStart.apply(this, a); load(); return r; };
})();
