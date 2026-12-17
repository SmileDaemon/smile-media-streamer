'use strict';
// `npm run dist:public`: the installer for the public GitHub release. Same as `npm run dist`, except that
// lib/builtin-keys.json (private API keys) and lib/*.local.json (this PC's own settings) are left out, so anyone can
// download it without getting the keys. People add their own free keys in Settings, or get the info from a linked PC
// that has keys, or through the login server.
// One exception: lib/login-server.local.json (only the login server's address, no secrets) IS included, so downloads
// sign in through the login server and use its shared movie & show info by default (the owner's decision, 2026-12-17).
// Admins turn it off in Settings → Signing in. electron-builder reads these patterns in order, so the last line
// brings that one file back after the *.local.json exclusion (tools/test-public-files.js checks it).
// Built into dist\public so it never gets mixed up with the private build in dist\.
const base = require('../package.json').build;
module.exports = {
  ...base,
  directories: { ...base.directories, output: 'dist/public' },
  files: [...base.files, '!lib/builtin-keys.json', '!lib/*.local.json', 'lib/login-server.local.json'],
};
