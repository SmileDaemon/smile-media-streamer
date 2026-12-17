'use strict';
// Maintenance in Settings (admin): scheduled backups, library health check, overnight conversions, log viewer,
// and the OpenSubtitles key. Plus "do it tonight" buttons on a video's details screen.
// Loaded after watching.js; server side is lib/maintenance.js.

const M = { logAfter: 0, logTimer: null, nightQ: null };

// ---------------- Settings sections (inserted before "Updates") ----------------
const mSec = (id, title, ...kids) => el('section', { id, class: 'm-section admin-only' }, el('h3', { text: title }), ...kids);
const mBackups = el('div'), mHealth = el('div'), mNight = el('div'), mLogs = el('div'), mSubs = el('div');
(function injectSettings() {
  const updates = [...document.querySelectorAll('#settings h3')].find(h => /^Updates$/.test(h.textContent.trim()));
  const parent = updates?.parentNode || document.querySelector('#settings form, #settings .settings-body, #settings');
  const block = el('div', { id: 'maintSections' },
    mSec('wSubsSection', 'Subtitles (OpenSubtitles)', mSubs),
    mSec('mBackupSection', 'Scheduled backups', mBackups),
    mSec('mHealthSection', 'Library health', mHealth),
    mSec('mNightSection', 'Overnight conversions', mNight),
    mSec('mLogSection', 'Logs', mLogs));
  parent.insertBefore(block, updates || null);
})();

const _mOpenSettings = openSettings;
openSettings = async function (...a) {
  const r = await _mOpenSettings.apply(this, a);
  if (isAdminUser()) { renderSubsSettings(); renderBackups(); renderHealth(); renderNight(); renderLogs(true); }
  return r;
};
$('#settings').addEventListener('close', () => { clearInterval(M.logTimer); M.logTimer = null; });

// ---- OpenSubtitles key ----
async function renderSubsSettings() {
  let s; try { s = await api('/api/opensubs'); } catch { return; }
  const key = el('input', { type: 'password', placeholder: s.hasKey ? 'Key saved (enter a new one to replace it)' : 'OpenSubtitles API key', autocomplete: 'off' });
  const langs = el('input', { class: 'small-input', value: s.langs, title: 'Languages to search, e.g. en or en,es,fr' });
  const msg = el('div', { class: 'error' });
  const saveIt = async body => { msg.textContent = 'Checking…'; try { await api('/api/opensubs/key', { method: 'POST', body }); msg.textContent = ''; toast('Saved'); renderSubsSettings(); } catch (e) { msg.textContent = e.message; } };
  fillEl(mSubs, 
    el('p', { class: 'muted small', text: 'Lets anyone search and download subtitles from a video’s ⚙ menu while it plays. Get a free API key at opensubtitles.com → your profile → API consumers. Free keys allow a few downloads per day.' }),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); saveIt({ key: key.value.trim() || undefined, langs: langs.value }); } }, key, langs, el('button', { class: 'btn', text: 'Save' })),
    s.hasKey ? el('button', { class: 'btn ghost small', type: 'button', text: 'Remove key', onclick: () => saveIt({ key: '' }) }) : null, msg);
}

