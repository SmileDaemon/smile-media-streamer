'use strict';
// Casting to TVs on the local network, with no extra packages:
//  - DLNA / UPnP media renderers (most smart TVs, many receivers): SSDP discovery + AVTransport SOAP control
//  - Chromecast / Google TV: mDNS discovery + the Cast v2 protocol (protobuf frames over TLS, port 8009)
// The TV pulls the video from a short-lived, unauthenticated URL that only serves that one file (see server.js).
const dgram = require('dgram');
const tls = require('tls');
const os = require('os');
const tv = require('./tvstream');

const localIPv4s = () => Object.values(os.networkInterfaces()).flat()
  .filter(a => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map(a => a.address);

// ======================= DLNA / UPnP =======================
function ssdpSearch(timeout = 2500) {
  const st = 'urn:schemas-upnp-org:device:MediaRenderer:1';
  const msg = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
  const found = new Map();
  return new Promise(resolve => {
    const sockets = [];
    for (const addr of localIPv4s()) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => s.close());
      s.on('message', (buf, rinfo) => {
        const text = buf.toString();
        const loc = /^location:\s*(.+)$/im.exec(text);
        // only a description on the answering device itself: an answer naming another address would make this PC fetch from anywhere
        let u = null; if (loc) try { u = new URL(loc[1].trim()); } catch {}
        if (u && /^https?:$/.test(u.protocol) && u.hostname === rinfo.address) found.set(u.href, { location: u.href, address: rinfo.address, via: addr });
      });
      s.bind(0, addr, () => {
        try { s.setMulticastInterface(addr); } catch {}
        s.send(msg, 1900, '239.255.255.250'); setTimeout(() => s.send(msg, 1900, '239.255.255.250'), 400);
      });
      sockets.push(s);
    }
    setTimeout(() => { sockets.forEach(s => { try { s.close(); } catch {} }); resolve([...found.values()]); }, timeout);
  });
}
const xmlText = (xml, tag) => { const m = new RegExp(`<(?:\\w+:)?${tag}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };
const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// A TV's answer, read up to a size no real TV gets near
async function capped(r, max = 512 * 1024) {
  const parts = []; let n = 0;
  for await (const d of r.body || []) { n += d.length; if (n > max) throw new Error('The TV sent too much.'); parts.push(d); }
  return Buffer.concat(parts).toString('utf8');
}
async function describeDlna(hit) {
  const r = await fetch(hit.location, { signal: AbortSignal.timeout(4000) });
  const xml = await capped(r);
  const services = xml.split(/<service>/i).slice(1);
  const av = services.find(s => /AVTransport/i.test(xmlText(s, 'serviceType')));
  if (!av) return null;
  const rc = services.find(s => /RenderingControl/i.test(xmlText(s, 'serviceType')));
  const base = xmlText(xml, 'URLBase') || hit.location;
  const own = u => { const x = new URL(u, base); if (!/^https?:$/.test(x.protocol) || x.hostname !== hit.address) throw new Error('The TV named an address that isn’t its own.'); return x.href; };
  return {
    id: 'dlna:' + (xmlText(xml, 'UDN') || hit.location), type: 'dlna',
    name: xmlText(xml, 'friendlyName') || 'TV', model: xmlText(xml, 'modelName'), maker: xmlText(xml, 'manufacturer'),
    address: hit.address, via: hit.via, control: own(xmlText(av, 'controlURL')),
    rendering: rc ? own(xmlText(rc, 'controlURL')) : null,
  };
}
const AVT = 'urn:schemas-upnp-org:service:AVTransport:1', RCS = 'urn:schemas-upnp-org:service:RenderingControl:1';
async function soap(control, action, args = '', service = AVT) {
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service}"><InstanceID>0</InstanceID>${args}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(control, { method: 'POST', body, signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${service}#${action}"` } });
  const text = await capped(r);
  if (!r.ok) {
    const code = xmlText(text, 'errorCode');
    throw Object.assign(new Error(`TV refused ${action} (${r.status}${xmlText(text, 'errorDescription') ? ': ' + xmlText(text, 'errorDescription') : code ? ' ' + code : ''})`), { upnpCode: +code || 0 });
  }
  return text;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
