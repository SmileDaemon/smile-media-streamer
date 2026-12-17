// Tests for the per-network limits (networkOf in src/index.js: an IPv6 /64 is one network): the limit on emails
// (MAIL_PER_NET_HOUR), that no limit's answer tells whether an address has an account, and the website's wrong-password
// lockout for a network whose addresses keep changing. Run against
// `wrangler dev` on this PC like test/run.js (local database, emails kept in dev_outbox). Start the server first, then:
//   node test/mail.js [http://127.0.0.1:8787]
// Other networks are stood in with cf-connecting-ip (documentation addresses: 2001:db8::/32 and 198.51.100.0/24, new
// ones each run); this PC itself isn't held to the per-network numbers under DEV_OUTBOX. It sends about 37 emails,
// which count against the server's 280 a day like the other tests' do: on a local database kept from many runs today,
// start wrangler dev with --persist-to <an empty folder>.
'use strict';
const crypto = require('crypto');
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const SITE = 'http://localhost:8080'; // dev mode lets localhost in to /web/*
const PER_HOUR = 20;                  // MAIL_PER_NET_HOUR
let pass = 0, failed = 0;
const ok = (cond, name, extra = '') => { if (cond) pass++; else { failed++; console.log('FAIL', name, extra); } };
const uniq = crypto.randomBytes(4).toString('hex');
const h4 = () => crypto.randomBytes(2).toString('hex');

// network A: a home network's IPv6 /64, whose addresses change on every request (as if rotated on purpose)
const A64 = `2001:db8:${h4()}:${h4()}`;
function rotating(p64) { // a new address inside the /64 p64 on every call, written every way an address can be
  const forms = [
    () => `${p64}:${h4()}:${h4()}:${h4()}:${h4()}`,
    () => `${p64}::${h4()}`,
    () => `${p64}:${h4()}:${h4()}:${h4()}:${h4()}`.toUpperCase(),
    () => `${p64.replace(/:([0-9a-f]{1,3})(?=:|$)/g, (m, g) => ':' + g.padStart(4, '0'))}:0:0:${h4()}:1`,
  ];
  let n = 0; return () => forms[n++ % forms.length]();
}
const inA = rotating(A64);
const NEXT64 = `${A64.split(':').slice(0, 3).join(':')}:${(parseInt(A64.split(':')[3], 16) ^ 1).toString(16)}::7`; // the /64 next door
const B = `2001:db8:${h4()}:${h4()}::1`;                                  // the neighbours' network
const C = `198.51.100.${1 + crypto.randomBytes(1)[0] % 254}`;            // an IPv4 network

