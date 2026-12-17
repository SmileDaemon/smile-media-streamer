'use strict';
// Library and info extras (loaded after maintenance.js; server side is lib/library-extras.js):
//  9. Missing episodes on a show's page    12. New-episode alerts (🔔 in the sidebar + notifications)
// 10. Quality badges and search filters   13. Automatic tags (Settings, admin)
// 14. Trailer button on the details screen

const L = { notices: [], alerts: true };

// ---------------- 10. quality badges + search filters ----------------
function qualityBadges(v) {
  const q = v.q; if (!q) return null;
  const parts = [q.label, q.hdr ? (q.hdr === 'Dolby Vision' ? 'DV' : 'HDR') : null, q.codec === 'HEVC' || q.codec === 'AV1' ? q.codec : null].filter(Boolean);
  return parts.length ? el('span', { class: 'q-badge', title: [q.w && `${q.w}×${q.h}`, q.codec, q.hdr].filter(Boolean).join(' · '), text: parts.join(' · ') }) : null;
}
const _lDecorate = decorateCard;
decorateCard = function (card, th, v) {
  _lDecorate(card, th, v);
  const b = qualityBadges(v); if (b) th.append(b);
};
// is:4k  is:1080p  is:720p  is:sd  is:hd (720p or better)  is:hdr  is:dv  codec:hevc  res>=1080
function qualityTerm(v, t) {
  let m; const q = v.q;
  if (/^is:(4k|uhd|2160p?|1080p?|720p?|sd|hd|fullhd|fhd|hdr|dv|dolbyvision)$/.test(t)) {
    if (!q) return false;
    const k = t.slice(3), h = Math.max(q.h || 0, Math.round((q.w || 0) * 9 / 16));
    return { '4k': q.label === '4K', uhd: q.label === '4K', '2160': q.label === '4K', '2160p': q.label === '4K', '1080': q.label === '1080p', '1080p': q.label === '1080p', fullhd: q.label === '1080p', fhd: q.label === '1080p',
      '720': q.label === '720p', '720p': q.label === '720p', sd: q.label === 'SD', hd: h >= 700, hdr: !!q.hdr, dv: q.hdr === 'Dolby Vision', dolbyvision: q.hdr === 'Dolby Vision' }[k];
  }
  if (t.startsWith('codec:')) return !!q && q.codec.toLowerCase().replace(/[.\-]/g, '').startsWith(t.slice(6).replace(/[.\-]/g, '').replace(/^h265$|^x265$/, 'hevc').replace(/^x264$/, 'h264'));
  if ((m = /^res(:|=|>=|<=|>|<)(\d{3,4})p?$/.exec(t))) { if (!q) return false; const h = Math.max(q.h || 0, Math.round((q.w || 0) * 9 / 16)); return cmpOp(h, m[1] === ':' ? '>=' : m[1], +m[2] - 20); }
  return undefined; // not a quality term
}
const _lSearch = searchMatch;
// Big libraries: plain words are checked first against a cached text of each video (built once per change of its
// title/tags/note), so most videos are ruled out without running every search rule.
const hayCache = new WeakMap();
function hayOf(v) {
  const key = `${v.title}|${v.tags.join(',')}|${v.note || ''}|${v.series || ''}|${v.folder}`;
  let c = hayCache.get(v);
  if (!c || c.key !== key) hayCache.set(v, c = { key, text: [v.title, v.name, v.folder, v.series || '', v.tags.join(' '), v.note || ''].join(' ').toLowerCase() });
  return c.text;
}
searchMatch = function (v, terms) {
  const rest = [];
  for (const raw of terms) {
    if (/^[^:<>=\-][^:<>=]*$/.test(raw) && !hayOf(v).includes(raw)) return false; // a plain word that isn't there
    const neg = raw.startsWith('-') && raw.length > 1, t = neg ? raw.slice(1) : raw;
    const r = qualityTerm(v, t);
    if (r === undefined) { rest.push(raw); continue; }
    if (neg ? r : !r) return false;
  }
  return _lSearch(v, rest);
};

