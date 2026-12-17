'use strict';
// Web Push from this PC, with node's own crypto (no extra package). Used for the iPhone web app's new-episode
// notifications (server.js, docs/app/sw.js).
//  - VAPID (RFC 8292): this PC's own P-256 key pair; the phone's browser only takes pushes signed with it.
//  - aes128gcm (RFC 8291 / RFC 8188): the message is encrypted for that one phone, so the push service (Apple's
//    web.push.apple.com) carries it without being able to read it.
//  - Only the known push services get a request (allowed()), so a made-up "subscription" can't make this PC call
//    an address of someone's choosing.
const crypto = require('crypto');
const https = require('https');
const http = require('http');

const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(String(s || ''), 'base64url');

// The push services browsers use: Apple (Safari, the iPhone web app), Google (Chrome, Edge on Android), Mozilla, Microsoft.
const PUSH_HOSTS = /^(([a-z0-9-]+\.)*push\.apple\.com|fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/i;
function allowed(endpoint, testOrigin) {
  let u; try { u = new URL(String(endpoint)); } catch { return false; }
  if (u.username || u.password || String(endpoint).length > 1000) return false;
  if (testOrigin && u.origin === testOrigin) return true; // tests only: a local mock push service
  return u.protocol === 'https:' && (!u.port || u.port === '443') && PUSH_HOSTS.test(u.hostname);
}

// A subscription as the browser gives it (PushSubscription.toJSON()), checked, or null.
function cleanSubscription(s, testOrigin) {
  if (!s || typeof s !== 'object' || !allowed(s.endpoint, testOrigin)) return null;
  const p = unb64u(s.keys?.p256dh), a = unb64u(s.keys?.auth);
  if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return null;
  try { crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33)) }, format: 'jwk' }); } catch { return null; } // a real point on the curve
  return { endpoint: String(s.endpoint), p256dh: b64u(p), auth: b64u(a) };
}

// ---- VAPID ----
function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const j = publicKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), unb64u(j.x), unb64u(j.y)])), privateKey: privateKey.export({ format: 'jwk' }).d };
}
const validVapid = k => !!k && unb64u(k.publicKey).length === 65 && unb64u(k.privateKey).length === 32;
function privateKeyObject(k) {
  const p = unb64u(k.publicKey);
  return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33)) }, format: 'jwk' });
}
// The Authorization header for one push service: a JWT signed ES256, valid 12 hours.
function vapidAuth(endpoint, keys, subject) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

// ---- encryption (RFC 8291): one record, aes128gcm ----
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
function encrypt(plain, sub) {
  const ua = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const as = ecdh.getPublicKey(), secret = ecdh.computeSecret(ua);
  const ikm = hkdf(secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(plain), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([as.length]), as, body]);
}

// Send one message. Resolves { status } (201 = accepted; 404/410 = the subscription is gone), never rejects.
function send(sub, payload, keys, { subject, ttl = 24 * 3600, urgency = 'normal', testOrigin } = {}) {
  return new Promise(resolve => {
    if (!allowed(sub.endpoint, testOrigin)) return resolve({ status: 0, error: 'not a push service' });
    let body, authz;
    try { body = encrypt(Buffer.from(JSON.stringify(payload)), sub); authz = vapidAuth(sub.endpoint, keys, subject); } catch (e) { return resolve({ status: 0, error: e.message }); }
    const u = new URL(sub.endpoint);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', timeout: 15000, headers: {
      'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', 'Content-Length': body.length,
      TTL: String(ttl), Urgency: urgency, Authorization: authz } }, res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode })); });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', e => resolve({ status: 0, error: e.message }));
    req.end(body);
  });
}

module.exports = { generateVapidKeys, validVapid, cleanSubscription, allowed, vapidAuth, encrypt, send };
