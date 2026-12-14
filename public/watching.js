'use strict';
// Watching extras (loaded after app.js, features.js and remote.js; uses their globals):
//  1. Watch together        5. Subtitles online + timing
//  2. Continue on device    6. Seek-bar previews
//  3. Auto intro/credits    7. Sleep timer, frame step, zoom / remove black bars (A–B loop is in features.js)
//  4. Audio track, night mode   8. Up next (your own play queue)
// Everything here hooks into the existing player instead of changing it.

const W = { party: null, ignoreUntil: 0, last: null, sleep: null, zoom: 'fit', crop: null, sb: null, subOffset: 0, fps: 30, upnext: [], fromUpNext: false, audioCtx: null };
const myDeviceId = () => window.svvDeviceId || store.get('deviceId', '') || '';
const myDeviceName = () => store.get('deviceName', '') || (window.desktop?.isDesktop ? 'Desktop app' : /Android|iPhone|iPad/.test(navigator.userAgent) ? 'Phone' : 'Browser');
const nativeLike = () => P.mode === 'native' || P.mode === 'transcode'; // modes that play in the <video> element
// replaceChildren that skips the null placeholders used for optional parts (otherwise they show up as "null")
const fillEl = (node, ...kids) => node.replaceChildren(...kids.flat().filter(k => k != null && k !== false));

// ---------------- toolbar: injected into the playback bar, next to Cast ----------------
function wBtn(id, text, title) { return el('button', { id, class: 'icon-btn', type: 'button', title, text }); }
const wMenu = (id, btnText, title) => {
  const list = el('div', { class: 'pt-menu-list w-menu hidden', id: id + 'Menu' });
  const btn = el('button', { id: id + 'Btn', class: 'icon-btn', type: 'button', title, text: btnText, onclick: e => { e.stopPropagation(); const open = list.classList.contains('hidden'); closeWMenus(); if (open) { list.classList.remove('hidden'); list.dispatchEvent(new Event('open')); } } });
  return { wrap: el('div', { class: 'pt-menu', id }, btn, list), list, btn };
};
function closeWMenus() { document.querySelectorAll('.w-menu').forEach(m => m.classList.add('hidden')); }
document.addEventListener('click', e => { if (!e.target.closest('.w-menu')) closeWMenus(); });

const partyChip = el('span', { id: 'wPartyChip', class: 'w-chip hidden', title: 'Watching together' });
const sleepChip = el('span', { id: 'wSleepChip', class: 'w-chip hidden', title: 'Sleep timer' });
const partyMenu = wMenu('wParty', '👥', 'Watch together');
const handoffMenu = wMenu('wHandoff', '📲', 'Continue on another device');
const moreMenu = wMenu('wMore', '⚙', 'Sound, subtitles, sleep timer, picture, up next');
$('#playTop').insertBefore(el('span', { class: 'w-tools' }, partyChip, sleepChip, partyMenu.wrap, handoffMenu.wrap, moreMenu.wrap), $('#pCast'));

