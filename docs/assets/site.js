// Smile Media Streamer website: menu button, and the newest release's download links.
(() => {
  const toggle = document.querySelector('.nav-toggle'), nav = document.querySelector('.nav');
  if (toggle && nav) toggle.addEventListener('click', () => {
    const open = nav.classList.toggle('open');
    toggle.setAttribute('aria-expanded', String(open));
  });

  // Download links: the HTML already points at the release below, so they work without JavaScript.
  // This asks GitHub for the newest release and updates the links, version, sizes and checksums.
  // If the site or downloads ever leave GitHub, change three things together: this URL, the CSP
  // connect-src on every page, and the privacy policy's "This website" section (it says "our hosting provider").
  const REPO = 'SmileDaemon/smile-media-streamer';
  const links = document.querySelectorAll('[data-asset]');
  const versions = document.querySelectorAll('[data-version]');
  if (!links.length && !versions.length) return;
  const mb = n => (n / 1e6).toFixed(0) + ' MB';
  const KEY = 'sms-release2', fresh = 60 * 60e3; // "2": the newest from the release list, not releases/latest
  const apply = rel => {
    if (!rel || !rel.tag_name) return;
    const version = rel.tag_name.replace(/^v/, '');
    versions.forEach(v => { v.textContent = version; });
    links.forEach(a => {
      const kind = a.dataset.asset; // "setup" or "portable"
      const asset = (rel.assets || []).find(x => new RegExp(`-${kind}\\.exe$`, 'i').test(x.name));
      if (!asset) return;
      a.href = asset.browser_download_url;
      const card = a.closest('[data-card]');
      const meta = card && card.querySelector('.meta');
      if (meta) meta.textContent = `${asset.name} · ${mb(asset.size)}`;
      const sha = card && card.querySelector('.sha');
      if (sha && asset.digest) sha.textContent = asset.digest.replace(/^sha256:/, 'SHA-256 ');
    });
    const date = document.querySelector('[data-release-date]');
    if (date && rel.published_at) date.textContent = new Date(rel.published_at).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  };
  // After a click on a download button: show what to do next.
  links.forEach(a => a.addEventListener('click', () => {
    const n = document.getElementById('next-steps');
    if (n) { n.classList.add('show'); setTimeout(() => n.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150); }
  }));

  // Every version before 1.0 is a pre-release, and GitHub's releases/latest skips those, so this reads the list instead:
  // the newest release by publish date that isn't a draft (pre-releases count) and already has its installer uploaded.
  // By date, not by number: the old 1.x releases are older than the 0.x ones.
  const pick = list => (Array.isArray(list) ? list : [])
    .filter(r => r && !r.draft && r.tag_name && r.published_at && (r.assets || []).some(x => /-setup\.exe$/i.test(x.name)))
    .sort((a, b) => b.published_at.localeCompare(a.published_at))[0] || null;

  let cached = null;
  try { const c = JSON.parse(sessionStorage.getItem(KEY) || 'null'); if (c && Date.now() - c.at < fresh) cached = c.rel; } catch {}
  if (cached) return apply(cached);
  fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`, { headers: { accept: 'application/vnd.github+json' } })
    .then(r => (r.ok ? r.json() : null))
    .then(list => { const rel = pick(list); if (!rel) return; apply(rel); try { sessionStorage.setItem(KEY, JSON.stringify({ at: Date.now(), rel })); } catch {} })
    .catch(() => {}); // offline or rate-limited: the links in the HTML still work
})();
