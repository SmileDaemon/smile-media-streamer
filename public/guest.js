// Guest page: someone opened a guest pass link (…/guest.html#<token>). The token is swapped for a guest cookie
// (POST /api/guest/redeem), then the page lists what the pass allows and plays it. No account, no settings.
(() => {
  const $ = s => document.querySelector(s);
  const h = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) { if (v == null) continue; if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'text') e.textContent = v; else e.setAttribute(k, v); }
    e.append(...kids.filter(Boolean)); return e;
  };
  const fmt = s => { s = Math.round(s); const hh = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60); return hh ? `${hh} h ${mm} min` : `${mm} min`; };
  const msg = t => { $('#guestMsg').textContent = t; $('#guestMsg').classList.toggle('hidden', !t); };
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), credentials: 'same-origin' });

  async function start() {
    const token = location.hash.slice(1);
    if (token) {
      history.replaceState(null, '', location.pathname); // don't leave the pass in the address bar or history
      const r = await post('/api/guest/redeem', { token }).catch(() => null);
      if (!r || !r.ok) { const j = await r?.json().catch(() => ({})); return msg((j && j.error) || 'This guest link didn’t work.'); }
    }
    let me;
    try { const r = await fetch('/api/guest/me', { credentials: 'same-origin' }); if (!r.ok) throw new Error((await r.json()).error); me = await r.json(); }
    catch (e) { return msg(e.message || 'Open your guest link again.'); }
    $('#guestWhat').textContent = `Hi ${me.label}! You can watch until ${new Date(me.expires).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.`;
    $('#guestLeave').classList.remove('hidden');
    if (!me.videos.length) return msg('There’s nothing to watch on this pass right now.');
    msg('');
    $('#guestGrid').replaceChildren(...me.videos.map(v => h('button', { class: 'guest-card', type: 'button', onclick: () => play(v) },
      h('span', { class: 'guest-thumb' }, v.hasThumb ? h('img', { src: `/guest/thumb/${v.id}`, alt: '', loading: 'lazy' }) : h('span', { text: '🎬' })),
      h('span', { class: 'guest-card-title', text: v.title }),
      v.duration ? h('span', { class: 'muted small', text: fmt(v.duration) }) : null)));
    if (me.videos.length === 1) play(me.videos[0]);
    // the pass ends: stop and say so
    setTimeout(() => { $('#guestVideo').pause(); $('#guestPlayer').classList.add('hidden'); $('#guestGrid').replaceChildren(); msg('This guest pass has ended. Thanks for watching!'); }, Math.max(0, me.expires - Date.now()));
  }
  function play(v) {
    const vid = $('#guestVideo');
    vid.src = `/guest/stream/${v.id}`; $('#guestNow').textContent = v.title;
    $('#guestPlayer').classList.remove('hidden'); $('#guestMain').classList.add('hidden');
    vid.play().catch(() => {});
  }
  $('#guestBack').onclick = () => { const vid = $('#guestVideo'); vid.pause(); vid.removeAttribute('src'); vid.load(); $('#guestPlayer').classList.add('hidden'); $('#guestMain').classList.remove('hidden'); };
  $('#guestVideo').addEventListener('error', () => { if ($('#guestVideo').getAttribute('src')) msg('This video can’t be played here.'); });
  $('#guestLeave').onclick = async () => { await post('/api/guest/leave'); location.replace('/guest.html'); };
  start();
})();
