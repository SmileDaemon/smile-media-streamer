// The account page (account.html): sign in to the login service, and change the account.
// Talks only to the login server's /web/* routes (cloud/login-server/src/index.js). The password never leaves this page:
// it is stretched here with scrypt, with exactly the settings the app uses (lib/cloudlogin.js), and only the result is
// sent. Signing in gives a token for about an hour, kept in this tab's sessionStorage (no cookies).
import { scryptAsync } from './vendor/noble-hashes/scrypt.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
const ss = { // sessionStorage: this tab only, gone when it closes
  get(k) { try { return JSON.parse(sessionStorage.getItem('sms-acct-' + k) || 'null'); } catch { return null; } },
  set(k, v) { try { sessionStorage.setItem('sms-acct-' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { sessionStorage.removeItem('sms-acct-' + k); } catch {} },
};

// The login server: the "login-server" meta. On localhost (testing), ?server=… may point at a local `wrangler dev`.
let SERVER = ($('meta[name="login-server"]')?.content || '').trim();
if (LOCAL) { const q = new URLSearchParams(location.search).get('server'); if (q) ss.set('server', q); SERVER = ss.get('server') || SERVER; }
SERVER = SERVER.replace(/\/+$/, '');
// Where Google sends the browser back: exactly this page (the login server only accepts that address)
const RETURN_TO = LOCAL ? location.origin + location.pathname : ($('link[rel="canonical"]')?.href || location.origin + location.pathname);

const state = { token: null, expires: 0, account: null, pending: null, timer: 0 };
const msgEl = $('#msg');
function say(text, error = false) {
  msgEl.textContent = text || ''; msgEl.classList.toggle('error', !!error);
  if (text && msgEl.getBoundingClientRect().top < 64) msgEl.scrollIntoView({ block: 'center', behavior: 'smooth' }); // under the header
}
function show(view) {
  for (const s of $$('main.acct > section')) s.hidden = s.id !== 'v-' + view;
  if (view === 'forgot') { $('#f-forgot').hidden = false; $('#f-reset').hidden = true; }
  const first = $(`#v-${view} input:not([type=hidden])`);
  if (first && matchMedia('(pointer: fine)').matches) first.focus();
}
const field = (name, root = document) => $(`[data-field="${name}"]`, root);

// ---------- talking to the login server ----------
async function api(path, body = {}) {
  let r;
  try {
    r = await fetch(SERVER + path, { method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json', ...(state.token ? { authorization: 'Bearer ' + state.token } : {}) },
      body: JSON.stringify(body) });
  } catch { throw new Error('Can’t reach the login service. Check your connection and try again.'); }
  const j = await r.json().catch(() => ({}));
  if (j.signedOut) { endSession(); show('signin'); }
  if (!r.ok) throw Object.assign(new Error(j.error || 'Something went wrong. Try again.'), { status: r.status, info: j });
  return j;
}

// ---------- the password, stretched like the app does ----------
const hexBytes = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function stretch(password, salt, kdf) {
  const m = /^scrypt:(\d+):(\d+):(\d+)$/.exec(String(kdf || ''));
  const [N, r, p] = m ? [+m[1], +m[2], +m[3]] : [];
  if (!m || N < 16384 || N > 1 << 20 || (N & (N - 1)) || r < 1 || r > 16 || p < 1 || p > 4 || !/^[a-f0-9]{32}$/.test(String(salt)))
    throw new Error('The login service sent password settings this page doesn’t understand.');
  const key = await scryptAsync(new TextEncoder().encode(String(password).normalize('NFKC')), hexBytes(salt), { N, r, p, dkLen: 32 });
  return b64u(key);
}
async function keyFor(identifier, password) {
  const s = await api('/web/salt', { identifier });
  return stretch(password, s.salt, s.kdf);
}
async function newPassword(password) {
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  return { salt, key: await stretch(password, salt, 'scrypt:32768:8:1') };
}
function checkNew(form) {
  const a = form.password.value, b = form.password2.value;
  if (a.length < 8) throw new Error('Passwords need at least 8 characters.');
  if (a !== b) throw new Error('The two passwords aren’t the same.');
  return a;
}
const codeOf = v => String(v || '').replace(/\D/g, '');

// ---------- forms: busy while working, errors shown below ----------
function handle(form, work) {
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btns = $$('button', form);
    btns.forEach(b => { b.disabled = true; });
    say('');
    try { await work(form); }
    catch (x) { say(x.message, true); }
    finally { btns.forEach(b => { b.disabled = false; }); }
  });
}
const working = text => say(text);