// DLNA flags: OP=01 byte seeking (files), OP=00 none (live conversions); CI=1 converted; FLAGS = streaming, background transfer, DLNA 1.5
const dlnaFeatures = converted => `DLNA.ORG_OP=${converted ? '00' : '01'};DLNA.ORG_CI=${converted ? 1 : 0};DLNA.ORG_FLAGS=${converted ? '0d500000' : '01700000'}000000000000000000000000`;
function didl({ url, title, contentType, converted, subtitleUrl, duration }) {
  const res = `<res protocolInfo="http-get:*:${contentType}:${dlnaFeatures(converted)}"${duration ? ` duration="${tv.toHms(duration)}.000"` : ''}>${xmlEsc(url)}</res>`;
  const sub = subtitleUrl ? `<sec:CaptionInfoEx sec:type="srt">${xmlEsc(subtitleUrl)}</sec:CaptionInfoEx><res protocolInfo="http-get:*:text/srt:*">${xmlEsc(subtitleUrl)}</res>` : '';
  return `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:sec="http://www.sec.co.kr/"><item id="svv" parentID="-1" restricted="1"><dc:title>${xmlEsc(title)}</dc:title><upnp:class>object.item.videoItem</upnp:class>${res}${sub}</item></DIDL-Lite>`;
}
const DLNA_STATES = { PLAYING: 'playing', PAUSED_PLAYBACK: 'paused', STOPPED: 'stopped', TRANSITIONING: 'buffering', NO_MEDIA_PRESENT: 'stopped' };
const dlna = {
  async play(dev, opts) {
    try { await soap(dev.control, 'Stop'); } catch {}
    await soap(dev.control, 'SetAVTransportURI', `<CurrentURI>${xmlEsc(opts.url)}</CurrentURI><CurrentURIMetaData>${xmlEsc(didl(opts))}</CurrentURIMetaData>`);
    // many TVs need a moment after loading before they accept Play ("transition not available", 701)
    for (let i = 0; ; i++) {
      try { await soap(dev.control, 'Play', '<Speed>1</Speed>'); break; }
      catch (e) { if (i >= 4) throw e; await sleep(800); }
    }
    if (opts.start > 0 && !opts.converted) await sleep(1500).then(() => dlna.seek(dev, opts.start)).catch(() => {});
  },
  pause: dev => soap(dev.control, 'Pause'),
  resume: dev => soap(dev.control, 'Play', '<Speed>1</Speed>'),
  stop: dev => soap(dev.control, 'Stop'),
  seek: (dev, t) => soap(dev.control, 'Seek', `<Unit>REL_TIME</Unit><Target>${tv.toHms(t)}</Target>`),
  async volume(dev, level) {
    if (!dev.rendering) throw new Error('This TV doesn’t let other devices change its volume.');
    await soap(dev.rendering, 'SetVolume', `<Channel>Master</Channel><DesiredVolume>${Math.round(Math.max(0, Math.min(1, level)) * 100)}</DesiredVolume>`, RCS);
  },
  async status(dev) {
    const [ti, pi, vol] = await Promise.all([soap(dev.control, 'GetTransportInfo'), soap(dev.control, 'GetPositionInfo').catch(() => ''),
      dev.rendering ? soap(dev.rendering, 'GetVolume', '<Channel>Master</Channel>', RCS).catch(() => '') : '']);
    const v = xmlText(vol, 'CurrentVolume');
    return { state: DLNA_STATES[xmlText(ti, 'CurrentTransportState')] || 'unknown', time: tv.fromHms(xmlText(pi, 'RelTime')),
      duration: tv.fromHms(xmlText(pi, 'TrackDuration')) || null, volume: v !== '' ? +v / 100 : null };
  },
};

