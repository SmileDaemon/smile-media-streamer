// First-run setup wizard. Opens once for the first admin, right after the first account is created
// (server flag config.setupWizard, cleared by POST /api/wizard/done when it's finished or skipped).
// It can be opened again from Settings → Run setup wizard. Every step is optional and uses the same
// APIs as the Settings screen: /api/dirs, /api/tmdb/key, /api/mal/key, /api/tools and the user's prefs.
const wizard = (() => {
  const dlg = el('dialog', { id: 'wizard', class: 'settings wizard', 'aria-labelledby': 'wizTitle' });
  document.body.append(dlg);
  dlg.addEventListener('cancel', e => e.preventDefault()); // Esc doesn't close it by accident; use "Skip setup"

  let step = 0, keys = { tmdb: false, mal: false };
  // PC only: the phone app can only reach the library once the account and folders are set up on the PC, so on a
  // phone (the Android app, or a phone's browser) the wizard never opens and its Settings button is hidden.
  const onPhone = () => !!window.androidApp || matchMedia('(pointer: coarse) and (max-width: 860px)').matches;
  // The age step comes first (public/agegate.js) and can't be skipped: an account under 18 never sees Adult settings.
  const ageStep = () => ageGate.wizardStep();
  const STEPS = [ageStep, welcome, folders, info, tools, prefsStep, done];
  if (onPhone()) document.querySelector('#wizardBtn')?.closest('.wiz-again')?.classList.add('hidden');

  async function open() {
    if (onPhone()) return;
    step = 0;
    try { const r = await api('/api/tmdb'); keys = { tmdb: !!r.hasKey, mal: !!r.hasMalKey }; } catch {}
    render();
    if (!dlg.open) dlg.showModal();
  }
  async function finish() {
    try { await api('/api/wizard/done', { method: 'POST', body: {} }); } catch {}
    state.setupWizard = false;
    dlg.close();
  }
  const go = n => { step = Math.max(0, Math.min(STEPS.length - 1, n)); render(); };

  // Each step returns { title, body, next } — next() may throw to stay on the step and show its message.
  function render() {
    const s = STEPS[step]();
    const err = el('div', { class: 'error', role: 'alert' });
    const nextBtn = el('button', { class: 'btn primary', type: 'submit', text: s.nextLabel || 'Next' });
    const form = el('form', { class: 'wiz-body', onsubmit: async e => {
      e.preventDefault(); err.textContent = ''; nextBtn.disabled = true;
      try { if (s.next) await s.next(); if (step === STEPS.length - 1) await finish(); else go(step + 1); }
      catch (x) { err.textContent = x.message; }
      finally { nextBtn.disabled = false; }
    } }, s.body, err,
      el('div', { class: 'wiz-nav' },
        step > 0 && step < STEPS.length - 1 ? el('button', { class: 'btn ghost', type: 'button', text: '← Back', onclick: () => go(step - 1) }) : el('span'),
        el('span', { class: 'wiz-nav-right' },
          step < STEPS.length - 1 && !s.noSkip ? el('button', { class: 'btn ghost', type: 'button', text: 'Skip setup', onclick: () => {
            if (confirm('Skip the rest of the setup? You can change everything later in Settings (⚙).')) finish();
          } }) : null,
          nextBtn)));
    const dots = STEPS.map((_, i) => el('span', { class: 'wiz-dot' + (i === step ? ' on' : i < step ? ' done' : '') }));
    dlg.replaceChildren(
      el('div', { class: 'wiz-head' },
        el('div', { class: 'wiz-dots', 'aria-label': `Step ${step + 1} of ${STEPS.length}` }, dots),
        el('h2', { id: 'wizTitle', text: s.title })),
      form);
    (form.querySelector('input:not([type=radio]):not([type=checkbox])') || nextBtn).focus();
  }

  // ---------- steps ----------
  function welcome() {
    return { title: 'Welcome to Smile Media Streamer', nextLabel: 'Let’s go', body: [
      el('div', { class: 'wiz-hero' }, el('img', { src: '/logo.png', alt: '' })),
      el('p', { text: 'Your account is ready. A few quick steps will get your library looking its best:' }),
      el('ul', { class: 'wiz-list' },
        el('li', { text: '📁 Choose the folders that hold your videos' }),
        el('li', { text: '🎬 Add keys for posters, plots and cast' }),
        el('li', { text: '🛠 Check the tools that play every format' }),
        el('li', { text: '🎨 Pick your colors and playback options' })),
      el('p', { class: 'muted small', text: 'Every step is optional. You can change all of it later in Settings (⚙).' })] };
  }

  function folders() {
    const list = el('ul', { class: 'list' });
    const msg = el('div', { class: 'error' });
    const input = el('input', { placeholder: 'e.g. D:\\Movies  or  C:\\Users\\you\\Videos', 'aria-label': 'Folder path' });
    const draw = () => list.replaceChildren(...(state.dirs.length ? state.dirs.map(d => el('li', {},
      el('span', { text: d }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => {
        state.dirs = (await api('/api/dirs', { method: 'DELETE', body: { dir: d } })).dirs; draw(); loadVideos();
      } }))) : [el('li', { class: 'muted', text: 'No folders yet.' })]));
    const add = async dir => {
      msg.textContent = '';
      try { state.dirs = (await api('/api/dirs', { method: 'POST', body: { dir } })).dirs; input.value = ''; draw(); loadVideos(); }
      catch (x) { msg.textContent = x.message; }
    };
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); if (input.value.trim()) add(input.value.trim()); } });
    draw();
    return { title: 'Where are your videos?', body: [
      el('p', { class: 'muted', text: 'Add every folder that holds movies, shows or other videos. Subfolders are included, and new files show up by themselves.' }),
      list,
      el('div', { class: 'row' }, input,
        desktopApi?.isDesktop ? el('button', { class: 'btn', type: 'button', text: 'Browse…', onclick: async () => {
          for (const dir of (await desktopApi.pickFolders()) || []) await add(dir);
        } }) : null,
        el('button', { class: 'btn', type: 'button', text: 'Add folder', onclick: () => input.value.trim() ? add(input.value.trim()) : input.focus() })),
      msg,
      el('p', { class: 'muted small', text: 'Tip: in Explorer, Shift+right-click a folder → Copy as path, then paste it here.' })],
      next: async () => { if (input.value.trim()) { await add(input.value.trim()); if (msg.textContent) throw new Error(msg.textContent); } } };
  }

  function info() {
    const tmdb = el('input', { type: 'password', autocomplete: 'off', placeholder: keys.tmdb ? 'Key saved — paste a new one to replace it' : 'TMDB API key or read-access token', 'aria-label': 'TMDB API key' });
    const mal = el('input', { type: 'password', autocomplete: 'off', placeholder: keys.mal ? 'Client ID saved — paste a new one to replace it' : 'MyAnimeList Client ID (optional)', 'aria-label': 'MyAnimeList Client ID' });
    // Adult info: only offered when this account's age allows the Adult section.
    const pdb = ageGate.adultOk() ? el('input', { type: 'password', autocomplete: 'off', placeholder: 'ThePornDB API token (optional)', 'aria-label': 'ThePornDB API token' }) : null;
    return { title: 'Movie & show info', body: [
      el('p', { class: 'muted', text: 'With a free key, every movie and episode gets its poster, plot, cast and rating.' }),
      el('label', { class: 'field' }, el('span', {}, el('b', { text: 'TMDB' }), ' — make a free account at ',
        el('a', { href: 'https://www.themoviedb.org/settings/api', target: '_blank', rel: 'noopener', text: 'themoviedb.org' }),
        ', then copy your API key from Settings → API.'), tmdb),
      el('label', { class: 'field' }, el('span', {}, el('b', { text: 'MyAnimeList' }), ' (optional) — the Anime section works without it. For the official API, create a Client ID at ',
        el('a', { href: 'https://myanimelist.net/apiconfig', target: '_blank', rel: 'noopener', text: 'myanimelist.net' }), '.'), mal),
      pdb ? el('label', { class: 'field' }, el('span', {}, el('b', { text: 'ThePornDB' }), ' (optional) — info for the Adult section. Make a free account at ',
        el('a', { href: 'https://theporndb.net', target: '_blank', rel: 'noopener', text: 'theporndb.net' }), ' and create an API token on your profile. Hentai uses MyAnimeList instead.'), pdb) : null,
      el('p', { class: 'muted small', text: 'Keys are checked when you press Next, and stay on this PC.' })],
      next: async () => {
        const named = (name, x) => { throw new Error(x.message.includes(name) ? x.message : `${name}: ${x.message}`); };
        if (tmdb.value.trim()) { await api('/api/tmdb/key', { method: 'POST', body: { key: tmdb.value.trim() } }).catch(x => named('TMDB', x)); keys.tmdb = true; }
        if (mal.value.trim()) { await api('/api/mal/key', { method: 'POST', body: { key: mal.value.trim() } }).catch(x => named('MyAnimeList', x)); keys.mal = true; }
        if (pdb?.value.trim()) await api('/api/porndb', { method: 'POST', body: { key: pdb.value.trim() } }).catch(x => named('ThePornDB', x));
        if (tmdb.value || mal.value || pdb?.value) { infoCache.clear(); loadTmdbStatus(); }
      } };
  }

  function tools() {
    const box = el('div', { class: 'wiz-tools' });
    const ffPath = el('input', { placeholder: 'Path to ffmpeg.exe (leave empty to find it automatically)', 'aria-label': 'ffmpeg path' });
    const vlcPath = el('input', { placeholder: 'Path to vlc.exe (leave empty to find it automatically)', 'aria-label': 'VLC path' });
    const draw = () => {
      const t = state.tools || {};
      ffPath.value = t.ffmpegPath || ''; vlcPath.value = t.vlcPath || '';
      box.replaceChildren(
        tool('ffmpeg', t.ffmpeg, 'Converts AVI, WMV and FLV files to MP4 and makes their thumbnails.', 'winget install ffmpeg', ffPath, () => desktopApi?.pickFfmpeg?.()),
        tool('VLC', t.vlc, 'Plays files the built-in player can’t (AVI, WMV, FLV, AC3/DTS sound).', 'winget install VideoLAN.VLC', vlcPath, () => window.desktop?.pickVlc?.()));
    };
    function tool(name, found, what, install, input, pick) {
      return el('div', { class: 'wiz-tool' + (found ? ' ok' : '') },
        el('div', { class: 'wiz-tool-head' }, el('b', { text: name }),
          el('span', { class: 'wiz-badge', text: found ? `✓ Found ${found.version || ''}` : 'Not found' })),
        el('p', { class: 'muted small', text: what }),
        found ? null : el('p', { class: 'small' }, 'Install it from a terminal with ', el('code', { text: install }), ', then press Check again.'),
        el('div', { class: 'row' }, input, desktopApi?.isDesktop ? el('button', { class: 'btn', type: 'button', text: 'Browse…', onclick: async () => { const p = await pick(); if (p) input.value = p; } }) : null));
    }
    draw();
    return { title: 'Playback tools', body: [
      el('p', { class: 'muted', text: 'MP4 and WebM play right away. These two free tools are optional, but let everything else play too.' }),
      box,
      el('button', { class: 'btn ghost small', type: 'button', text: '⟳ Check again', onclick: async () => { await loadTools(true); draw(); } })],
      next: async () => {
        const t = state.tools || {}, body = {};
        if (ffPath.value.trim() !== (t.ffmpegPath || '')) body.ffmpegPath = ffPath.value.trim();
        if (vlcPath.value.trim() !== (t.vlcPath || '')) body.vlcPath = vlcPath.value.trim();
        if (Object.keys(body).length && t.canSet !== false) { await api('/api/tools', { method: 'POST', body }); await loadTools(); } // only the PC itself may change them
      } };
  }

  function prefsStep() {
    const mode = window.theme?.mode || 'night';
    const themeOpt = (value, label) => el('label', {}, el('input', { type: 'radio', name: 'wizTheme', value, checked: mode === value }), ' ', label);
    const pick = el('div', { class: 'theme-pick', role: 'radiogroup', 'aria-label': 'Color mode' },
      themeOpt('night', '🌙 Night'), themeOpt('day', '☀️ Day'), themeOpt('system', '🖥 Match my device'));
    pick.addEventListener('change', e => window.theme?.set(e.target.value)); // preview right away
    const size = el('select', { class: 'series-input' }, ...[['0.8', 'Small'], ['1', 'Medium'], ['1.3', 'Large'], ['1.7', 'Extra large']]
      .map(([v, t]) => el('option', { value: v, text: t, selected: String(prefs.subSize || 1) === v })));
    const lang = el('input', { maxlength: 3, placeholder: 'e.g. en — leave empty to start with subtitles off', value: prefs.subLang || '' });
    const hover = el('input', { type: 'checkbox', checked: prefs.hoverPreview !== false });
    const blur = el('input', { type: 'checkbox', checked: store.get('blurAdult', true) });
    return { title: 'Make it yours', body: [
      el('div', { class: 'field' }, 'Color mode', pick),
      el('label', { class: 'field' }, 'Subtitle size', size),
      el('label', { class: 'field' }, 'Turn subtitles on automatically for this language', lang),
      el('label', { class: 'check' }, hover, ' Play a short preview when hovering over a video'),
      ageGate.adultOk() ? el('label', { class: 'check' }, blur, ' Blur Adult thumbnails until hovered') : null],
      next: async () => {
        const t = pick.querySelector('input:checked')?.value;
        Object.assign(prefs, { theme: t || prefs.theme, subSize: +size.value, subLang: lang.value.trim().toLowerCase(), hoverPreview: hover.checked });
        if (t) window.theme?.set(t);
        await savePrefs();
        store.set('blurAdult', blur.checked); applyBlur();
      } };
  }

  function done() {
    const t = state.tools || {};
    const item = (ok, text, hint) => el('li', { class: ok ? 'ok' : '' }, el('span', { class: 'wiz-check', text: ok ? '✓' : '–' }), el('span', {}, text, hint && !ok ? el('span', { class: 'muted small', text: ' — ' + hint }) : null));
    return { title: 'You’re all set', nextLabel: 'Start browsing', body: [
      el('ul', { class: 'wiz-summary' },
        item(state.dirs.length, state.dirs.length ? `${state.dirs.length} video folder${state.dirs.length > 1 ? 's' : ''}` : 'No video folders yet', 'add them in Settings → Library folders'),
        item(keys.tmdb, keys.tmdb ? 'Movie & show info is on' : 'No TMDB key', 'posters and plots stay off until you add one'),
        item(!!t.ffmpeg, t.ffmpeg ? 'ffmpeg found' : 'ffmpeg not installed', 'optional'),
        item(!!t.vlc, t.vlc ? 'VLC found' : 'VLC not installed', 'optional')),
      el('p', { class: 'muted small' }, 'Want to watch on your phone or another PC? Open Settings (⚙) → ', el('b', { text: 'Other devices' }), '. You can run this setup again from Settings at any time.')] };
  }

  return { open, onPhone };
})();
