'use strict';
// Keeps what the server prints (console.log / warn / error) so admins can read it in Settings → Logs,
// without opening files: the last 2000 lines in memory, plus <data>\logs\app.log on disk (1 MB, then
// rotated to app.1.log). Everything stays inside the app's data folder.
const fs = require('fs');
const path = require('path');
const util = require('util');

const MAX_LINES = 2000, MAX_FILE = 1024 * 1024;
const lines = []; // { t, level, text }
let file = null, size = 0, seq = 0;
const listeners = new Set();

function write(level, args) {
  const text = util.format(...args).replace(/\s+$/, '');
  if (!text) return;
  const entry = { n: ++seq, t: Date.now(), level, text: text.slice(0, 4000) };
  lines.push(entry); if (lines.length > MAX_LINES) lines.shift();
  for (const f of listeners) { try { f(entry); } catch {} }
  if (!file) return;
  const line = `${new Date(entry.t).toISOString()} ${level.toUpperCase().padEnd(5)} ${entry.text}\n`;
  try {
    if (size + line.length > MAX_FILE) { fs.renameSync(file, file.replace(/\.log$/, '.1.log')); size = 0; }
    fs.appendFileSync(file, line); size += Buffer.byteLength(line);
  } catch {}
}

let installed = false;
function install(dataDir) {
  if (installed) return; installed = true;
  try {
    const dir = path.join(dataDir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'app.log');
    try { size = fs.statSync(file).size; } catch { size = 0; }
  } catch { file = null; }
  for (const [name, level] of [['log', 'info'], ['info', 'info'], ['warn', 'warn'], ['error', 'error']]) {
    const orig = console[name].bind(console);
    console[name] = (...args) => { orig(...args); write(level, args); };
  }
  process.on('uncaughtException', e => { write('error', [`Uncaught: ${e && e.stack || e}`]); });
  process.on('unhandledRejection', e => { write('error', [`Unhandled promise rejection: ${e && e.stack || e}`]); });
}

// level: 'all' | 'warn' (warnings and errors) | 'error'; q: text filter; after: only lines newer than this number
// area: the "[tag]" a message starts with, e.g. "cast", "tailscale", "ffmpeg" ('' = all)
const areaOf = text => (/^\[([a-z0-9 _-]{2,20})\]/i.exec(text) || [])[1]?.toLowerCase() || '';
function get({ level = 'all', q = '', after = 0, limit = 500, area = '' } = {}) {
  const ql = String(q).toLowerCase(), al = String(area).toLowerCase();
  const out = lines.filter(l => l.n > after
    && (level === 'all' || (level === 'warn' ? l.level !== 'info' : l.level === 'error'))
    && (!al || areaOf(l.text) === al)
    && (!ql || l.text.toLowerCase().includes(ql)));
  const areas = [...new Set(lines.map(l => areaOf(l.text)).filter(Boolean))].sort();
  return { lines: limit ? out.slice(-limit) : [], last: seq, file, areas };
}
const onLine = f => { listeners.add(f); return () => listeners.delete(f); };

module.exports = { install, get, onLine };
