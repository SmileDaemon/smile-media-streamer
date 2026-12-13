'use strict';
// Shows the vault's recovery key once (admins), or makes a new one (?new=1). See lib/vault.js.
(async () => {
  const $ = s => document.querySelector(s);
  const show = key => {
    $('#rk').textContent = key; $('#show').classList.remove('hidden'); $('#newForm').classList.add('hidden');
    $('#copy').onclick = async () => { try { await navigator.clipboard.writeText(key); $('#copy').textContent = 'Copied'; } catch { getSelection().selectAllChildren($('#rk')); } };
    $('#done').onclick = async () => {
      if (!confirm('Have you saved the recovery key somewhere safe? It will not be shown again.')) return;
      await fetch('/api/vault/recovery/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
      location.replace('/');
    };
  };
  const fail = m => { $('#msg').textContent = m; };
  $('#newForm').addEventListener('submit', async e => {
    e.preventDefault(); fail('');
    const r = await fetch('/api/vault/recovery/new', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return fail(j.error || r.statusText);
    show(j.key);
  });
  if (new URLSearchParams(location.search).has('new')) { $('#newForm').classList.remove('hidden'); return; }
  const r = await fetch('/api/vault/recovery');
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) return location.replace('/');
  if (!r.ok) return fail(j.error || r.statusText);
  if (!j.key) { $('#newForm').classList.remove('hidden'); fail('The recovery key was already shown. You can make a new one.'); return; }
  show(j.key);
})();
