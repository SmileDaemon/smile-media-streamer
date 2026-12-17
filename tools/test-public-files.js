'use strict';
// Checks which lib/ files `npm run dist:public` packs, with electron-builder's own pattern rules (in order, dot files
// included), without building: the login server address (lib/login-server.local.json) must be in, the private API
// keys (lib/builtin-keys.json) and any other *.local.json must stay out.   node tools/test-public-files.js
const path = require('path');
const { Minimatch } = require(require.resolve('minimatch', { paths: [path.dirname(require.resolve('app-builder-lib/package.json'))] }));
const cfg = require('../build/public.config.js');
const patterns = cfg.files.map(p => new Minimatch(p, { dot: true }));
// as app-builder-lib/out/util/filter.js minimatchAll(): a match is only re-tested by exclusions, a miss only by inclusions
const packed = f => { let m = false; for (const p of patterns) { if (m !== p.negate) continue; m = p.match(f); } return m; };
const cases = [
  ['lib/login-server.local.json', true], ['lib/builtin-keys.json', false], ['lib/other.local.json', false],
  ['lib/tmdb.js', true], ['lib/mediadb.js', true], ['lib/builtin-keys.example.json', true], ['server.js', true],
];
let bad = 0;
for (const [f, want] of cases) { const got = packed(f); if (got !== want) bad++; console.log(`${got === want ? 'ok  ' : 'FAIL'} ${f}: ${got ? 'packed' : 'left out'}`); }
console.log(bad ? `${bad} failed` : 'public build files: all checks passed');
process.exit(bad ? 1 : 0);
