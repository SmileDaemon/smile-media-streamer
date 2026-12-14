'use strict';
// 📣 Announcements (server side: lib/announce.js): new people, new videos, videos leaving the library, admin
// messages, and announcements from linked PCs. A sidebar page with the list, a toast when one arrives, an admin
// box to write one, and Settings → Announcements to choose which kinds you get.

const A = { items: [], unread: 0, seenAt: 0, mute: [] };
const ANN_KINDS = [['user-joined', 'New people joining'], ['media-added', 'New videos in the library'], ['media-removed', 'Videos leaving the library'], ['remote', 'From linked PCs']];

function annText(it) {
  const d = it.data || {};
  switch (it.kind) {
    case 'user-joined': return { icon: '👋', title: `${d.display || d.user} joined`, body: 'A new account on this library.' };
    case 'media-added': return { icon: '🎬', title: d.count > 1 ? `${d.count} new videos` : 'New video', body: (d.titles || []).join(' · ') + (d.count > (d.titles || []).length ? ` and ${d.count - d.titles.length} more` : '') };
    case 'media-removed': return { icon: '🗑', title: `“${d.title}” is leaving the library`, body: d.until ? `It will be removed on ${new Date(d.until).toLocaleString()}. Save a copy before then if you want to keep it.` : 'Save a copy if you want to keep it.' };
    case 'message': return { icon: '📣', title: d.title || 'Announcement', body: d.body || '', by: d.from };
    case 'remote': return { icon: '🖥', title: `From ${d.peer}`, body: d.text };
    default: return { icon: '📣', title: 'Announcement', body: '' };
  }
}
function annActions(it) {
  const d = it.data || {}, out = [];
  if (it.kind === 'media-added') for (const id of (d.ids || []).slice(0, 1)) { const v = state.byId.get(id); if (v) out.push(el('button', { class: 'btn small', type: 'button', text: d.count > 1 ? 'See the first' : '▶ Open', onclick: () => openDetails(v) })); }
  if (it.kind === 'media-removed' && d.id) {
    const v = state.byId.get(d.id);
    if (v) out.push(el('a', { class: 'btn small', href: `/download/${d.id}`, download: '', text: '⬇ Download a copy' }));
  }
  for (const a of Array.isArray(d.actions) ? d.actions : []) // only links inside this app
    if (a && typeof a.href === 'string' && /^\/(?![\/\\])[^\\\s\x00-\x1f]*$/.test(a.href) && !a.href.includes('//') && a.label) out.push(el('a', { class: 'btn small', href: a.href, text: String(a.label).slice(0, 40) })); // never "//x" or "/\x" (= another site)
  return out;
}
function annCard(it, compact) {
  const t = annText(it), unread = it.at > A.seenAt;
  return el('div', { class: 'off-card a-card' + (unread ? ' a-unread' : '') },
    el('div', { class: 'a-icon', text: t.icon }),
    el('div', { class: 'off-info' },
      el('b', { text: t.title }),
      t.body ? el('div', { class: 'small', text: t.body }) : null,
      el('div', { class: 'muted small', text: [new Date(it.at).toLocaleString(), t.by ? `from ${t.by}` : null].filter(Boolean).join(' · ') })),
    compact ? null : el('div', { class: 'off-actions' }, ...annActions(it),
      el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Dismiss', onclick: async () => { await api('/api/announcements/dismiss', { method: 'POST', body: { id: it.id } }).catch(() => {}); loadAnnouncements(); } }),
      isAdminUser() ? el('button', { class: 'icon-btn', type: 'button', text: '🗑', title: 'Remove for everyone', onclick: async () => { if (!confirm('Remove this announcement for everyone?')) return; await api(`/api/announcements/${it.id}`, { method: 'DELETE' }).catch(e => toast(e.message)); loadAnnouncements(); } }) : null));
}
async function loadAnnouncements() {
  try { const r = await api('/api/announcements'); Object.assign(A, r); } catch {}
  annNav(); if (state.view === 'announcements') render();
}
function annNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-ann]');
  if (!a) {
    a = el('a', { 'data-ann': '1', onclick: () => { state.view = 'announcements'; state.group = null; state.folder = null; closeSidebar(); render(); } }, el('span', { text: '📣 Announcements' }), el('span', { class: 'count' }));
    nav.insertBefore(a, nav.children[1] || null);
  }
  a.classList.toggle('active', state.view === 'announcements');
  a.querySelector('.count').textContent = A.unread || '';
  a.querySelector('.count').classList.toggle('a-badge', A.unread > 0);
}
function announcementsView() {
  const box = el('div', { class: 'device-view a-view' });
  const head = el('div', { class: 'section-head' }, el('h3', { text: 'Announcements' }),
    A.items.length ? el('button', { class: 'btn ghost small', type: 'button', text: 'Clear all', onclick: async () => { await api('/api/announcements/dismiss', { method: 'POST', body: { all: true } }); loadAnnouncements(); } }) : null);
  box.append(head, el('p', { class: 'muted small', text: 'News for everyone who shares this library: people joining, new videos, videos about to leave, and messages from the admin. Choose what you get in Settings → Announcements.' }));
  if (isAdminUser()) {
    const title = el('input', { placeholder: 'Title (optional)', maxlength: 100 });
    const body = el('textarea', { placeholder: 'Message to everyone', rows: 2, maxlength: 1000, class: 'note' });
    box.append(el('form', { class: 'a-compose', onsubmit: async e => {
      e.preventDefault();
      try { await api('/api/announcements', { method: 'POST', body: { title: title.value, body: body.value } }); title.value = body.value = ''; toast('Sent to everyone'); loadAnnouncements(); } catch (er) { toast(er.message); }
    } }, title, body, el('button', { class: 'btn primary small', text: '📣 Send to everyone' })));
  }
  box.append(...(A.items.length ? A.items.map(it => annCard(it)) : [el('p', { class: 'muted', text: 'Nothing yet.' })]));
  // opening the page marks everything as read
  if (A.unread) setTimeout(() => api('/api/announcements/seen', { method: 'POST', body: {} }).then(() => { A.unread = 0; A.seenAt = Date.now(); annNav(); }).catch(() => {}), 1500);
  return box;
}

