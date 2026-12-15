'use strict';
// Settings → Movie & show info (admins): how many info lookups each source has left today, on this PC and on the
// linked PCs that share theirs (lib/peerlookups.js spreads the lookups over them). Numbers and PC names only.
async function renderLookupBudget() {
  let j; try { j = await api('/api/lookups/budget'); } catch { return; }
  const h = [...document.querySelectorAll('#settings h3')].find(x => /^Movie & show info$/.test(x.textContent.trim()));
  if (!h) return;
  let box = $('#lookupBudget');
  if (!box) { box = el('div', { id: 'lookupBudget', class: 'lookup-budget' }); ($('#builtinKeys') || h).after(box); }
  const rows = [['tmdb', 'TMDB', 'tmdbKey'], ['mal', 'MyAnimeList', 'malClientId'], ['comicvine', 'Comic Vine', 'comicVineKey']].map(([s, name, key]) => {
    const b = j.budget?.[s] || {}, mine = ['own', 'builtin'].includes(j.keys?.[key]), peers = b.peers || [];
    const theirs = peers.reduce((n, x) => n + (x.left || 0), 0), total = (mine ? b.left || 0 : 0) + theirs;
    if (!mine && !peers.length) return el('li', { text: `${name}: no key on this PC or the linked PCs.` });
    const parts = [mine ? `this PC ${(b.left || 0).toLocaleString()} left (used ${(b.used || 0).toLocaleString()} today)` : 'no key on this PC',
      ...peers.map(x => `${x.name} ${x.left == null ? '(doesn’t say)' : x.left.toLocaleString() + ' left'}${x.resting ? ', resting' : ''}`)];
    return el('li', {}, el('strong', { text: `${name}: about ${total.toLocaleString()} left today` }), ` · ${parts.join(' · ')}`);
  });
  const list = el('ul', { class: 'muted small lookup-budget-list' }, rows);
  list.style.overflowWrap = 'anywhere'; // a long PC name without spaces wraps on a narrow phone
  box.replaceChildren(
    el('p', { class: 'muted small', text: 'Info lookups left today. Once this PC has used a quarter of a source’s daily allowance, its lookups go to a linked PC with more left, so no single key carries everything. The keys themselves never leave their PC.' }),
    list);
}
{
  const sets = openSettings;
  openSettings = async function (...a) { const r = await sets.apply(this, a); if (isAdminUser()) renderLookupBudget(); return r; };
}
