'use strict';
// Discovery (loaded after library.js; server side is lib/discovery.js):
// 25. "Recommended for you" row on All videos, each with "because you watched …"
// 27. 🕘 History in the sidebar: a day-by-day timeline and a year in review

const D = { rec: null, recAt: 0, histTab: 'timeline', year: new Date().getFullYear() };
const fmtDur = s => s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.max(1, Math.round(s / 60))} min`;

// ---------------- 25. recommendations ----------------
async function loadRecommendations(force) {
  if (!force && D.rec && Date.now() - D.recAt < 10 * 60e3) return D.rec;
  try { D.rec = await api('/api/discover/recommend'); D.recAt = Date.now(); } catch { D.rec = { items: [] }; }
  return D.rec;
}
function renderRecommendations() {
  if (state.view !== 'all' || state.search || state.group || state.folder || state.tags?.size) return;
  const grid = $('#grid'); if (!grid || grid.querySelector('.d-recs')) return;
  const box = el('div', { class: 'nextup d-recs' });
  const nextup = grid.querySelector('.nextup:not(.d-recs)');
  if (nextup) nextup.after(box); else grid.prepend(box);
  loadRecommendations().then(r => {
    const items = (r.items || []).map(x => ({ ...x, v: state.byId.get(x.id) })).filter(x => x.v && x.v.category !== 'adult');
    if (!items.length || !box.isConnected) { box.remove(); return; }
    box.append(
      el('div', { class: 'section-head' }, el('h3', { text: 'Recommended for you' }), el('span', { class: 'muted small', text: 'from your own library, based on what you’ve watched and rated' })),
      el('div', { class: 'nextup-row' }, items.slice(0, 12).map(x => {
        const card = videoCard(x.v);
        if (x.because) card.append(el('div', { class: 'muted small d-because', text: `Because you watched ${x.because}` }));
        return card;
      })));
  });
}

// ---------------- 27. history and year in review ----------------
function historyNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-history]');
  if (!a) {
    a = el('a', { 'data-history': '1', onclick: () => { state.view = 'history'; state.group = null; state.folder = null; closeSidebar(); render(); } }, el('span', { text: '🕘 History' }), el('span', { class: 'count' }));
    const before = [...nav.children].find(x => /Library stats/.test(x.textContent));
    nav.insertBefore(a, before || null);
  }
  a.classList.toggle('active', state.view === 'history');
}
function historyView() {
  const box = el('div', { class: 'device-view d-history' });
  const tab = (k, label) => el('button', { class: 'btn small' + (D.histTab === k ? ' primary' : ' ghost'), type: 'button', text: label, onclick: () => { D.histTab = k; render(); } });
  box.append(el('div', { class: 'section-head' }, el('h3', { text: 'History' }), el('div', { class: 'row-btns' }, tab('timeline', 'Timeline'), tab('year', 'Year in review'))));
  const body = el('div', {}, el('p', { class: 'muted', text: 'Loading…' }));
  box.append(body);
  (D.histTab === 'year' ? renderYear(body) : renderTimeline(body)).catch(e => body.replaceChildren(el('p', { class: 'error', text: e.message })));
  return box;
}
async function renderTimeline(body) {
  const { days } = await api('/api/discover/history?days=90');
  if (!days.length) { body.replaceChildren(el('p', { class: 'muted', text: 'Nothing yet. What you watch from now on shows up here, day by day (only time actually spent watching counts).' })); return; }
  body.replaceChildren(
    ...days.map(d => el('div', { class: 'd-day' },
      el('div', { class: 'd-day-head' }, el('b', { text: new Date(d.day + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) }),
        el('span', { class: 'muted small', text: fmtDur(d.items.reduce((a, x) => a + x.seconds, 0)) })),
      ...d.items.map(x => { const v = state.byId.get(x.id); return el('div', { class: 'd-day-item' },
        el('button', { class: 'btn ghost small', type: 'button', text: '▶', title: 'Open', disabled: !v, onclick: () => v && openDetails(v) }),
        el('span', { text: x.show ? `${x.show} · ${v ? epCode(v) || x.title : x.title}` : x.title }),
        el('span', { class: 'muted small', text: fmtDur(x.seconds) })); }))),
    el('button', { class: 'btn ghost small', type: 'button', text: 'Clear my history', onclick: async () => { if (!confirm('Clear your watch history? (Your progress and ratings are kept.)')) return; await api('/api/discover/history', { method: 'DELETE' }); render(); } }));
}
async function renderYear(body) {
  const y = await api(`/api/discover/year?year=${D.year}`);
  const years = y.years.length ? y.years : [String(D.year)];
  const maxM = Math.max(1, ...y.months);
  const list = (title, rows) => rows.length ? el('div', { class: 'd-top' }, el('h4', { text: title }),
    el('ol', {}, rows.map(r => el('li', {}, el('span', { text: r.name }), el('span', { class: 'muted small', text: ` ${fmtDur(r.seconds)}` }))))) : null;
  const tile = (n, label) => el('div', { class: 'tile' }, el('div', { class: 'tile-n', text: n }), el('div', { class: 'muted small', text: label }));
  const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString(undefined, { month: 'short' }));
  body.replaceChildren(
    el('div', { class: 'row' }, el('span', { class: 'small', text: 'Year' }),
      el('select', { class: 'small-select', onchange: e => { D.year = +e.target.value; render(); } }, years.map(yr => el('option', { value: yr, text: yr, selected: +yr === D.year })))),
    !y.total ? el('p', { class: 'muted', text: `Nothing watched in ${y.year} yet.` }) : el('div', {},
      el('div', { class: 'tiles d-tiles' }, tile(fmtDur(y.total), 'watched'), tile(String(y.daysWatched), 'days with something on'), tile(`${y.longestStreak} day${y.longestStreak === 1 ? '' : 's'}`, 'longest streak'),
        y.topDay ? tile(fmtDur(y.topDay.seconds), `most in one day (${new Date(y.topDay.day + 'T12:00:00').toLocaleDateString()})`) : null),
      el('h4', { text: 'Month by month' }),
      el('div', { class: 'd-months' }, y.months.map((s, i) => el('div', { class: 'd-month', title: `${MONTHS[i]}: ${fmtDur(s)}` },
        el('div', { class: 'd-bar' }, el('div', { style: `height:${Math.round(s / maxM * 100)}%` })), el('span', { class: 'muted small', text: MONTHS[i] })))),
      el('div', { class: 'd-tops' }, list('Top shows', y.topShows), list('Top movies & videos', y.topMovies), list('Top genres', y.topGenres))));
}

// ---------------- hooks ----------------
const _dRender = render;
render = function (...a) { const r = _dRender.apply(this, a); renderRecommendations(); historyNav(); return r; };
const _dSidebar = renderSidebar;
renderSidebar = function (...a) { const r = _dSidebar.apply(this, a); historyNav(); return r; };
const _dSpecial = renderSpecialView;
renderSpecialView = function () {
  if (state.view !== 'history') return _dSpecial();
  $('#empty').classList.add('hidden'); state.list = [];
  $('#grid').className = 'stats-wrap'; $('#grid').append(historyView());
  return true;
};
// a finished video or a new rating changes what fits you: ask again next time
video.addEventListener('ended', () => { D.recAt = 0; });
