'use strict';
// node tools/test-builtin-keys.js: built-in API keys must never end up in saved settings, backups or copies.
const assert = require('assert');
const { withBuiltinKeys, status } = require('../lib/builtin-keys');
const KEYS = { tmdbKey: 'DUMMY-tmdb', opensubsKey: 'DUMMY-subs', malClientId: 'DUMMY-mal', comicVineKey: 'DUMMY-cv', trakt: { clientId: 'DUMMY-a', clientSecret: 'DUMMY-b' } };
const clean = (o, what) => assert(!JSON.stringify(o).includes('DUMMY'), what + ' leaks a built-in key');

for (const v of ['', '   ', null, undefined, 'MISSING']) {
  const blank = () => { const o = { dirs: ['x'] }; if (v !== 'MISSING') for (const k of Object.keys(KEYS)) o[k] = v; return o; };
  const label = JSON.stringify(v) + ': ';
  const everywhere = (c, when) => {
    clean(c, label + when + ' save'); clean(c.toJSON(), label + when + ' toJSON'); clean({ ...c }, label + when + ' spread'); clean(Object.assign({}, c), label + when + ' assign');
    clean({ data: { config: c } }, label + when + ' backup'); clean(Object.entries(c), label + when + ' entries');
    for (const k of Object.keys(KEYS)) assert.strictEqual(c[k], KEYS[k], label + when + ' ' + k + ' should read as built-in');
  };
  const c = withBuiltinKeys(blank(), KEYS); everywhere(c, 'loaded');
  Object.assign(c, blank()); for (const k of Object.keys(KEYS)) if (v !== 'MISSING') c[k] = v; everywhere(c, 'set');
  // restore, the way server.js does it
  for (const k of Object.keys(c)) delete c[k]; Object.assign(c, blank()); everywhere(c, 'restored');
  if (v !== 'MISSING') { Object.defineProperty(c, 'tmdbKey', { value: v, writable: true, enumerable: true, configurable: true }); everywhere(c, 'defined'); }
}
// a person's own key wins, is saved, and removing it goes back to the built-in one
const c = withBuiltinKeys({}, KEYS); c.tmdbKey = 'mine';
assert.strictEqual(c.tmdbKey, 'mine'); assert.deepStrictEqual(JSON.parse(JSON.stringify(c)), { tmdbKey: 'mine' }); assert.strictEqual(status(c, KEYS).tmdbKey, 'own');
delete c.tmdbKey; assert.strictEqual(c.tmdbKey, 'DUMMY-tmdb'); clean(c, 'after removing'); assert.strictEqual(status(c, KEYS).tmdbKey, 'builtin'); clean(status(c, KEYS), 'status');
console.log('built-in keys: all checks passed');
