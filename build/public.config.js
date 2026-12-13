'use strict';
// `npm run dist:public`: the installer for the public GitHub release. Same as `npm run dist`, except that
// lib/builtin-keys.json (private API keys) and lib/*.local.json (this PC's own settings, such as the login server address) are left out, so anyone can download it without getting the keys.
// People add their own free keys in Settings, or get the info from a linked PC that has keys.
// Built into dist\public so it never gets mixed up with the private build in dist\.
const base = require('../package.json').build;
module.exports = {
  ...base,
  directories: { ...base.directories, output: 'dist/public' },
  // also not the owner's login server address: strangers' installs would otherwise sign in through the owner's Worker
  files: [...base.files, '!lib/builtin-keys.json', '!lib/*.local.json'],
};