// ======================= mDNS (Chromecast discovery) =======================
function encodeName(name) {
  return Buffer.concat([...name.split('.').map(l => Buffer.concat([Buffer.from([Buffer.byteLength(l)]), Buffer.from(l)])), Buffer.from([0])]);
}
function readName(buf, off) {
  const labels = []; let jumped = false, end = off, guard = 0;
  while (guard++ < 128) {
    const len = buf[off];
    if (len === undefined) break;
    if (len === 0) { off++; break; }
    if ((len & 0xc0) === 0xc0) { if (!jumped) end = off + 2; off = ((len & 0x3f) << 8) | buf[off + 1]; jumped = true; continue; }
    labels.push(buf.toString('utf8', off + 1, off + 1 + len)); off += 1 + len;
  }
  return { name: labels.join('.'), next: jumped ? end : off };
}
function parseDns(buf) {
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6), ns = buf.readUInt16BE(8), ar = buf.readUInt16BE(10);
  let off = 12;
  for (let i = 0; i < qd; i++) { off = readName(buf, off).next + 4; }
  const records = [];
  for (let i = 0; i < an + ns + ar && off < buf.length; i++) {
    const { name, next } = readName(buf, off); off = next;
    const type = buf.readUInt16BE(off), rdlen = buf.readUInt16BE(off + 8); off += 10;
    const rd = off, rec = { name, type };
    if (type === 12) rec.ptr = readName(buf, rd).name;
    else if (type === 33) { rec.port = buf.readUInt16BE(rd + 4); rec.target = readName(buf, rd + 6).name; }
    else if (type === 1) rec.a = [...buf.slice(rd, rd + 4)].join('.');
    else if (type === 16) { rec.txt = {}; let p = rd; while (p < rd + rdlen) { const l = buf[p]; const s = buf.toString('utf8', p + 1, Math.min(p + 1 + l, rd + rdlen)); const eq = s.indexOf('='); if (eq > 0) rec.txt[s.slice(0, eq)] = s.slice(eq + 1); p += 1 + l; } }
    records.push(rec); off = rd + rdlen;
  }
  return records;
}
function mdnsChromecasts(timeout = 2500) {
  const SERVICE = '_googlecast._tcp.local';
  const q = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), encodeName(SERVICE), Buffer.from([0, 12, 0, 1])]);
  const devices = new Map();
  return new Promise(resolve => {
    const sockets = [];
    for (const addr of localIPv4s()) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => s.close());
      s.on('message', (buf, rinfo) => {
        let recs; try { recs = parseDns(buf); } catch { return; }
        for (const ptr of recs.filter(r => r.type === 12 && r.name.toLowerCase() === SERVICE)) {
          const inst = ptr.ptr;
          const txt = recs.find(r => r.type === 16 && r.name === inst)?.txt || {};
          const srv = recs.find(r => r.type === 33 && r.name === inst);
          const a = srv && recs.find(r => r.type === 1 && r.name === srv.target)?.a;
          const id = 'cast:' + (txt.id || inst);
          devices.set(id, { id, type: 'chromecast', name: txt.fn || inst.split('._')[0], model: txt.md || 'Chromecast', address: rinfo.address, /* the device that answered, never an address its answer names (a) */ port: srv?.port || 8009, via: addr });
        }
      });
      s.bind(0, addr, () => {
        try { s.setMulticastInterface(addr); } catch {}
        s.send(q, 5353, '224.0.0.251'); setTimeout(() => s.send(q, 5353, '224.0.0.251'), 500);
      });
      sockets.push(s);
    }
    setTimeout(() => { sockets.forEach(s => { try { s.close(); } catch {} }); resolve([...devices.values()]); }, timeout);
  });
}

