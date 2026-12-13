// Sending the sign-in emails through Gmail's API, from one Gmail account the owner connects once (README.md, step 4).
// The account grants only "send email on your behalf" (gmail.send): this server can't read its mail. Google hands back
// a refresh token, kept in the database sealed with a key made from PEPPER, and swapped for a short-lived access token
// when an email goes out. `fetch` and the addresses are passed in, so the tests can stand in for Google.
const enc = new TextEncoder(), dec = new TextDecoder();
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

export class MailError extends Error {
  constructor(message, status = 0, reconnect = false) { super(message); this.status = status; this.reconnect = reconnect; }
}

const b64bytes = bytes => { let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(bin); };
const b64 = s => b64bytes(enc.encode(s)); // UTF-8 → base64
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const wrap76 = s => s.replace(/.{1,76}/g, '$&\r\n');
const ascii = s => /^[\x20-\x7e]*$/.test(s);
const header = s => (ascii(s) ? s : `=?utf-8?B?${b64(s)}?=`); // non-ASCII as an encoded word
const noBreaks = (s, what) => { if (/[\r\n]/.test(String(s))) throw new MailError(`Bad ${what}.`); return String(s); };

// The whole message: plain text and HTML, each base64 (no line is too long, nothing can break out of the headers).
export function buildMessage({ from, fromName, to, subject, text, html, date = new Date(), id = crypto.randomUUID() }) {
  for (const [v, what] of [[from, 'sender'], [to, 'address'], [subject, 'subject'], [fromName || '', 'sender name']]) noBreaks(v, what);
  const boundary = 'b-' + id.replace(/-/g, '');
  const domain = from.split('@')[1] || 'localhost';
  return [
    `From: ${fromName ? (ascii(fromName) ? `"${fromName.replace(/["\\]/g, '')}"` : header(fromName)) + ' ' : ''}<${from}>`,
    `To: <${to}>`,
    `Subject: ${header(subject)}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(text.replace(/\r?\n/g, '\r\n'))).trimEnd(),
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(b64(html)).trimEnd(),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

// ---- the refresh token, sealed (AES-GCM, key = SHA-256 of PEPPER and a label) ----
async function sealKey(pepper) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode('smile-media-streamer|gmail-token|' + pepper));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function seal(pepper, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealKey(pepper), enc.encode(text)));
  return 'g1.' + b64bytes(iv) + '.' + b64bytes(ct);
}
export async function unseal(pepper, sealed) {
  const [v, iv, ct] = String(sealed || '').split('.');
  if (v !== 'g1' || !iv || !ct) throw new MailError('The saved Gmail connection is damaged. Connect Gmail again.', 0, true);
  try { return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await sealKey(pepper), unb64(ct))); }
  catch { throw new MailError('The saved Gmail connection can’t be opened. Connect Gmail again.', 0, true); }
}

// ---- access tokens: one at a time, kept until a minute before Google's expiry ----
export async function accessToken({ fetch, tokenUrl = TOKEN_URL, clientId, clientSecret, refreshToken, cache = {} }) {
  if (cache.token && cache.refresh === refreshToken && cache.until > Date.now()) return cache.token;
  const r = await fetch(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    // invalid_grant: the owner removed the access, changed the account's password, or Google expired it
    throw new MailError(`Google refused the Gmail connection (${j.error || r.status}).`, r.status, j.error === 'invalid_grant');
  }
  Object.assign(cache, { token: j.access_token, refresh: refreshToken, until: Date.now() + (Math.max(120, +j.expires_in || 3600) - 60) * 1000 });
  return j.access_token;
}

export async function sendGmail({ fetch, sendUrl = SEND_URL, token, message }) {
  const raw = b64(message).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const r = await fetch(sendUrl, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ raw }) });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new MailError(`Gmail refused the email (${r.status}${j.error?.status ? ' ' + j.error.status : ''}).`, r.status);
  }
  return (await r.json().catch(() => ({}))).id || null;
}
