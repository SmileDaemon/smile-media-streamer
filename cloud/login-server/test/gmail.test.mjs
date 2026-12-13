// Tests src/gmail.js (sending through Gmail's API) with a stand-in for Google; nothing reaches Google.
//   node test/gmail.test.mjs        (npm run test:gmail)
import { buildMessage, seal, unseal, accessToken, sendGmail, MailError } from '../src/gmail.js';

let pass = 0, failed = 0;
const ok = (c, name, extra = '') => { if (c) pass++; else { failed++; console.log('FAIL', name, String(extra).slice(0, 300)); } };
const fromB64u = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const parts = msg => [...msg.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/g)].map(m => Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8'));
const base = { from: 'sender.app@gmail.com', fromName: 'Smile Media Streamer', to: 'someone@example.com', subject: '123456 is your Smile Media Streamer code',
  text: 'Your code is 123456.\nIt works for 15 minutes.\n.\nA line that is only a dot.', html: '<div>Your code is <b>123456</b></div>' };

// ---- the message ----
const msg = buildMessage(base);
ok(/^From: "Smile Media Streamer" <sender\.app@gmail\.com>\r\n/m.test(msg) && /^To: <someone@example\.com>\r\n/m.test(msg), 'From and To', msg.slice(0, 300));
ok(/^Subject: 123456 is your Smile Media Streamer code\r\n/m.test(msg) && /^Message-ID: <[0-9a-f-]+@gmail\.com>\r\n/m.test(msg) && /^Date: /m.test(msg), 'Subject, Message-ID, Date');
const [plain, html] = parts(msg);
ok(plain === base.text.replace(/\n/g, '\r\n') && html === base.html, 'text and HTML arrive whole', JSON.stringify([plain, html]));
ok(msg.split('\r\n').every(l => l.length <= 998), 'no line too long');
const m2 = buildMessage({ ...base, fromName: 'Smile Médiá', subject: 'Código 123456' });
ok(/^Subject: =\?utf-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/m.test(m2) && /^From: =\?utf-8\?B\?[A-Za-z0-9+/=]+\?= <sender\.app@gmail\.com>\r\n/m.test(m2), 'non-ASCII subject and name are encoded');
for (const [k, v] of [['to', 'a@example.com\r\nBcc: b@example.com'], ['subject', 'hi\nBcc: b@example.com'], ['fromName', 'x\r\nBcc: b@example.com']]) {
  let e = null; try { buildMessage({ ...base, [k]: v }); } catch (x) { e = x; }
  ok(e instanceof MailError, `a line break in ${k} is refused`);
}

// ---- sealing the refresh token ----
const pepper = 'p'.repeat(43);
const sealed = await seal(pepper, '1//refresh-token-value');
ok(/^g1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/.test(sealed) && !sealed.includes('refresh-token-value'), 'sealed, not readable');
ok(await unseal(pepper, sealed) === '1//refresh-token-value', 'unseals with the same PEPPER');
let e = await unseal('q'.repeat(43), sealed).then(() => null, x => x);
ok(e instanceof MailError && e.reconnect, 'another PEPPER cannot open it');
e = await unseal(pepper, sealed.slice(0, -4) + 'AAAA').then(() => null, x => x);
ok(e instanceof MailError && e.reconnect, 'a damaged one is refused');

// ---- a stand-in Google ----
const calls = [];
let tokenAnswer = { status: 200, body: { access_token: 'ya29.access-1', expires_in: 3599 } }, sendAnswer = { status: 200, body: { id: 'msg-1' } };
const fakeFetch = async (url, o) => {
  calls.push({ url, o });
  const a = url.includes('token') ? tokenAnswer : sendAnswer;
  return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
};
const tok = { fetch: fakeFetch, tokenUrl: 'https://token.test/token', clientId: 'cid', clientSecret: 'csecret', refreshToken: '1//rt', cache: {} };

let t = await accessToken(tok);
const body = new URLSearchParams(calls[0].o.body);
ok(t === 'ya29.access-1' && body.get('grant_type') === 'refresh_token' && body.get('refresh_token') === '1//rt' && body.get('client_secret') === 'csecret', 'swaps the refresh token for an access token', calls[0].o.body);
t = await accessToken(tok);
ok(t === 'ya29.access-1' && calls.length === 1, 'reuses it until it expires');
ok((await accessToken({ ...tok, refreshToken: '1//other' })) && calls.length === 2, 'a different refresh token asks again');

const id = await sendGmail({ fetch: fakeFetch, sendUrl: 'https://gmail.test/send', token: 'ya29.access-1', message: msg });
const sent = calls[calls.length - 1];
ok(id === 'msg-1' && sent.o.headers.authorization === 'Bearer ya29.access-1', 'sends with the access token');
ok(fromB64u(JSON.parse(sent.o.body).raw) === msg && !/[+/=]/.test(JSON.parse(sent.o.body).raw), 'the message goes as URL-safe base64, unchanged');

sendAnswer = { status: 401, body: { error: { status: 'UNAUTHENTICATED' } } };
e = await sendGmail({ fetch: fakeFetch, sendUrl: 'https://gmail.test/send', token: 'old', message: msg }).then(() => null, x => x);
ok(e instanceof MailError && e.status === 401, 'an expired access token is reported as 401 (the server then asks for a new one)', e?.message);

tokenAnswer = { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } };
e = await accessToken({ ...tok, cache: {} }).then(() => null, x => x);
ok(e instanceof MailError && e.reconnect && !/1\/\/rt|csecret/.test(e.message), 'a revoked connection says to connect again, and never shows the keys', e?.message);

console.log(`${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
