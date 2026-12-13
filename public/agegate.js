// Age gate (server side: lib/agegate.js). Every account has a date of birth; the Adult section, its settings and
// Adult info are only for accounts whose date of birth shows 18+. Anything marked class="adult-only" is hidden
// otherwise, and class="no-adult-only" is shown instead. The server enforces the same rule on its own, so hiding
// here is only so underage accounts are never asked about Adult settings.
// Also here: asking for a missing date of birth, Settings → Your account (your age), Settings → Users (everyone's
// date of birth, for adult admins), and Settings → Movie & show info (ThePornDB token, Adult info on/off).
const ageGate = (() => {
  document.head.append(el('style', { text: `
    body.no-adult .adult-only, body.no-adult .pw-wrap:has(> .adult-only) { display: none !important; }
    body:not(.no-adult) .no-adult-only { display: none !important; }
    .age-box { margin: 0 0 12px; }
    .age-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .age-row input[type=date] { width: auto; }
    .age-users { list-style: none; padding: 0; margin: 8px 0; }
    .age-users li { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 4px 0; }
    .age-users .who { min-width: 8em; }` }));

  const ADULT = 18;
  const acct = () => state.account || {};
  const adultOk = () => !!acct().adultOk;
  const today = () => new Date().toISOString().slice(0, 10);
  function ageOf(d) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); if (!m) return null;
    const n = new Date(); let a = n.getFullYear() - +m[1];
    if (n.getMonth() + 1 < +m[2] || (n.getMonth() + 1 === +m[2] && n.getDate() < +m[3])) a--;
    return a;
  }
  const fmt = d => { try { return new Date(d + 'T12:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }); } catch { return d; } };
  const turns18 = d => `${+d.slice(0, 4) + ADULT}${d.slice(4)}`;
  const dateInput = value => el('input', { type: 'date', max: today(), min: '1900-01-01', value: value || '', required: true, 'aria-label': 'Date of birth' });

  // Saves your own date of birth (with a warning first if it makes you under 18), then reloads the account and the
  // library so Adult videos appear or disappear. Throws with a message if it isn't saved.
  async function saveOwn(d) {
    const age = ageOf(d);
    if (age == null) throw new Error('Enter your date of birth.');
    if (age < ADULT && !confirm(`You entered ${fmt(d)}, so you're ${age}.\n\nThe Adult section and its settings will be off for this account until ${fmt(turns18(d))}, and only an adult admin can change your date of birth after this.\n\nIs the date correct?`))
      throw new Error('Check your date of birth.');
    await api('/api/account/birthdate', { method: 'POST', body: { birthDate: d } });
    await refreshAccount();
    if (typeof infoCache !== 'undefined') infoCache.clear();
    try { await loadVideos(); } catch {}
  }

  // A small dialog asking for your date of birth. mandatory: no "Not now".
  function ask({ mandatory = false } = {}) {
    return new Promise(resolve => {
      const dlg = el('dialog', { class: 'settings age-dialog', 'aria-labelledby': 'ageTitle' });
      const input = dateInput(), err = el('div', { class: 'error', role: 'alert' });
      const close = v => { dlg.close(); dlg.remove(); resolve(v); };
      dlg.addEventListener('cancel', e => { e.preventDefault(); if (!mandatory) close(false); });
      dlg.append(el('h2', { id: 'ageTitle', text: 'What’s your date of birth?' }),
        el('form', { class: 'stack', onsubmit: async e => {
          e.preventDefault(); err.textContent = '';
          try { await saveOwn(input.value); close(true); } catch (x) { err.textContent = x.message; }
        } },
          el('p', { class: 'muted', text: 'Smile Media Streamer asks every account for its age. The Adult section is only available from 18.' }),
          input, err,
          el('div', { class: 'row-btns' },
            el('button', { class: 'btn primary', text: 'Save' }),
            mandatory ? null : el('button', { class: 'btn ghost', type: 'button', text: 'Not now', onclick: () => close(false) }))));
      document.body.append(dlg); dlg.showModal(); input.focus();
    });
  }

  // ---------- wizard: the first step ----------
  function wizardStep() {
    const a = acct(), input = dateInput(a.birthDate);
    const locked = !!a.birthDate && a.minor; // under 18: only an adult admin can change it
    if (locked) input.disabled = true;
    return { title: 'First, how old are you?', noSkip: true, body: [
      el('p', { class: 'muted', text: 'Enter your date of birth. Some settings and the Adult section are only for accounts aged 18 or older.' }),
      el('label', { class: 'field' }, 'Date of birth', input),
      locked ? el('p', { class: 'muted small', text: 'Only an adult admin can change your date of birth.' }) : null,
      el('p', { class: 'muted small', text: 'It stays on this PC and is only used to decide what this account can see.' })],
      next: async () => { if (!locked && input.value !== a.birthDate) await saveOwn(input.value); else if (!input.value) throw new Error('Enter your date of birth.'); } };
  }

  // ---------- Settings → Your account ----------
  function renderAgeBox() {
    const box = document.getElementById('ageBox'); if (!box) return;
    const a = acct();
    if (!state.user) return box.replaceChildren();
    if (!a.birthDate) return box.replaceChildren(el('div', { class: 'age-row' },
      el('span', { text: 'Date of birth: not set yet.' }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Add it', onclick: () => ask() })));
    const row = el('div', { class: 'age-row' }, el('span', { text: `Date of birth: ${fmt(a.birthDate)} (age ${a.age})` }));
    if (a.minor) row.append(el('span', { class: 'muted small', text: 'Only an adult admin can change it.' }));
    else row.append(el('button', { class: 'btn ghost small', type: 'button', text: 'Change', onclick: () => {
      const input = dateInput(a.birthDate), err = el('span', { class: 'error' });
      row.replaceChildren(input, el('button', { class: 'btn small', type: 'button', text: 'Save', onclick: async () => {
        try { await saveOwn(input.value); toast('Saved'); } catch (x) { err.textContent = x.message; }
      } }), el('button', { class: 'btn ghost small', type: 'button', text: 'Cancel', onclick: renderAgeBox }), err);
      input.focus();
    } }));
    box.replaceChildren(row);
  }

  // ---------- Settings → Users: everyone's date of birth ----------
  async function renderUserAges() {
    const box = document.getElementById('userAgesBox'); if (!box) return;
    if (!isAdminUser()) return box.replaceChildren();
    let list; try { list = (await api('/api/users')).users; } catch { return; }
    const canEdit = !acct().minor && !!acct().birthDate; // only adult admins set other people's dates
    box.replaceChildren(el('h4', { text: 'Dates of birth' }),
      el('p', { class: 'muted small', text: 'The Adult section is only shown to accounts aged 18 or older. Accounts without a date of birth are asked for it when they sign in, and see no Adult videos until they answer.' }),
      el('ul', { class: 'age-users' }, ...list.map(u => {
        const input = dateInput(u.birthDate), msg = el('span', { class: 'small muted' });
        const status = u.birthDate ? `${u.age}${u.minor ? ' · under 18' : ''}` : 'not set';
        msg.textContent = status;
        if (!canEdit && u.name !== state.user) input.disabled = true;
        return el('li', {}, el('span', { class: 'who', text: u.name }), input,
          input.disabled ? null : el('button', { class: 'btn ghost small', type: 'button', text: 'Save', onclick: async () => {
            try {
              if (u.name === state.user) await saveOwn(input.value);
              else await api(`/api/users/${u.name}`, { method: 'PATCH', body: { birthDate: input.value } });
              toast('Saved'); renderUserAges();
            } catch (x) { msg.textContent = x.message; }
          } }), msg);
      })));
  }
  // Re-draw when Settings → Users is re-drawn (users added, removed or changed).
  const userList = document.getElementById('userList');
  if (userList) new MutationObserver(() => { clearTimeout(renderUserAges.t); renderUserAges.t = setTimeout(renderUserAges, 200); }).observe(userList, { childList: true });

  // ---------- Settings → Movie & show info: Adult section ----------
  let pdb = { hasPdbKey: false, adultInfo: true };
  async function loadAdultInfo() {
    if (!isAdminUser() || !adultOk()) return;
    try { const r = await api('/api/tmdb'); pdb = { hasPdbKey: !!r.hasPdbKey, adultInfo: r.adultInfo !== false }; } catch { return; }
    const key = document.getElementById('pdbKey'), on = document.getElementById('adultInfoOn');
    if (key) key.placeholder = pdb.hasPdbKey ? 'Token saved — paste a new one to replace it' : 'ThePornDB API token';
    if (on) on.checked = pdb.adultInfo;
  }
  document.getElementById('adultInfoOn')?.addEventListener('change', async e => {
    try { await api('/api/porndb', { method: 'POST', body: { adultInfo: e.target.checked } }); infoCache.clear(); toast(e.target.checked ? 'Adult info on' : 'Adult info off'); }
    catch (x) { document.getElementById('pdbMsg').textContent = x.message; e.target.checked = !e.target.checked; }
  });
  document.getElementById('pdbForm')?.addEventListener('submit', async e => {
    e.preventDefault();
    const msg = document.getElementById('pdbMsg'), input = document.getElementById('pdbKey'), key = input.value.trim();
    msg.textContent = '';
    if (!key && pdb.hasPdbKey && !confirm('Remove the saved ThePornDB token? Info already downloaded is kept.')) return;
    if (!key && !pdb.hasPdbKey) return input.focus();
    try {
      const r = await api('/api/porndb', { method: 'POST', body: { key } });
      input.value = ''; infoCache.clear(); loadAdultInfo();
      toast(r.hasPdbKey ? 'Token saved' : 'Token removed');
    } catch (x) { msg.textContent = x.message; }
  });

  // Called whenever the account is (re)loaded (features.js applyRole).
  let asked = false;
  function apply() {
    document.body.classList.toggle('no-adult', !adultOk());
    renderAgeBox(); renderUserAges(); loadAdultInfo();
    const a = acct();
    // No date of birth yet: ask once per visit (the first-run wizard asks itself). Kids profiles aren't asked.
    if (!asked && state.user && a.role && !a.birthDate && a.role !== 'kid' && !state.setupWizard) { asked = true; setTimeout(() => ask(), 800); }
  }

  return { apply, ask, wizardStep, adultOk, saveOwn };
})();