// ======================= Cast v2 protocol =======================
function varint(n) { const b = []; while (n > 127) { b.push((n & 127) | 128); n >>>= 7; } b.push(n); return Buffer.from(b); }
function encodeCast({ source, dest, ns, payload }) {
  const str = (field, s) => { const v = Buffer.from(s, 'utf8'); return Buffer.concat([varint((field << 3) | 2), varint(v.length), v]); };
  const body = Buffer.concat([varint(1 << 3), varint(0), str(2, source), str(3, dest), str(4, ns), varint(5 << 3), varint(0), str(6, payload)]);
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  return Buffer.concat([len, body]);
}
function decodeCast(body) {
  const out = {}; let off = 0;
  const readVarint = () => { let n = 0, shift = 0, b; do { b = body[off++]; n |= (b & 127) << shift; shift += 7; } while (b & 128); return n >>> 0; };
  while (off < body.length) {
    const key = readVarint(), field = key >> 3, wire = key & 7;
    if (wire === 0) { const v = readVarint(); out[field] = v; }
    else if (wire === 2) { const len = readVarint(); out[field] = body.slice(off, off + len); off += len; }
    else break;
  }
  return { source: out[2]?.toString(), dest: out[3]?.toString(), ns: out[4]?.toString(), payload: out[6]?.toString() };
}
const NS = { conn: 'urn:x-cast:com.google.cast.tp.connection', hb: 'urn:x-cast:com.google.cast.tp.heartbeat',
  recv: 'urn:x-cast:com.google.cast.receiver', media: 'urn:x-cast:com.google.cast.media' };
const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';

