'use strict';
// Phone as a remote: every signed-in window (desktop app, Android app, browser) keeps a live-event connection
// (/api/events?device=<id>). This keeps track of which of a user's devices are connected and what each is playing,
// and passes remote-control commands from one of the user's devices to another. Devices only ever see and control
// devices signed in to the same account.

function label(ua = '') {
  if (/SmileVideoViewerAndroid/.test(ua)) {
    const model = (/Android [\d.]+; ([^;)]+?)(?: Build|\))/.exec(ua) || [])[1];
    return { kind: 'phone', name: model && !/^K$/.test(model) ? `Android app (${model.trim()})` : 'Android app' };
  }
  if (/SmileVideoViewerIOS/.test(ua)) return { kind: 'phone', name: /iPad/.test(ua) ? 'iPad app' : 'iPhone app' }; // the iOS app (smile-media-streamer-ios)
  if (/Electron\//.test(ua)) return { kind: 'desktop', name: 'Desktop app' };
  // the iPhone web app (docs/app/, added to the Home Screen): Safari's engine without the Safari/ and CriOS/FxiOS tokens
  if (/iPhone|iPad/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\/|CriOS|FxiOS|EdgiOS|SmileVideoViewer/.test(ua)) return { kind: 'phone', name: /iPad/.test(ua) ? 'iPad web app' : 'iPhone web app' };
  if (/Macintosh/.test(ua) && /AppleWebKit/.test(ua) && !/Safari\/|Chrome\/|Firefox\/|Electron\/|Edg\//.test(ua)) return { kind: 'phone', name: 'Web app on iPad/Mac' }; // an iPad's web app says "Macintosh"
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const osName = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return { kind: /Android|iPhone|iPad|Mobile/.test(ua) ? 'phone' : 'browser', name: osName ? `${browser} on ${osName}` : browser };
}

function createRemote(eventClients) {
  const states = new Map(); // `${user}\n${device}` -> { state, at }
  const send = (res, type, data) => { try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };
  const mine = user => [...eventClients].filter(r => r.svvRemote?.user === user && r.svvRemote.device);

  /** Called when a window opens its live-event connection. */
  function attach(res, req, user, device, customName) {
    if (!device || !/^[a-z0-9-]{6,64}$/i.test(device)) return;
    const l = label(req.headers['user-agent']);
    res.svvRemote = { user, device, kind: l.kind, name: String(customName || '').slice(0, 60) || l.name, since: Date.now() };
    changed(user);
  }
  function detach(res) {
    const r = res.svvRemote; if (!r) return;
    res.svvRemote = null;
    if (!mine(r.user).some(x => x.svvRemote.device === r.device)) states.delete(`${r.user}\n${r.device}`);
    changed(r.user);
  }
  /** The user's connected devices (one entry per device, however many windows it has open). */
  function devices(user) {
    const seen = new Map();
    for (const res of mine(user)) {
      const r = res.svvRemote;
      if (!seen.has(r.device)) seen.set(r.device, { id: r.device, name: r.name, kind: r.kind, since: r.since, state: states.get(`${user}\n${r.device}`)?.state || null });
    }
    return [...seen.values()].sort((a, b) => a.since - b.since);
  }
  function changed(user) { const list = devices(user); for (const res of mine(user)) send(res, 'remote-devices', list); }

  /** A device reports what it's playing; the user's other devices are told. */
  function setState(user, device, state) {
    if (!device) return;
    const clean = state && typeof state === 'object' && JSON.stringify(state).length < 8000 ? state : null;
    states.set(`${user}\n${device}`, { state: clean, at: Date.now() });
    for (const res of mine(user)) if (res.svvRemote.device !== device) send(res, 'remote-state', { device, state: clean });
  }
  /** Pass a command to one of the user's devices. Returns how many of its windows got it. */
  const COMMANDS = new Set(['play', 'pause', 'toggle', 'seek', 'seekBy', 'volume', 'mute', 'next', 'prev', 'subs', 'audio', 'open', 'stop', 'fullscreen']);
  function command(user, from, target, cmd) {
    if (!cmd || !COMMANDS.has(cmd.cmd)) return -1;
    const to = mine(user).filter(r => r.svvRemote.device === target);
    const sender = mine(user).find(r => r.svvRemote.device === from)?.svvRemote.name || 'another device';
    for (const res of to) send(res, 'remote-command', { ...cmd, from: sender });
    return to.length;
  }
  return { attach, detach, devices, setState, command };
}

module.exports = { createRemote, label };