async function call(path, body, { auth, ip, web: viaWeb, token } = {}) {
  const r = await fetch(BASE + path, { method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(ip ? { 'cf-connecting-ip': ip } : {}), ...(viaWeb ? { origin: SITE } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j: j || {}, text };
}
function stretch(password, salt, kdf = 'scrypt:32768:8:1') { // what a PC does with a password before it leaves
  const [, N, r, p] = kdf.split(':').map(Number);
  return crypto.scryptSync(String(password).normalize('NFKC'), Buffer.from(salt, 'hex'), 32, { N, r, p, maxmem: 128 * N * r * 2 }).toString('base64url');
}
const newSalt = () => crypto.randomBytes(16).toString('hex');
const sleep = ms => new Promise(res => setTimeout(res, ms));
const outbox = async () => (await call('/dev/outbox')).j || [];   // the newest 20
const mailsTo = async to => (await outbox()).filter(m => m.to_addr === to);
// Some emails go out just after the answer (sendLater in src/index.js): wait up to ~2 s for them to arrive, and give
// them time (settle) before checking that none came.
async function mailsAtLeast(to, n) { let l = []; for (let i = 0; i < 40; i++) { l = await mailsTo(to); if (l.length >= n) break; await sleep(50); } return l; }
const settle = () => sleep(400);
const lastCode = async to => { const m = (await mailsAtLeast(to, 1))[0]; return m && (/\b(\d{6})\b/.exec(m.body) || [])[1]; }; // a new address's code

(async () => {
  const info = await call('/');
  ok(info.status === 200 && info.j.email, 'service info (DEV_OUTBOX on)', info.text);
  const reg = await call('/pc/register', {});
  const PC = `PC ${reg.j.pc}.${reg.j.secret}`;
  ok(reg.status === 200 && reg.j.pc, 'PC registers', reg.text);
  const salt = newSalt(), pw = 'net limit pass', key = stretch(pw, salt);

  // ---- on network B: one confirmed account (V) and one not yet confirmed (U) ----
  const V = `v-${uniq}@example.com`, U = `u-${uniq}@example.com`;
  let r = await call('/register', { email: V, salt, key }, { auth: PC, ip: B });
  r = await call('/verify', { email: V, code: await lastCode(V) }, { auth: PC, ip: B });
  ok(r.j.account?.email === V, 'V confirmed', r.text);
  r = await call('/register', { email: U, salt, key }, { auth: PC, ip: B });
  ok(r.status === 200 && await lastCode(U), 'U signed up, not confirmed', r.text);

  // ---- network A sends its hour's worth, from a different address in its /64 each time ----
  let sent = 0, firstFail = null;
  for (let i = 0; i < PER_HOUR; i++) {
    const to = `a${i}-${uniq}@example.com`, ip = inA();
    r = await call('/register', { email: to, salt, key }, { auth: PC, ip });
    if (r.status === 200 && await lastCode(to)) sent++; else firstFail ||= `${ip}: ${r.status} ${r.text}`;
  }
  ok(sent === PER_HOUR, `network A gets ${PER_HOUR} codes an hour`, `${sent} sent; ${firstFail}`);
  const over = `a-over-${uniq}@example.com`, overSalt = newSalt();
  r = await call('/register', { email: over, salt: overSalt, key: stretch(pw, overSalt) }, { auth: PC, ip: inA() });
  ok(r.status === 429 && /this network/.test(r.j.error) && r.j.retryAt > Date.now(), 'then network A is refused, whatever address in its /64', r.text);
  await settle();
  ok(!(await mailsTo(over)).length, 'no email sent past the limit');
  ok((await call('/login/salt', { identifier: over }, { auth: PC })).j.salt !== overSalt, 'and no account made for it');
  r = await call('/register', { email: V, salt: overSalt, key: stretch(pw, overSalt) }, { auth: PC, ip: inA() });
  ok(r.status === 429 && /this network/.test(r.j.error), 'sign-up with an address that has an account: the same answer (nothing given away)', r.text);

  // ---- network A's routes that hide limits answer as usual and send nothing ----
  const quiet = async (name, run, to, check) => {
    const before = (await mailsTo(to)).length;
    const res = await run();
    await settle();
    ok(check(res) && (await mailsTo(to)).length === before, `quiet: ${name}`, res.text);
  };
  await quiet('forgot password', () => call('/reset/start', { identifier: V }, { auth: PC, ip: inA() }), V, x => x.status === 200 && x.j.ok);
  await quiet('send the code again', () => call('/verify/resend', { email: U }, { auth: PC, ip: inA() }), U, x => x.status === 200 && x.j.ok);
  await quiet('sign-in to an unconfirmed account', () => call('/login', { identifier: U, key }, { auth: PC, ip: inA() }), U, x => x.j.needsVerify === true && x.j.email === U);
  await quiet('account page: sign-in to an unconfirmed account', () => call('/web/login', { identifier: U, key }, { web: true, ip: inA() }), U, x => x.j.needsVerify === true);
  await quiet('account page: forgot password', () => call('/web/reset/start', { identifier: V }, { web: true, ip: inA() }), V, x => x.status === 200 && x.j.ok);
  await quiet('account page: send the code again', () => call('/web/verify/resend', { email: U }, { web: true, ip: inA() }), U, x => x.status === 200 && x.j.ok);
  const signedIn = await call('/web/login', { identifier: V, key }, { web: true, ip: inA() });
  ok(signedIn.j.token, 'a confirmed account still signs in on network A (no email needed)', signedIn.text);
  r = await call('/web/code', {}, { web: true, ip: inA(), token: signedIn.j.token });
  ok(r.status === 429 && /this network/.test(r.j.error), 'account page: a code instead of the password says why (signed in: nothing to hide)', r.text);

  // ---- every other network still gets its codes ----
  const before = (await mailsTo(V)).length;
  r = await call('/reset/start', { identifier: V }, { auth: PC, ip: B });
  let toV = await mailsAtLeast(V, before + 1);
  ok(r.j.ok && toV.length === before + 1 && /new password/.test(toV[0].body), 'network B: forgot password still emails V', r.text);
  // V has had 2 of its 6 an hour; network A's refused tries for V (3 above) must not have counted against it
  for (let i = 0; i < 4; i++) await call('/reset/start', { identifier: V }, { auth: PC, ip: B });
  toV = await mailsAtLeast(V, before + 5);
  ok(toV.length === before + 5, "network A's refused tries didn't use up V's own allowance", `${toV.length - before - 1} of 4 sent`);
  const c1 = `c-${uniq}@example.com`;
  r = await call('/register', { email: c1, salt, key }, { auth: PC, ip: C });
  ok(r.status === 200 && await lastCode(c1), 'an IPv4 network: sign-up gets its code', r.text);
  const d1 = `d-${uniq}@example.com`;
  r = await call('/register', { email: d1, salt, key }, { auth: PC, ip: NEXT64 });
  ok(r.status === 200 && await lastCode(d1), 'the /64 next to network A is a network of its own', `${NEXT64} ${r.text}`);
  const uBefore = (await mailsTo(U)).length;
  r = await call('/web/verify/resend', { email: U }, { web: true, ip: B });
  ok(r.j.ok && (await mailsAtLeast(U, uBefore + 1)).length === uBefore + 1, 'account page on network B: the code goes out again', r.text);

  // ---- a sign-up's answer doesn't tell whether "Forgot password" found an account (SEC-20261216-02) ----
  // network F asks 6 times for a new password for W, who has an account, and network G 6 times for an address with
  // none; then each signs up with that address. Before the fix, W's 6 emails an hour showed up as a 429 here.
  const reg2 = await call('/pc/register', {}), PC2 = `PC ${reg2.j.pc}.${reg2.j.secret}`;
  const W = `w-${uniq}@example.com`, ghost = `ghost-${uniq}@example.com`;
  const F = `2001:db8:${h4()}:${h4()}::f`, G = `2001:db8:${h4()}:${h4()}::9`;
  await call('/register', { email: W, salt, key }, { auth: PC2, ip: B });
  r = await call('/verify', { email: W, code: await lastCode(W) }, { auth: PC2, ip: B });
  ok(r.j.account?.email === W, 'W confirmed', r.text);
  const resets = [];
  for (let i = 0; i < 6; i++) resets.push(await call('/reset/start', { identifier: W }, { auth: PC2, ip: F }));
  for (let i = 0; i < 6; i++) resets.push(await call('/reset/start', { identifier: ghost }, { auth: PC2, ip: G }));
  ok(resets.every(x => x.status === 200 && x.text === resets[0].text), 'the 12 resets all answer the same', resets.map(x => x.status).join(','));
  const sW = newSalt(), kW = stretch(pw, sW);
  const regW = await call('/register', { email: W, salt: sW, key: kW }, { auth: PC2, ip: F });
  const regGhost = await call('/register', { email: ghost, salt: sW, key: kW }, { auth: PC2, ip: G });
  ok(regW.status === 200 && regW.status === regGhost.status && regW.text === regGhost.text,
    'then sign-up answers the same for the address with an account and the one without', `${regW.status} ${regW.text} | ${regGhost.status} ${regGhost.text}`);
  await settle();
  ok((await mailsTo(W)).length === 6, "W's 6 an hour still hold, quietly (its code and 5 resets; the 6th reset and the notice not sent)", `${(await mailsTo(W)).length} emails`);
  ok(await lastCode(ghost), 'the address without an account gets its sign-up code');
  // and a reset for a name with no account counts against the network all the same
  const reg3 = await call('/pc/register', {}), PC3 = `PC ${reg3.j.pc}.${reg3.j.secret}`;
  const H = `2001:db8:${h4()}:${h4()}::4`;
  for (let i = 0; i < PER_HOUR; i++) await call('/reset/start', { identifier: `nobody-h${i}-${uniq}@example.com` }, { auth: PC3, ip: H });
  r = await call('/register', { email: `h-${uniq}@example.com`, salt, key }, { auth: PC3, ip: H });
  ok(r.status === 429 && /this network/.test(r.j.error), "resets for names with no account use up the network's emails too", r.text);

  // ---- the website's other limits count per network too: wrong passwords from a /64 whose address keeps changing ----
  const inE = rotating(`2001:db8:${h4()}:${h4()}`), bad = 'b'.repeat(43);
  let last;
  for (let i = 0; i <= 60; i++) last = await call('/web/login', { identifier: `nobody-${i}-${uniq}@example.com`, key: bad }, { web: true, ip: inE() });
  ok(last.status === 429 && /this network/.test(last.j.error), 'account page: 60 wrong passwords from one /64, then it is refused, whatever its address', last.text);
  r = await call('/web/login', { identifier: V, key }, { web: true, ip: inE() });
  ok(r.status === 429 && !r.j.token, 'that /64 waits, even with the right password', r.text);
  r = await call('/web/login', { identifier: V, key }, { web: true, ip: `2001:db8:${h4()}:${h4()}::1` });
  ok(r.j.token, 'another /64 is not affected', r.text);

  console.log(`${pass} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
