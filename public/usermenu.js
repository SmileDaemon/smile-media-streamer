'use strict';
// The account menu: clicking your name (and picture) in the top bar opens a dropdown with Settings, shortcuts to the
// settings about you (account and picture, password, two-step sign-in, appearance, playback, subtitles, privacy,
// announcements, alerts…), keyboard shortcuts, switching profile, and Sign out. It closes when you click outside it,
// press Esc, or pick something.
//
// It runs after the other scripts have put their buttons next to ⚙ and Sign out (import ＋, remote 📡, screen time,
// switch profile), so those stay in the top bar; the existing #settingsBtn and #logoutBtn elements (with their click
// handlers) are moved into the menu, and the picture (#meAvatar) and name (#whoami) onto the menu's button.

const UM = { open: false };
(function buildUserMenu() {
  const settingsBtn = $('#settingsBtn'), logoutBtn = $('#logoutBtn');
  if (!settingsBtn || !logoutBtn || $('#userMenuBtn')) return;
  const avatar = $('#meAvatar'), who = $('#whoami');
  const trigger = el('button', { id: 'userMenuBtn', class: 'btn ghost user-menu-btn', type: 'button', title: 'Your account and settings',
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'userMenu' });
  if (avatar) trigger.append(avatar);
  if (who) trigger.append(who);
  trigger.append(el('span', { class: 'um-caret', 'aria-hidden': 'true', text: '▾' }));
  const menu = el('div', { id: 'userMenu', class: 'user-menu hidden', role: 'menu', 'aria-label': 'Account menu' });
  const wrap = el('div', { class: 'user-menu-wrap' }, trigger, menu);
  logoutBtn.replaceWith(wrap);
  // ⚙ and Sign out become menu items (same elements, so every existing click handler still works)
  settingsBtn.className = 'um-item'; settingsBtn.textContent = '⚙ All settings'; settingsBtn.setAttribute('role', 'menuitem'); settingsBtn.removeAttribute('title');
  logoutBtn.className = 'um-item um-signout'; logoutBtn.textContent = '↪ Sign out'; logoutBtn.setAttribute('role', 'menuitem'); logoutBtn.removeAttribute('title');
  UM.settingsBtn = settingsBtn; UM.logoutBtn = logoutBtn; UM.trigger = trigger; UM.menu = menu;
  // the profile switcher (accounts.js) goes into the menu too; it stays hidden when there's only one profile
  const sw = $('#switchBtn'); if (sw) { sw.className = 'um-item' + (sw.classList.contains('hidden') ? ' hidden' : ''); sw.setAttribute('role', 'menuitem'); UM.switchBtn = sw; }
  menu.append(settingsBtn, ...(sw ? [sw] : []), logoutBtn); // out of the top bar now, not only once the menu is first opened

  trigger.addEventListener('click', e => { e.stopPropagation(); UM.open ? closeUserMenu() : openUserMenu(); });
  // picking anything in the menu closes it (the item's own handler still runs)
  menu.addEventListener('click', e => { if (e.target.closest('.um-item')) closeUserMenu(); });
  // click (or tap) anywhere outside closes it
  document.addEventListener('pointerdown', e => { if (UM.open && !wrap.contains(e.target)) closeUserMenu(); }, true);
  document.addEventListener('keydown', e => {
    if (!UM.open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeUserMenu(); trigger.focus(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { // move between items
      e.preventDefault();
      const items = [...menu.querySelectorAll('.um-item:not(.hidden)')];
      const i = items.indexOf(document.activeElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  }, true);
  window.addEventListener('blur', () => { if (UM.open) closeUserMenu(); });
})();

// Shortcuts to the settings sections about you. Each opens Settings and scrolls to that section; a section that
// doesn't exist (or is hidden for this account) isn't offered.
const UM_SECTIONS = [
  ['👤', 'Your account & picture', 'Your account'],
  ['🔑', 'Password', 'Change password'],
  ['🛡', 'Two-step sign-in', 'Two-step sign-in'],
  ['💻', 'Signed-in devices & history', 'Signed-in devices'],
  ['🎨', 'Appearance', 'Appearance'],
  ['▶', 'Playback', 'Playback'],
  ['💬', 'Subtitle style', 'Subtitle style'],
  ['🗑', 'After watching', 'After watching'],
  ['🔒', 'Privacy', 'Privacy'],
  ['📣', 'Announcements', 'Announcements'],
  ['🔔', 'New-episode alerts', 'New-episode alerts'],
  ['🎞', 'Trakt & Letterboxd', 'Trakt & Letterboxd'],
];
// the heading as shown in the open Settings window (offsetParent is null when it, or a section around it, is hidden)
function settingsHeading(text) {
  return [...document.querySelectorAll('#settings h3')].find(h => h.textContent.trim() === text && h.offsetParent !== null);
}
async function openSettingsAt(text) {
  await openSettings();
  // some sections are built a moment after Settings opens (they load their data first): wait up to 2 s for it
  let h = null;
  for (let i = 0; i < 20 && !(h = settingsHeading(text)); i++) await new Promise(r => setTimeout(r, 100));
  if (!h) return;
  await new Promise(r => setTimeout(r, 150)); // and for the sections above it to finish, so the position is final
  h.scrollIntoView({ block: 'start', behavior: 'smooth' });
  h.classList.add('um-flash'); setTimeout(() => h.classList.remove('um-flash'), 1600);
}
function openUserMenu() {
  const menu = UM.menu; if (!menu) return;
  const a = state.account || {};
  const role = { admin: 'Admin', standard: 'Standard', restricted: 'Restricted', kid: 'Kids profile' }[a.role] || '';
  // sections that exist right now (Settings builds some of them only when opened, so look at the static ones and
  // the ones other scripts inject at start-up)
  // (the sign-in sections are built by accounts.js the first time Settings opens, so they're always offered to real accounts)
  const ALWAYS = new Set(a.role && a.role !== 'guest' ? ['Two-step sign-in', 'Signed-in devices'] : []);
  const shortcuts = UM_SECTIONS.filter(([, , h]) => ALWAYS.has(h) || [...document.querySelectorAll('#settings h3')].some(x => x.textContent.trim() === h))
    .map(([icon, label, h]) => el('button', { class: 'um-item', type: 'button', role: 'menuitem', text: `${icon} ${label}`, onclick: () => openSettingsAt(h) }));
  menu.replaceChildren(
    el('div', { class: 'um-head' },
      el('div', { class: 'um-name', text: state.user || '' }),
      role ? el('div', { class: 'muted small', text: role }) : null),
    UM.settingsBtn,
    el('div', { class: 'um-sep', role: 'separator' }),
    el('div', { class: 'um-group muted small', text: 'You' }),
    ...shortcuts,
    el('div', { class: 'um-sep', role: 'separator' }),
    typeof family !== 'undefined' && family.showShortcuts ? el('button', { class: 'um-item', type: 'button', role: 'menuitem', text: '⌨ Keyboard shortcuts', onclick: () => family.showShortcuts() }) : null,
    UM.switchBtn || null,
    UM.logoutBtn);
  if (UM.switchBtn) UM.switchBtn.textContent = '⇄ Switch profile';
  menu.classList.remove('hidden'); UM.open = true;
  UM.trigger.setAttribute('aria-expanded', 'true');
  setTimeout(() => UM.settingsBtn.focus({ preventScroll: true }), 0);
}
function closeUserMenu() {
  if (!UM.menu) return;
  UM.menu.classList.add('hidden'); UM.open = false;
  UM.trigger.setAttribute('aria-expanded', 'false');
}
// close it when the app signs out or a dialog opens
const _umSignOut = signOut;
signOut = async function (...a) { closeUserMenu(); return _umSignOut.apply(this, a); };
