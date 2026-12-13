#!/usr/bin/env node
'use strict';
/*
 * Runs before `npm run dist` (package.json "predist"). It refuses to start a build while another one is running.
 * Two electron-builder runs at once fight over dist\win-unpacked ("EBUSY: resource busy or locked") and both fail.
 *
 * Rebuilds for this project are run by the housekeeping session (routine_Housekeeping), once every change that
 * needs one is finished; other sessions ask for one in their housekeeping request instead of building. This guard
 * is the safety net if two builds start anyway.
 *
 * Windows only (that's what the project builds for); elsewhere it lets the build go ahead. Node stdlib only.
 */
const { spawnSync } = require('child_process');

if (process.platform !== 'win32') process.exit(0);
const ps = spawnSync('powershell', ['-NoProfile', '-Command',
  "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'electron-builder' } | " +
  "ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.CreationDate }"], { encoding: 'utf8' });
if (ps.error) process.exit(0);                                   // can't tell: don't block the build
const others = (ps.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
if (others.length) {
  console.error('\nAnother build is already running (electron-builder, pid ' + others.map(l => l.split('|')[0]).join(', ') + ').');
  console.error('Two builds at once fail with "EBUSY ... dist\\win-unpacked". Wait for it to finish, then build again if it is still needed.');
  console.error('Rebuilds are run by the routine_Housekeeping session; ask for one in a housekeeping request instead.\n');
  process.exit(1);
}