// ---------- signed in ----------
function startSession(r) {
  state.token = r.token; state.expires = r.expires; state.account = r.account;
  ss.set('session', { token: r.token, expires: r.expires });
  clearTimeout(state.timer);
  state.timer = setTimeout(() => { endSession(); show('signin'); say('You were signed out after an hour. Sign in again.'); }, Math.max(0, r.expires - Date.now()));
  showAccount();
}
function endSession() {
  state.token = null; state.account = null; state.expires = 0; clearTimeout(state.timer);
  ss.del('session');
}
function showAccount() {
  const a = state.account;
  if (!a) return show('signin');
  field('name').textContent = a.username || a.email;
  field('email').textContent = a.username ? a.email : 'No username';
  field('session').textContent = `Signed in on this page until ${new Date(state.expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`;
  $('#f-username').username.value = a.username || '';
  field('pw-title').textContent = a.password ? 'Password' : 'Add a password';
  field('google').textContent = a.google
    ? (a.password ? 'Linked: you can sign in with Continue with Google.' : 'Linked. Add a password before you unlink Google, or you couldn’t sign in any more.')
    : 'Not linked. Link it to sign in with Continue with Google.';
  $('[data-action="google-link"]').hidden = !!a.google;
  $('[data-action="google-unlink"]').hidden = !a.google;
  $('#f-delete').confirm.value = '';
  show('account');
}

async function signIn(identifier, key) {
  const r = await api('/web/login', { identifier, key });
  if (r.needsVerify) { state.pending = { identifier, key, email: r.email }; field('verify-email').textContent = r.email; show('verify'); say('Confirm your email address first.'); return; }
  state.pending = null;
  startSession(r);
  say('');
}

// ---------- confirm it's you: the password again, or an emailed code ----------
const dlg = $('#reauth'), fr = $('#f-reauth');
function reauth(why) {
  const a = state.account;
  return new Promise(resolve => {
    let mode = a.password ? 'password' : 'code';
    const setMode = async m => {
      mode = m;
      $('[data-part="password"]', fr).hidden = m !== 'password';
      $('[data-part="code"]', fr).hidden = m !== 'code';
      field('reauth-msg', fr).textContent = '';
      if (m === 'code') {
        field('reauth-email', fr).textContent = a.email;
        try { await api('/web/code', {}); fr.code.focus(); }
        catch (x) { field('reauth-msg', fr).textContent = x.message; }
      } else fr.password.focus();
    };
    fr.reset();
    field('reauth-why', fr).textContent = why;
    const done = v => { dlg.close(); fr.onsubmit = null; $('[data-action="reauth-code"]', fr).onclick = null; $('[data-action="reauth-cancel"]', fr).onclick = null; dlg.oncancel = null; resolve(v); };
    $('[data-action="reauth-code"]', fr).onclick = e => { e.preventDefault(); setMode('code'); };
    $('[data-action="reauth-cancel"]', fr).onclick = () => done(null);
    dlg.oncancel = () => done(null);
    fr.onsubmit = async e => {
      e.preventDefault();
      if (mode === 'code') {
        const code = codeOf(fr.code.value);
        if (code.length !== 6) { field('reauth-msg', fr).textContent = 'Enter the 6-digit code.'; return; }
        return done({ code });
      }
      if (!fr.password.value) { field('reauth-msg', fr).textContent = 'Enter your password.'; return; }
      const btn = $('button[type=submit]', fr); btn.disabled = true; field('reauth-msg', fr).textContent = 'Checking…';
      try { done({ key: await keyFor(a.email, fr.password.value) }); }
      catch (x) { field('reauth-msg', fr).textContent = x.message; }
      finally { btn.disabled = false; }
    };
    dlg.showModal();
    setMode(mode);
  });
}
async function withReauth(why, work) {
  const cred = await reauth(why);
  if (!cred) return;
  await work(cred);
}

// ---------- Google ----------
async function goGoogle(path, body) {
  const r = await api(path, { ...body, returnTo: RETURN_TO });
  if (!String(r.url || '').startsWith('https://accounts.google.com/')) throw new Error('Google sign-in didn’t work. Try again.'); // only ever to Google
  ss.set('gflow', { flow: r.flow, bind: r.bind });
  location.assign(r.url);
}
async function googleReturn(params) {
  history.replaceState(null, '', location.pathname); // the code leaves the address bar and history
  const g = ss.get('gflow'); ss.del('gflow');
  if (!g || g.flow !== params.get('flow')) throw new Error('This Google sign-in has expired. Try again.');
  const r = await api('/web/google/finish', { flow: g.flow, code: params.get('code') || '', bind: g.bind });
  if (r.linked) { state.account = r.account; showAccount(); say('Google is linked to your account.'); }
  else { startSession(r); say(''); }
}

// ---------- wiring ----------
for (const a of $$('[data-go]')) a.addEventListener('click', e => { e.preventDefault(); say(''); show(a.dataset.go); });

handle($('#f-signin'), async f => {
  const id = f.identifier.value.trim(), pw = f.password.value;
  if (!id || !pw) throw new Error('Enter your email or username, and your password.');
  working('Checking your password…');
  await signIn(id, await keyFor(id, pw));
  f.password.value = '';
});