// ---------------- 9. missing episodes (button on a show's page) ----------------
const _lRender = render;
render = function (...a) {
  const r = _lRender.apply(this, a);
  const g = state.group && state.groups.get(state.group);
  if (g?.type === 'show' && !$('#grid .l-showbar')) {
    $('#grid').prepend(el('div', { class: 'l-showbar' },
      el('button', { class: 'btn small', type: 'button', text: '🔍 Missing episodes…', title: 'Compare with the episode list on TMDB', onclick: () => showMissing(g) })));
  }
  updateNoticeNav();
  return r;
};
async function showMissing(g) {
  const body = el('div', {}, el('p', { class: 'muted', text: 'Comparing with TMDB…' }));
  modal(`Missing episodes: ${g.name}`, body);
  let r;
  try { r = await api(`/api/library/missing?ids=${g.items.map(x => x.id).join(',')}`); }
  catch (e) { body.replaceChildren(el('p', { class: 'error', text: e.message })); return; }
  if (r.unsupported) { body.replaceChildren(el('p', { class: 'muted', text: r.reason })); return; }
  body.replaceChildren(
    el('p', { class: 'small', text: r.missingTotal ? `${r.missingTotal} aired episode${r.missingTotal > 1 ? 's are' : ' is'} not in your library.` : 'You have every aired episode. 🎉' }),
    ...r.seasons.map(s => el('details', { class: 'l-season', open: s.missing.length > 0 && s.missing.length <= 30 },
      el('summary', { text: `Season ${s.season}: ${s.have} of ${s.aired} aired${s.missing.length ? ` · ${s.missing.length} missing` : ' ✓'}${s.upcoming.length ? ` · next: ${s.upcoming[0].airDate || 'date unknown'}` : ''}` }),
      s.missing.length ? el('ul', { class: 'small m-list' }, s.missing.map(e => el('li', { text: `E${String(e.episode).padStart(2, '0')} ${e.name}${e.airDate ? ` (${e.airDate})` : ''}` }))) : null)),
    el('p', { class: 'muted small', text: `Episode lists from TMDB (${r.show}). Specials (season 0) aren’t counted.` }));
}

// ---------------- 14. trailer ----------------
const _lDetails = renderDetailsExtras;
renderDetailsExtras = function (v) {
  _lDetails(v);
  const acts = document.querySelector('#detailsHero .d-actions'); if (!acts) return;
  let b = acts.querySelector('.l-trailer');
  if (!b) acts.append(b = el('button', { class: 'btn big l-trailer', type: 'button', text: '🎞 Trailer' }));
  b.classList.toggle('hidden', !state.tmdbHasKey || v.category === 'adult');
  b.onclick = async () => {
    b.disabled = true;
    try {
      const t = await api(`/api/info/${v.id}/trailer`);
      if (!t.url) { toast(t.reason || 'No trailer found.'); return; }
      // play it in the app (privacy-enhanced YouTube player); "Open on YouTube" is there if it can't play here
      const key = new URL(t.url).searchParams.get('v');
      modal(t.name || 'Trailer',
        el('div', { class: 'l-trailer-frame' }, el('iframe', { src: `https://www.youtube-nocookie.com/embed/${encodeURIComponent(key)}?autoplay=1&rel=0`, title: t.name || 'Trailer',
          allow: 'autoplay; encrypted-media; picture-in-picture; fullscreen', allowfullscreen: true, referrerpolicy: 'strict-origin-when-cross-origin' })),
        el('p', { class: 'muted small' }, 'Doesn’t play? ', el('a', { href: t.url, target: '_blank', rel: 'noopener', text: 'Open it on YouTube' })));
      $('#modal').addEventListener('close', () => { const f = $('#modalBody iframe'); if (f) f.src = 'about:blank'; }, { once: true }); // stop the sound
    } catch (e) { toast(e.message); } finally { b.disabled = false; }
  };
};

