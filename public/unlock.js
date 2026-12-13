'use strict';
// Shown when the encrypted account data can't be opened automatically (see lib/vault.js).
(async () => {
  const $ = s => document.querySelector(s);
  try {
    const s = await (await fetch('/api/status')).json();
    if (!s.locked) return location.replace('/');
    $('#reason').textContent = s.reason || '';
  } catch {}
  $('#unlockForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('#btn').disabled = true; $('#msg').textContent = 'Checking… (this takes a moment on purpose)';
    try {
      const r = await fetch('/api/vault/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: $('#key').value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.statusText);
      location.replace('/');
    } catch (x) { $('#msg').textContent = x.message; $('#btn').disabled = false; }
  });
})();
