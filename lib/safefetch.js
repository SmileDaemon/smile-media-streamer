'use strict';
// Downloads from web addresses someone typed in (repositories, lib/repos.js, and the reader's helper, lib/suwayomi.js).
//   https only, no user name/password in the address, never a private or local address (checked on the address the
//   connection really uses, so a DNS answer can't point it at the home network), every redirect checked again,
//   size caps, an idle timeout, and an optional sha256 check. Nothing fetched here is ever run.
const https = require('https');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');

const MB = 1024 * 1024;
const size = n => n >= MB ? Math.round(n / MB) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const UA = 'SmileMediaStreamer';
const fail = (status, message) => Object.assign(new Error(message), { status });

// Loopback, private, link-local, CGNAT/Tailscale (100.64/10), multicast and reserved ranges.
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19));
  }
  const v = String(ip).toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7)) || !net.isIPv4(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff') || v.startsWith('64:ff9b:') || v.startsWith('2002:');
}
// dns.lookup that never hands back a private address; used by the connection itself
function safeLookup(host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter(a => !privateAddress(a.address));
    if (!ok.length) return cb(Object.assign(new Error('That address is on a private or local network, which repositories can’t use.'), { code: 'EPRIVATE' }));
    if (opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}
function checkUrl(url) {
  let u; try { u = new URL(String(url)); } catch { throw fail(400, 'That isn’t a web address.'); }
  if (u.protocol !== 'https:') throw fail(400, 'Only https:// addresses can be used.');
  if (u.username || u.password) throw fail(400, 'Addresses with a user name or password can’t be used.');
  // A numeric address never goes through the lookup below, so check it here (also catches 0x7f.1 style forms, which URL() turns into dotted numbers).
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && privateAddress(host)) throw fail(400, 'That address is on a private or local network, which repositories can’t use.');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i.test(host)) throw fail(400, 'That address is on a private or local network, which repositories can’t use.');
  return u;
}

// Opens an https address and resolves with the response once it says 200, after following up to 5 redirects.
function open(url, { max = 64 * MB, timeout = 30000, headers = {} } = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    let u; try { u = checkUrl(url); } catch (e) { return reject(e); }
    const req = https.get(u, { lookup: safeLookup, timeout, headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...headers } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (hops >= 5) return reject(fail(502, 'That address redirects too many times.'));
        let next; try { next = new URL(res.headers.location, u).href; } catch { return reject(fail(502, 'The site sent a broken redirect.')); }
        return open(next, { max, timeout, headers }, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(fail(502, res.statusCode === 404 ? 'Nothing was found at that address (404).' : `The site answered ${res.statusCode}.`)); }
      const len = +res.headers['content-length'];
      if (len > max) { res.destroy(); return reject(fail(413, `That file is too big (${size(len)}, the limit is ${size(max)}).`)); }
      resolve({ res, url: u.href, type: String(res.headers['content-type'] || '') });
    });
    req.on('timeout', () => req.destroy(fail(504, 'The site took too long to answer.')));
    req.on('error', e => reject(e.status ? e : e.code === 'EPRIVATE' ? fail(400, e.message) : fail(502, 'Couldn’t reach the site (' + (e.code || e.message) + ').')));
  });
}

// The whole body in memory (lists, icons). gunzip: unpack a gzip body (Mihon's index.pb is a gzip file).
async function getBuffer(url, { max = 64 * MB, gunzip = false, ...o } = {}) {
  const { res, url: final, type } = await open(url, { max, ...o });
  const parts = []; let n = 0;
  await new Promise((resolve, reject) => {
    res.on('data', d => { n += d.length; if (n > max) { res.destroy(); reject(fail(413, `That file is bigger than ${Math.round(max / MB)} MB.`)); } else parts.push(d); });
    res.on('end', resolve); res.on('error', e => reject(fail(502, 'The download broke off (' + e.message + ').')));
    res.on('aborted', () => reject(fail(502, 'The download broke off.')));
  });
  let buf = Buffer.concat(parts);
  if (gunzip && buf[0] === 0x1f && buf[1] === 0x8b) {
    try { buf = zlib.gunzipSync(buf, { maxOutputLength: max * 4 }); } catch { throw fail(502, 'The file couldn’t be unpacked.'); }
  }
  return { buf, url: final, type };
}
async function getJson(url, o = {}) {
  const r = await getBuffer(url, { headers: { Accept: 'application/json', ...(o.headers || {}) }, ...o });
  try { return { json: JSON.parse(r.buf.toString('utf8').replace(/^﻿/, '')), url: r.url }; } catch { throw fail(502, 'That address didn’t give a list this app can read.'); }
}

// Streams to dest (written as dest.part, renamed when complete and checked). onProgress(bytes, total).
async function download(url, dest, { max = 2048 * MB, sha256 = null, onProgress = null, timeout = 60000 } = {}) {
  const { res, url: final } = await open(url, { max, timeout });
  const total = +res.headers['content-length'] || 0, part = dest + '.part', hash = crypto.createHash('sha256');
  let n = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(part);
      const stop = e => { res.destroy(); out.destroy(); reject(e); };
      res.on('data', d => { n += d.length; if (n > max) return stop(fail(413, `That file is bigger than ${Math.round(max / MB)} MB.`)); hash.update(d); onProgress?.(n, total); });
      res.on('error', e => stop(fail(502, 'The download broke off (' + e.message + ').')));
      res.on('aborted', () => stop(fail(502, 'The download broke off.')));
      out.on('error', e => stop(fail(507, 'The file couldn’t be written: ' + e.message)));
      res.pipe(out); out.on('finish', () => (total && n !== total) ? reject(fail(502, 'The download came out incomplete.')) : resolve());
    });
    const got = hash.digest('hex');
    if (sha256 && got !== String(sha256).toLowerCase()) throw fail(502, 'The downloaded file doesn’t match the checksum the repository gives, so it was thrown away.');
    fs.renameSync(part, dest);
    return { size: n, sha256: got, url: final };
  } catch (e) { try { fs.unlinkSync(part); } catch {} throw e; }
}

// Windows' "this came from the internet" mark, so Windows warns before anyone opens a downloaded program.
function markFromInternet(file, url, referrer) {
  try { fs.writeFileSync(file + ':Zone.Identifier', `[ZoneTransfer]\r\nZoneId=3\r\n${referrer ? `ReferrerUrl=${referrer}\r\n` : ''}HostUrl=${url}\r\n`); } catch {} // not NTFS: nothing to mark
}

module.exports = { open, getBuffer, getJson, download, markFromInternet, privateAddress, checkUrl, MB };
