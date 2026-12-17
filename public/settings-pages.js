// Settings as pages: a list of pages on the left (Account, Appearance, Playback, … and for admins Library, Users,
// Updates, …) and only the chosen page's settings on the right, instead of one long scrolling list. On a phone the
// list is a page of its own and "← Settings" goes back to it.
// Nothing is rebuilt: the settings keep their place in the page (other scripts add their sections next to a heading,
// and some sections are built only when Settings opens). Each element is tagged with the page of the <h3> above it,
// and the others are hidden. Headings are grouped into pages below; a heading not listed here becomes a page of its own.
const settingsPages = (() => {
  const dlg = $('#settings'); if (!dlg) return null;
  const PAGES = [ // [page, icon, headings…], in the order the list shows them
    ['This phone app', '📱', 'This phone app'],
    ['This phone', '📱', 'This phone'], // a phone's browser: keep the next episodes saved (mobile.js)
    ['Account', '👤', 'Your account', 'Signing in', 'Change password', 'Two-step sign-in', 'Signed-in devices', 'Sign-in history'],
    ['Appearance', '🎨', 'Appearance'],
    ['Playback', '▶', 'Playback', 'Subtitle style', 'After watching'],
    ['Privacy', '🔒', 'Privacy'],
    ['Notifications', '🔔', 'Announcements', 'New-episode alerts'],
    ['Trakt & Letterboxd', '🎞', 'Trakt & Letterboxd'],
    ['About', 'ℹ', 'About'], // the version, "Report a bug" and the TMDB / MyAnimeList credits, for every account
    ['Library', '📁', 'Library folders', 'Library & import', 'Library tools', 'Automatic tags', 'Library health'],
    ['Books', '📚', 'Books'],
    ['Music', '🎵', 'Music'], // music.js
    ['Repositories', '📦', 'Repositories'],
    ['Movie & show info', '🎬', 'Movie & show info', 'Subtitles (OpenSubtitles)'],
    ['Tools', '🛠', 'Tools', 'Intros, subtitle search and captures', 'Overnight conversions'],
    ['Users & guests', '👥', 'Users', 'Guest passes'],
    ['Other devices', '📡', 'Other devices', 'Other PCs', 'Cluster', 'Libraries on other PCs', 'Streaming on mobile data'],
    ['Backup & restore', '💾', 'Backup & restore', 'Scheduled backups'],
    ['Updates & logs', '⬆', 'Updates', 'Logs'],
  ];
  const ADMIN_FROM = 'Library'; // pages from here on are shown under "This PC"
  const pageOfHeading = new Map(); for (const [p, , ...hs] of PAGES) for (const h of hs) pageOfHeading.set(h, p);
  const iconOf = p => PAGES.find(x => x[0] === p)?.[1] || '⚙';
  const KEY = 'svv-settings-page';

  // ---- layout: [head] [list | body] ----
  const head = dlg.querySelector('.settings-head');
  const nav = el('nav', { class: 'sp-nav', 'aria-label': 'Settings pages' });
  const body = el('div', { class: 'sp-body' });
  const back = el('button', { class: 'btn ghost small sp-back', type: 'button', text: '← Settings', onclick: () => showList() });
  const title = el('h2', { class: 'sp-title' });
  const top = el('div', { class: 'sp-top' }, back, title);
  const wrap = el('div', { class: 'sp-wrap' }, nav, el('div', { class: 'sp-main' }, top, body));
  const adopt = () => { for (const n of [...dlg.childNodes]) if (n !== head && n !== wrap) body.append(n); };
  adopt(); head.after(wrap);
  dlg.classList.add('sp-on');

  // ---- which page each element belongs to ----
  let order = [], current = null, building = false;
  function tag() {
    const pages = new Map(); let page = null; const pending = [];
    const put = n => { if (page) { n.dataset.spPage = page; pages.get(page).push(n); } else pending.push(n); };
    (function walk(container) {
      for (const n of container.children) {
        if (n.tagName === 'H3') {
          const name = pageOfHeading.get(n.textContent.trim()) || n.textContent.trim();
          page = name; if (!pages.has(name)) pages.set(name, []);
          n.dataset.spPage = name; pages.get(name).push(n);
          while (pending.length) { const x = pending.shift(); x.dataset.spPage = name; pages.get(name).push(x); } // e.g. "Run setup wizard" above Library folders
        } else if (n.querySelector('h3')) { delete n.dataset.spPage; n.classList.remove('sp-hide'); walk(n); } // a wrapper (admin-only, adult-only…): its children decide
        else put(n);
      }
    })(body);
    for (const x of pending) x.dataset.spPage = '';
    const known = PAGES.map(p => p[0]);
    order = [...pages.keys()].sort((a, b) => (known.indexOf(a) + 1 || 999) - (known.indexOf(b) + 1 || 999));
    return pages;
  }
  // a page is offered when one of its headings would show for this account (not hidden by admin-only, adult-only, …)
  function visiblePages() {
    const listing = dlg.classList.contains('sp-listing'); // the phone's list hides the pages; show them while measuring
    dlg.classList.remove('sp-listing'); body.classList.add('sp-measure');
    const vis = order.filter(p => [...body.querySelectorAll('h3')].some(h => h.dataset.spPage === p && h.offsetParent !== null));
    body.classList.remove('sp-measure'); if (listing) dlg.classList.add('sp-listing');
    return vis;
  }
  function render() {
    if (!dlg.open || building) return;
    building = true;
    try {
      tag();
      const vis = visiblePages();
      if (!vis.includes(current)) { let saved = null; try { saved = localStorage.getItem(KEY); } catch {} current = vis.includes(saved) ? saved : vis[0] || null; }
      for (const n of body.querySelectorAll('[data-sp-page]')) n.classList.toggle('sp-hide', n.dataset.spPage !== current);
      const adminStart = vis.findIndex(p => PAGES.findIndex(x => x[0] === p) >= PAGES.findIndex(x => x[0] === ADMIN_FROM));
      nav.replaceChildren(...vis.flatMap((p, i) => [
        i === adminStart && i > 0 && isAdminUser() ? el('div', { class: 'sp-group muted small', text: 'This PC' }) : null,
        el('button', { type: 'button', class: 'sp-link' + (p === current ? ' on' : ''), 'aria-current': p === current ? 'page' : null, onclick: () => show(p) },
          el('span', { class: 'sp-icon', text: iconOf(p), 'aria-hidden': 'true' }), el('span', { text: p }))]).filter(Boolean));
      title.textContent = current || '';
      // each page shows its own heading as the title, so the first <h3> (same words) isn't repeated
      for (const h of body.querySelectorAll('h3.sp-dup')) h.classList.remove('sp-dup');
      const first = [...body.querySelectorAll('h3')].find(h => h.dataset.spPage === current && h.offsetParent !== null);
      if (first && first.textContent.trim() === current) first.classList.add('sp-dup');
    } finally { building = false; }
  }
  function show(p, { keepList } = {}) {
    current = p; try { localStorage.setItem(KEY, p); } catch {}
    if (!keepList) dlg.classList.remove('sp-listing');
    render(); body.scrollTop = 0;
  }
  function showList() { dlg.classList.add('sp-listing'); nav.querySelector('.sp-link.on')?.focus(); }
  const narrow = () => matchMedia('(max-width: 700px)').matches;
  // Esc in a narrow window: from a page back to the list first, like the phone's back button (android.js)
  dlg.addEventListener('cancel', e => { if (narrow() && !dlg.classList.contains('sp-listing')) { e.preventDefault(); showList(); } });

  // re-tag when sections are added or removed (several are built after Settings opens), and when it opens
  let t = null;
  new MutationObserver(muts => {
    if (building || muts.every(m => nav.contains(m.target) || top.contains(m.target))) return; // our own list and title
    if (muts.some(m => m.target === dlg && m.type === 'childList')) adopt(); // something appended to the dialog itself
    clearTimeout(t); t = setTimeout(render, 30);
  }).observe(dlg, { childList: true, subtree: true });
  new MutationObserver(() => { if (dlg.open) { if (narrow()) dlg.classList.add('sp-listing'); render(); } }).observe(dlg, { attributes: true, attributeFilter: ['open'] });

  // Opening Settings at a section (the account menu's shortcuts in usermenu.js, or anything else): go to its page
  async function openAt(text) {
    await openSettings();
    let h = null;
    for (let i = 0; i < 20 && !(h = [...body.querySelectorAll('h3')].find(x => x.textContent.trim() === text)); i++) await new Promise(r => setTimeout(r, 100));
    if (!h) return;
    render();
    show(h.dataset.spPage || current);
    if (!h.classList.contains('sp-dup')) h.scrollIntoView({ block: 'start', behavior: 'smooth' });
    h.classList.add('um-flash'); setTimeout(() => h.classList.remove('um-flash'), 1600);
  }
  if (typeof openSettingsAt === 'function') openSettingsAt = openAt; // usermenu.js

  return { show, openAt, render, get page() { return current; } };
})();
