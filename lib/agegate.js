'use strict';
// Age gate: every account can have a date of birth (users[name].birthDate, 'YYYY-MM-DD'). Adult content is only
// for accounts whose date of birth shows 18+ (server.js: visibility, info, posters, adult settings); accounts under
// 18, with no date of birth yet, or kids profiles never get it. The gate lifts by itself on the 18th birthday, and
// an account under 18 can't change its own date (an adult admin can).
const ADULT_AGE = 18;

function ageOf(birthDate, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate || '');
  if (!m) return null;
  let age = now.getFullYear() - +m[1];
  if (now.getMonth() + 1 < +m[2] || (now.getMonth() + 1 === +m[2] && now.getDate() < +m[3])) age--;
  return age;
}
const isMinor = u => { const a = u ? ageOf(u.birthDate) : null; return a != null && a < ADULT_AGE; };
// No Adult content at all unless the account's date of birth shows 18 or older (an account with no date of birth
// is asked for it once it signs in), and never for a kids profile.
const adultBlocked = u => !u || u.role === 'kid' || !(ageOf(u.birthDate) >= ADULT_AGE);

// Returns an error message, or null when the date is usable.
function checkBirthDate(s, now = new Date()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return 'Enter a date of birth.';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return 'That date doesn’t exist.';
  const age = ageOf(s, now);
  if (age < 0 || d > now) return 'The date of birth can’t be in the future.';
  if (age > 120) return 'Check the year of birth.';
  return null;
}

// Who may set an account's date of birth: anyone may set their own while none is set or while they're an adult;
// an admin who is an adult may set anyone else's. Returns an error message, or null.
function mayChange(actorName, actor, targetName, target) {
  if (actorName === targetName) return target.birthDate && isMinor(target) ? 'Ask an adult admin to change your date of birth.' : null;
  if (actor.role !== 'admin') return 'Only an admin can do that.';
  if (isMinor(actor)) return 'Only an adult admin can change someone’s date of birth.';
  return null;
}

const publicAge = u => ({ birthDate: u.birthDate || null, age: ageOf(u.birthDate), minor: isMinor(u), adultOk: !adultBlocked(u) });

module.exports = { ADULT_AGE, ageOf, isMinor, adultBlocked, checkBirthDate, mayChange, publicAge };