// ---------------- 12. new-episode alerts ----------------
function updateNoticeNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-notices]');
  if (!L.notices.length) { a?.remove(); return; }
  if (!a) {
    a = el('a', { 'data-notices': '1', onclick: () => { state.view = 'notices'; state.group = null; state.folder = null; closeSidebar(); render(); } },
      el('span', { text: '🔔 New episodes' }), el('span', { class: 'count' }));
    nav.insertBefore(a, nav.children[1] || null);
  }
  a.classList.toggle('active', state.view === 'notices');
  a.querySelector('.count').textContent = L.notices.length;
}
const _lRenderSidebar = renderSidebar;
renderSidebar = function (...a) { const r = _lRenderSidebar.apply(this, a); updateNoticeNav(); return r; };
const _lSpecial = renderSpecialView;
renderSpecialView = function () {
  if (state.view !== 'notices') return _lSpecial();
  $('#empty').classList.add('hidden'); state.list = [];
  $('#grid').className = 'stats-wrap';
  const items = L.notices.filter(n => state.byId.has(n.id));
  $('#grid').append(el('div', { class: 'device-view' },
    el('div', { class: 'section-head' }, el('h3', { text: 'New episodes' }),
      items.length ? el('button', { class: 'btn ghost small', type: 'button', text: 'Clear all', onclick: () => setNotices({ clear: true }) }) : null),
    el('p', { class: 'muted small', text: 'New episodes of shows you watch, as they arrive in the library.' }),
    ...(items.length ? items.map(n => { const v = state.byId.get(n.id); return el('div', { class: 'off-card' },
      el('div', { class: 'off-thumb' }, v.hasThumb ? el('img', { src: `/thumb/${v.id}`, alt: '' }) : el('span', { text: '📺' })),
      el('div', { class: 'off-info' }, el('b', { text: `${n.show} ${n.code}` }), el('div', { class: 'muted small', text: `${v.title} · arrived ${new Date(n.at).toLocaleString()}` })),
      el('div', { class: 'off-actions' },
        el('button', { class: 'btn primary small', type: 'button', text: '▶ Watch', onclick: () => { setNotices({ dismiss: n.id }); openDetails(v); } }),
        el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Dismiss', onclick: () => setNotices({ dismiss: n.id }) }))); })
      : [el('p', { class: 'muted', text: 'Nothing new right now.' })])));
  return true;
};
async function setNotices(body) {
  try { const r = await api('/api/library/notices', { method: 'POST', body }); L.notices = r.notices; L.alerts = r.enabled; } catch (e) { toast(e.message); }
  updateNoticeNav(); if (state.view === 'notices') render();
}
function announce(n) {
  const v = state.byId.get(n.id);
  toast(`🔔 New episode: ${n.show} ${n.code}`);
  try {
    if ('Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
      const note = new Notification(`New episode: ${n.show} ${n.code}`, { body: n.title, icon: '/icon-192.png', tag: 'ep-' + n.id });
      note.onclick = () => { window.focus(); if (v) openDetails(v); note.close(); };
    }
  } catch {}
}
function askNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default' && L.alerts) Notification.requestPermission().catch(() => {});
}

// ---------------- Settings: alerts (everyone) and automatic tags (admin) ----------------
const lAlerts = el('div'), lTags = el('div');
(function injectSettings() {
  const block = $('#maintSections') || null;
  const parent = block?.parentNode || document.querySelector('#settings');
  // New-episode alerts are for everyone, so they go just before the admin-only block that holds #maintSections
  // (Users … Updates); Settings → Notifications (settings-pages.js) shows them with Announcements (announce.js)
  const adminBlock = block?.closest('.admin-only');
  const everyone = el('div', { id: 'notifySections' }, el('section', { class: 'm-section' }, el('h3', { text: 'New-episode alerts' }), lAlerts));
  if (adminBlock) adminBlock.parentNode.insertBefore(everyone, adminBlock); else parent.insertBefore(everyone, block);
  parent.insertBefore(el('div', { id: 'librarySections' },
    el('section', { class: 'm-section admin-only' }, el('h3', { text: 'Automatic tags' }), lTags)), block);
})();
const _lOpenSettings = openSettings;
openSettings = async function (...a) {
  const r = await _lOpenSettings.apply(this, a);
  renderAlertSettings(); if (isAdminUser()) renderTagSettings();
  return r;
};
function renderAlertSettings() {
  fillEl(lAlerts,
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: L.alerts, onchange: async e => { await setNotices({ enabled: e.target.checked }); if (e.target.checked) askNotificationPermission(); } }),
      ' Tell me when a new episode of a show I’m watching arrives'),
    el('p', { class: 'muted small', text: 'You get a notice in the app (🔔 New episodes in the sidebar) and, if you allow it, a desktop notification.' }),
    'Notification' in window && Notification.permission === 'denied' ? el('p', { class: 'muted small', text: 'Notifications are blocked for this site in the browser settings.' }) : null);
}
async function renderTagSettings() {
  let s; try { s = await api('/api/library/autotags'); } catch (e) { lTags.textContent = e.message; return; }
  const set = async body => { try { await api('/api/library/autotags', { method: 'POST', body }); toast(body.enabled === false ? 'Removing automatic tags…' : 'Updating tags…'); setTimeout(renderTagSettings, 1500); } catch (e) { toast(e.message); } };
  fillEl(lTags,
    el('p', { class: 'muted small', text: 'Adds genre tags (comedy, drama…), the decade (1990s) and the three main actors from each video’s movie & show info. Tags you added yourself are never removed; turning this off removes only the automatic ones.' }),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.enabled, onchange: e => set({ enabled: e.target.checked }) }), ' Add tags automatically'),
    // which kinds (encoder session): genres / decade / main cast; anime genres come from MyAnimeList when a Client ID is set
    s.enabled ? el('div', { class: 'row-btns small' }, el('span', { class: 'muted', text: 'Add:' }),
      ...[['genres', 'Genres'], ['decade', 'Decade'], ['cast', 'Main actors']].map(([k, label]) =>
        el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.kinds?.[k] !== false, onchange: e => set({ kinds: { [k]: e.target.checked } }) }), ` ${label}`))) : null,
    s.enabled && s.kinds?.genres !== false ? el('p', { class: 'muted small', text: s.hasMalKey ? 'Anime gets its genres and themes from MyAnimeList (when you click “Look up every video”).' : 'Add a MyAnimeList Client ID (Settings → Movie & show info) to give anime its MyAnimeList genres and themes.' }) : null,
    s.enabled ? el('button', { class: 'btn small', type: 'button', disabled: !(s.hasKey || s.viaLogin) || !!s.running, text: 'Look up every video and tag it now', title: s.hasKey || s.viaLogin ? 'Fetches missing movie & show info (a few minutes for a big library)' : 'Needs a TMDB API key', onclick: () => set({ lookUp: true }) }) : null,
    s.running ? el('p', { class: 'muted small', text: `Working… ${s.running.done} of ${s.running.total}` }) : null,
    s.viaLogin ? el('p', { class: 'muted small', text: 'No TMDB API key on this PC: movie & show info comes through the login server (Settings → Account → Signing in).' })
      : !s.hasKey ? el('p', { class: 'muted small', text: 'Only videos that already have movie & show info get tags until a TMDB API key is added.' }) : null);
}