// ---------------- 1. watch together ----------------
async function startParty() {
  const v = state.current; if (!v) return;
  if (!myDeviceId()) return toast('Reconnecting… try again in a moment.');
  try { setParty(await api('/api/party', { method: 'POST', body: { videoId: v.id, clientId: myDeviceId(), t: pTime(), playing: !pPaused() } })); toast(`Room ${W.party.code} is open. Share the code to watch together.`); }
  catch (e) { toast(e.message); }
}
async function joinParty(code) {
  code = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 5) return toast('Room codes have 5 letters/digits.');
  try {
    const pt = await api(`/api/party/${code}/join`, { method: 'POST', body: { clientId: myDeviceId() } });
    setParty(pt); applyPartyState(pt, true); toast(`Joined room ${pt.code}`);
  } catch (e) { toast(e.message); }
}
async function leaveParty(silent) {
  const pt = W.party; if (!pt) return;
  W.party = null; renderPartyChip();
  try { await api(`/api/party/${pt.code}/leave`, { method: 'POST', body: { clientId: myDeviceId() } }); } catch {}
  if (!silent) toast('Left the room');
}
function setParty(pt) { W.party = pt; W.partyAt = Date.now(); W.last = null; renderPartyChip(); }
function renderPartyChip() {
  const pt = W.party;
  partyChip.classList.toggle('hidden', !pt);
  if (pt) partyChip.textContent = `👥 ${pt.code} · ${pt.members.length}`;
  partyMenu.btn.classList.toggle('on', !!pt);
}
partyMenu.list.addEventListener('open', () => {
  const pt = W.party, list = partyMenu.list;
  if (!pt) {
    const code = el('input', { class: 'small-input', placeholder: 'Room code', maxlength: 5, autocomplete: 'off', style: 'text-transform:uppercase' });
    list.replaceChildren(
      el('button', { type: 'button', text: '👥 Start watching together', onclick: () => { closeWMenus(); startParty(); } }),
      el('form', { class: 'w-join', onsubmit: e => { e.preventDefault(); closeWMenus(); joinParty(code.value); } }, code, el('button', { class: 'btn small', text: 'Join' })),
      el('p', { class: 'muted small w-note', text: 'Everyone in a room sees the same thing: play, pause, jumping and the next episode stay in sync.' }));
    return;
  }
  const local = /^(127\.|localhost|\[::1\])/.test(location.hostname);
  const qrBox = el('div', { class: 'w-qr-box' });
  const isHost = pt.host === myDeviceId();
  const chatIn = el('input', { class: 'small-input', placeholder: 'Message', maxlength: 200, autocomplete: 'off' });
  const chatLog = el('div', { class: 'w-chat-log' }, (pt.chat || []).slice(-8).map(chatLine));
  fillEl(list,
    el('div', { class: 'w-party-code' }, el('span', { class: 'muted small', text: 'Room code' }), el('b', { text: pt.code })),
    qrBox,
    el('p', { class: 'muted small w-note', text: 'Scan with the other device, or open Smile Media Streamer there, tap 👥 and enter the code.' }),
    el('div', { class: 'w-members' }, pt.members.map(mb => el('div', { class: 'small' }, `${mb.clientId === pt.host ? '★' : '•'} ${mb.device || mb.user}${mb.clientId === myDeviceId() ? ' (this device)' : ''}${mb.user !== state.user ? ` — ${mb.user}` : ''}`))),
    isHost ? el('button', { type: 'button', text: `${pt.hostOnly ? '☑' : '☐'} Only I control playback`, onclick: async e => { e.stopPropagation(); try { setParty(await api(`/api/party/${pt.code}/settings`, { method: 'POST', body: { clientId: myDeviceId(), hostOnly: !pt.hostOnly } })); partyMenu.list.dispatchEvent(new Event('open')); } catch (er) { toast(er.message); } } })
      : pt.hostOnly ? el('p', { class: 'muted small w-note', text: '★ The host controls playback in this room.' }) : null,
    el('div', { class: 'w-react-row' }, ['😂', '😮', '😍', '👏', '😢', '😱', '🔥', '👍'].map(emo => el('button', { type: 'button', class: 'w-react', text: emo, title: 'Send a reaction', onclick: e => { e.stopPropagation(); api(`/api/party/${pt.code}/react`, { method: 'POST', body: { clientId: myDeviceId(), emoji: emo } }).catch(() => {}); } }))),
    chatLog,
    el('form', { class: 'w-join', onsubmit: e => { e.preventDefault(); const t = chatIn.value.trim(); if (!t) return; chatIn.value = ''; api(`/api/party/${pt.code}/chat`, { method: 'POST', body: { clientId: myDeviceId(), text: t } }).catch(er => toast(er.message)); } }, chatIn, el('button', { class: 'btn small', text: 'Send' })),
    el('button', { type: 'button', text: 'Copy code', onclick: () => navigator.clipboard?.writeText(pt.code).then(() => toast('Copied')) }),
    el('button', { type: 'button', text: 'Leave the room', onclick: () => { closeWMenus(); leaveParty(); } }));
  // invite QR: this address when another device can reach it, otherwise the Tailscale / home-network address
  (async () => {
    let base = local ? null : location.origin;
    if (!base) { try { const u = (await api('/api/party/invite')).urls; base = (u.find(x => /^https:/.test(x.url)) || u[0])?.url?.replace(/\/$/, '') || null; } catch {} }
    if (base) qrBox.replaceChildren(qrCode(`${base}/#party=${pt.code}`), el('div', { class: 'muted small', text: base.replace(/^https?:\/\//, '') }));
  })();
});
function chatLine(m) { return el('div', { class: 'small' }, el('b', { text: `${m.who}: ` }), m.text); }
function showReaction(emo, who) {
  const stage = $('.stage'); if (!stage) return;
  const b = el('div', { class: 'w-float-react', text: emo, title: who });
  b.style.left = `${10 + Math.random() * 75}%`;
  stage.append(b); setTimeout(() => b.remove(), 2600);
}
function applyPartyState(pt, joining) {
  const st = pt.state; if (!st) return;
  let v = state.byId.get(pt.videoId);
  const target = st.t + (st.playing ? (st.age || 0) / 1000 * (st.rate || 1) : 0) + (st.playing ? 0.15 : 0);
  W.ignoreUntil = Date.now() + 1800;
  if (!v) { toast('The room is playing a video this device can’t see.'); return; }
  if (!state.current || state.current.id !== v.id || !isPlaying()) {
    state.resumeAt = target; v.position = target;
    openPlayer(v, false);
    if (!st.playing) setTimeout(() => { W.ignoreUntil = Date.now() + 1500; pPause(); }, 1200);
    return;
  }
  if (Math.abs(pTime() - target) > 1.2) pSeek(target);
  if (P.mode === 'native' && st.rate && video.playbackRate !== st.rate) { video.playbackRate = st.rate; $('#pSpeed').value = String(st.rate); }
  if (st.playing && pPaused()) pPlay(); else if (!st.playing && !pPaused()) pPause();
  W.last = { playing: st.playing, t: target, at: Date.now(), id: v.id };
}
// what this device does is sent to the room (checked often, works for every playback engine)
setInterval(() => {
  const pt = W.party; if (!pt || !state.current || !isPlaying()) return;
  const now = { id: state.current.id, playing: !pPaused(), t: pTime(), rate: P.mode === 'native' ? video.playbackRate : 1 };
  const prev = W.last;
  if (Date.now() < W.ignoreUntil) { W.last = { ...now, at: Date.now() }; return; }
  const expected = prev ? prev.t + (prev.playing ? (Date.now() - prev.at) / 1000 * (prev.rate || 1) : 0) : now.t;
  const changed = !prev || prev.id !== now.id || prev.playing !== now.playing || Math.abs(now.t - expected) > 2 || (prev.rate || 1) !== now.rate;
  W.last = { ...now, at: Date.now() };
  if (changed && prev) api(`/api/party/${pt.code}/state`, { method: 'POST', body: { clientId: myDeviceId(), videoId: now.id, playing: now.playing, t: now.t, rate: now.rate } }).catch(e => {
    if (/No room/.test(e.message)) { W.party = null; renderPartyChip(); toast('The room has ended'); }
    else if (e.data?.hostOnly && W.party) { // host-only room: go back to where the host is
      toast(e.message);
      const st = W.party.state; if (st) applyPartyState({ ...W.party, state: { ...st, age: (st.age || 0) + (Date.now() - (W.partyAt || Date.now())) } });
    }
  });
}, 700);

// ---------------- 2. continue on another device ----------------
handoffMenu.list.addEventListener('open', async () => {
  const list = handoffMenu.list;
  list.replaceChildren(el('p', { class: 'muted small w-note', text: 'Looking for your other devices…' }));
  let devices = [];
  try { devices = (await api(`/api/devices?clientId=${encodeURIComponent(myDeviceId())}`)).devices; } catch (e) { list.replaceChildren(el('p', { class: 'error small w-note', text: e.message })); return; }
  if (!devices.length) {
    list.replaceChildren(el('p', { class: 'muted small w-note', text: 'No other device is signed in to your account right now. Open Smile Media Streamer on your phone or another PC (same account) and it shows up here.' }));
    return;
  }
  list.replaceChildren(el('p', { class: 'muted small w-note', text: `Continue “${state.current?.title}” at ${fmtTime(pTime())} on:` }),
    ...devices.map(d => el('button', { type: 'button', title: d.online === false ? 'Not open right now: it shows up there when the app is opened (within 30 minutes)' : '',
      text: `${/phone|Android|iPhone/i.test(d.device) ? '📱' : '🖥'} ${d.device}${d.online === false ? ' (away)' : ''}`, onclick: () => { closeWMenus(); handoff(d); } })));
});
async function handoff(d) {
  const v = state.current; if (!v) return;
  const t = pTime();
  try {
    const r = await api('/api/handoff', { method: 'POST', body: { to: d.clientId, videoId: v.id, t, from: myDeviceName() } });
    pPause(); savePosition(true);
    toast(r.queued ? `${d.device} isn’t open right now. It will offer to continue from ${fmtTime(t)} when the app is opened there.` : `Sent to ${d.device}. It continues from ${fmtTime(t)}.`);
  } catch (e) { toast(e.message); }
}
function showHandoff(d) {
  const v = state.byId.get(d.videoId);
  document.querySelector('.w-handoff')?.remove();
  if (!v) return;
  const box = el('div', { class: 'w-handoff', role: 'alert' },
    el('div', {}, el('b', { text: `Continue “${d.title || v.title}”?` }), el('div', { class: 'muted small', text: `From ${fmtTime(d.t)} · sent from ${d.from}` })),
    el('button', { class: 'btn primary small', type: 'button', text: '▶ Play here', onclick: () => { box.remove(); state.resumeAt = d.t; v.position = d.t; openPlayer(v, false); } }),
    el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Dismiss', onclick: () => box.remove() }));
  document.body.append(box);
  setTimeout(() => box.remove(), 120000);
}

// ---------------- 3. automatic intro / credits markers ----------------
// features.js asks showMarkers() for the current markers: per-episode detected ones come first, then the show's manual ones.
function episodeMarks() {
  const v = state.current, mk = v && (state.byId.get(v.id)?.marks || v.marks);
  if (!mk) return null;
  const d = video.duration || v.duration || 0;
  return { intro: mk.intro || null, credits: mk.credits && d ? Math.max(1, d - mk.credits) : null };
}
function addIntroDetectItem() {
  const menu = $('#pMarkersMenu'); if (!menu || menu.querySelector('[data-auto]')) return;
  menu.prepend(el('button', { type: 'button', 'data-auto': '1', text: '✨ Find intros & credits automatically (all episodes)', onclick: e => { e.stopPropagation(); menu.classList.add('hidden'); detectIntros(); } }));
}
async function detectIntros() {
  const v = state.current; const g = v?.groupKey && state.groups.get(v.groupKey);
  if (!g || g.items.length < 2) return toast('Needs at least two episodes of this show.');
  if (!state.tools.ffmpeg) return toast('Needs ffmpeg (Settings → Tools).');
  try { const r = await api('/api/introdetect', { method: 'POST', body: { ids: g.items.map(x => x.id) } }); toast(`Listening to ${r.count} episodes for the intro and credits… this takes a minute or two.`); }
  catch (e) { toast(e.message); }
}

// ---------------- 4. sound: audio track, night mode ----------------
function audioTracksNative() { return P.mode === 'native' && video.audioTracks && video.audioTracks.length > 1 ? video.audioTracks : null; }
function setNightMode(on) {
  const was = store.get('nightMode', false);
  store.set('nightMode', !!on);
  // VLC applies its own compressor when it starts (electron/main.js → lib/vlc.js): restart it where it is
  if (P.mode === 'vlc') { if (was !== !!on && state.current) startEngine('vlc', pTime()); return; }
  if (!nativeLike()) return;
  try {
    if (!W.audioCtx) {
      if (!on) return; // never route audio through Web Audio until someone turns it on
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaElementSource(video);
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -32; comp.knee.value = 24; comp.ratio.value = 8; comp.attack.value = 0.005; comp.release.value = 0.3;
      const gain = ctx.createGain(); gain.gain.value = 1.8; // bring quiet dialogue up after compressing the loud parts
      W.audioCtx = { ctx, src, comp, gain };
    }
    const a = W.audioCtx;
    a.src.disconnect(); a.comp.disconnect(); a.gain.disconnect();
    if (on) { a.src.connect(a.comp); a.comp.connect(a.gain); a.gain.connect(a.ctx.destination); } else a.src.connect(a.ctx.destination);
    if (a.ctx.state === 'suspended') a.ctx.resume();
  } catch (e) { toast('Night mode isn’t available here: ' + e.message); }
}

// ---------------- 5. subtitles: find online, timing ----------------
function showingTrack() { for (const t of video.textTracks) if (t.mode === 'showing') return t; return null; }
// The timing fix is one number per video (W.subOffset, seconds; + = later), saved to your account and used by
// every subtitle track of that video, in the built-in player and in VLC (its "subdelay").
function applySubOffset() {
  const want = W.subOffset || 0;
  if (P.mode === 'vlc') { vlcCmd('subdelay', want); return; }
  for (const t of video.textTracks) {
    if (!t.cues || !t.cues.length) continue; // not loaded yet: done when it loads
    const d = want - (t._svvOffset || 0); if (!d) continue;
    for (const c of t.cues) { c.startTime = Math.max(0, c.startTime + d); c.endTime = Math.max(0.1, c.endTime + d); }
    t._svvOffset = want;
  }
}
video.textTracks.addEventListener('change', () => setTimeout(applySubOffset, 250));
video.addEventListener('loadedmetadata', () => setTimeout(applySubOffset, 500));
document.addEventListener('load', e => { if (e.target.tagName === 'TRACK') setTimeout(applySubOffset, 50); }, true);
let subSaveT;
function shiftSubs(delta) {
  if (!state.current) return;
  if (P.mode !== 'vlc' && !showingTrack()) return toast('Turn on subtitles first.');
  W.subOffset = Math.round(((W.subOffset || 0) + delta) * 100) / 100;
  applySubOffset();
  const o = W.subOffset;
  toast(`Subtitles ${o === 0 ? 'back in sync' : `${o > 0 ? 'later' : 'earlier'} by ${Math.abs(o).toFixed(2)} s`} (remembered for this video)`);
  const id = state.current.id;
  clearTimeout(subSaveT); subSaveT = setTimeout(() => api(`/api/videos/${id}/viewprefs`, { method: 'PUT', body: { subOffset: o } }).catch(() => {}), 800);
}
function resetSubShift() { if (W.subOffset) shiftSubs(-W.subOffset); }

// ---- dual subtitles: a second track drawn at the top of the picture (the main one stays at the bottom) ----
const sub2Box = el('div', { class: 'w-sub2 hidden', 'aria-live': 'off' });
$('.stage').append(sub2Box);
let sub2Track = null;
function drawSub2() {
  const cues = sub2Track?.activeCues ? [...sub2Track.activeCues] : [];
  sub2Box.replaceChildren(...cues.map(c => el('div', { text: c.text.replace(/<[^>]+>/g, '') })));
  sub2Box.classList.toggle('hidden', !cues.length);
}
function setSecondSub(idx, quiet) {
  if (sub2Track) { sub2Track.removeEventListener('cuechange', drawSub2); if (sub2Track.mode === 'hidden') sub2Track.mode = 'disabled'; }
  sub2Track = null; W.sub2 = null; drawSub2();
  if (idx == null || !video.textTracks[idx]) { if (!quiet && idx === null) toast('Second subtitles off'); return; }
  const t = video.textTracks[idx];
  if (t.mode === 'showing') return toast('That one is already the main subtitles.');
  t.mode = 'hidden'; // loads its cues without drawing them; we draw them ourselves
  t.addEventListener('cuechange', drawSub2);
  sub2Track = t; W.sub2 = idx; drawSub2();
  if (!quiet) toast(`Second subtitles: ${t.label || t.language || 'track ' + (idx + 1)}`);
}

// ---- subtitle style (Settings → Subtitle style): size, colour, background, font, position; applies to both tracks ----
const SUB_STYLE_DEFAULT = { color: '#ffffff', bg: 0.55, font: 'system', size: 100, raise: 0 };
function subStyle() { return { ...SUB_STYLE_DEFAULT, ...store.get('subStyle', {}) }; }
function applySubStyle() {
  const s = subStyle();
  const font = { system: 'system-ui, sans-serif', serif: 'Georgia, serif', mono: 'Consolas, monospace', rounded: '"Segoe UI Rounded", "Arial Rounded MT Bold", sans-serif' }[s.font] || 'system-ui, sans-serif';
  let tag = document.getElementById('wSubStyle');
  if (!tag) document.head.append(tag = el('style', { id: 'wSubStyle' }));
  tag.textContent = `
    #video::cue { color: ${s.color}; background: rgba(0,0,0,${s.bg}); font-family: ${font}; font-size: ${s.size}%; }
    .w-sub2 > div { color: ${s.color}; background: rgba(0,0,0,${s.bg}); font-family: ${font}; font-size: ${Math.round(s.size * 0.22)}px; }
    #video::-webkit-media-text-track-display { transform: translateY(-${s.raise}vh); }`;
}
applySubStyle();
// subtitles in your language, downloaded by themselves when a video has none (Settings → Subtitle style)
async function autoSubtitles(v) {
  if (!store.get('autoSubs', false) || !state.opensubsKey) return;
  const x = extrasCache.get(v.id); if (!x || x.subs?.length) return;
  const langs = store.get('subLangs', '') || prefs.subLang || 'en';
  try {
    const r = await api(`/api/videos/${v.id}/opensubs?langs=${encodeURIComponent(langs)}`);
    const pick = r.results.find(s => s.exact && !s.hearing) || r.results.find(s => !s.hearing) || r.results[0];
    if (!pick || state.current !== v) return;
    await api(`/api/videos/${v.id}/opensubs`, { method: 'POST', body: { fileId: pick.fileId, lang: pick.lang } });
    extrasCache.delete(v.id);
    if (state.current === v && isPlaying()) { await _wPlaybackStart(v); setSubtitle(video.textTracks.length - 1); toast(`Subtitles found online (${pick.lang.toUpperCase()})`); }
  } catch {}
}
async function findSubtitles() {
  const v = state.current; if (!v) return;
  const results = el('div', { class: 'match-results' }, el('p', { class: 'muted', text: 'Searching OpenSubtitles…' }));
  const q = el('input', { value: v.parsed.show || v.parsed.title || v.title, placeholder: 'Title' });
  const langs = el('input', { class: 'small-input', value: store.get('subLangs', '') || (prefs.subLang || 'en'), title: 'Languages, e.g. en or en,es', style: 'max-width:90px' });
  const search = async () => {
    results.replaceChildren(el('p', { class: 'muted', text: 'Searching OpenSubtitles…' }));
    store.set('subLangs', langs.value.trim());
    try {
      const r = await api(`/api/videos/${v.id}/opensubs?q=${encodeURIComponent(q.value)}&langs=${encodeURIComponent(langs.value)}`);
      results.replaceChildren(...(r.results.length ? r.results.map(x => el('div', { class: 'w-sub-row' },
        el('div', {}, el('b', { text: `${x.lang.toUpperCase()} ` }), el('span', { text: x.name }), el('div', { class: 'muted small', text: [x.exact ? '✓ matches this exact file' : null, `${x.downloads.toLocaleString()} downloads`, x.hearing ? 'for the hard of hearing' : null].filter(Boolean).join(' · ') })),
        el('button', { class: 'btn small', type: 'button', text: 'Download', onclick: async e => {
          e.target.disabled = true;
          try {
            await api(`/api/videos/${v.id}/opensubs`, { method: 'POST', body: { fileId: x.fileId, lang: x.lang } });
            extrasCache.delete(v.id); closeModal(); toast('Subtitles downloaded');
            if (state.current === v && isPlaying()) { await onPlaybackStart(v); setSubtitle(video.textTracks.length - 1); }
          } catch (er) { e.target.disabled = false; toast(er.message); }
        } }))) : [el('p', { class: 'muted', text: 'Nothing found. Try a shorter title or another language.' })]));
    } catch (e) {
      results.replaceChildren(el('p', { class: 'error', text: e.message }));
      if (e.data?.needsKey && isAdminUser()) results.append(el('button', { class: 'btn small', type: 'button', text: 'Open Settings', onclick: () => { closeModal(); openSettings().then(() => document.getElementById('wSubsSection')?.scrollIntoView()); } }));
    }
  };
  modal('Find subtitles online', el('form', { class: 'row', onsubmit: e => { e.preventDefault(); search(); } }, q, langs, el('button', { class: 'btn primary', text: 'Search' })),
    el('p', { class: 'muted small', text: 'From OpenSubtitles.com. Results that match this exact file are listed first.' }), results);
  search();
}

// ---------------- 6. seek-bar previews ----------------
const scrub = el('div', { class: 'w-scrub hidden', title: '' }, el('div', { class: 'w-scrub-fill' }));
const preview = el('div', { class: 'w-preview hidden' }, el('div', { class: 'w-preview-img' }), el('span', { class: 'w-preview-time' }));
$('.stage').append(scrub, preview);
async function loadStoryboard(v) {
  W.sb = null;
  if (!state.tools.ffmpeg || !v.duration) return;
  try {
    let info = await api(`/api/videos/${v.id}/storyboard`);
    if (info.building) info = await api(`/api/videos/${v.id}/storyboard?wait=1`);
    if (state.current === v && info.sheets) W.sb = { ...info, id: v.id };
  } catch {}
}
function showPreview(frac, x, anchorRect) {
  const d = pDuration(); if (!d) return;
  const t = Math.max(0, Math.min(d, frac * d));
  const sb = W.sb, img = preview.firstChild;
  preview.querySelector('.w-preview-time').textContent = fmtTime(t) || '0:00';
  if (sb && sb.id === state.current?.id) {
    const i = Math.min(sb.count - 1, Math.floor(t / sb.interval)), per = sb.cols * sb.rows;
    const sheet = Math.floor(i / per) + 1, k = i % per;
    img.style.cssText = `width:${sb.width}px;height:${sb.height}px;background-image:url(/storyboard/${sb.id}/sheet-${sheet}.jpg);background-position:-${(k % sb.cols) * sb.width}px -${Math.floor(k / sb.cols) * sb.height}px`;
    img.classList.remove('hidden');
  } else img.classList.add('hidden');
  const stage = $('.stage').getBoundingClientRect();
  const w = sb ? sb.width : 60;
  preview.style.left = `${Math.max(4, Math.min(stage.width - w - 4, x - stage.left - w / 2))}px`;
  preview.style.bottom = `${stage.bottom - anchorRect.top + 6}px`;
  preview.classList.remove('hidden');
}
const hidePreview = () => preview.classList.add('hidden');
// our own thin timeline above the browser's controls (they can't show previews), used in the built-in player
scrub.addEventListener('mousemove', e => { const r = scrub.getBoundingClientRect(); showPreview((e.clientX - r.left) / r.width, e.clientX, r); });
scrub.addEventListener('mouseleave', hidePreview);
scrub.addEventListener('click', e => { const r = scrub.getBoundingClientRect(); pSeek((e.clientX - r.left) / r.width * pDuration()); });
video.addEventListener('timeupdate', () => { const d = pDuration(); scrub.firstChild.style.width = d ? `${Math.min(100, pTime() / d * 100)}%` : '0'; });
// the VLC control bar's own slider
$('#pbSeek').addEventListener('mousemove', e => { const r = e.target.getBoundingClientRect(); showPreview((e.clientX - r.left) / r.width, e.clientX, r); });
$('#pbSeek').addEventListener('mouseleave', hidePreview);

// ---------------- 7. sleep timer, frame step, zoom / black bars ----------------
function setSleep(kind) {
  clearInterval(W.sleep?.timer); W.sleep = null;
  if (kind) {
    W.sleep = { kind, until: kind === 'end' ? null : Date.now() + kind * 60000, startVol: null };
    W.sleep.timer = setInterval(tickSleep, 1000);
    toast(kind === 'end' ? 'Stops at the end of this video' : `Stops in ${kind} minutes`);
  } else { toast('Sleep timer off'); sleepDim.classList.add('hidden'); }
  renderSleepChip();
}
const sleepDim = el('div', { class: 'w-dim hidden' });
$('.stage').append(sleepDim);
function tickSleep() {
  const s = W.sleep; if (!s) return;
  if (s.kind === 'end') { if (P.mode === 'vlc' && pEnded()) sleepNow(); return renderSleepChip(); } // VLC has no 'ended' event
  const left = s.until - Date.now();
  // the last minute: the picture dims; the last 10 seconds: the sound fades out (every engine)
  sleepDim.classList.toggle('hidden', !(left <= 60000 && left > 0));
  if (left <= 60000 && left > 0) sleepDim.style.opacity = String(Math.min(0.65, (60000 - left) / 60000 * 0.65));
  if (left <= 10000 && left > 0) { if (s.startVol == null) s.startVol = P.mode === 'vlc' ? P.volume : video.volume; const vol = s.startVol * Math.max(0, left / 10000); if (P.mode === 'vlc') vlcCmd('volume', Math.round(vol * 256)); else video.volume = vol; }
  if (left <= 0) sleepNow();
  renderSleepChip();
}
function sleepNow() {
  const s = W.sleep; if (!s) return;
  clearInterval(s.timer); W.sleep = null; renderSleepChip();
  pPause(); sleepDim.classList.add('hidden');
  if (s.startVol != null) setTimeout(() => { if (P.mode === 'vlc') vlcCmd('volume', Math.round(s.startVol * 256)); else video.volume = s.startVol; }, 500);
  savePosition(true);
  toast('Sleep timer: paused. Sleep well!');
}
function renderSleepChip() {
  const s = W.sleep;
  sleepChip.classList.toggle('hidden', !s);
  if (s) sleepChip.textContent = s.kind === 'end' ? '⏾ end' : `⏾ ${Math.max(0, Math.ceil((s.until - Date.now()) / 60000))}m`;
}
video.addEventListener('ended', () => { if (W.sleep?.kind === 'end') sleepNow(); });
function frameStep(dir) {
  if (P.mode !== 'native') return toast('Frame stepping works in the built-in player.');
  pPause();
  video.currentTime = Math.max(0, Math.min(video.duration || 1e9, video.currentTime + dir / W.fps));
}
// measure the frame rate while playing (for frame steps)
if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
  let lastMT = null, samples = [];
  const onFrame = (now, md) => {
    if (lastMT != null && !video.paused) { const dt = md.mediaTime - lastMT; if (dt > 0.005 && dt < 0.2) { samples.push(dt); if (samples.length > 30) samples.shift(); const avg = samples.reduce((a, b) => a + b, 0) / samples.length; W.fps = Math.round(1 / avg) || 30; } }
    lastMT = md.mediaTime; video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
  video.addEventListener('loadstart', () => { lastMT = null; samples = []; });
}
// zoom is remembered per show (or per movie / video)
const zoomKey = v => v ? (v.groupKey && state.groups.get(v.groupKey)?.type === 'show' ? 'g:' + v.groupKey : 'v:' + v.id) : '';
const savedZoom = v => (store.get('zoomBy', {})[zoomKey(v)]) || 'fit';
function rememberZoom(mode) {
  const k = zoomKey(state.current); if (!k) return;
  const all = store.get('zoomBy', {}); if (mode === 'fit') delete all[k]; else all[k] = mode;
  const keys = Object.keys(all); if (keys.length > 500) delete all[keys[0]];
  store.set('zoomBy', all);
}
// VLC: picture shape (VLC does the drawing itself, so CSS zoom doesn't apply)
function setVlcAspect(a) { vlcCmd('aspectratio', a); rememberZoom(a ? 'vlc:' + a : 'fit'); toast(a ? `Picture shape ${a}` : 'Picture shape as in the file'); }
async function setZoom(mode, quiet) {
  W.zoom = mode; rememberZoom(mode);
  video.style.transform = ''; video.style.objectFit = '';
  if (mode === 'fill') video.style.objectFit = 'cover';
  if (mode === 'bars') {
    const v = state.current; if (!v) return;
    if (!W.crop || W.crop.id !== v.id) {
      toast('Measuring the black bars…');
      try { W.crop = { ...(await api(`/api/videos/${v.id}/crop`)), id: v.id }; } catch (e) { toast(e.message); W.zoom = 'fit'; return; }
    }
    applyCrop();
  }
  if (mode !== 'bars' && !quiet) toast(mode === 'fill' ? 'Picture fills the screen (edges may be cut off)' : 'Whole picture');
}
function applyCrop() {
  const c = W.crop; if (W.zoom !== 'bars' || !c || !c.crop || !video.videoWidth) return;
  const vw = video.videoWidth, vh = video.videoHeight, sx = vw / (c.width || vw), sy = vh / (c.height || vh); // the stream may be scaled
  const cw = c.crop.w * sx, ch = c.crop.h * sy, cx = c.crop.x * sx, cy = c.crop.y * sy;
  if (cw >= vw - 4 && ch >= vh - 4) { toast('This video has no black bars'); return; }
  const r = video.getBoundingClientRect(), s = Math.min(r.width / vw, r.height / vh);
  const z = Math.min(r.width / (cw * s), r.height / (ch * s));
  const dx = (vw / 2 - (cx + cw / 2)) * s, dy = (vh / 2 - (cy + ch / 2)) * s;
  video.style.transform = `scale(${z.toFixed(4)}) translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
  toast('Black bars removed');
}
window.addEventListener('resize', () => { if (W.zoom === 'bars') applyCrop(); });
document.addEventListener('fullscreenchange', () => setTimeout(() => { if (W.zoom === 'bars') applyCrop(); }, 200));

// ---------------- 8. up next ----------------
async function loadUpNext() { try { W.upnext = (await api('/api/upnext')).ids; } catch { W.upnext = []; } updateUpNextNav(); }
async function saveUpNext(ids) {
  W.upnext = [...new Set(ids)];
  updateUpNextNav(); if (state.view === 'upnext') render();
  try { W.upnext = (await api('/api/upnext', { method: 'PUT', body: { ids: W.upnext } })).ids; } catch (e) { toast(e.message); }
}
function addToUpNext(v, first) {
  if (W.upnext.includes(v.id)) return toast('Already in Up next');
  saveUpNext(first ? [v.id, ...W.upnext] : [...W.upnext, v.id]);
  toast(first ? `“${v.title}” plays next` : `Added “${v.title}” to Up next (${W.upnext.length})`);
}
function playUpNext(startId, shuffle) {
  let ids = W.upnext.filter(id => state.byId.has(id));
  if (!ids.length) return toast('Up next is empty');
  if (shuffle) { for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; } saveUpNext(ids); }
  state.queue = ids; W.fromUpNext = true;
  openPlayer(state.byId.get(startId && ids.includes(startId) ? startId : ids[0]), true);
}
// option: when an episode finishes (from anywhere), its next episode goes on Up next by itself
function autoAddNextEpisode() {
  const cur = state.current; if (!cur || !store.get('autoUpNext', false)) return;
  const g = cur.groupKey && state.groups.get(cur.groupKey); if (!g || g.type !== 'show') return;
  const eps = [...g.items].sort(episodeOrder), next = eps[eps.indexOf(eps.find(x => x.id === cur.id)) + 1];
  if (next && !W.upnext.includes(next.id) && !isWatchedV(next)) { saveUpNext([...W.upnext.filter(id => id !== cur.id), next.id]); toast(`Added ${epCode(next)} to Up next`); }
}
video.addEventListener('ended', autoAddNextEpisode);
// when a video from Up next finishes: take it off the list and play the next one
video.addEventListener('ended', () => {
  if (!W.fromUpNext || !state.current || W.sleep?.kind === 'end') return;
  const cur = state.current, i = state.queue.indexOf(cur.id), next = state.byId.get(state.queue[i + 1]);
  saveUpNext(W.upnext.filter(id => id !== cur.id));
  if (next && !(next.groupKey && next.groupKey === cur.groupKey)) { toast(`Up next: ${next.title}`); setTimeout(() => step(1), 1500); } // same show: app.js already moves on
});
function updateUpNextNav() {
  const nav = $('#views'); if (!nav) return;
  let a = nav.querySelector('[data-upnext]');
  if (!a) {
    a = el('a', { 'data-upnext': '1', onclick: () => { state.view = 'upnext'; state.group = null; state.folder = null; closeSidebar(); render(); } },
      el('span', { text: '📋 Up next' }), el('span', { class: 'count' }));
    const before = [...nav.children].find(x => /Library stats|Saved on this device/.test(x.textContent));
    nav.insertBefore(a, before || null);
  }
  a.classList.toggle('active', state.view === 'upnext' && !state.folder);
  a.querySelector('.count').textContent = W.upnext.length || '';
}
function upNextView() {
  const items = W.upnext.map(id => state.byId.get(id)).filter(Boolean);
  const move = (i, d) => { const ids = [...W.upnext]; const [x] = ids.splice(i, 1); ids.splice(Math.max(0, Math.min(ids.length, i + d)), 0, x); saveUpNext(ids); };
  return el('div', { class: 'device-view w-upnext' },
    el('div', { class: 'section-head' }, el('h3', { text: 'Up next' }),
      items.length ? el('div', { class: 'row-btns' },
        el('button', { class: 'btn primary small', type: 'button', text: '▶ Play all', onclick: () => playUpNext() }),
        el('button', { class: 'btn small', type: 'button', text: '🔀 Shuffle', onclick: () => playUpNext(null, true) }),
        el('button', { class: 'btn ghost small', type: 'button', text: 'Clear', onclick: () => { if (confirm('Empty Up next?')) saveUpNext([]); } })) : null),
    el('p', { class: 'muted small', text: 'Your own play list: add videos from their details screen (＋ Up next). Each one leaves the list when it has played. It follows you to your other devices.' }),
    ...(items.length ? items.map((v, i) => el('div', { class: 'off-card w-drag', draggable: 'true', 'data-i': i, title: 'Drag to reorder',
      ondragstart: e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); e.currentTarget.classList.add('dragging'); },
      ondragend: e => e.currentTarget.classList.remove('dragging'),
      ondragover: e => { e.preventDefault(); e.currentTarget.classList.add('drop-here'); },
      ondragleave: e => e.currentTarget.classList.remove('drop-here'),
      ondrop: e => { e.preventDefault(); e.currentTarget.classList.remove('drop-here'); const from = +e.dataTransfer.getData('text/plain'); if (Number.isInteger(from) && from !== i) move(from, i - from); } },
      el('div', { class: 'off-thumb' }, v.hasThumb ? el('img', { src: `/thumb/${v.id}`, alt: '' }) : el('span', { text: '🎬' })),
      el('div', { class: 'off-info' }, el('b', { text: `${i + 1}. ${v.title}` }), el('div', { class: 'muted small', text: [v.duration ? fmtTime(v.duration) : null, v.ext.toUpperCase()].filter(Boolean).join(' · ') })),
      el('div', { class: 'off-actions' },
        el('button', { class: 'icon-btn', type: 'button', text: '▶', title: 'Play from here', onclick: () => playUpNext(v.id) }),
        el('button', { class: 'icon-btn', type: 'button', text: '↑', title: 'Move up', disabled: i === 0, onclick: () => move(i, -1) }),
        el('button', { class: 'icon-btn', type: 'button', text: '↓', title: 'Move down', disabled: i === items.length - 1, onclick: () => move(i, 1) }),
        el('button', { class: 'icon-btn', type: 'button', text: '✕', title: 'Remove', onclick: () => saveUpNext(W.upnext.filter(x => x !== v.id)) }))))
      : [el('p', { class: 'muted', text: 'Nothing here yet.' })]));
}

// ---------------- the ⚙ menu ----------------
moreMenu.list.addEventListener('open', () => {
  const v = state.current, list = moreMenu.list;
  const item = (text, fn, opts = {}) => el('button', { type: 'button', text, disabled: opts.disabled, title: opts.title || '', onclick: e => { e.stopPropagation(); if (!opts.keep) closeWMenus(); fn(); if (opts.keep) moreMenu.list.dispatchEvent(new Event('open')); } });
  const head = t => el('div', { class: 'w-head', text: t });
  const nat = nativeLike();
  const tracks = audioTracksNative();
  const parts = [head('Sound')];
  if (tracks) parts.push(...[...tracks].map((t, i) => item(`${t.enabled ? '● ' : '○ '}${t.label || t.language || `Track ${i + 1}`}`, () => { for (let j = 0; j < tracks.length; j++) tracks[j].enabled = j === i; toast(`Audio: ${t.label || t.language || `track ${i + 1}`}`); })));
  else if (P.mode === 'vlc') parts.push(el('p', { class: 'muted small w-note', text: 'Pick the audio track in the bar under the video.' }));
  else if ((extrasCache.get(v?.id)?.audio?.length || 0) > 1) parts.push(state.tools.vlc ? item('Choose audio track (plays through VLC)…', () => startEngine(canEmbed() ? 'vlc' : 'transcode', pTime())) : el('p', { class: 'muted small w-note', text: 'This file has several audio tracks. Install VLC to switch between them.' }));
  const vlc = P.mode === 'vlc';
  parts.push(item(`${store.get('nightMode', false) ? '☑' : '☐'} Night mode (evens out loud and quiet parts)${vlc ? ' — restarts VLC' : ''}`, () => { setNightMode(!store.get('nightMode', false)); toast(store.get('nightMode', false) ? 'Night mode on' : 'Night mode off'); }, { keep: !vlc }));
  parts.push(head('Subtitles'));
  parts.push(item('🔎 Find subtitles online…', findSubtitles));
  parts.push(el('div', { class: 'w-row' },
    item('⟵ Earlier (G)', () => shiftSubs(-0.25), { keep: true }),
    item(W.subOffset ? `Reset (${W.subOffset > 0 ? '+' : ''}${W.subOffset.toFixed(2)} s)` : 'Reset', resetSubShift, { keep: true, disabled: !W.subOffset }),
    item('Later (H) ⟶', () => shiftSubs(0.25), { keep: true })));
  if (nat && video.textTracks.length > 1) { // dual subtitles: a second language at the top of the picture
    parts.push(el('div', { class: 'w-row' }, el('span', { class: 'muted small w-note', text: 'Second subtitles:' }),
      item(W.sub2 == null ? '● Off' : 'Off', () => setSecondSub(null)),
      ...[...video.textTracks].map((t, i) => item(`${W.sub2 === i ? '● ' : ''}${t.label || t.language || `Track ${i + 1}`}`, () => setSecondSub(i), { disabled: t.mode === 'showing' }))));
  }
  parts.push(head('Sleep timer'));
  parts.push(el('div', { class: 'w-row' }, ...[15, 30, 45, 60, 90].map(n => item(`${n}m`, () => setSleep(n))), item('End', () => setSleep('end')), W.sleep ? item('Off', () => setSleep(null)) : null));
  parts.push(head('Picture'));
  if (vlc) parts.push(el('div', { class: 'w-row' }, ...[['', 'As in the file'], ['16:9', '16:9'], ['4:3', '4:3'], ['2.35:1', '2.35:1 (cinema)']].map(([a, label]) => item(label, () => setVlcAspect(a)))));
  else parts.push(el('div', { class: 'w-row' },
    item(`${W.zoom === 'fit' ? '● ' : ''}Whole picture`, () => setZoom('fit'), { disabled: !nat }),
    item(`${W.zoom === 'fill' ? '● ' : ''}Fill screen`, () => setZoom('fill'), { disabled: !nat }),
    item(`${W.zoom === 'bars' ? '● ' : ''}Remove black bars`, () => setZoom('bars'), { disabled: !nat || !state.tools.ffmpeg, title: state.tools.ffmpeg ? '' : 'Needs ffmpeg' })));
  parts.push(el('p', { class: 'muted small w-note', text: 'Remembered for this show (or movie).' }));
  parts.push(el('div', { class: 'w-row' }, item('◀ Frame (,)', () => frameStep(-1), { disabled: P.mode !== 'native', keep: true }), item('Frame (.) ▶', () => frameStep(1), { disabled: P.mode !== 'native', keep: true })));
  parts.push(head('Up next'));
  if (v) parts.push(item(W.upnext.includes(v.id) ? '✓ In Up next' : '＋ Add this video to Up next', () => addToUpNext(v), { disabled: W.upnext.includes(v.id) }));
  parts.push(item(`${store.get('autoUpNext', false) ? '☑' : '☐'} When an episode ends, add the next one`, () => { store.set('autoUpNext', !store.get('autoUpNext', false)); }, { keep: true }));
  parts.push(item(`📋 Show Up next (${W.upnext.length})`, () => { closePlayer(); state.view = 'upnext'; render(); }));
  list.replaceChildren(...parts.filter(Boolean));
});

// keyboard: , . frame step · G H subtitle timing (as in VLC)
document.addEventListener('keydown', e => {
  if (!isPlaying() || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === ',') { e.preventDefault(); frameStep(-1); }
  else if (e.key === '.') { e.preventDefault(); frameStep(1); }
  else if (e.key === 'g') shiftSubs(-0.25);
  else if (e.key === 'h') shiftSubs(0.25);
});

// ---------------- hooks into the existing app ----------------
const _wPlaybackStart = onPlaybackStart;
onPlaybackStart = async function (v) {
  const r = await _wPlaybackStart(v);
  W.crop = W.crop?.id === v.id ? W.crop : null;
  scrub.classList.toggle('hidden', P.mode !== 'native');
  addIntroDetectItem();
  loadStoryboard(v);
  if (store.get('nightMode', false) && P.mode !== 'vlc') setNightMode(true);
  // remembered per show / movie: zoom (or VLC picture shape) and the subtitle timing (from your account)
  const z = savedZoom(v);
  if (P.mode === 'vlc') { W.zoom = 'fit'; if (z.startsWith('vlc:')) setTimeout(() => vlcCmd('aspectratio', z.slice(4)), 1500); }
  else if (z !== 'fit' && !z.startsWith('vlc:') && nativeLike()) { W.zoom = z; video.addEventListener('loadedmetadata', () => setZoom(z, true), { once: true }); }
  else { W.zoom = 'fit'; video.style.transform = ''; video.style.objectFit = ''; }
  W.subOffset = 0; setSecondSub(null, true);
  api(`/api/videos/${v.id}/viewprefs`).then(r => { if (state.current === v) { W.subOffset = r.subOffset || 0; if (W.subOffset) setTimeout(applySubOffset, P.mode === 'vlc' ? 2000 : 300); } }).catch(() => {});
  autoSubtitles(v);
  if (!state.queue.every(id => W.upnext.includes(id)) || !state.queue.includes(v.id)) W.fromUpNext = false;
  return r;
};
const _wPlaybackStop = onPlaybackStop;
onPlaybackStop = function () {
  _wPlaybackStop();
  hidePreview(); scrub.classList.add('hidden');
  if (W.party && !isPlaying()) { /* stay in the room while switching videos */ }
};
const _wCloseSidebarRender = renderSidebar;
renderSidebar = function (...a) { const r = _wCloseSidebarRender.apply(this, a); updateUpNextNav(); return r; };
const _wSpecial = renderSpecialView;
renderSpecialView = function () {
  if (state.view === 'upnext') {
    $('#empty').classList.add('hidden'); state.list = [];
    $('#grid').className = 'stats-wrap'; $('#grid').append(upNextView());
    return true;
  }
  return _wSpecial();
};
const _wDetailsExtras = renderDetailsExtras;
renderDetailsExtras = function (v) {
  _wDetailsExtras(v);
  const acts = document.querySelector('#detailsHero .d-actions');
  if (acts && !acts.querySelector('.w-upnext-btn')) acts.append(el('button', { class: 'btn big w-upnext-btn', type: 'button', title: 'Add to your Up next list', onclick: () => addToUpNext(state.current) }));
  const b = acts?.querySelector('.w-upnext-btn');
  if (b) { const inList = W.upnext.includes(v.id); b.textContent = inList ? '✓ Up next' : '＋ Up next'; b.disabled = inList; }
};
const _wConnect = connectEvents;
connectEvents = function () {
  const had = !!events;
  _wConnect();
  if (had || !events) return;
  events.addEventListener('party', e => {
    const d = JSON.parse(e.data); if (!W.party || d.code !== W.party.code) return;
    W.party = d; W.partyAt = Date.now(); renderPartyChip();
    if (d.event === 'joined') toast(`${d.who} joined the room`);
    else if (d.event === 'left') toast(`${d.who} left the room`);
    else if (d.event === 'host') toast(d.host === myDeviceId() ? 'You are the host now' : `${d.who} is the host now`);
    else if (d.event === 'settings') toast(d.hostOnly ? 'Only the host controls playback now' : 'Everyone can control playback now');
    else if (d.event === 'state') applyPartyState(d);
  });
  events.addEventListener('party-react', e => { if (W.party) { const d = JSON.parse(e.data); showReaction(d.emoji, d.who); } });
  events.addEventListener('party-chat', e => {
    if (!W.party) return;
    const m = JSON.parse(e.data);
    W.party.chat = [...(W.party.chat || []), m].slice(-40);
    const log = document.querySelector('#wPartyMenu .w-chat-log');
    if (log) { log.append(chatLine(m)); while (log.childElementCount > 8) log.firstChild.remove(); }
    if (m.user !== state.user || !log || partyMenu.list.classList.contains('hidden')) toast(`💬 ${m.who}: ${m.text}`);
  });
  events.addEventListener('handoff', e => showHandoff(JSON.parse(e.data)));
  events.addEventListener('upnext', e => { W.upnext = JSON.parse(e.data).ids || []; updateUpNextNav(); if (state.view === 'upnext') render(); });
  events.addEventListener('introdetect', e => {
    const d = JSON.parse(e.data);
    if (d.done) {
      for (const [id, mk] of Object.entries(d.marks || {})) { const x = state.byId.get(id); if (x) x.marks = mk; if (state.current?.id === id) state.current.marks = mk; }
      toast(`Intros/credits found in ${d.found} of ${d.total} episodes. “Skip intro” now appears at the right moment.`);
    } else if (d.error) toast('Finding intros failed: ' + d.error);
  });
  events.addEventListener('diskwarn', e => { if (!isAdminUser()) return; const d = JSON.parse(e.data); toast(`Drive nearly full: ${d.drives.map(x => `${x.drive} (${fmtSize(x.free)} free)`).join(', ')}`); });
  events.addEventListener('open', () => { if (W.party) api(`/api/party/${W.party.code}/join`, { method: 'POST', body: { clientId: myDeviceId() } }).then(setParty).catch(() => { W.party = null; renderPartyChip(); }); });
};
const _wAppStart = onAppStart;
onAppStart = async function () {
  await _wAppStart();
  loadUpNext();
  api('/api/opensubs').then(r => { state.opensubsKey = r.hasKey; }).catch(() => {});
  const m = /#party=([A-Z0-9]{5})/i.exec(location.hash);
  if (m) { history.replaceState(null, '', location.pathname); setTimeout(() => { if (confirm(`Join watch-together room ${m[1].toUpperCase()}?`)) joinParty(m[1]); }, 800); }
};
// (closing the app leaves the room by itself: the server notices the device's live connection close)

// ---------------- Settings → Subtitle style (per device) ----------------
const subStyleBox = el('section', { id: 'wSubStyleSection', class: 'm-section' }, el('h3', { text: 'Subtitle style' }));
(function injectSubStyle() {
  const hs = [...document.querySelectorAll('#settings h3')];
  const play = hs.find(h => /^Playback$/.test(h.textContent.trim()));
  const after = play ? hs[hs.indexOf(play) + 1] : null; // just after the Playback section
  (after?.parentNode || document.querySelector('#settings')).insertBefore(subStyleBox, after || null);
})();
function renderSubStyle() {
  const s = subStyle();
  const set = (k, val) => { store.set('subStyle', { ...subStyle(), [k]: val }); applySubStyle(); renderSubStyle(); };
  const row = (label, input) => el('label', { class: 'field inline w-style-row' }, el('span', { class: 'small', text: label }), input);
  fillEl(subStyleBox, el('h3', { text: 'Subtitle style' }),
    el('div', { class: 'w-style-grid' },
      row('Text size', el('input', { type: 'range', min: 60, max: 200, step: 10, value: s.size, oninput: e => set('size', +e.target.value) })),
      row('Colour', el('input', { type: 'color', value: s.color, onchange: e => set('color', e.target.value) })),
      row('Background', el('input', { type: 'range', min: 0, max: 1, step: 0.05, value: s.bg, oninput: e => set('bg', +e.target.value) })),
      row('Font', el('select', { class: 'small-select', onchange: e => set('font', e.target.value) }, ...[['system', 'Standard'], ['rounded', 'Rounded'], ['serif', 'Serif'], ['mono', 'Typewriter']].map(([k, t]) => el('option', { value: k, text: t, selected: s.font === k })))),
      row('Raise', el('input', { type: 'range', min: 0, max: 25, step: 1, value: s.raise, title: 'Move the subtitles up from the bottom edge', oninput: e => set('raise', +e.target.value) }))),
    el('div', { class: 'w-sub-preview', style: '' }, el('span', { text: 'This is how subtitles will look.' })),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: store.get('autoSubs', false), onchange: e => store.set('autoSubs', e.target.checked) }),
      ' Download subtitles in my language by themselves when a video has none'),
    el('p', { class: 'muted small', text: `Languages: ${store.get('subLangs', '') || prefs.subLang || 'en'} (change them in “Find subtitles online”). Needs an OpenSubtitles key (an admin adds it in Settings → Movie & show info). These choices are kept on this device.` }),
    el('button', { class: 'btn ghost small', type: 'button', text: 'Reset style', onclick: () => { store.set('subStyle', {}); applySubStyle(); renderSubStyle(); } }));
  const pv = subStyleBox.querySelector('.w-sub-preview span'), font = getComputedStyle(document.documentElement);
  void font;
  pv.style.cssText = `color:${s.color};background:rgba(0,0,0,${s.bg});font-size:${Math.round(s.size * 0.18)}px;font-family:${{ system: 'system-ui, sans-serif', serif: 'Georgia, serif', mono: 'Consolas, monospace', rounded: '"Segoe UI Rounded", sans-serif' }[s.font]}`;
}
const _wOpenSettings = openSettings;
openSettings = async function (...a) { const r = await _wOpenSettings.apply(this, a); renderSubStyle(); return r; };
