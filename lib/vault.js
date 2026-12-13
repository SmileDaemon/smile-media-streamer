'use strict';
// Encryption at rest for account data (users, history, sign-ins, settings with API keys, backups).
//
//  - Files are encrypted with AES-256-GCM (authenticated: tampering or swapping files is detected).
//  - One random 256-bit data key per installation. It is stored in vault.json twice:
//      dpapi     wrapped by Windows DPAPI for the current Windows account, so the app opens without a password
//      recovery  wrapped by a key derived (scrypt) from a recovery key shown once to the admin, so the data can be
//                opened on another PC / Windows account, or after vault.json in %APPDATA% was lost
//  - Separate sub-keys (HKDF) for files, the password pepper and backups.
//  - Encrypted files are still JSON: { "svv": "enc1", "iv", "tag", "data" }. Plain files (older versions) are
//    read as-is and encrypted on the next save.
// Outside Windows there is no DPAPI: the data key is kept in vault.json with owner-only permissions ("plain").
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const VAULT_FILE = 'vault.json';
const ENTROPY = 'Smile Video Viewer vault v1'; // extra DPAPI input: other apps of the same Windows user can't unwrap it casually
const MARK = 'enc1';
// Recovery key: 25 characters from an unambiguous alphabet (~125 bits), shown as 5 groups of 5
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RK_SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function newRecoveryKey() {
  const b = crypto.randomBytes(25);
  const s = [...b].map(x => ALPHABET[x % 32]).join('');
  return s.match(/.{5}/g).join('-');
}
const normRecovery = k => String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// ---- Windows DPAPI (CurrentUser) through PowerShell; the key travels over stdin, never in the command line ----
function dpapi(op, b64) {
  if (process.platform !== 'win32') return null;
  const ps = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security;` +
    `$in=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());` +
    `$e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}');` +
    `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($in,$e,'CurrentUser')))`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
    { input: b64, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const out = (r.stdout || '').trim();
  return r.status === 0 && /^[A-Za-z0-9+/=]+$/.test(out) ? out : null;
}

// ---- primitives ----
const hkdf = (key, info) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), Buffer.from(info), 32));
function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const data = Buffer.concat([c.update(plain), c.final()]);
  return { iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function open(key, box, aad) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]);
}
function wrapWithRecovery(dek, recoveryKey) {
  const salt = crypto.randomBytes(16);
  const k = crypto.scryptSync(normRecovery(recoveryKey), salt, 32, RK_SCRYPT);
  return { salt: salt.toString('base64'), N: RK_SCRYPT.N, r: RK_SCRYPT.r, p: RK_SCRYPT.p, ...seal(k, dek, 'recovery') };
}
function unwrapWithRecovery(w, recoveryKey) {
  const k = crypto.scryptSync(normRecovery(recoveryKey), Buffer.from(w.salt, 'base64'), 32, { N: w.N, r: w.r, p: w.p, maxmem: RK_SCRYPT.maxmem });
  return open(k, w, 'recovery'); // throws on a wrong key
}
const isEncrypted = j => !!j && typeof j === 'object' && j.svv === MARK && typeof j.data === 'string';

