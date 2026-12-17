// Accounts and safety: profile pictures, the profile grid and quick-switch PIN on the sign-in screen (this PC only),
// two-step sign-in (authenticator app) for sign-ins from other devices, sign-in history and signed-in devices,
// and kids profiles (age-rating limit, kid-friendly view). Server side: server.js, lib/totp.js, lib/ratings.js.
const accounts = (() => {
  // Built-in profile pictures: an emoji on a colored circle (no files needed).
  const AVATARS = [
    ['🦊', '#f97316'], ['🐼', '#475569'], ['🐸', '#16a34a'], ['🦁', '#d97706'], ['🐙', '#db2777'], ['🐳', '#0284c7'],
    ['🦄', '#a855f7'], ['🐯', '#ea580c'], ['🐨', '#64748b'], ['🐵', '#92400e'], ['🐧', '#1e293b'], ['🦉', '#78716c'],
    ['🚀', '#4f46e5'], ['🎮', '#0f766e'], ['🎸', '#be123c'], ['⚽', '#15803d'], ['🌈', '#7c3aed'], ['🍕', '#c2410c'],
    ['🎨', '#9333ea'], ['📚', '#1d4ed8'], ['🌙', '#312e81'], ['🌻', '#ca8a04'], ['🍀', '#047857'], ['😎', '#b45309'],
  ];
  const RATINGS = ['G', 'PG', 'PG-13', 'R', 'NC-17'];
  const RATING_HELP = { G: 'All ages', PG: 'Young kids, with a grown-up', 'PG-13': 'Teens 13+', R: '17+', 'NC-17': 'Adults' };

  function avatarEl(name, avatar, size = 40) {
    const box = el('span', { class: 'avatar', style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.55)}px`, 'aria-hidden': 'true' });
    const em = /^emoji:(\d+)$/.exec(avatar || ''), up = /^upload:(png|jpg):(\d+)$/.exec(avatar || '');
    if (em && AVATARS[+em[1]]) { box.textContent = AVATARS[+em[1]][0]; box.style.background = AVATARS[+em[1]][1]; }
    else if (up) box.append(el('img', { src: `/avatar/${encodeURIComponent(name)}?v=${up[2]}`, alt: '' }));
    else { box.textContent = (name || '?')[0].toUpperCase(); box.classList.add('letter'); }
    return box;
  }
  const when = t => new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  function device(ua) {
    ua = ua || '';
    // the phone apps first: their user agents (SmileVideoViewerIOS/…, SmileVideoViewerAndroid/…) also contain "SmileVideoViewer"
    if (/SmileVideoViewerIOS/.test(ua)) return /iPad/.test(ua) ? 'iPad app' : 'iPhone app';
    const app = /SmileVideoViewerAndroid|; wv\)/.test(ua) ? 'Android app' : /SmileMediaStreamer|SmileVideoViewer|Electron/i.test(ua) ? 'Desktop app' : null;
    if (!app && /iPhone|iPad/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\/|CriOS|FxiOS|EdgiOS/.test(ua)) return /iPad/.test(ua) ? 'iPad web app' : 'iPhone web app'; // Home Screen web app (docs/app/)
    // an iPad's web app says "Macintosh" (iPadOS asks for desktop sites): WebKit, no Safari/, no other browser or app token
    if (!app && /Macintosh/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\/|Chrome\/|Firefox\/|Electron\/|Edg\//.test(ua)) return 'Web app on iPad/Mac';
    const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
    const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
    return [app || br, os].filter(Boolean).join(' on ') || 'Unknown device';
  }

  // ===================== sign-in screen =====================
  const form = $('#authForm');
  const grid = el('div', { id: 'profileGrid', class: 'profile-grid', role: 'list' });
  const backBtn = el('button', { type: 'button', class: 'btn ghost small auth-back', text: '← All profiles', onclick: () => setStep('profiles') });
  const pinInput = el('input', { id: 'authPin', type: 'password', inputmode: 'numeric', autocomplete: 'off', maxlength: 8, 'aria-label': 'PIN' });
  const pinStep = el('label', { class: 'auth-step pin-step' }, el('span', { id: 'pinFor' }), pinInput,
    el('button', { type: 'button', class: 'linkish', text: 'Use the password instead', onclick: () => { if (chosen?.kid && typeof signin !== 'undefined' && signin.kidPick(chosen)) return; $('#authUser').value = chosen?.name || ''; setStep('password'); } }));
  const codeInput = el('input', { id: 'authCode', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 9, 'aria-label': 'Code from your authenticator app' });
  const codeStep = el('label', { class: 'auth-step code-step' },
    el('span', { text: 'Code from your authenticator app' }), codeInput,
    el('span', { class: 'muted small', text: 'Lost your phone? Enter one of your recovery codes (like abcd-efgh) instead.' }));
  $('#authIntro').after(grid);
  $('#authError').before(pinStep, codeStep);
  $('#authBtn').after(backBtn);
  let profiles = [], chosen = null, ticket = null;

  function setStep(step) {
    delete form.dataset.kid; // a grown-up opening a kids profile (signin.js) starts again with each step
    form.dataset.step = step;
    const setup = form.dataset.mode === 'setup';
    backBtn.classList.toggle('hidden', setup || !profiles.length || step === 'profiles');
    backBtn.textContent = step === 'code' ? '← Start again' : '← All profiles';
    $('#authUser').required = step === 'password'; $('#authPass').required = step === 'password';
    $('#authError').textContent = '';
    if (step === 'profiles') { $('#authIntro').textContent = 'Who’s watching?'; (grid.querySelector('button') || grid).focus(); }
    if (step === 'password') { $('#authIntro').textContent = setup ? 'Welcome! Create the first account to get started.' : 'Sign in to browse your videos.'; $('#authBtn').textContent = setup ? 'Create account' : 'Sign in'; ($('#authUser').value ? $('#authPass') : $('#authUser')).focus(); }
    if (step === 'pin') { $('#authIntro').textContent = ''; $('#pinFor').textContent = `PIN for ${chosen.name}`; pinInput.value = ''; $('#authBtn').textContent = 'Sign in'; pinInput.focus(); }
    if (step === 'code') { $('#authIntro').textContent = 'One more step: this sign-in is from another device.'; codeInput.value = ''; $('#authBtn').textContent = 'Verify'; codeInput.focus(); }
  }
  window.authStep = setStep; // the Android back button steps back from the code step (public/mobile.js)
  async function onAuthShown(setup) {
    profiles = [];
    if (!setup) { try { profiles = (await api('/api/profiles')).profiles || []; } catch {} }
    grid.replaceChildren(...profiles.map(p => el('button', { type: 'button', class: 'profile-tile', role: 'listitem', onclick: () => pick(p) },
      avatarEl(p.name, p.avatar, 72), el('span', { class: 'profile-name', text: p.name }), p.hasPin ? el('span', { class: 'profile-lock', text: '🔒', title: 'PIN' }) : null)),
      profiles.length ? el('button', { type: 'button', class: 'profile-tile other', onclick: () => { chosen = null; $('#authUser').value = ''; setStep('password'); } },
        el('span', { class: 'avatar letter', style: 'width:72px;height:72px;font-size:30px', text: '+' }), el('span', { class: 'profile-name', text: 'Other account' })) : null);
    setStep(profiles.length ? 'profiles' : 'password');
  }
  function pick(p) {
    if (p.kid && !p.hasPin && typeof signin !== 'undefined' && signin.kidPick(p)) return; // with a login server, a grown-up signs in to open it
    chosen = p;
    if (p.hasPin) return setStep('pin');
    $('#authUser').value = p.name; $('#authPass').value = ''; setStep('password');
  }
  function askCode(t) { ticket = t; setStep('code'); }
  const signedIn = r => { state.user = r.user; $('#authPass').value = ''; pinInput.value = codeInput.value = ''; ticket = null; startApp(); };
  function failed(err) {
    if (err.data?.lockedUntil) return showLock(err.data.lockedUntil);
    if (err.data?.restart) { setStep('password'); }
    const left = err.data?.remaining;
    $('#authError').textContent = err.message + (left != null ? ` ${left} attempt${left === 1 ? '' : 's'} left before lockout.` : '');
  }
  // The PIN and code steps send their own requests; the password step is handled by app.js.
  form.addEventListener('submit', async e => {
    const step = form.dataset.step;
    if (step === 'profiles') { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (step !== 'pin' && step !== 'code') return;
    e.preventDefault(); e.stopImmediatePropagation();
    $('#authBtn').disabled = true; $('#authError').textContent = '';
    try {
      const r = step === 'pin'
        ? await api('/api/login/pin', { method: 'POST', body: { username: chosen.name, pin: pinInput.value } })
        : await api('/api/login/2fa', { method: 'POST', body: { ticket, code: codeInput.value.trim() } });
      signedIn(r);
    } catch (err) { if (step === 'pin') pinInput.value = ''; else codeInput.value = ''; failed(err); }
    finally { $('#authBtn').disabled = false; }
  }, true);

  // ===================== header: picture, switch profile, kid view =====================
  const meAvatar = el('span', { id: 'meAvatar' });
  $('#logoutBtn').prepend(meAvatar);
  const switchBtn = el('button', { id: 'switchBtn', class: 'btn ghost hidden', type: 'button', title: 'Switch to another profile on this PC', text: '⇄ Switch',
    onclick: () => signOut() });
  $('#logoutBtn').before(switchBtn);
  async function onAccount() {
    const a = state.account || {};
    if (typeof family !== 'undefined' && state.user) family.onAccount(); // screen time, playlists
    document.body.classList.toggle('is-kid', a.role === 'kid');
    meAvatar.replaceChildren(state.user ? avatarEl(state.user, a.avatar, 24) : '');
    let n = 0; try { n = (await api('/api/profiles')).profiles.length; } catch {}
    switchBtn.classList.toggle('hidden', n < 2);
  }

  // ===================== settings: your account =====================
  const profileBox = $('#profileBox'), securityBox = $('#securityBox');
  const pwField = (ph = 'Current password') => el('input', { type: 'password', placeholder: ph, autocomplete: 'current-password' });

  async function renderSettings() {
    let sec;
    try { sec = await api('/api/account/security'); } catch { return; }
    renderProfile(sec); renderSecurity(sec);
    if (isAdminUser()) renderRatings();
    if (typeof family !== 'undefined') family.renderSettings(); // guest passes, high contrast
  }

  function renderProfile(sec) {
    const msg = el('div', { class: 'error' });
    const pick = el('div', { class: 'avatar-pick' }, ...AVATARS.map((_, i) => el('button', { type: 'button', class: 'avatar-opt' + (sec.avatar === 'emoji:' + i ? ' on' : ''), title: 'Use this picture',
      onclick: () => setAvatar({ emoji: i }) }, avatarEl(state.user, 'emoji:' + i, 40))));
    const file = el('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'hidden', onchange: async () => {
      const f = file.files[0]; if (!f) return;
      try { setAvatar({ image: await shrink(f) }); } catch (e) { msg.textContent = e.message; }
    } });
    async function setAvatar(body) {
      msg.textContent = '';
      try { await api('/api/account/avatar', { method: 'POST', body }); await refreshAccount(); renderSettings(); toast('Profile picture saved'); }
      catch (e) { msg.textContent = e.message; }
    }
    const pinPw = pwField(), pin = el('input', { type: 'password', inputmode: 'numeric', maxlength: 8, autocomplete: 'off', placeholder: sec.hasSwitchPin ? 'New PIN' : 'PIN, 4–8 digits' });
    const pinMsg = el('div', { class: 'error' });
    profileBox.replaceChildren(
      el('div', { class: 'field' }, 'Profile picture',
        el('div', { class: 'avatar-row' }, avatarEl(state.user, sec.avatar, 56),
          el('button', { class: 'btn small', type: 'button', text: 'Upload a photo…', onclick: () => file.click() }),
          sec.avatar ? el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => { await api('/api/account/avatar', { method: 'DELETE' }); await refreshAccount(); renderSettings(); } }) : null),
        pick, file, msg),
      el('form', { class: 'field switch-pin-form', onsubmit: async e => {
        e.preventDefault(); pinMsg.textContent = '';
        try { const r = await api('/api/account/switch-pin', { method: 'POST', body: { pin: pin.value, currentPassword: pinPw.value } }); await refreshAccount(); renderSettings(); toast(r.hasSwitchPin ? 'Quick-switch PIN saved' : 'Quick-switch PIN removed'); }
        catch (x) { pinMsg.textContent = x.message; }
      } }, 'Quick-switch PIN (optional): sign in from the profile picker on this PC with a short PIN. Other devices still need your password.',
        el('div', { class: 'row' }, pin, pinPw, el('button', { class: 'btn', text: sec.hasSwitchPin ? 'Change' : 'Set PIN' }),
          sec.hasSwitchPin ? el('button', { class: 'btn ghost', type: 'button', text: 'Remove', onclick: () => { pin.value = ''; pin.form.requestSubmit(); } }) : null),
        pinMsg));
  }
  // Shrinks a chosen photo to a 256×256 square JPEG before upload.
  function shrink(file) {
    return new Promise((resolve, reject) => {
      const img = new Image(), url = URL.createObjectURL(file);
      img.onload = () => {
        const s = Math.min(img.width, img.height), c = document.createElement('canvas'); c.width = c.height = 256;
        c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 256, 256);
        URL.revokeObjectURL(url); resolve(c.toDataURL('image/jpeg', 0.88));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file isn’t a picture this app can read.')); };
      img.src = url;
    });
  }

  function renderSecurity(sec) {
    const twoStep = el('div', { class: 'two-step' });
    const msg = el('div', { class: 'error' });
    if (sec.totp.enabled) {
      const pw = pwField();
      twoStep.append(
        el('p', {}, el('span', { class: 'ok-badge', text: '✓ On' }), ' Signing in from another device (phone, other PC, Tailscale) asks for a code from your authenticator app. Signing in on this PC doesn’t.'),
        el('p', { class: 'muted small', text: `${sec.totp.recoveryLeft} recovery code${sec.totp.recoveryLeft === 1 ? '' : 's'} left.` }),
        el('div', { class: 'row' }, pw,
          el('button', { class: 'btn', type: 'button', text: 'New recovery codes', onclick: async () => {
            msg.textContent = '';
            try { const r = await api('/api/2fa/recovery', { method: 'POST', body: { currentPassword: pw.value } }); showCodes(r.codes); renderSettings(); } catch (x) { msg.textContent = x.message; }
          } }),
          el('button', { class: 'btn danger', type: 'button', text: 'Turn off', onclick: async () => {
            msg.textContent = '';
            if (!confirm('Turn off two-step sign-in? Other devices will only need your password.')) return;
            try { await api('/api/2fa/disable', { method: 'POST', body: { currentPassword: pw.value } }); await refreshAccount(); renderSettings(); toast('Two-step sign-in turned off'); } catch (x) { msg.textContent = x.message; }
          } })), msg);
    } else {
      const pw = pwField();
      twoStep.append(
        el('p', { class: 'muted', text: 'Off. Turn it on to ask for a code from an authenticator app (Google or Microsoft Authenticator, 1Password, Aegis…) when you sign in from another device. Signing in on this PC never asks.' }),
        el('div', { class: 'row' }, pw, el('button', { class: 'btn primary', type: 'button', text: 'Set up…', onclick: async () => {
          msg.textContent = '';
          try { setupTotp(await api('/api/2fa/setup', { method: 'POST', body: { currentPassword: pw.value } })); } catch (x) { msg.textContent = x.message; }
        } })), msg);
    }
    const list = sec.signins.slice(0, 20).map(s => el('li', { class: s.ok ? '' : 'failed' },
      el('span', { class: 'si-icon', text: s.ok ? '✓' : '✕' }),
      el('span', { class: 'si-main' }, el('b', { text: s.ok ? 'Signed in' : `Failed: ${s.reason || 'wrong details'}` }),
        el('span', { class: 'muted small', text: ` · ${when(s.at)} · ${s.via}${s.ip && s.via !== 'this PC' ? ' (' + s.ip + ')' : ''} · ${device(s.ua)} · ${s.method}` }))));
    const devs = sec.devices.map(d => el('li', {}, el('span', { class: 'si-icon', text: d.current ? '●' : '○' }),
      el('span', { class: 'si-main' }, el('b', { text: device(d.ua) + (d.current ? ' (this one)' : '') }),
        el('span', { class: 'muted small', text: ` · ${d.via || '?'}${d.ip && d.via !== 'this PC' ? ' (' + d.ip + ')' : ''} · active ${when(d.lastActive)}` }))));
    securityBox.replaceChildren(
      el('h3', { text: 'Two-step sign-in' }), twoStep,
      el('h3', { text: 'Signed-in devices' }),
      el('ul', { class: 'list si-list' }, devs),
      sec.devices.length > 1 ? el('button', { class: 'btn', type: 'button', text: `Sign out all other devices (${sec.devices.length - 1})`, onclick: async () => {
        if (!confirm('Sign out every other device signed in to your account? This one stays signed in.')) return;
        const r = await api('/api/sessions/others', { method: 'POST', body: {} }); toast(`Signed out ${r.signedOut} device${r.signedOut === 1 ? '' : 's'}`); renderSettings();
      } }) : el('p', { class: 'muted small', text: 'Only this device is signed in.' }),
      el('h3', { text: 'Sign-in history' }),
      list.length ? el('ul', { class: 'list si-list' }, list) : el('p', { class: 'muted small', text: 'No sign-ins recorded yet.' }),
      el('p', { class: 'muted small', text: 'The last 50 sign-ins and failed attempts on your account. Something you don’t recognize? Change your password, then sign out all other devices.' }));
  }

  function setupTotp({ secret, uri }) {
    const code = el('input', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, placeholder: '6-digit code' });
    const err = el('div', { class: 'error' });
    modal('Set up two-step sign-in', el('div', { class: 'stack wide totp-setup' },
      el('p', { text: '1. Open your authenticator app and add an account by scanning this code:' }),
      qrCode(uri),
      el('p', { class: 'muted small' }, 'Can’t scan? Enter this key by hand: ', el('code', { class: 'totp-key', text: secret.replace(/(.{4})/g, '$1 ').trim() })),
      el('p', { text: '2. Type the 6-digit code the app shows:' }), code, err),
      el('div', { class: 'row-btns' }, el('button', { class: 'btn primary', type: 'button', text: 'Turn on', onclick: async () => {
        err.textContent = '';
        try { const r = await api('/api/2fa/enable', { method: 'POST', body: { code: code.value.trim() } }); closeModal(); await refreshAccount(); renderSettings(); showCodes(r.codes); }
        catch (x) { err.textContent = x.message; }
      } })));
    code.focus();
  }
  function showCodes(codes) {
    const text = codes.join('\n');
    modal('Your recovery codes', el('div', { class: 'stack wide' },
      el('p', { text: 'If you lose your phone, each of these codes signs you in once instead of an authenticator code. Keep them somewhere safe; they won’t be shown again.' }),
      el('pre', { class: 'recovery-codes', text }),
      el('div', { class: 'row-btns' },
        el('button', { class: 'btn', type: 'button', text: 'Copy', onclick: async () => { try { await navigator.clipboard.writeText(text); toast('Copied'); } catch { toast('Select the codes and copy them'); } } }),
        el('button', { class: 'btn', type: 'button', text: 'Save as a file', onclick: () => {
          const a = el('a', { href: URL.createObjectURL(new Blob([`Smile Media Streamer recovery codes for ${state.user}\n\n${text}\n`], { type: 'text/plain' })), download: `recovery-codes-${state.user}.txt` });
          a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        } }),
        el('button', { class: 'btn primary', type: 'button', text: 'I’ve saved them', onclick: () => closeModal() }))));
  }

  // ===================== settings: users (admin) — kids profiles =====================
  function kidControls(u) {
    const sel = el('select', { class: 'small-select', title: 'Highest age rating this profile can watch', onchange: async e => {
      try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { maxRating: e.target.value } }); toast('Saved'); } catch (x) { toast(x.message); }
      renderUsers();
    } }, ...RATINGS.map(r => el('option', { value: r, text: `Up to ${r}` })));
    sel.value = u.maxRating || 'PG';
    const unrated = el('label', { class: 'check small', title: 'Home videos and anything with no rating found' },
      el('input', { type: 'checkbox', checked: !!u.allowUnrated, onchange: async e => {
        try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { allowUnrated: e.target.checked } }); toast('Saved'); } catch (x) { toast(x.message); }
      } }), ' Unrated too');
    const screen = el('button', { class: 'btn ghost small', type: 'button', text: 'Screen time…', title: 'Daily allowance and bedtime', onclick: () => family.editScreenTime(u) });
    return [sel, unrated, screen];
  }
  function twoStepReset(u) {
    if (!u.has2fa) return null;
    return el('button', { class: 'btn ghost small', type: 'button', text: 'Reset two-step', title: 'For someone who lost their phone: turns off their two-step sign-in', onclick: async () => {
      if (!confirm(`Turn off two-step sign-in for ${u.name}? They can set it up again with their password.`)) return;
      try { await api(`/api/users/${u.name}`, { method: 'PATCH', body: { reset2fa: true } }); toast('Two-step sign-in reset'); renderUsers(); } catch (x) { toast(x.message); }
    } });
  }
  async function renderRatings() {
    const box = $('#ratingsBox'); if (!box) return;
    let r; try { r = await api('/api/ratings'); } catch { return; }
    if (!r.kids) { box.replaceChildren(); return; }
    const status = r.running ? `Looking up age ratings… ${r.done} of ${r.total}` :
      r.total ? `Last look-up: ${r.found} rating${r.found === 1 ? '' : 's'} found for ${r.total} title${r.total === 1 ? '' : 's'}.` : 'Age ratings are up to date.';
    box.replaceChildren(el('p', { class: 'muted small' },
      `Kids profiles only see videos rated at or under their limit (US ratings from TMDB / MyAnimeList). ${r.hasKey ? '' : r.viaLogin ? 'No TMDB key on this PC: ratings come through the login server (Settings → Account → Signing in). ' : 'Add a TMDB key below so movies and shows get their ratings. '}${status}${r.error ? ' (' + r.error + ')' : ''} `,
      'Home videos can be given a rating by hand: select them and use “Age rating…”. ',
      r.running ? null : el('button', { class: 'btn ghost small', type: 'button', text: 'Look up now', onclick: async () => { await api('/api/ratings', { method: 'POST', body: {} }); setTimeout(renderRatings, 1500); } })));
    if (r.running) setTimeout(() => { if ($('#settings').open) renderRatings(); }, 3000);
  }

  // Bulk: set the age rating of selected videos by hand (home videos, or to correct a lookup).
  const bulkAge = $('#bulkAge');
  bulkAge?.addEventListener('change', () => {
    const v = bulkAge.value; bulkAge.value = '';
    if (!v) return;
    bulkEdit({ ageRating: v === 'auto' ? null : v }, n => v === 'auto' ? `${n} video${n > 1 ? 's' : ''} use their looked-up rating again` : `Age rating ${v === 'unrated' ? 'cleared' : v} set on ${n} video${n > 1 ? 's' : ''}`);
  });

  // New user form: a kids profile gets its limit right away.
  const newRole = $('#newUserRole'), newRating = $('#newUserRating');
  newRole?.addEventListener('change', () => newRating?.classList.toggle('hidden', newRole.value !== 'kid'));

  return { avatarEl, onAuthShown, askCode, onAccount, renderSettings, kidControls, twoStepReset, RATINGS, RATING_HELP };
})();
