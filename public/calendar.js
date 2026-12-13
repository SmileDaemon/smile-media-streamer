// 26. Upcoming episodes (server: lib/calendar.js): a "📅 Upcoming" view in the sidebar with the air dates of the
// shows you follow (any episode watched), as an agenda grouped by day, from a few days ago to two months ahead.
(() => {
  let data = null, loading = false;
  const today = () => new Date().toISOString().slice(0, 10);
  const plusDays = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  function dayLabel(d) {
    if (d === today()) return 'Today';
    if (d === plusDays(1)) return 'Tomorrow';
    if (d === plusDays(-1)) return 'Yesterday';
    try { return new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' }); } catch { return d; }
  }
  const code = it => it.season != null ? `S${String(it.season).padStart(2, '0')}E${String(it.episode).padStart(2, '0')}` : `Episode ${it.episode}`;

  async function load(force) {
    if (loading) return; loading = true;
    try {
      if (force) await api('/api/calendar/refresh', { method: 'POST', body: {} });
      data = await api('/api/calendar');
    } catch (e) { data = { error: e.message, items: [] }; }
    finally { loading = false; }
    if (state.view === 'calendar') render();
    if (data?.running) setTimeout(() => state.view === 'calendar' && load(), 4000); // still filling in
  }

  function view() {
    const wrap = el('div', { class: 'device-view cal-view' },
      el('div', { class: 'section-head' }, el('h3', { text: '📅 Upcoming episodes' }),
        el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Check now', title: 'Look up the air dates again', onclick: () => { toast('Checking air dates…'); load(true); } })),
      el('p', { class: 'muted small', text: 'New episodes of the shows you follow: any show you’ve watched an episode of. Shows from TMDB, anime from AniList.' }));
    if (!data) { wrap.append(el('p', { class: 'muted', text: 'Loading…' })); if (!loading) load(); return wrap; }
    if (data.error) { wrap.append(el('p', { class: 'error', text: data.error })); return wrap; }
    if (data.needsKey && isAdminUser()) wrap.append(el('p', { class: 'muted small', text: 'Tip: add a TMDB API key in Settings → Movie & show info to see air dates of regular shows.' }));
    if (data.running) wrap.append(el('p', { class: 'muted small', text: `Checking air dates… ${data.running.done} of ${data.running.total} shows` }));
    if (!data.following) { wrap.append(el('p', { class: 'muted', text: 'Watch an episode of a show, and its next episodes show up here.' })); return wrap; }
    if (!data.items.length) { wrap.append(el('p', { class: 'muted', text: data.running || !data.at ? 'Looking up air dates…' : `No new episodes in the next two months for the ${data.following} show${data.following > 1 ? 's' : ''} you follow.` })); return wrap; }
    const byDay = new Map();
    for (const it of data.items) (byDay.get(it.airDate) || byDay.set(it.airDate, []).get(it.airDate)).push(it);
    for (const [d, items] of byDay) {
      const past = d < today();
      wrap.append(el('div', { class: 'cal-day' + (d === today() ? ' today' : '') + (past ? ' past' : '') },
        el('h4', { text: dayLabel(d) }),
        el('ul', { class: 'cal-list' }, ...items.map(it => el('li', { class: 'cal-item' },
          el('button', { class: 'cal-show', type: 'button', text: it.show, title: 'Open this show', onclick: () => { const v = state.byId.get(it.sampleId); if (v) openDetails(v); } }),
          el('span', { class: 'cal-code', text: code(it) }),
          it.name ? el('span', { class: 'cal-name muted', text: it.name }) : null,
          it.have ? el('span', { class: 'cal-badge ok', text: '✓ In your library' }) : past ? el('span', { class: 'cal-badge', text: 'Aired · not in your library yet' }) : null)))));
    }
    return wrap;
  }

  document.head.append(el('style', { text: `
    .cal-view .cal-day { margin: 14px 0; }
    .cal-view .cal-day h4 { margin: 0 0 6px; font-size: .95em; }
    .cal-view .cal-day.today h4 { color: var(--accent, #c0f); }
    .cal-view .cal-day.past { opacity: .7; }
    .cal-view .cal-list { list-style: none; margin: 0; padding: 0; }
    .cal-view .cal-item { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; padding: 6px 10px; border-radius: 8px; background: var(--panel, rgba(255,255,255,.04)); margin-bottom: 4px; }
    .cal-view .cal-show { background: none; border: 0; padding: 0; color: inherit; font: inherit; font-weight: 600; cursor: pointer; text-align: left; }
    .cal-view .cal-show:hover { text-decoration: underline; }
    .cal-view .cal-code { font-variant-numeric: tabular-nums; opacity: .85; }
    .cal-view .cal-badge { font-size: .8em; padding: 1px 8px; border-radius: 999px; background: rgba(255,255,255,.08); }
    .cal-view .cal-badge.ok { background: rgba(80,200,120,.18); }` }));

  // Sidebar entry, next to Up next / History.
  function updateNav() {
    const nav = $('#views'); if (!nav) return;
    let a = nav.querySelector('[data-calendar]');
    if (!a) {
      a = el('a', { 'data-calendar': '1', onclick: () => { state.view = 'calendar'; state.group = null; state.folder = null; closeSidebar(); data = null; render(); } },
        el('span', { text: '📅 Upcoming' }), el('span', { class: 'count' }));
      const before = [...nav.children].find(x => /Library stats|Saved on this device|Playlists/.test(x.textContent));
      nav.insertBefore(a, before || null);
    }
    a.classList.toggle('active', state.view === 'calendar' && !state.folder);
  }
  const _sidebar = renderSidebar;
  renderSidebar = function (...a) { const r = _sidebar.apply(this, a); updateNav(); return r; };
  const _special = renderSpecialView;
  renderSpecialView = function () {
    if (state.view === 'calendar') {
      $('#empty').classList.add('hidden'); state.list = [];
      $('#grid').className = 'stats-wrap'; $('#grid').append(view());
      return true;
    }
    return _special();
  };
  if (typeof events !== 'undefined' && events) events.addEventListener?.('calendar', () => { if (state.view === 'calendar') load(); });
})();