class CastClient {
  constructor(dev) { this.dev = dev; this.reqId = 1; this.waiting = new Map(); this.buf = Buffer.alloc(0); }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = tls.connect({ host: this.dev.address, port: this.dev.port || 8009, rejectUnauthorized: false }, () => {
        this.send(NS.conn, 'receiver-0', { type: 'CONNECT' });
        this.hb = setInterval(() => this.send(NS.hb, 'receiver-0', { type: 'PING' }), 5000);
        resolve();
      });
      this.sock.setTimeout(30000, () => this.close());
      this.sock.on('error', e => { reject(e); this.close(); });
      this.sock.on('close', () => this.close());
      this.sock.on('data', d => this.onData(d));
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0);
      if (this.buf.length < 4 + len) break;
      const msg = decodeCast(this.buf.slice(4, 4 + len)); this.buf = this.buf.slice(4 + len);
      let p; try { p = JSON.parse(msg.payload); } catch { continue; }
      if (msg.ns === NS.hb && p.type === 'PING') this.send(NS.hb, msg.source, { type: 'PONG' });
      if (p.type === 'MEDIA_STATUS' && p.status?.[0]) this.mediaStatus = p.status[0];
      if (p.requestId && this.waiting.has(p.requestId)) { this.waiting.get(p.requestId)(p); this.waiting.delete(p.requestId); }
    }
  }
  send(ns, dest, obj, source = 'sender-0') { if (this.sock && !this.sock.destroyed) this.sock.write(encodeCast({ source, dest, ns, payload: JSON.stringify(obj) })); }
  request(ns, dest, obj) {
    const requestId = this.reqId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiting.delete(requestId); reject(new Error('The Chromecast did not answer.')); }, 15000);
      this.waiting.set(requestId, p => { clearTimeout(t); p.type === 'LOAD_FAILED' || p.type === 'LAUNCH_ERROR' || p.type === 'INVALID_REQUEST' ? reject(new Error(`Chromecast: ${p.type}${p.reason ? ' (' + p.reason + ')' : ''}`)) : resolve(p); });
      this.send(ns, dest, { ...obj, requestId });
    });
  }
  async load({ url, title, contentType, start = 0, subtitleVtt, subtitleLang, duration, converted }) {
    const st = await this.request(NS.recv, 'receiver-0', { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER });
    const app = (st.status?.applications || []).find(a => a.appId === DEFAULT_MEDIA_RECEIVER);
    if (!app) throw new Error('Could not start the media player on the Chromecast.');
    this.transport = app.transportId; this.sessionId = app.sessionId;
    this.send(NS.conn, this.transport, { type: 'CONNECT' });
    const tracks = subtitleVtt ? [{ trackId: 1, type: 'TEXT', subtype: 'SUBTITLES', trackContentId: subtitleVtt, trackContentType: 'text/vtt', name: 'Subtitles', language: subtitleLang || 'en' }] : undefined;
    const r = await this.request(NS.media, this.transport, { type: 'LOAD', autoplay: true, currentTime: converted ? 0 : start, activeTrackIds: tracks ? [1] : [],
      media: { contentId: url, contentType, streamType: 'BUFFERED', duration: duration || undefined, tracks,
        textTrackStyle: tracks ? { backgroundColor: '#00000000', edgeType: 'OUTLINE', edgeColor: '#000000FF', foregroundColor: '#FFFFFFFF', fontScale: 1.1 } : undefined,
        metadata: { metadataType: 0, title } } });
    this.mediaStatus = r.status?.[0] || this.mediaStatus;
  }
  /** Reconnect to a Chromecast that's still playing what we sent (after Wi-Fi blips or the connection timing out). */
  async rejoin() {
    await this.connect();
    const st = await this.request(NS.recv, 'receiver-0', { type: 'GET_STATUS' });
    const app = (st.status?.applications || []).find(a => a.appId === DEFAULT_MEDIA_RECEIVER);
    if (!app) throw new Error('The Chromecast isn’t playing anything from this PC any more.');
    this.transport = app.transportId; this.sessionId = app.sessionId;
    this.send(NS.conn, this.transport, { type: 'CONNECT' });
    const r = await this.request(NS.media, this.transport, { type: 'GET_STATUS' });
    this.mediaStatus = r.status?.[0] || null;
    if (!this.mediaStatus) throw new Error('The Chromecast isn’t playing anything from this PC any more.');
  }
  async status() {
    if (this.closed) throw new Error('Lost the connection to the Chromecast.');
    const r = await this.request(NS.media, this.transport, { type: 'GET_STATUS' }).catch(() => null);
    const ms = r?.status?.[0] || this.mediaStatus || {};
    if (r?.status?.[0]) this.mediaStatus = { ...this.mediaStatus, ...r.status[0] };
    const rs = await this.request(NS.recv, 'receiver-0', { type: 'GET_STATUS' }).catch(() => null);
    const vol = rs?.status?.volume;
    const states = { PLAYING: 'playing', PAUSED: 'paused', BUFFERING: 'buffering', IDLE: 'stopped' };
    return { state: states[ms.playerState] || 'unknown', time: ms.currentTime || 0, duration: ms.media?.duration || this.mediaStatus?.media?.duration || null,
      volume: vol ? (vol.muted ? 0 : vol.level) : null, idleReason: ms.idleReason || null };
  }
  volume(level) { return this.request(NS.recv, 'receiver-0', { type: 'SET_VOLUME', volume: { level: Math.max(0, Math.min(1, level)) } }); }
  subtitles(on) { return this.media('EDIT_TRACKS_INFO', { activeTrackIds: on ? [1] : [] }); }
  media(type, extra = {}) {
    if (!this.transport || !this.mediaStatus) throw new Error('Nothing is playing on the Chromecast.');
    return this.request(NS.media, this.transport, { type, mediaSessionId: this.mediaStatus.mediaSessionId, ...extra });
  }
  async stop() { try { if (this.sessionId && !this.closed) await this.request(NS.recv, 'receiver-0', { type: 'STOP', sessionId: this.sessionId }); } finally { this.close(); } }
  close() { this.closed = true; clearInterval(this.hb); if (this.sock && !this.sock.destroyed) this.sock.destroy(); for (const f of this.waiting.values()) f({ type: 'CLOSED' }); this.waiting.clear(); }
}

// ======================= public API =======================
const known = new Map();  // id -> device
const active = new Map(); // id -> { dev, client (Chromecast) , offset (s, for converted streams that start part-way), duration }

