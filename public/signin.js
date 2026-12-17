'use strict';
// Sign-in with an email or username and a password, or with Google, through the login server (lib/cloudlogin.js).
// On the sign-in card (app.js, accounts.js): "Create an account", "Forgot password?", "Continue with Google", the
// emailed-code step, and grown-ups opening kids profiles. After signing in, a profile that still uses its old password
// is asked to link an email or Google account. In Settings: your sign-in, the login server (admins), and adding people
// by email or username. Without a login server none of this shows and the old username + password sign-in stays.
const signin = (() => {
  const form = $('#authForm');
  const MINE = new Set(['register', 'verify', 'reset', 'reset2', 'google']);
  let opts = null, verifyCtx = null, resetFor = '', poll = null, googleUrl = '';

  const input = (attrs) => el('input', { autocomplete: 'off', ...attrs });
  const field = (label, inp, hint) => el('label', {}, label, inp, hint ? el('span', { class: 'muted small', text: hint }) : null);
  const openOut = url => { if (window.androidApp) location.assign(url); else window.open(url, '_blank', 'noopener'); }; // Android app: opens the phone's browser

  // ===================== sign-in card =====================
  const regEmail = input({ type: 'email', autocomplete: 'email', maxlength: 254 });
  const regUser = input({ autocomplete: 'username', maxlength: 32, placeholder: 'optional' });
  const regPass = input({ type: 'password', autocomplete: 'new-password' }), regPass2 = input({ type: 'password', autocomplete: 'new-password' });
  const vCode = input({ inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7 });
  const vFor = el('span', { class: 'muted small' });
  const resetId = input({ autocomplete: 'username', maxlength: 254 });
  const rCode = input({ inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7 });
  const rPass = input({ type: 'password', autocomplete: 'new-password' }), rPass2 = input({ type: 'password', autocomplete: 'new-password' });
  const steps = [
    el('div', { class: 'auth-step register-step' }, field('Email', regEmail),
      field('Username (optional)', regUser, 'Pick one to sign in without typing your email.'),
      field('Password (8+ characters)', regPass), field('Confirm password', regPass2)),
    el('div', { class: 'auth-step verify-step' }, vFor, field('6-digit code', vCode),
      el('button', { type: 'button', class: 'linkish', text: 'Send a new code', onclick: resend })),
    el('div', { class: 'auth-step reset-step' }, field('Email or username', resetId)),
    el('div', { class: 'auth-step reset2-step' }, el('span', { class: 'muted small', text: 'If that account exists, a 6-digit code is on its way to its email address.' }),
      field('Code', rCode), field('New password (8+ characters)', rPass), field('Confirm new password', rPass2)),
    el('div', { class: 'auth-step google-step' },
      el('p', { class: 'muted', text: 'Finish with Google in the browser that just opened. This screen goes on by itself.' }),
      el('button', { type: 'button', class: 'linkish', text: 'Open Google again', onclick: () => googleUrl && openOut(googleUrl) })),
  ];
  const extras = el('div', { class: 'auth-extras' },
    el('button', { type: 'button', class: 'linkish', text: 'Create an account', onclick: () => go('register') }),
    el('button', { type: 'button', class: 'linkish', text: 'Forgot password?', onclick: () => { resetId.value = $('#authUser').value.trim(); go('reset'); } }));
  const googleRow = el('div', { class: 'google-row' }, el('div', { class: 'auth-or', text: 'or' }),
    el('button', { type: 'button', class: 'btn google-btn', onclick: () => googleSignin() }, el('span', { class: 'g-mark', text: 'G' }), 'Continue with Google'));
  const back = el('button', { type: 'button', class: 'btn ghost small auth-back2', text: '← Back to sign in', onclick: () => { stopPoll(); window.authStep('password'); $('#authBtn').disabled = false; } });
  $('#authError').before(...steps);
  $('#authBtn').after(extras, googleRow, back);
  const userLabel = $('#authUser').closest('label');

  const TEXT = {
    register: ['Create your account', 'Create account'], verify: ['Check your email', 'Confirm'], reset: ['Forgot your password?', 'Send me a code'],
    reset2: ['Set a new password', 'Save and sign in'], google: ['Continue with Google', 'Waiting…'],
  };
  function go(step) {
    stopPoll();
    delete form.dataset.kid;
    form.dataset.step = step;
    $('#authUser').required = $('#authPass').required = $('#authConfirm').required = false; // hidden fields mustn't block the form
    $('#authError').textContent = '';
    $('#authIntro').textContent = TEXT[step][0];
    $('#authBtn').textContent = TEXT[step][1];
    $('#authBtn').disabled = step === 'google';
    back.textContent = form.dataset.mode === 'setup' ? 'Use a password on this PC instead' : '← Back to sign in';
    if (step === 'verify') vFor.textContent = `We emailed a 6-digit code to ${verifyCtx?.email || 'your address'}. It works for 15 minutes; check the spam folder too.`;
    const first = { register: regEmail, verify: vCode, reset: resetId, reset2: rCode }[step];
    if (first) { if (step !== 'reset') first.value = ''; setTimeout(() => first.focus(), 0); }
  }
  function showErr(err) {
    if (err.data?.lockedUntil) return showLock(err.data.lockedUntil);
    const left = err.data?.remaining;
    $('#authError').textContent = err.message + (left != null ? ` ${left} attempt${left === 1 ? '' : 's'} left.` : '');
  }
  function done(r) {
    for (const i of [regPass, regPass2, rPass, rPass2, vCode, rCode]) i.value = '';
    verifyCtx = null;
    if (r.needsCode) return accounts.askCode(r.ticket); // two-step sign-in from another device
    state.user = r.user;
    startApp();
  }
  const SUBMIT = {
    async register() {
      const email = regEmail.value.trim(), password = regPass.value;
      if (!email) return regEmail.focus();
      if (password !== regPass2.value) throw new Error('The passwords do not match.');
      const r = await api('/api/register', { method: 'POST', body: { email, username: regUser.value.trim(), password } });
      verifyCtx = { email: r.email, password }; go('verify');
    },
    async verify() { done(await api('/api/login/verify', { method: 'POST', body: { email: verifyCtx?.email, code: vCode.value, password: verifyCtx?.password } })); },
    async reset() {
      if (!resetId.value.trim()) return resetId.focus();
      await api('/api/login/reset', { method: 'POST', body: { identifier: resetId.value.trim() } });
      resetFor = resetId.value.trim(); go('reset2');
    },
    async reset2() {
      if (rPass.value !== rPass2.value) throw new Error('The passwords do not match.');
      done(await api('/api/login/reset/finish', { method: 'POST', body: { identifier: resetFor, code: rCode.value, password: rPass.value } }));
    },
  };
  form.addEventListener('submit', async e => { // runs before app.js's own handler (capture), only for these steps
    const step = form.dataset.step;
    if (!MINE.has(step)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (step === 'google') return;
    $('#authBtn').disabled = true; $('#authError').textContent = '';
    try { await SUBMIT[step](); } catch (err) { showErr(err); } finally { if (form.dataset.step !== 'google') $('#authBtn').disabled = false; }
  }, true);
  async function resend() {
    try { await api('/api/login/resend', { method: 'POST', body: { email: verifyCtx?.email } }); toast('A new code is on its way'); }
    catch (err) { showErr(err); }
  }

  // ---- Continue with Google: the sign-in happens in a browser; this page asks the PC until it's done ----
  function stopPoll() { clearInterval(poll); poll = null; }
  async function startGoogle(link, current) {
    const r = await api('/api/login/google/start', { method: 'POST', body: link ? { link: true, current } : {} });
    googleUrl = r.url; openOut(r.url);
    return r.nonce;
  }
  function pollGoogle(nonce, onDone, onFail) {
    stopPoll();
    const started = Date.now();
    poll = setInterval(async () => {
      if (Date.now() - started > 10 * 60e3) { stopPoll(); return onFail(new Error('Google sign-in took too long. Try again.')); }
      try { const r = await api('/api/login/google/poll', { method: 'POST', body: { nonce } }); if (r.pending) return; stopPoll(); onDone(r); }
      catch (err) { stopPoll(); onFail(err); }
    }, 1500);
  }
  async function googleSignin() {
    $('#authError').textContent = '';
    try {
      const nonce = await startGoogle(false);
      go('google');
      pollGoogle(nonce, done, err => { window.authStep('password'); $('#authBtn').disabled = false; showErr(err); });
    } catch (err) { showErr(err); }
  }

  // ---- what the sign-in card shows: asked each time it opens ----
  const shown = accounts.onAuthShown;
  accounts.onAuthShown = async setup => {
    await shown(setup);
    try { opts = await api('/api/login/options'); } catch { opts = null; }
    const c = opts?.cloud;
    form.classList.toggle('cloud', !!c);
    form.classList.toggle('google', !!c?.google);
    userLabel.firstChild.textContent = c ? 'Email or username ' : 'Username ';
    form.classList.toggle('no-local-setup', !!(c && setup && c.reachable && (c.email || c.google)));
    if (c && setup) {
      if (c.reachable && (c.email || c.google)) { go('register'); $('#authIntro').textContent = 'Welcome! Create the first account. It becomes this PC’s admin.'; }
      else $('#authIntro').textContent = 'Welcome! The login server can’t be reached right now, so make a first account with a password on this PC. You can link it to an email later.';
    }
  };
  function kidPick(p) { // a kids profile without its own PIN: a grown-up signs in to open it
    if (!opts?.cloud) return false;
    window.authStep('password');
    form.dataset.kid = p.name;
    $('#authIntro').textContent = `A grown-up signs in to open ${p.name}’s profile.`;
    $('#authUser').value = ''; $('#authPass').value = '';
    $('#authUser').focus();
    return true;
  }
  const extraLogin = () => form.dataset.kid ? { asKid: form.dataset.kid } : {};
  function askVerify(email, password) { verifyCtx = { email, password }; go('verify'); }

  // ===================== after signing in: link a profile that still uses its old password =====================
  const start = startApp;
  startApp = async function () {
    await start.apply(this, arguments);
    try { state.cloud = await api('/api/account/cloud'); } catch { state.cloud = null; }
    if (state.cloud?.needed && !sessionStorage.getItem('linkLater')) whenFree(linkDialog);
  };
  function whenFree(fn) { // after the other first-time questions (date of birth, setup wizard, recovery key) are answered
    let n = 0;
    const t = setInterval(() => { if (++n > 3 && !document.querySelector('dialog[open]')) { clearInterval(t); if (state.user && state.cloud?.needed) fn(); } }, 500);
  }
  function linkDialog() {
    const c = state.cloud || {};
    const msg = el('div', { class: 'error', role: 'alert' });
    const current = input({ type: 'password', autocomplete: 'current-password', placeholder: 'The password you use on this PC' });
    const currentWrap = el('label', { class: 'hidden' }, 'Your current password on this PC', current);
    const id = input({ autocomplete: 'username', placeholder: 'Email or username' }), pw = input({ type: 'password', autocomplete: 'current-password', placeholder: 'Password' });
    const nEmail = input({ type: 'email', autocomplete: 'email', placeholder: 'Email' }), nUser = input({ autocomplete: 'username', placeholder: 'Username (optional)', maxlength: 32 });
    const nPw = input({ type: 'password', autocomplete: 'new-password', placeholder: 'Password (8+ characters)' }), nPw2 = input({ type: 'password', autocomplete: 'new-password', placeholder: 'Confirm password' });
    const code = input({ inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7, placeholder: '6-digit code' });
    let codeFor = null;
    const fail = err => { msg.textContent = err.message; if (err.data?.field === 'current') currentWrap.classList.remove('hidden'); };
    const linked = () => { stopPoll(); dlg.close(); toast('Profile linked. Sign in with it from now on.'); api('/api/account/cloud').then(x => { state.cloud = x; }).catch(() => {}); };
    const have = el('form', { class: 'stack', onsubmit: async e => {
      e.preventDefault(); msg.textContent = '';
      try {
        const r = await api('/api/account/cloud/link', { method: 'POST', body: { identifier: id.value.trim(), password: pw.value, current: current.value } });
        if (r.needsVerify) { codeFor = { email: r.email, password: pw.value }; show(codeBox); return; }
        linked();
      } catch (err) { fail(err); }
    } }, id, pw, el('button', { class: 'btn primary', text: 'Link my profile' }));
    const create = el('form', { class: 'stack hidden', onsubmit: async e => {
      e.preventDefault(); msg.textContent = '';
      if (nPw.value !== nPw2.value) return msg.textContent = 'The passwords do not match.';
      try {
        const r = await api('/api/account/cloud/register', { method: 'POST', body: { email: nEmail.value.trim(), username: nUser.value.trim(), password: nPw.value, current: current.value } });
        codeFor = { email: r.email, password: nPw.value }; show(codeBox);
      } catch (err) { fail(err); }
    } }, nEmail, nUser, nPw, nPw2, el('button', { class: 'btn primary', text: 'Create account and link' }));
    const codeBox = el('form', { class: 'stack hidden', onsubmit: async e => {
      e.preventDefault(); msg.textContent = '';
      try { await api('/api/account/cloud/verify', { method: 'POST', body: { email: codeFor?.email, code: code.value, password: codeFor?.password } }); linked(); }
      catch (err) { fail(err); }
    } }, el('p', { class: 'muted small', text: 'We emailed you a 6-digit code (check the spam folder too).' }), code, el('button', { class: 'btn primary', text: 'Confirm and link' }));
    const tabs = el('div', { class: 'link-tabs' },
      el('button', { type: 'button', class: 'btn small', text: 'I have an account', onclick: () => show(have) }),
      el('button', { type: 'button', class: 'btn small ghost', text: 'Create an account', onclick: () => show(create) }));
    function show(f) { for (const x of [have, create, codeBox]) x.classList.toggle('hidden', x !== f); tabs.classList.toggle('hidden', f === codeBox); }
    const googleBtn = c.google ? el('button', { type: 'button', class: 'btn google-btn', onclick: async () => {
      msg.textContent = '';
      try { const nonce = await startGoogle(true, current.value); msg.textContent = 'Finish with Google in the browser that just opened…'; pollGoogle(nonce, linked, fail); }
      catch (err) { fail(err); }
    } }, el('span', { class: 'g-mark', text: 'G' }), 'Continue with Google') : null;
    const dlg = el('dialog', { class: 'settings link-dialog' },
      el('h3', { text: 'Sign in with an email or Google' }),
      el('p', { class: 'muted', text: `Smile Media Streamer now signs in with your email address (or a username you pick) or your Google account, instead of a password kept on this PC. Link “${state.user}” once, then use it on every device.` }),
      currentWrap, googleBtn, googleBtn ? el('div', { class: 'auth-or', text: 'or' }) : null, tabs, have, create, codeBox, msg,
      el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn ghost small', text: 'Not now', onclick: () => { stopPoll(); sessionStorage.setItem('linkLater', '1'); dlg.close(); } })));
    dlg.addEventListener('close', () => { stopPoll(); dlg.remove(); });
    document.body.append(dlg); dlg.showModal();
  }

  // ===================== Settings: your sign-in, kids profiles, the login server =====================
  const box = el('div', { id: 'cloudBox' });
  [...document.querySelectorAll('#settings h3')].find(h => h.textContent.trim() === 'Change password')?.before(box);
  const rendered = accounts.renderSettings;
  accounts.renderSettings = async function () { await rendered.apply(this, arguments); renderBox(); };
  async function renderBox() {
    let c; try { c = state.cloud = await api('/api/account/cloud'); } catch { return; }
    const parts = [];
    if (c.on) {
      const m = el('div', { class: 'error' });
      if (c.linked) {
        const who = [c.linked.email, c.linked.username && `username ${c.linked.username}`, c.linked.google && 'Google linked'].filter(Boolean).join(' · ');
        const nu = input({ placeholder: 'New username (empty: none)', maxlength: 32, value: c.linked.username || '' });
        const pw = input({ type: 'password', autocomplete: 'current-password', placeholder: c.hasPassword ? 'Current password' : 'Code from the email' });
        parts.push(el('p', {}, 'Signed in as ', el('b', { text: who })),
          el('form', { class: 'row', onsubmit: async e => {
            e.preventDefault(); m.textContent = '';
            try { await api('/api/account/cloud/username', { method: 'POST', body: { username: nu.value.trim(), ...(c.hasPassword ? { password: pw.value } : { code: pw.value }) } }); pw.value = ''; toast('Username saved'); renderBox(); }
            catch (err) { m.textContent = err.message; }
          } }, nu, pw, el('button', { class: 'btn small', text: 'Save username' })));
        if (!c.hasPassword) { // Google only: a password, or a username change, needs a code from the email
          const nc = input({ inputmode: 'numeric', placeholder: 'Code from the email', maxlength: 7 }), np = input({ type: 'password', autocomplete: 'new-password', placeholder: 'New password (8+ characters)' });
          parts.push(el('p', { class: 'muted small', text: 'This account has no password yet (it signs in with Google). Add one to sign in with your email or username too.' }),
            el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn small', text: 'Email me a code', onclick: async () => {
              try { const r = await api('/api/account/cloud/code', { method: 'POST', body: {} }); toast(`Code sent to ${r.email}`); } catch (err) { m.textContent = err.message; }
            } }), nc, np, el('button', { type: 'button', class: 'btn small', text: 'Add password', onclick: async () => {
              try { await api('/api/password', { method: 'POST', body: { code: nc.value, next: np.value } }); toast('Password added'); renderBox(); } catch (err) { m.textContent = err.message; }
            } })));
        }
      } else if (c.needed) {
        parts.push(el('p', { class: 'muted small', text: 'This profile still signs in with a password kept on this PC.' }),
          el('button', { type: 'button', class: 'btn small primary', text: 'Link an email or Google account', onclick: () => { sessionStorage.removeItem('linkLater'); linkDialog(); } }));
      }
      if (c.kids?.length) parts.push(el('div', { class: 'row' }, el('span', { class: 'muted small', text: 'Kids profiles:' }), ...c.kids.map(k => el('button', { type: 'button', class: 'btn small ghost', text: `Open ${k}`, onclick: async () => {
        try { const r = await api('/api/login/kid', { method: 'POST', body: { name: k } }); $('#settings').close(); state.user = r.user; startApp(); } catch (err) { m.textContent = err.message; }
      } }))));
      parts.push(m);
    }
    if (isAdminUser()) parts.push(await serverBox());
    box.replaceChildren(...(parts.length ? [el('h3', { text: 'Signing in' }), ...parts] : []));
    $('#pwCurrent').closest('form').classList.toggle('hidden', !!(c.on && c.linked && !c.hasPassword)); // Google only: added above instead
  }
  async function serverBox() {
    let s; try { s = await api('/api/cloud/server'); } catch { return ''; }
    const m = el('div', { class: 'muted small' });
    const url = input({ type: 'url', value: s.url, placeholder: 'https://…workers.dev', disabled: !s.canSet });
    const status = !s.url ? 'Off: people sign in with a username and password kept on this PC.'
      : s.info ? `Connected. Email codes ${s.info.email ? 'on' : 'not set up yet'}; Google sign-in ${s.info.google ? 'on' : 'not set up'}.` : 'Can’t reach it right now.';
    return el('form', { class: 'stack', onsubmit: async e => {
      e.preventDefault(); m.textContent = '';
      if (!url.value.trim() && s.googleOnly?.length && !confirm(`Turn the login server off? ${s.googleOnly.join(', ')} sign${s.googleOnly.length === 1 ? 's' : ''} in with Google only and couldn't sign in on this PC any more.`)) return;
      try { await api('/api/cloud/server', { method: 'POST', body: { url: url.value.trim() } }); toast('Login server saved'); renderBox(); renderUsers(); }
      catch (err) { m.textContent = err.message; }
    } }, el('label', { class: 'field' }, 'Login server (admins)', url), el('p', { class: 'muted small', text: status + (s.canSet ? '' : ' Change it on the PC itself.') }),
      s.canSet ? el('button', { class: 'btn small', text: 'Save login server' }) : null, m, s.url ? sharedInfoRow(s) : null);
  }
  // the shared movie & show info (lib/mediadb.js): only online IDs, or a title read from a file name, go to the login server
  function sharedInfoRow(s) {
    const m = el('span', { class: 'muted small' });
    return el('div', { class: 'stack' },
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: s.sharedInfo !== false, onchange: async e => {
        m.textContent = '';
        try { await api('/api/cloud/shared-info', { method: 'POST', body: { on: e.target.checked } }); toast(e.target.checked ? 'Sharing movie & show info' : 'Not sharing movie & show info'); }
        catch (err) { e.target.checked = !e.target.checked; m.textContent = err.message; }
      } }), ' Share movie & show info through the login server'),
      el('p', { class: 'muted small', text: 'Movie, show and anime info is looked up once for everyone and kept on the login server by its TMDB or MyAnimeList number, so this PC makes fewer lookups and works without keys of its own. Without a key, titles read from file names are searched through the login server too (never for the Adult section). Nothing about who has or asked for a title is kept.' }), m);
  }

  // ---- adding people (admins): by the email or username they sign in with; kids get an optional PIN ----
  const invite = el('input', { id: 'newUserInvite', class: 'hidden', placeholder: 'their email or username', autocomplete: 'off', maxlength: 254 });
  const kidPin = el('input', { id: 'newUserPin', class: 'hidden', type: 'password', inputmode: 'numeric', maxlength: 8, placeholder: 'PIN (optional)', autocomplete: 'off' });
  $('#newUserPw').after(invite, kidPin);
  function userForm() {
    const on = !!state.cloud?.on, kid = $('#newUserRole').value === 'kid';
    $('#newUserPw').classList.toggle('hidden', on); $('#newUserPw').required = !on;
    invite.classList.toggle('hidden', !on || kid); kidPin.classList.toggle('hidden', !on || !kid);
    $('#newUser').placeholder = on ? 'profile name' : 'username';
  }
  $('#newUserRole').addEventListener('change', userForm);
  const users = renderUsers;
  renderUsers = async function () { await users.apply(this, arguments); userForm(); };
  const newUserExtra = () => state.cloud?.on ? { invite: invite.value.trim(), pin: kidPin.value } : {};
  document.getElementById('userForm').addEventListener('submit', () => setTimeout(() => { if (!$('#userMsg').textContent) { invite.value = ''; kidPin.value = ''; } }, 600));
  function userBadge(u) {
    if (!state.cloud?.on || u.role === 'kid') return null;
    return el('span', { class: 'muted small user-signin', text: u.cloud ? ` · ${u.cloud.email}` : u.invite ? ` · waiting for ${u.invite}` : ' · not linked yet' });
  }
  function userActions(u) {
    if (!state.cloud?.on || u.role === 'kid' || u.name === state.user) return null;
    const act = async body => { try { await api(`/api/users/${u.name}/cloud`, { method: 'POST', body }); renderUsers(); } catch (err) { $('#userMsg').textContent = err.message; } };
    return u.cloud
      ? el('button', { class: 'btn ghost small', text: 'Unlink', title: 'They can sign in again once you add their email again', onclick: () => confirm(`Unlink ${u.name} from ${u.cloud.email}? They can't sign in until it's linked again.`) && act({ unlink: true }) })
      : el('button', { class: 'btn ghost small', text: u.invite ? 'Change email' : 'Set email', onclick: () => { const to = prompt(`The email address, or username, ${u.name} signs in with:`, u.invite || ''); if (to !== null) act({ invite: to }); } });
  }

  return { kidPick, extraLogin, askVerify, userBadge, userActions, newUserExtra, linkDialog };
})();