// ---- scheduled backups ----
async function renderBackups() {
  let b; try { b = await api('/api/maint/backup'); } catch (e) { mBackups.textContent = e.message; return; }
  const msg = el('div', { class: 'error' });
  const upd = async body => { try { await api('/api/maint/backup', { method: 'POST', body }); renderBackups(); } catch (e) { msg.textContent = e.message; } };
  const folder = el('input', { value: b.folder, placeholder: b.defaultFolder, title: 'Leave empty to keep backups in the app’s own data folder' });
  fillEl(mBackups, 
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: b.enabled, onchange: e => upd({ enabled: e.target.checked }) }), ' Back up automatically'),
    el('div', { class: 'row' },
      el('label', { class: 'field inline' }, 'Every ', el('select', { class: 'small-select', onchange: e => upd({ every: e.target.value }) },
        el('option', { value: 'daily', text: 'day', selected: b.every !== 'weekly' }), el('option', { value: 'weekly', text: 'week', selected: b.every === 'weekly' }))),
      el('label', { class: 'field inline' }, 'Keep the last ', el('input', { type: 'number', min: 1, max: 365, value: b.keep, class: 'port-input', onchange: e => upd({ keep: +e.target.value }) }))),
    el('form', { class: 'row', onsubmit: e => { e.preventDefault(); upd({ folder: folder.value.trim() }); } },
      folder,
      window.desktop?.pickFolders ? el('button', { class: 'btn small', type: 'button', text: 'Choose…', onclick: async () => { const f = (await window.desktop.pickFolders())?.[0]; if (f) upd({ folder: f }); } }) : null,
      el('button', { class: 'btn small', text: 'Save folder' })),
    el('p', { class: 'muted small', text: `Saved in ${b.folder || b.defaultFolder}. ${b.last ? `Last backup: ${new Date(b.last).toLocaleString()}.` : 'No backup made yet.'}${b.lastError ? ` Last attempt failed: ${b.lastError}` : ''}` }),
    el('div', { class: 'row-btns' }, el('button', { class: 'btn', type: 'button', text: 'Back up now', onclick: async e => {
      e.target.disabled = true; try { await api('/api/maint/backup/run', { method: 'POST', body: {} }); toast('Backup saved'); renderBackups(); } catch (er) { msg.textContent = er.message; e.target.disabled = false; }
    } })),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!b.images, onchange: e => upd({ images: e.target.checked }) }),
      ' Also keep thumbnails and posters (a folder next to each backup; they can be made again, so this is optional)'),
    b.backups.length ? el('details', {}, el('summary', { class: 'small', text: `${b.backups.length} backup${b.backups.length > 1 ? 's' : ''} in that folder` }),
      el('ul', { class: 'small m-list m-backups' }, b.backups.map(x => el('li', {},
        el('span', { text: `${new Date(x.time).toLocaleString()} · ${fmtSize(x.size)}${x.images ? ' · with images' : ''} ` }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Restore…', onclick: () => restoreListed(x.name) }),
        x.images ? el('button', { class: 'btn ghost small', type: 'button', text: 'Restore images', title: 'Put back thumbnails and posters that are missing', onclick: async () => { try { await api('/api/maint/backup/images', { method: 'POST', body: { name: x.name } }); toast('Images restored'); } catch (er) { toast(er.message); } } }) : null)))) : null,
    msg);
}
// Restore one of the listed backups: the same path as "Restore from file" (Settings → Backup & restore), so the
// vault's checks (and its recovery key for backups from another PC) apply unchanged.
async function restoreListed(name) {
  if (!confirm(`Restore the backup from ${name.replace(/^smile-(?:media-streamer|video-viewer)-backup-|\.json$/g, '').replace(/-(\d{2})(\d{2})$/, ' $1:$2')}?\n\nThis REPLACES all current users, tags, titles, watch history, collections and settings with the ones in the backup. Other signed-in devices will be signed out.`)) return;
  let body;
  try { const r = await fetch(`/api/maint/backup/file?name=${encodeURIComponent(name)}`); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`); body = await r.text(); }
  catch (e) { toast(e.message); return; }
  let headers = { 'Content-Type': 'application/json' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch('/api/restore', { method: 'POST', headers, body });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { toast('Backup restored'); if (j.signedOut) location.reload(); else { await loadVideos(); renderBackups(); } return; }
    if (j.needsRecoveryKey && attempt === 0) {
      const key = prompt('This backup was made on another PC (or before the app’s data was re-keyed). Enter its recovery key:');
      if (!key) return;
      headers = { ...headers, 'X-Recovery-Key': key.trim() };
      continue;
    }
    toast(j.error || `Restore failed (${r.status})`); return;
  }
}

// ---- library health ----
async function renderHealth() {
  let h; try { h = await api('/api/maint/health'); } catch (e) { mHealth.textContent = e.message; return; }
  const drives = h.disks.map(d => d.error ? el('div', { class: 'small error', text: `${d.drive}: ${d.error}` }) : el('div', { class: 'm-drive' + (d.low ? ' low' : '') },
    el('div', { class: 'small' }, el('b', { text: d.drive }), ` ${fmtSize(d.free)} free of ${fmtSize(d.total)}${d.appData ? ' (also holds the app’s data)' : ''}${d.low ? ' — nearly full' : ''}`),
    el('div', { class: 'bar' }, el('div', { style: `width:${Math.round((1 - d.free / d.total) * 100)}%` }))));
  const last = h.last;
  const running = h.running;
  fillEl(mHealth, 
    el('p', { class: 'muted small', text: 'Finds files that are damaged, empty, unfinished or can’t be played, and warns when a library drive is nearly full.' }),
    ...drives,
    running ? el('div', { class: 'convert-progress' }, el('div', { class: 'muted small', id: 'mHealthProg', text: `Checking… ${Math.round(running.progress * 100)}% of ${running.total} files` }),
      el('button', { class: 'btn ghost small', type: 'button', text: 'Stop', onclick: () => api('/api/maint/health', { method: 'POST', body: { cancel: true } }) }))
      : el('div', { class: 'row-btns' },
        el('button', { class: 'btn', type: 'button', text: 'Check library', title: 'Reads every file’s details (quick)', onclick: () => startHealth(false) }),
        el('button', { class: 'btn ghost', type: 'button', text: 'Thorough check', title: 'Also decodes a few seconds of each file (slower, finds more)', onclick: () => startHealth(true) })),
    // 14. schedule (encoder session): weekly by default
    el('div', { class: 'row small' }, el('span', { text: 'Check by itself:' }),
      el('select', { class: 'small-select', onchange: async e => { try { await api('/api/maint/health', { method: 'POST', body: { schedule: { every: e.target.value } } }); toast('Saved'); } catch (er) { toast(er.message); } } },
        ...[['off', 'Never'], ['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month']].map(([v, t]) => el('option', { value: v, selected: (h.schedule?.every || 'weekly') === v, text: t }))),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!h.schedule?.deep, onchange: async e => { try { await api('/api/maint/health', { method: 'POST', body: { schedule: { deep: e.target.checked } } }); } catch (er) { toast(er.message); } } }), ' thorough')),
    last ? el('p', { class: 'small', text: `Last check ${new Date(last.at).toLocaleString()}${last.scheduled ? ' (scheduled)' : ''}${last.deep ? ' (thorough)' : ''}:${last.checked} files, ${last.problems.length ? `${last.problems.length} problem${last.problems.length > 1 ? 's' : ''}` : 'no problems'}${last.cancelled ? ' (stopped early)' : ''}.${last.ffprobe ? '' : ' Install ffmpeg (Settings → Tools) for a real check.'}` }) : null,
    last?.problems.length ? el('ul', { class: 'm-problems' }, last.problems.slice(0, 200).map(p => el('li', {},
      el('div', {}, el('b', { text: p.name }), el('div', { class: 'muted small', text: p.issue }), el('div', { class: 'muted small', text: p.folder })),
      el('div', { class: 'row-btns' },
        // one-click repairs: remux for container problems, convert for decode errors
        h.repairing?.includes(p.id) ? el('span', { class: 'muted small', text: 'Repairing…' })
          : p.kind === 'container' ? el('button', { class: 'btn small', type: 'button', text: 'Repair', title: 'Copies everything into a fresh file without re-encoding (keeps the original)', onclick: () => repairFile(p.id, 'remux') })
          : p.kind === 'decode' ? el('span', {}, el('button', { class: 'btn small', type: 'button', text: 'Convert now', title: 'Makes a clean MP4 copy (keeps the original)', onclick: () => repairFile(p.id, 'convert') }),
            el('button', { class: 'btn ghost small', type: 'button', text: 'Tonight', onclick: () => repairFile(p.id, 'convert', true) })) : null,
        state.byId.get(p.id) ? el('button', { class: 'btn ghost small', type: 'button', text: 'Open', onclick: () => { $('#settings').close(); openDetails(state.byId.get(p.id)); } }) : null,
        window.desktop?.showInFolder ? el('button', { class: 'btn ghost small', type: 'button', text: 'Show in folder', onclick: () => window.desktop.showInFolder(p.folder + '\\' + p.name) }) : null)))) : null);
}
async function startHealth(deep) { try { await api('/api/maint/health', { method: 'POST', body: { deep } }); renderHealth(); } catch (e) { toast(e.message); } }
async function repairFile(id, how, tonight) {
  try {
    const r = await api('/api/maint/health/repair', { method: 'POST', body: { id, how, tonight: !!tonight } });
    toast(how === 'remux' ? 'Repairing… the fixed copy appears next to the original.' : r.queued ? 'Added to tonight’s list' : 'Converting to MP4…');
    renderHealth();
  } catch (e) { toast(e.message); }
}

// ---- overnight conversions ----
async function renderNight() {
  let n; try { n = await api('/api/maint/night'); } catch (e) { mNight.textContent = e.message; return; }
  M.nightQ = n;
  const start = el('input', { type: 'time', value: n.start, class: 'small-input' }), end = el('input', { type: 'time', value: n.end, class: 'small-input' });
  const msg = el('div', { class: 'error' });
  fillEl(mNight, 
    el('p', { class: 'muted small', text: 'Phone copies, MP4 conversions, seek previews, quality checks and intro detection you choose “Tonight” for wait here and run one after another during these hours, so the PC isn’t busy while you use it.' }),
    el('form', { class: 'row', onsubmit: async e => { e.preventDefault(); try { await api('/api/maint/night', { method: 'POST', body: { start: start.value, end: end.value } }); toast('Saved'); renderNight(); } catch (er) { msg.textContent = er.message; } } },
      el('span', { class: 'small', text: 'Run between' }), start, el('span', { class: 'small', text: 'and' }), end, el('button', { class: 'btn small', text: 'Save' })),
    el('p', { class: 'small muted', text: n.running ? `Working on: ${n.queue.find(q => q.id === n.running.id && q.kind === n.running.kind)?.title || state.byId.get(n.running.id)?.title || n.running.id} (${n.kinds?.[n.running.kind] || n.running.kind}). The PC is kept awake until the list is done.` : n.paused ? 'Paused: nothing starts until you resume.' : n.inWindow ? 'Inside the time window now.' : `Next run starts at ${n.start}.` }),
    // 16. reorder, pause, more job kinds (encoder session)
    n.queue.length ? el('ul', { class: 'm-list' }, n.queue.map((q, i) => {
      const isRunning = n.running?.id === q.id && n.running.kind === q.kind;
      const move = dir => async () => { await api('/api/maint/night/move', { method: 'POST', body: { id: q.id, kind: q.kind, dir } }); renderNight(); };
      return el('li', { class: 'small' },
        `${q.title} — ${n.kinds?.[q.kind] || q.kind} (added by ${q.user}) `,
        isRunning ? el('span', { class: 'muted', text: 'running' }) : el('span', {},
          i > (n.running ? 1 : 0) ? el('button', { class: 'icon-btn', type: 'button', title: 'Move up', text: '↑', onclick: move(-1) }) : null,
          i < n.queue.length - 1 ? el('button', { class: 'icon-btn', type: 'button', title: 'Move down', text: '↓', onclick: move(1) }) : null,
          el('button', { class: 'btn ghost small', type: 'button', text: 'Remove', onclick: async () => { await api('/api/maint/night/remove', { method: 'POST', body: { id: q.id, kind: q.kind } }); renderNight(); } })));
    }))
      : el('p', { class: 'muted small', text: 'Nothing waiting.' }),
    el('div', { class: 'row-btns' },
      n.queue.length && !n.running && !n.paused ? el('button', { class: 'btn small', type: 'button', text: 'Start now anyway', onclick: async () => { await api('/api/maint/night', { method: 'POST', body: { runNow: true } }); setTimeout(renderNight, 800); } }) : null,
      el('button', { class: 'btn ghost small', type: 'button', text: n.paused ? '▶ Resume' : '⏸ Pause', title: n.paused ? 'Let jobs start again' : 'Nothing new starts (the running job finishes)', onclick: async () => { await api('/api/maint/night', { method: 'POST', body: { paused: !n.paused } }); renderNight(); } })),
    msg);
}

// ---- logs ----
async function renderLogs(reset) {
  if (reset) {
    M.logAfter = 0;
    const level = el('select', { class: 'small-select', id: 'mLogLevel', onchange: () => renderLogs(true) },
      el('option', { value: 'all', text: 'Everything' }), el('option', { value: 'warn', text: 'Warnings & errors' }), el('option', { value: 'error', text: 'Errors only' }));
    level.value = store.get('logLevel', 'all');
    const q = el('input', { id: 'mLogQ', class: 'small-input', placeholder: 'Filter', value: store.get('logQ', ''), oninput: () => { clearTimeout(M.qT); M.qT = setTimeout(() => renderLogs(true), 300); } });
    const out = el('pre', { id: 'mLogOut', class: 'm-log' });
    const area = el('select', { class: 'small-select', id: 'mLogArea', title: 'Only messages from one part of the app', onchange: () => { store.set('logArea', area.value); renderLogs(true); } },
      el('option', { value: '', text: 'All areas' }));
    mLogs.replaceChildren(el('div', { class: 'row' }, level, area, q,
      el('button', { class: 'btn small', type: 'button', text: 'Copy', onclick: () => navigator.clipboard?.writeText(out.textContent).then(() => toast('Copied')) }),
      el('a', { class: 'btn small', href: '/api/maint/logs/file', download: '', text: 'Download log file' })),
      out, el('p', { class: 'muted small', id: 'mLogFile' }));
    clearInterval(M.logTimer); M.logTimer = setInterval(() => { if ($('#settings').open) renderLogs(false); }, 4000);
  }
  const level = $('#mLogLevel')?.value || 'all', q = $('#mLogQ')?.value || '';
  store.set('logLevel', level); store.set('logQ', q);
  const areaSel = $('#mLogArea'), wantArea = areaSel ? (reset ? store.get('logArea', '') : areaSel.value) : '';
  let r; try { r = await api(`/api/maint/logs?level=${level}&q=${encodeURIComponent(q)}&after=${M.logAfter}&area=${encodeURIComponent(wantArea)}`); } catch { return; }
  if (!r || !Array.isArray(r.lines)) return; // an error answer ({ error }) has no lines: keep what is shown
  if (areaSel && r.areas && areaSel.options.length - 1 !== r.areas.length) { // areas seen so far (the "[tag]" a message starts with)
    areaSel.replaceChildren(el('option', { value: '', text: 'All areas' }), ...r.areas.map(a => el('option', { value: a, text: a })));
    areaSel.value = r.areas.includes(wantArea) ? wantArea : '';
  }
  const out = $('#mLogOut'); if (!out) return;
  if (reset) out.replaceChildren();
  const atBottom = out.scrollTop + out.clientHeight >= out.scrollHeight - 20;
  for (const l of r.lines) out.append(el('div', { class: 'm-log-' + l.level, text: `${new Date(l.t).toLocaleTimeString()}  ${l.text}` }));
  while (out.childElementCount > 1000) out.firstChild.remove();
  if (reset && !r.lines.length) out.append(el('div', { class: 'muted', text: 'Nothing logged yet.' }));
  M.logAfter = r.last;
  if (atBottom || reset) out.scrollTop = out.scrollHeight;
  if (r.file) $('#mLogFile').textContent = `Also saved to ${r.file}`;
}

// ---------------- details screen: "tonight" ----------------
const _mDetailsExtras = renderDetailsExtras;
renderDetailsExtras = function (v) {
  _mDetailsExtras(v);
  if (!state.tools.ffmpeg) return;
  const box = document.querySelector('#dExtra .d-offline'); if (!box) return;
  box.querySelector('.m-tonight')?.remove();
  const queued = kind => M.nightQ?.queue?.some(q => q.id === v.id && q.kind === kind);
  const add = async kind => { try { M.nightQ = { ...(M.nightQ || {}), ...(await api('/api/maint/night/add', { method: 'POST', body: { id: v.id, kind } })) }; toast(`Added to tonight’s list (runs ${M.nightQ.start}–${M.nightQ.end})`); renderDetailsExtras(v); } catch (e) { toast(e.message); } };
  box.append(el('div', { class: 'row-btns m-tonight small' }, el('span', { class: 'muted', text: '🌙 Tonight:' }),
    el('button', { class: 'btn ghost small', type: 'button', disabled: queued('phone'), text: queued('phone') ? '✓ phone copy' : 'Phone copy', onclick: () => add('phone') }),
    !isRestricted() && (!v.playable || v.ext !== 'mp4') ? el('button', { class: 'btn ghost small', type: 'button', disabled: queued('convert'), text: queued('convert') ? '✓ convert to MP4' : 'Convert to MP4', onclick: () => add('convert') }) : null));
};
const _mConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _mConnect();
  if (had || !events) return;
  events.addEventListener('health', e => {
    const d = JSON.parse(e.data);
    const p = $('#mHealthProg'); if (p && d.progress != null) p.textContent = `Checking… ${Math.round(d.progress * 100)}% of ${d.total} files`;
    if (d.done && isAdminUser()) { toast(`Library check done: ${d.problems ? `${d.problems} problem${d.problems > 1 ? 's' : ''} found` : 'no problems'}`); if ($('#settings').open) renderHealth(); } // the check and /api/maint/health are admin-only
  });
  events.addEventListener('nightqueue', async () => { try { M.nightQ = await api('/api/maint/night'); } catch { return; } if ($('#settings').open && isAdminUser()) renderNight(); }); // the event carries no titles: ask for the jobs this account may see
  events.addEventListener('repair', e => { // one-click repair from the health list
    const d = JSON.parse(e.data);
    if (d.done) toast(`Repaired: ${d.output}`); else if (d.error) toast(`Repair failed: ${d.error}`);
    if ((d.done || d.error) && $('#settings').open && isAdminUser()) renderHealth();
  });
};
const _mAppStart = onAppStart;
onAppStart = async function () { await _mAppStart(); try { M.nightQ = await api('/api/maint/night'); } catch {} };