// ---------------- events + start ----------------
const _lConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _lConnect();
  if (had || !events) return;
  events.addEventListener('quality', e => {
    const { updates } = JSON.parse(e.data);
    for (const [id, q] of Object.entries(updates || {})) {
      const v = state.byId.get(id); if (!v) continue;
      v.q = q;
      document.querySelectorAll(`.card[data-id="${id}"] .thumb`).forEach(th => { th.querySelector('.q-badge')?.remove(); const b = qualityBadges(v); if (b) th.append(b); });
    }
  });
  events.addEventListener('newepisode', e => {
    const n = JSON.parse(e.data);
    L.notices = [n, ...L.notices.filter(x => x.id !== n.id)];
    // the new file may not be in the list yet: reload once it is
    setTimeout(async () => { if (!state.byId.has(n.id)) await loadVideos(); updateNoticeNav(); announce(n); }, 1500);
  });
};
const _lAppStart = onAppStart;
onAppStart = async function () {
  await _lAppStart();
  try { state.tmdbHasKey = (await api('/api/tmdb')).hasKey; } catch {}
  try { const r = await api('/api/library/notices'); L.notices = r.notices; L.alerts = r.enabled; } catch {}
  updateNoticeNav();
  if (L.notices.length) toast(`🔔 ${L.notices.length} new episode${L.notices.length > 1 ? 's' : ''} since you were here`);
  setTimeout(askNotificationPermission, 4000);
};