// ---- the vault ----
// dir: where vault.json lives (with the account files). mirrorDir: optional second place that gets a copy of the
// recovery-wrapped key only (the data folder), so data + recovery key are enough even if dir is lost.
function createVault({ dir, mirrorDir }) {
  const file = path.join(dir, VAULT_FILE);
  let dek = null, state = 'locked', v = null, protection = null;
  const keys = {};
  const setKey = k => { dek = k; keys.files = hkdf(k, 'files'); keys.pepper = hkdf(k, 'pepper'); keys.backup = hkdf(k, 'backup'); state = 'open'; };
  const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
  function writeVault() {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(v, null, 2), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    if (mirrorDir && path.resolve(mirrorDir) !== path.resolve(dir) && v.recovery) {
      try {
        const m = path.join(mirrorDir, VAULT_FILE);
        fs.writeFileSync(m + '.tmp', JSON.stringify({ v: 1, id: v.id, note: 'Recovery copy: opens with the recovery key only.', recovery: v.recovery }, null, 2), { mode: 0o600 });
        fs.renameSync(m + '.tmp', m);
      } catch {}
    }
  }
  function protect(k) {
    const w = dpapi('Protect', k.toString('base64'));
    if (w) { protection = 'dpapi'; return { dpapi: w }; }
    protection = 'plain'; return { plain: k.toString('base64') };
  }

  // Opens the vault. Returns { state: 'open' | 'created' | 'locked', reason? }.
  // existingEncrypted: true when encrypted files exist (then a missing vault must not be silently replaced).
  function start({ existingEncrypted }) {
    v = readJson(file);
    if (v && (v.dpapi || v.plain)) {
      let k = null;
      if (v.dpapi) { const out = dpapi('Unprotect', v.dpapi); if (out) k = Buffer.from(out, 'base64'); protection = 'dpapi'; }
      else if (v.plain) { k = Buffer.from(v.plain, 'base64'); protection = 'plain'; }
      if (k && k.length === 32) {
        setKey(k);
        // a new/empty data folder (e.g. after reinstalling) gets its recovery copy back
        if (mirrorDir && path.resolve(mirrorDir) !== path.resolve(dir) && !fs.existsSync(path.join(mirrorDir, VAULT_FILE))) writeVault();
        return { state: 'open' };
      }
      return { state: 'locked', reason: 'This data was locked by another Windows account or PC. Enter the recovery key to open it.' };
    }
    const mirror = mirrorDir && readJson(path.join(mirrorDir, VAULT_FILE));
    if (existingEncrypted || (mirror && mirror.recovery)) {
      v = { v: 1, id: mirror?.id || crypto.randomUUID(), recovery: mirror?.recovery || v?.recovery || null, created: Date.now() };
      return { state: 'locked', reason: 'The encryption key for this data is missing (it lives in %APPDATA%\\Smile Video Viewer). Enter the recovery key to open it.' };
    }
    // first run (or first run of a version with encryption): make a new key and a recovery key
    const k = crypto.randomBytes(32), rk = newRecoveryKey();
    v = { v: 1, id: crypto.randomUUID(), created: Date.now(), ...protect(k), recovery: wrapWithRecovery(k, rk) };
    setKey(k);
    v.pendingRecovery = seal(keys.files, Buffer.from(rk), 'pending-recovery'); // shown once to an admin, then removed
    writeVault();
    return { state: 'created' };
  }
  // Locked → open with the recovery key; the key is then re-protected for this Windows account.
  function unlock(recoveryKey) {
    if (state === 'open') return true;
    if (!v?.recovery) return false;
    let k; try { k = unwrapWithRecovery(v.recovery, recoveryKey); } catch { return false; }
    setKey(k);
    delete v.dpapi; delete v.plain;
    Object.assign(v, protect(k));
    writeVault();
    return true;
  }
  function pendingRecoveryKey() {
    if (state !== 'open' || !v.pendingRecovery) return null;
    try { return open(keys.files, v.pendingRecovery, 'pending-recovery').toString(); } catch { return null; }
  }
  function ackRecoveryKey() { if (v?.pendingRecovery) { delete v.pendingRecovery; writeVault(); } }
  // New recovery key (the old one stops working). Returns it; it is shown once.
  function rotateRecoveryKey() {
    if (state !== 'open') throw new Error('Vault is locked');
    const rk = newRecoveryKey();
    v.recovery = wrapWithRecovery(dek, rk);
    delete v.pendingRecovery;
    writeVault();
    return rk;
  }

  // ---- data ----
  function encryptJson(obj, name) {
    if (state !== 'open') throw new Error('Vault is locked');
    return JSON.stringify({ svv: MARK, ...seal(keys.files, Buffer.from(JSON.stringify(obj)), name) });
  }
  // Accepts plain (legacy) JSON too. Throws if the file is encrypted and can't be opened.
  function decryptText(text, name) {
    const j = JSON.parse(text);
    if (!isEncrypted(j)) return j;
    if (state !== 'open') throw Object.assign(new Error('Vault is locked'), { locked: true });
    return JSON.parse(open(keys.files, j, name).toString('utf8'));
  }
  // Backups: encrypted with the backup sub-key and carry the recovery-wrapped key, so they can be restored on
  // another PC with the recovery key.
  function encryptBackup(text) {
    return JSON.stringify({ app: 'Smile Media Streamer', svvBackup: MARK, vault: v.id, recovery: v.recovery, ...seal(keys.backup, Buffer.from(text), 'backup') });
  }
  // Returns { text, foreign } or null for a plain (older) backup. foreign = { key, recovery } when the backup
  // belongs to another installation: its passwords are tied to that key, so restoring it must adopt() it.
  function decryptBackup(j, recoveryKey) {
    if (!j || j.svvBackup !== MARK) return null; // not an encrypted backup
    let key = keys.backup, foreign = null;
    if (j.vault !== v?.id || state !== 'open') {
      if (!recoveryKey) throw Object.assign(new Error('This backup comes from another installation. Enter its recovery key to restore it.'), { needsRecoveryKey: true });
      let k; try { k = unwrapWithRecovery(j.recovery, recoveryKey); }
      catch { throw Object.assign(new Error('That recovery key does not open this backup.'), { needsRecoveryKey: true }); }
      key = hkdf(k, 'backup'); foreign = { key: k, recovery: j.recovery, id: j.vault };
    }
    try { return { text: open(key, j, 'backup').toString('utf8'), foreign }; }
    catch { throw new Error('The backup is damaged or was changed.'); }
  }
  // Take over another installation's key (after restoring its backup). The caller re-saves every encrypted file.
  function adopt(foreign) {
    setKey(foreign.key);
    v = { v: 1, id: foreign.id || crypto.randomUUID(), created: Date.now(), ...protect(foreign.key), recovery: foreign.recovery };
    writeVault();
  }
  // Password pepper: a secret HMAC applied before scrypt, so a stolen users.json alone can't be brute-forced.
  const pepper = pw => crypto.createHmac('sha256', keys.pepper).update(String(pw)).digest();

  return {
    start, unlock, pendingRecoveryKey, ackRecoveryKey, rotateRecoveryKey,
    encryptJson, decryptText, encryptBackup, decryptBackup, adopt, pepper,
    get state() { return state; }, get protection() { return protection; }, get file() { return file; },
  };
}

module.exports = { createVault, isEncrypted, newRecoveryKey };
