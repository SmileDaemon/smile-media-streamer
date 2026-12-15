'use strict';
// One running copy per Windows account, across ALL copies of the app (installed, portable, a second install,
// running from source). Electron's own single-instance lock only covers copies that share a profile folder,
// and each copy keeps its profile in its own data folder, so on its own it would let several copies run.
//
// How it works: the first copy listens on a named pipe (a local socket elsewhere). A copy that starts later
// connects to it, hands over its command line (so "Open with" still plays the file in the running copy),
// gets back the running copy's details, and quits. The pipe disappears with the process, even after a crash,
// so a stale lock can't block the app from starting.
const net = require('net');
const os = require('os');
const path = require('path');

const user = (() => { try { return os.userInfo().username; } catch { return process.env.USERNAME || 'user'; } })();
// SVV_INSTANCE_TAG: tests only (tools/test-server-mode.js), so a copy run from source never talks to the installed app
const tag = (process.env.SVV_INSTANCE_TAG ? 'svv-test-' + process.env.SVV_INSTANCE_TAG : 'smile-video-viewer-' + user).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
const PIPE = process.platform === 'win32' ? `\\\\.\\pipe\\${tag}` : path.join(os.tmpdir(), `${tag}.sock`);

function readLine(sock, cb) {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', d => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i >= 0) { const line = buf.slice(0, i); buf = ''; let msg = null; try { msg = JSON.parse(line); } catch {} cb(msg); }
  });
}

// Ask a running copy to take over. Resolves with its reply, or null when no copy is running.
function tryHandOff(hello, timeout = 3000) {
  return new Promise(resolve => {
    const sock = net.connect(PIPE);
    const done = v => { clearTimeout(t); sock.destroy(); resolve(v); };
    const t = setTimeout(() => done({ running: true, unresponsive: true }), timeout); // connected but no answer: still running
    sock.once('error', () => done(null));
    sock.once('connect', () => { sock.write(JSON.stringify(hello) + '\n'); readLine(sock, reply => done({ running: true, ...(reply || {}) })); });
  });
}

// Resolves { first: true } for the copy that may run, or { first: false, other: {...} } for one that must quit.
// onHello(msg) runs in the first copy whenever another copy starts; its return value is sent back.
async function acquire(hello, onHello) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const other = await tryHandOff(hello);
    if (other) return { first: false, other };
    const server = net.createServer(sock => {
      readLine(sock, msg => {
        let reply = {};
        try { reply = onHello(msg || {}) || {}; } catch {}
        sock.end(JSON.stringify(reply) + '\n');
      });
      sock.on('error', () => {});
    });
    const ok = await new Promise(resolve => {
      server.once('error', e => {
        if (process.platform !== 'win32' && e.code === 'EADDRINUSE') { // leftover socket file from a crash
          try { require('fs').unlinkSync(PIPE); } catch {}
        }
        resolve(false);
      });
      server.listen(PIPE, () => resolve(true));
    });
    if (ok) { server.unref(); return { first: true, server }; }
    // another copy started at the same moment and won: loop and hand off to it
  }
  return { first: false, other: { running: true } };
}

module.exports = { acquire, PIPE };
