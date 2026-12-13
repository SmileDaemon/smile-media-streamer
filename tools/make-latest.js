#!/usr/bin/env node
'use strict';
// Writes dist/latest.json for the app's update checker (Settings → Updates).
//   node tools/make-latest.js ["release notes"]
// Publish the dist folder (or copy latest.json + the two .exe files) to the update source:
// a shared/network folder, or a web address. Point Settings → Updates at that location.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const { version } = require(path.join(root, 'package.json'));
const dist = path.join(root, 'dist');
const setup = `SmileMediaStreamer-${version}-setup.exe`;
const portable = `SmileMediaStreamer-${version}-portable.exe`;
for (const f of [setup, portable]) {
  if (!fs.existsSync(path.join(dist, f))) { console.error(`Missing dist/${f} — run "npm run dist" first.`); process.exit(1); }
}
const latest = { version, setup, portable, notes: process.argv[2] || '', released: new Date().toISOString() };
fs.writeFileSync(path.join(dist, 'latest.json'), JSON.stringify(latest, null, 2) + '\n');
console.log(`dist/latest.json -> ${version}`);
