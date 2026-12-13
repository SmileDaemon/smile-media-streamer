'use strict';
// Age ratings for kids profiles. Movie (MPA), US TV and MyAnimeList ratings are put on one scale:
//   G (all ages) < PG < PG-13 < R < NC-17.
// A video with no known rating is hidden from kids unless their profile allows unrated videos.
const LEVELS = ['G', 'PG', 'PG-13', 'R', 'NC-17'];

const MAP = {
  // MPA (movies)
  'G': 0, 'PG': 1, 'PG-13': 2, 'R': 3, 'NC-17': 4,
  // US TV parental guidelines
  'TV-Y': 0, 'TV-G': 0, 'TV-Y7': 1, 'TV-Y7-FV': 1, 'TV-PG': 1, 'TV-14': 2, 'TV-MA': 3,
  // MyAnimeList (official API codes, and Jikan's text forms are reduced to these below)
  'MAL:G': 0, 'MAL:PG': 0, 'MAL:PG_13': 2, 'MAL:R': 3, 'MAL:R+': 3, 'MAL:RX': 4,
};

// Normalizes whatever a source gives ("PG-13", "TV-14", "pg_13", "PG-13 - Teens 13 or older", "R+ - Mild Nudity")
// to { label, level } or null when unknown.
function parse(raw, source) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (source === 'mal') {
    const code = s.split(' - ')[0].trim().toUpperCase().replace('-', '_');
    const level = MAP['MAL:' + code];
    return level == null ? null : { label: LEVELS[level], level, raw: s };
  }
  s = s.toUpperCase();
  const level = MAP[s];
  return level == null ? null : { label: s, level, raw: s };
}

// May a profile limited to `max` (a LEVELS label) watch something rated `rating` ({ level } or null)?
function allowed(rating, max, allowUnrated) {
  if (!rating) return !!allowUnrated;
  const cap = LEVELS.indexOf(max);
  return rating.level <= (cap < 0 ? 0 : cap);
}

module.exports = { LEVELS, parse, allowed };