handle($('#f-register'), async f => {
  const email = f.email.value.trim(), username = f.username.value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  if (username && !/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new Error('Usernames are 3–32 letters, numbers, or . _ -');
  const pw = checkNew(f);
  working('Creating your account…');
  const { salt, key } = await newPassword(pw);
  await api('/web/register', { email, ...(username ? { username } : {}), salt, key });
  state.pending = { identifier: email, key, email };
  field('verify-email').textContent = email;
  f.reset();
  show('verify'); say('');
});

handle($('#f-verify'), async f => {
  const p = state.pending, code = codeOf(f.code.value);
  if (!p) { show('signin'); throw new Error('Sign in again to confirm your email address.'); }
  if (code.length !== 6) throw new Error('Enter the 6-digit code from the email.');
  await api('/web/verify', { email: p.email, code });
  f.reset();
  await signIn(p.identifier, p.key);
});
$('[data-action="resend"]').addEventListener('click', async e => {
  e.preventDefault();
  if (!state.pending) return show('signin');
  try { await api('/web/verify/resend', { email: state.pending.email }); say('A new code is on its way.'); } catch (x) { say(x.message, true); }
});

let resetFor = '';
handle($('#f-forgot'), async f => {
  resetFor = f.identifier.value.trim();
  if (!resetFor) throw new Error('Enter your email or username.');
  await api('/web/reset/start', { identifier: resetFor });
  $('#f-forgot').hidden = true; $('#f-reset').hidden = false; $('#f-reset').code.focus();
});
handle($('#f-reset'), async f => {
  const code = codeOf(f.code.value);
  if (code.length !== 6) throw new Error('Enter the 6-digit code from the email.');
  const pw = checkNew(f);
  working('Setting your new password…');
  const { salt, key } = await newPassword(pw);
  await api('/web/reset/finish', { identifier: resetFor, code, salt, key });
  f.reset();
  await signIn(resetFor, key);
  if (state.account) say('Your new password is set.');
});

$('[data-google="signin"]').addEventListener('click', async e => {
  const btn = e.currentTarget; btn.disabled = true; say('');
  try { await goGoogle('/web/google/start', {}); } catch (x) { say(x.message, true); btn.disabled = false; }
});

handle($('#f-username'), async f => {
  const username = f.username.value.trim();
  if (username && !/^[A-Za-z0-9_.-]{3,32}$/.test(username)) throw new Error('Usernames are 3–32 letters, numbers, or . _ -');
  if ((username || null) === (state.account.username || null)) throw new Error('That’s already your username.');
  await withReauth(username ? `Change your username to “${username}”.` : 'Remove your username.', async cred => {
    const r = await api('/web/account/update', { ...cred, username: username || null });
    state.account = r.account; showAccount(); say('Username saved.');
  });
});

handle($('#f-password'), async f => {
  const pw = checkNew(f);
  await withReauth(state.account.password ? 'Change your password.' : 'Add a password.', async cred => {
    working('Saving your new password…');
    const { salt, key } = await newPassword(pw);
    const r = await api('/web/account/update', { ...cred, salt, newKey: key });
    f.reset(); state.account = r.account; showAccount(); say('Password saved.');
  });
});

$('[data-action="google-link"]').addEventListener('click', async () => {
  try { await withReauth('Link a Google account, so you can sign in with Continue with Google.', cred => goGoogle('/web/google/link', cred)); }
  catch (x) { say(x.message, true); }
});
$('[data-action="google-unlink"]').addEventListener('click', async () => {
  if (!state.account.password) return say('Add a password first, or you couldn’t sign in any more.', true);
  try {
    await withReauth('Unlink Google from your account.', async cred => {
      const r = await api('/web/account/update', { ...cred, removeGoogle: true });
      state.account = r.account; showAccount(); say('Google is unlinked.');
    });
  } catch (x) { say(x.message, true); }
});

handle($('#f-delete'), async f => {
  if (f.confirm.value.trim() !== 'DELETE') throw new Error('Type DELETE in the box to confirm.');
  await withReauth(`Delete the account ${state.account.email} for good. This can’t be undone.`, async cred => {
    await api('/web/account/delete', cred);
    endSession(); show('signin'); say('Your account was deleted.');
  });
});

$('[data-action="signout"]').addEventListener('click', async () => {
  try { await api('/web/logout', {}); } catch {}
  endSession(); show('signin'); say('You’re signed out.');
});

// ---------- start ----------
(async () => {
  if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(SERVER) || !SERVER) return show('off');
  const saved = ss.get('session');
  if (saved && saved.token && saved.expires > Date.now()) { state.token = saved.token; state.expires = saved.expires; }
  const params = new URLSearchParams(location.search);
  try {
    if (state.token) { const r = await api('/web/me', {}); startSession({ ...r, token: state.token }); }
    if (params.has('flow')) await googleReturn(params);
    else if (!state.account) show('signin');
  } catch (x) {
    if (!state.account) show('signin');
    say(x.message, true);
  }
})();
