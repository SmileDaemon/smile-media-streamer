'use strict';
// Settings → Other devices (admins): "Always on".
//  - In the desktop app on the PC: "Keep serving when nobody is signed in to Windows". electron/servermode.js does
//    the work; Windows asks for permission and for the password in its own dialogs.
//  - On any device while the PC serves from the background copy (nobody signed in): that it runs, and a button to stop it.
async function renderServerMode() {
  let st; try { st = await api('/api/server-mode'); } catch { return; }
  if (!st?.available || (!st.background && !window.desktop?.isDesktop)) return;
  let box = $('#serverModeBox');
  if (!box) { box = el('div', { id: 'serverModeBox', class: 'server-mode' }); const at = $('#netUrls'); if (!at) return; at.after(box); }
  const msg = el('div', { class: 'muted small', role: 'status' });
  if (st.background) {
    const stop = el('button', { class: 'btn small', type: 'button', text: 'Stop serving in the background' });
    stop.onclick = async () => {
      stop.disabled = true;
      try { await api('/api/server-mode', { method: 'POST', body: { on: false } }); msg.textContent = 'Stopped. The library is offline until someone opens the app on that PC. It won’t start in the background again until Always on is ticked again there.'; }
      catch (e) { stop.disabled = false; msg.textContent = e.message; }
    };
    box.replaceChildren(
      el('h4', { text: 'Always on: running in the background' }),
      el('p', { class: 'muted small', text: `This PC is serving without anyone signed in to Windows${st.since ? ` (since ${new Date(st.since).toLocaleString()})` : ''}, because Always on is ticked in the app there. It stops when someone opens the app on that PC.` }),
      el('div', { class: 'row' }, stop), msg);
    return;
  }
  const cb = el('input', { type: 'checkbox', id: 'serverModeOn' }); cb.checked = !!st.on;
  cb.onchange = async () => {
    const on = cb.checked; cb.disabled = true;
    msg.textContent = on ? (st.paused ? 'Turning it back on…' : 'Windows will ask for permission, then for your Windows password in its own window…') : 'Windows will ask for permission…';
    let r; try { r = await api('/api/server-mode', { method: 'POST', body: { on } }); } catch (e) { r = { ok: false, message: e.message }; }
    cb.disabled = false;
    if (!r?.ok) { cb.checked = !on; msg.textContent = r?.message || 'That didn’t work.'; return; }
    cb.checked = !!r.on; st.paused = !!r.paused;
    msg.textContent = r.on ? 'On. When you quit the app, after you sign out, and after a restart, the library keeps serving in the background without a window.' : 'Off. The library serves only while the app is open.';
  };
  box.replaceChildren(
    el('h4', { text: 'Always on' }),
    el('label', { class: 'check' }, cb, ' Keep serving when nobody is signed in to Windows'),
    el('p', { class: 'muted small', text: `Other devices can keep watching after you quit the app or sign out, and after a restart before anyone signs in. The app runs in the background without a window, as your Windows account (${st.user || 'this account'}). Windows asks for your Windows password in its own window and keeps it itself; this app never sees it. When you open the app, the background copy steps aside. To quit once without it, use Quit completely in the tray icon’s menu: nothing serves in the background until you open the app again. Admins can see it running and stop it here from any device. Video folders on network drives may need saved Windows credentials for that share while nobody is signed in.` }),
    st.paused ? el('p', { class: 'muted small', text: 'It was stopped from another device. Tick the box to turn it back on.' }) : null,
    msg);
}
{
  const sets = openSettings;
  openSettings = async function (...a) { const r = await sets.apply(this, a); if (isAdminUser()) renderServerMode(); return r; };
}
