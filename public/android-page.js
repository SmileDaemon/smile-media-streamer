'use strict';
// The /android landing page: download link, install steps, and a link that opens the app already pointed at this PC.
(async () => {
  const $ = s => document.querySelector(s);
  const origin = location.origin + '/';
  const isAndroid = /Android/i.test(navigator.userAgent);
  try { localStorage.setItem('vb.androidPrompt', JSON.stringify('seen')); } catch {}

  $('#apAddr').textContent = origin;
  $('#apCopy').onclick = () => navigator.clipboard?.writeText(origin).then(() => { $('#apCopy').textContent = 'Copied'; });
  $('#apOpen').href = `intent://connect?server=${encodeURIComponent(origin)}#Intent;scheme=svv;package=local.videobrowser.companion;`
    + `S.browser_fallback_url=${encodeURIComponent(location.href)};end`;
  if (!isAndroid) $('#apOpen').href = `svv://connect?server=${encodeURIComponent(origin)}`;

  let app = null;
  try { const r = await fetch('/android/version.json', { cache: 'no-store' }); if (r.ok) app = await r.json(); } catch {}
  if (!app) { $('#apMissing').classList.remove('hidden'); $('#apSteps').classList.add('hidden'); return; }
  $('#apSize').textContent = `version ${app.version} · ${(app.size / 1e6).toFixed(1)} MB`;

  if (!isAndroid) {
    $('#apDesktop').classList.remove('hidden');
    try { const q = qrcode(0, 'M'); q.addData(location.href); q.make(); $('#apQr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 2, scalable: true }); } catch {}
  }
})();
