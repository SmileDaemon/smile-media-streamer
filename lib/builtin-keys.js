'use strict';
// API keys built into the program, so people who install it don't need their own (lib/builtin-keys.json, which is
// packed into the app). A key someone saves in Settings always wins; removing it goes back to the built-in one.
// The built-in values are never saved into anyone's settings, backups or logs, and never sent to the page.
// (Anyone who has the installer can dig them out of it, as with every app that ships keys.)
const fs = require('fs');
const path = require('path');

function read() {
  let j = {};
  if (process.env.SVV_TEST_NO_BUILTIN_KEYS === '1') return {}; // automated tests only: act like a public build (no built-in keys)
  try { j = JSON.parse(fs.readFileSync(path.join(__dirname, 'builtin-keys.json'), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') console.warn('[keys] builtin-keys.json could not be read'); }
  const s = k => (typeof j[k] === 'string' ? j[k].trim() : '');
  const out = {};
  if (s('tmdb')) out.tmdbKey = s('tmdb');
  if (s('opensubtitles')) out.opensubsKey = s('opensubtitles');
  if (s('myanimelist')) out.malClientId = s('myanimelist');
  if (s('comicvine')) out.comicVineKey = s('comicvine');
  // Trakt's newer apps are public: a Client ID and no secret (older ones have both)
  if (s('traktClientId')) out.trakt = Object.freeze({ clientId: s('traktClientId'), ...(s('traktClientSecret') ? { clientSecret: s('traktClientSecret') } : {}) });
  return out;
}
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k) && o[k] != null && o[k] !== '';

// The settings object, with the built-in keys showing through wherever the person has none. Only reading is affected:
// Object.keys / JSON.stringify (saving, backups) still see just what the person saved.
// A blank key (from an old, hand-edited or restored settings file) is removed rather than kept: a property that exists
// is read when the object is copied or saved, and would otherwise be written out with the built-in value.
const NAMES = ['tmdbKey', 'opensubsKey', 'malClientId', 'comicVineKey', 'trakt'];
const blank = v => v == null || (typeof v === 'string' && !v.trim());
// Lookups through a linked PC (lib/peerlookups.js): when this PC has neither its own key nor a built-in one, but a
// linked PC offers that source, the setting reads as LINKED. That is a marker, not a key: tmdb.js, mal.js and
// bookinfo.js see it and send the lookup to the linked PC, which makes it with its own key. LINKED is never saved
// (it isn't in the settings object itself), and the real keys never leave the PC that has them.
const LINKED = 'svv-linked-pc-lookup';
const LINKABLE = { tmdbKey: 'tmdb', malClientId: 'mal', comicVineKey: 'comicvine' };
let linked = { offers: () => false, call: null };
const useLinkedKeys = x => { linked = x; };
async function linkedLookup(service, pathname, params) {
  if (!linked.call) throw new Error('No linked PC can look this up right now.');
  return linked.call(service, pathname, params);
}
const RAW = Symbol('raw settings'), BUILTIN = Symbol('built-in keys');
function withBuiltinKeys(config, keys = read()) {
  for (const k of NAMES) if (blank(config[k])) delete config[k];
  return new Proxy(config, {
    get: (t, k) => {
      if (k === 'toJSON') return () => t;
      if (k === RAW) return t;
      if (k === BUILTIN) return keys;
      if (typeof k !== 'string' || own(t, k)) return t[k];
      if (own(keys, k)) return keys[k];
      if (LINKABLE[k] && linked.offers(LINKABLE[k])) return LINKED;
      return t[k];
    },
    set: (t, k, v) => { if (NAMES.includes(k) && (blank(v) || v === LINKED)) delete t[k]; else t[k] = v; return true; },
    defineProperty: (t, k, d) => { if (NAMES.includes(k) && (blank(d.value) || d.value === LINKED)) { delete t[k]; return true; } return Reflect.defineProperty(t, k, d); },
  });
}
// This PC's own key or the built-in one; never LINKED. Only these are used to answer a linked PC.
function realKey(config, name) {
  const t = config[RAW] || config, keys = config[BUILTIN] || {};
  return own(t, name) ? t[name] : own(keys, name) ? keys[name] : '';
}
// Which services run on a built-in key or a linked PC's right now: names only, never values
function status(config, keys = read()) {
  return Object.fromEntries(['tmdbKey', 'opensubsKey', 'malClientId', 'comicVineKey', 'trakt'].map(k => [k, own(config, k) ? 'own' : own(keys, k) ? 'builtin' : LINKABLE[k] && linked.offers(LINKABLE[k]) ? 'linked' : 'none']));
}
module.exports = { withBuiltinKeys, status, realKey, LINKED, LINKABLE, useLinkedKeys, linkedLookup };