// ---- Settings → Announcements (per account) ----
const annBox = el('section', { id: 'annSettings', class: 'm-section' }, el('h3', { text: 'Announcements' }));
(function injectAnnSettings() {
  const block = $('#notifySections') || $('#librarySections') || $('#maintSections'); // for everyone: next to New-episode alerts (library.js)
  (block?.parentNode || document.querySelector('#settings')).insertBefore(annBox, block || null);
})();
function renderAnnSettings() {
  fillEl(annBox, el('h3', { text: 'Announcements' }),
    el('p', { class: 'muted small', text: 'Which announcements you get (messages from the admin always arrive):' }),
    ...ANN_KINDS.map(([k, label]) => el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !A.mute.includes(k), onchange: async e => {
      const mute = e.target.checked ? A.mute.filter(x => x !== k) : [...A.mute, k];
      try { A.mute = (await api('/api/announcements/mute', { method: 'POST', body: { kinds: mute } })).mute; } catch (er) { toast(er.message); }
    } }), ' ' + label)));
}

// ---- hooks ----
const _aSpecial = renderSpecialView;
renderSpecialView = function () {
  if (state.view !== 'announcements') return _aSpecial();
  $('#empty').classList.add('hidden'); state.list = [];
  $('#grid').className = 'stats-wrap'; $('#grid').append(announcementsView());
  return true;
};
const _aSidebar = renderSidebar;
renderSidebar = function (...a) { const r = _aSidebar.apply(this, a); annNav(); return r; };
const _aRender = render;
render = function (...a) { const r = _aRender.apply(this, a); annNav(); return r; };
const _aSettings = openSettings;
openSettings = async function (...a) { const r = await _aSettings.apply(this, a); renderAnnSettings(); return r; };
const _aConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _aConnect();
  if (had || !events) return;
  events.addEventListener('announcement', e => {
    const it = JSON.parse(e.data);
    A.items = [it, ...A.items.filter(x => x.id !== it.id)]; A.unread++;
    annNav(); if (state.view === 'announcements') render();
    const t = annText(it);
    toast(`${t.icon} ${t.title}${t.body && it.kind !== 'media-added' ? ': ' + t.body.slice(0, 90) : ''}`);
    if (it.kind === 'media-added') setTimeout(() => { if ((it.data.ids || []).some(id => !state.byId.has(id))) loadVideos(); }, 1000); // make sure the new videos are in the list
  });
  events.addEventListener('open', () => loadAnnouncements());
};
const _aStart = onAppStart;
onAppStart = async function () {
  await _aStart();
  await loadAnnouncements();
  if (A.unread) toast(`📣 ${A.unread} new announcement${A.unread > 1 ? 's' : ''}`);
};
