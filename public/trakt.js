// 28. Settings → Trakt & Letterboxd (server: lib/trakt.js). Everyone links their own Trakt account (Trakt's device
// sign-in: enter a code on trakt.tv); an admin adds the Trakt app's keys once. Letterboxd: a CSV export to import.
(() => {
  const box = document.getElementById('traktBox'); if (!box) return;
  let st = null, pollT = null;
  const btn = (text, onclick, cls = 'btn small') => el('button', { class: cls, type: 'button', text, onclick });

  async function load() {
    try { st = await api('/api/trakt'); } catch { return; }
    draw();
    clearTimeout(pollT);
    if (st.pending) pollT = setTimeout(load, 4000); // waiting for the code to be entered on trakt.tv
  }
  async function post(path, body = {}) {
    try { st = await api(path, { method: 'POST', body }); draw(); if (st.pending) { clearTimeout(pollT); pollT = setTimeout(load, 4000); } }
    catch (e) { toast(e.message); }
  }

  function adminKeys() {
    const id = el('input', { type: 'password', autocomplete: 'off', placeholder: st.configured ? 'Client ID saved — paste a new one to replace it' : 'Trakt Client ID', 'aria-label': 'Trakt Client ID' });
    const secret = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Client Secret (only older Trakt apps have one)', 'aria-label': 'Trakt Client Secret, optional' });
    const msg = el('div', { class: 'error' });
    return el('details', { class: 'trakt-admin', open: !st.configured || null },
      el('summary', { class: 'small', text: st.configured ? 'Trakt app keys (admin) — saved' : 'Trakt app keys (admin) — needed once' }),
      el('p', { class: 'muted small' }, 'On trakt.tv, open Settings → Your API Apps → New Application. Any name works; set the Redirect URI to ',
        el('code', { text: 'urn:ietf:wg:oauth:2.0:oob' }), '. Then copy its Client ID here. New Trakt apps have no Client Secret (Trakt shows “Not issued”), so leave that empty; an older app’s secret still works. They stay on this PC.'),
      el('form', { class: 'stack', onsubmit: async e => {
        e.preventDefault(); msg.textContent = '';
        if (!id.value.trim() && !secret.value.trim()) { if (st.configured && confirm('Remove the Trakt app keys? Everyone’s Trakt links stop working.')) post('/api/trakt/app', {}); return; }
        try { st = await api('/api/trakt/app', { method: 'POST', body: { clientId: id.value, clientSecret: secret.value } }); toast('Trakt keys saved'); draw(); }
        catch (x) { msg.textContent = x.message; }
      } }, id, secret, el('button', { class: 'btn small', text: 'Save keys' }), msg));
  }

  function draw() {
    const parts = [el('p', { class: 'muted small', text: 'Trakt keeps a list of everything you watch and rate. When it’s linked, videos you finish are marked as watched there, and your star ratings are copied over. Adult videos are never sent.' })];
    if (!st.configured) parts.push(el('p', { class: 'muted small', text: isAdminUser() ? 'First add the Trakt app keys below.' : 'An admin needs to set up Trakt in Settings first.' }));
    else if (st.pending) parts.push(el('div', { class: 'trakt-code' },
      el('p', {}, 'Go to ', el('a', { href: st.pending.verification_url, target: '_blank', rel: 'noopener', text: st.pending.verification_url }), ' and enter this code:'),
      el('div', { class: 'trakt-usercode', text: st.pending.user_code }),
      el('p', { class: 'muted small', text: 'Waiting for you to approve it on trakt.tv…' }),
      btn('Cancel', () => post('/api/trakt/cancel'), 'btn ghost small')));
    else if (st.linked) {
      const sc = el('input', { type: 'checkbox', checked: st.scrobble, onchange: e => post('/api/trakt/options', { scrobble: e.target.checked }) });
      const ra = el('input', { type: 'checkbox', checked: st.ratings, onchange: e => post('/api/trakt/options', { ratings: e.target.checked }) });
      parts.push(el('p', {}, '✓ Linked to Trakt', st.username ? el('b', { text: ` as ${st.username}` }) : null,
          st.broken ? el('span', { class: 'error', text: ' — the link stopped working; link it again.' }) : null),
        el('label', { class: 'check' }, sc, ' Mark videos as watched on Trakt when I finish them'),
        el('label', { class: 'check' }, ra, ' Copy my star ratings to Trakt (1–5 stars → 2–10)'),
        st.last ? el('p', { class: 'muted small', text: `Last sent: ${st.last.what} ${st.last.ok ? '✓' : '(Trakt couldn’t match it)'}` }) : null,
        el('div', { class: 'row-btns' }, st.broken ? btn('Link again', () => post('/api/trakt/connect')) : null,
          btn('Unlink Trakt', () => { if (confirm('Unlink your Trakt account?')) post('/api/trakt/disconnect'); }, 'btn ghost small')));
    } else {
      if (st.error) parts.push(el('p', { class: 'error', text: st.error }));
      parts.push(btn('Link my Trakt account', () => post('/api/trakt/connect'), 'btn small primary'));
    }
    if (isAdminUser()) parts.push(adminKeys());
    parts.push(el('p', { class: 'small' }, el('b', { text: 'Letterboxd: ' }), 'it has no way for apps to connect, so download your watched movies and ratings as a file, then import it at letterboxd.com → Settings → Import & Export. ',
      el('a', { href: '/api/trakt/letterboxd.csv', download: 'letterboxd-import.csv', text: '⬇ Download for Letterboxd' })));
    box.replaceChildren(...parts.filter(Boolean));
  }

  document.head.append(el('style', { text: `
    #traktBox .trakt-usercode { font: 600 1.6em/1.4 ui-monospace, Consolas, monospace; letter-spacing: .15em; margin: 6px 0; }
    #traktBox .trakt-admin { margin: 10px 0; }
    #traktBox .trakt-admin form input { max-width: 420px; }` }));

  // Draw when Settings opens (and once at start for the signed-in user).
  const settings = document.getElementById('settings');
  if (settings) new MutationObserver(() => { if (settings.open) load(); }).observe(settings, { attributes: true, attributeFilter: ['open'] });
})();
