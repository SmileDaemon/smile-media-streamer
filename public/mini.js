'use strict';
// Always-on-top mini player. Gets { items:[{id,title,position}], index, time } from the main window.
const $ = s => document.getElementById(s);
const v = $('v');
const api = window.desktop;
let items = [], index = 0, lastSave = 0;

const fmt = s => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = String(s % 60).padStart(2, '0'); return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`; };
const current = () => items[index];

function save(force) {
  const it = current(); if (!it || !v.duration) return;
  if (!force && Date.now() - lastSave < 5000) return;
  lastSave = Date.now();
  const position = v.ended ? v.duration : v.currentTime;
  fetch(`/api/videos/${it.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ position }), keepalive: true }).catch(() => {});
}
function load(i, time) {
  index = i;
  const it = current();
  $('title').textContent = it.title; document.title = it.title;
  $('next').disabled = index >= items.length - 1;
  $('msg').hidden = true;
  v.src = `/stream/${it.id}`;
  v.onloadedmetadata = () => { if (time > 0 && time < v.duration - 1) v.currentTime = time; v.play().catch(() => {}); };
  if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: it.title, artist: 'Smile Media Streamer' });
}

api.onMiniInit(data => { items = data.items || []; load(data.index || 0, data.time || 0); });

v.addEventListener('play', () => { document.body.classList.remove('paused'); $('play').textContent = '⏸'; });
v.addEventListener('pause', () => { document.body.classList.add('paused'); $('play').textContent = '▶'; save(true); });
v.addEventListener('timeupdate', () => {
  $('fill').style.width = v.duration ? `${v.currentTime / v.duration * 100}%` : '0';
  $('time').textContent = `${fmt(v.currentTime)} / ${fmt(v.duration)}`;
  save(false);
});
v.addEventListener('ended', () => { save(true); if (index < items.length - 1) load(index + 1, 0); });
v.addEventListener('error', () => { $('msg').hidden = false; $('msg').textContent = "This file can't be played here."; });
const toggle = () => v.paused ? v.play() : v.pause();
v.addEventListener('click', toggle);
v.addEventListener('dblclick', () => $('expand').click());
$('play').onclick = toggle;
$('next').onclick = () => { save(true); if (index < items.length - 1) load(index + 1, 0); };
$('seek').onclick = e => { const r = e.currentTarget.getBoundingClientRect(); if (v.duration) v.currentTime = (e.clientX - r.left) / r.width * v.duration; };
$('expand').onclick = () => { save(true); api.miniExpand({ id: current()?.id, time: v.currentTime }); };
$('close').onclick = () => { save(true); api.miniClose(); };
window.addEventListener('beforeunload', () => save(true));
document.addEventListener('keydown', e => {
  if (e.key === ' ') { e.preventDefault(); toggle(); }
  else if (e.key === 'ArrowRight') v.currentTime += 5;
  else if (e.key === 'ArrowLeft') v.currentTime -= 5;
  else if (e.key === 'Escape') $('close').click();
});
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => v.play());
  navigator.mediaSession.setActionHandler('pause', () => v.pause());
  navigator.mediaSession.setActionHandler('nexttrack', () => $('next').click());
}
