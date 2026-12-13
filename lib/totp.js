'use strict';
// Two-step sign-in: time-based one-time codes (TOTP, RFC 6238) as used by authenticator apps
// (Google Authenticator, Microsoft Authenticator, 1Password, Aegis…), plus single-use recovery codes.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

const STEP = 30, DIGITS = 6;
function codeAt(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const n = ((h[off] & 127) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(n % 10 ** DIGITS).padStart(DIGITS, '0');
}
const newSecret = () => base32Encode(crypto.randomBytes(20));

// Checks a code against the current 30-second step and one step either side (clock drift).
// Returns the matching step number, or 0. Pass the last step used to refuse a code being used twice.
function verify(secret, code, lastStep = 0, now = Date.now()) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c)) return 0;
  const t = Math.floor(now / 1000 / STEP);
  for (const d of [0, -1, 1]) {
    const step = t + d;
    if (step <= lastStep) continue;
    const want = Buffer.from(codeAt(secret, step)), got = Buffer.from(c);
    if (crypto.timingSafeEqual(want, got)) return step;
  }
  return 0;
}

// otpauth:// link for the QR code an authenticator app scans.
function uri(secret, account, issuer = 'Smile Media Streamer') {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
}

// Recovery codes: shown once, stored only as SHA-256 hashes, each works once.
const hashCode = c => crypto.createHash('sha256').update(String(c).toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex');
function newRecoveryCodes(n = 10) {
  const codes = Array.from({ length: n }, () => {
    const s = base32Encode(crypto.randomBytes(5)).toLowerCase().slice(0, 8);
    return s.slice(0, 4) + '-' + s.slice(4);
  });
  return { codes, hashes: codes.map(hashCode) };
}
// Returns the remaining hashes if the code matched one (it is used up), or null.
function useRecoveryCode(hashes, code) {
  const h = hashCode(code);
  const i = (hashes || []).indexOf(h);
  if (i < 0) return null;
  return hashes.filter((_, j) => j !== i);
}

module.exports = { newSecret, verify, uri, codeAt, newRecoveryCodes, useRecoveryCode, base32Encode, base32Decode };
