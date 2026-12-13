'use strict';
// Where the desktop app keeps its data (accounts, tags, history, thumbnails, settings) and Electron's own
// profile (caches, page storage). Everything stays inside the app's own folder, except the login data (users.json +
// the encryption key, a few KB), which the built app keeps in %APPDATA%\Smile Video Viewer (see main.js).
//  - installed app: "<installation folder>\data"
//  - portable .exe: "Smile Video Viewer Data" next to the .exe
//  - from source:   ./data in the project folder
// If the installation folder can't be written to (e.g. installed under Program Files without admin
// rights), the app says so and doesn't start, rather than putting data somewhere else.
const fs = require('fs');
const path = require('path');

function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
    return true;
  } catch { return false; }
}
const hasData = dir => { try { return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0; } catch { return false; } };

// opts: { exeDir, portableDir, isPackaged, sourceDir }
// -> { dir, note } or { dir, error } when the folder can't be written to
function resolveDataDir(opts) {
  const { exeDir, portableDir, isPackaged, sourceDir } = opts;
  if (portableDir) {
    const dir = path.join(portableDir, 'Smile Video Viewer Data');
    let note = null;
    const old = path.join(portableDir, 'Video Browser Data'); // the app's previous name, same folder
    if (!hasData(dir) && hasData(old)) { try { fs.rmSync(dir, { recursive: true, force: true }); fs.renameSync(old, dir); note = `renamed ${old}`; } catch {} }
    return writable(dir) ? { dir, note } : { dir, error: `Smile Media Streamer can't write to its data folder:\n${dir}\n\nMove the portable .exe to a folder you can write to.` };
  }
  if (!isPackaged) return { dir: path.join(sourceDir, 'data'), note: null };
  const dir = path.join(exeDir, 'data');
  return writable(dir) ? { dir, note: null }
    : { dir, error: `Smile Media Streamer keeps all its data inside its installation folder, but it can't write to:\n${dir}\n\nReinstall it in a folder you can write to (for example F:\\SmileVideoViewer or the default location).` };
}

module.exports = { resolveDataDir, writable };
