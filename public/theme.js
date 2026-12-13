// Day / night mode. Loaded in <head> (before the page draws) so it opens in the right colors with no flash.
// The choice — 'night', 'day' or 'system' (match the device) — is kept on this device for the next page load
// and, once signed in, in the user's preferences so it follows them to other devices (see features.js).
(() => {
  const KEY = 'svv-theme', MODES = ['night', 'day', 'system'];
  const sys = matchMedia('(prefers-color-scheme: light)');
  let mode = 'night', contrast = false;
  try { if (MODES.includes(localStorage.getItem(KEY))) mode = localStorage.getItem(KEY); } catch {}
  try { contrast = localStorage.getItem('svv-contrast') === '1'; } catch {} // high-contrast mode (Settings → Appearance)

  // In the Android app the phone's own dark-mode setting comes from the app (the WebView's media query can't see it).
  const app = window.android && typeof window.android.setTheme === 'function' ? window.android : null;
  const systemTheme = () => {
    if (app) { try { return app.systemDark() ? 'night' : 'day'; } catch {} }
    return sys.matches ? 'day' : 'night';
  };
  function apply() {
    const theme = mode === 'system' ? systemTheme() : mode;
    document.documentElement.dataset.theme = theme;
    if (contrast) document.documentElement.dataset.contrast = 'high'; else delete document.documentElement.dataset.contrast;
    const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => { if (bg) m.content = bg; });
    if (app) { try { app.setTheme(theme, bg); } catch {} } // status / navigation bars and the app's own screens
  }
  window.__androidSystemTheme = () => { if (mode === 'system') apply(); };
  sys.addEventListener('change', () => { if (mode === 'system') apply(); });
  document.addEventListener('DOMContentLoaded', apply); // style.css is parsed by then, so --bg is known

  window.theme = {
    get mode() { return mode; },
    set(next) {
      if (!MODES.includes(next)) return;
      mode = next;
      try { localStorage.setItem(KEY, mode); } catch {}
      apply();
    },
    get contrast() { return contrast; },
    setContrast(on) {
      contrast = !!on;
      try { localStorage.setItem('svv-contrast', contrast ? '1' : '0'); } catch {}
      apply();
    },
  };
  apply();
})();