async function discover() {
  const [hits, casts] = await Promise.all([ssdpSearch().catch(() => []), mdnsChromecasts().catch(() => [])]);
  const dl = (await Promise.all(hits.map(h => describeDlna(h).catch(() => null)))).filter(Boolean);
  // Chromecasts often also answer SSDP; prefer the Cast entry for the same address
  const castAddrs = new Set(casts.map(c => c.address));
  const list = [...casts, ...dl.filter(d => !castAddrs.has(d.address))];
  for (const d of list) known.set(d.id, d);
  return list.map(({ id, type, name, model, maker, address }) => ({ id, type, name, model, maker, address, busy: active.has(id) }));
}
const device = id => known.get(id) || null;
function deviceVia(id) { return known.get(id)?.via || null; }

/** opts: { url, title, contentType, start, converted, offset, duration, subtitleVtt, subtitleSrt, subtitleLang } */
async function play(id, opts) {
  const dev = known.get(id); if (!dev) throw new Error('That TV is no longer available. Search again.');
  const prev = active.get(id);
  if (prev?.client) { prev.client.close(); }
  if (dev.type === 'dlna') {
    await dlna.play(dev, { ...opts, subtitleUrl: opts.subtitleSrt });
    active.set(id, { dev, offset: opts.offset || 0, duration: opts.duration || null });
    return;
  }
  const c = new CastClient(dev);
  await c.connect();
  await c.load(opts);
  active.set(id, { dev, client: c, offset: opts.offset || 0, duration: opts.duration || null });
}
async function control(id, action, value) {
  const a = active.get(id);
  if (!a) throw new Error('Nothing is casting to that TV.');
  const { dev, client: c } = a;
  if (dev.type === 'dlna') {
    if (action === 'pause') return dlna.pause(dev);
    if (action === 'resume') return dlna.resume(dev);
    if (action === 'seek') return dlna.seek(dev, value - a.offset);
    if (action === 'volume') return dlna.volume(dev, value);
    if (action === 'stop') { active.delete(id); return dlna.stop(dev); }
  } else {
    if (c.closed && action !== 'stop') { try { await revive(a); } catch { throw new Error('Lost the connection to the Chromecast. Cast again.'); } return control(id, action, value); }
    if (action === 'pause') return c.media('PAUSE');
    if (action === 'resume') return c.media('PLAY');
    if (action === 'seek') return c.media('SEEK', { currentTime: value - a.offset });
    if (action === 'volume') return c.volume(value);
    if (action === 'subtitles') return c.subtitles(!!value);
    if (action === 'stop') { active.delete(id); return c.stop(); }
  }
  throw new Error(action === 'subtitles' ? 'Subtitles can only be switched on or off while casting to a Chromecast.' : 'Unknown action');
}
// The Chromecast connection dropped: open a new one and rejoin its media session (once at a time).
async function revive(a) {
  if (!a.client?.closed) return;
  a.reviving ||= (async () => { const c = new CastClient(a.dev); try { await c.rejoin(); a.client = c; } catch (e) { c.close(); throw e; } })()
    .finally(() => { a.reviving = null; });
  await a.reviving;
}
/** { state: playing|paused|buffering|stopped, time, duration, volume } with times in the video's own seconds. */
async function status(id) {
  const a = active.get(id);
  if (!a) return { state: 'stopped', time: 0, duration: null, volume: null };
  if (a.dev.type !== 'dlna' && a.client.closed) await revive(a);
  const st = a.dev.type === 'dlna' ? await dlna.status(a.dev) : await a.client.status();
  return { ...st, time: (st.time || 0) + a.offset, duration: a.duration || (st.duration ? st.duration + a.offset : null) };
}
async function stop(id) { if (active.has(id)) await control(id, 'stop'); }
function stopAll() { for (const id of [...active.keys()]) stop(id).catch(() => {}); }

module.exports = { discover, play, control, status, stop, stopAll, device, deviceVia, localIPv4s, didl, _test: { encodeCast, decodeCast, parseDns, encodeName } };
