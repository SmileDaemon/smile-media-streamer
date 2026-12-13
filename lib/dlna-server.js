'use strict';
// DLNA / UPnP media server: lets smart TVs, game consoles and other DLNA players on the home network browse the
// library and play videos themselves ("Smile Media Streamer" shows up in the TV's sources / media player).
// Off unless an admin turns it on (Settings → Other devices). TVs have no accounts, so it only offers the sections
// the admin picks (never Adult, never hidden videos), and only answers devices on this PC's own home-network subnets
// (not Tailscale, not loopback).
// Files a TV can't play are also offered as a live conversion (lib/tvstream.js), listed first.
const dgram = require('dgram');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tv = require('./tvstream');

const SSDP_ADDR = '239.255.255.250', SSDP_PORT = 1900;
const xmlEsc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xmlText = (xml, tag) => { const m = new RegExp(`<(?:\\w+:)?${tag}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${tag}>`, 'i').exec(xml); return m ? m[1].trim() : ''; };
const b64 = s => Buffer.from(s, 'utf8').toString('base64url'), unb64 = s => { try { return Buffer.from(s, 'base64url').toString('utf8'); } catch { return ''; } };
const norm = s => String(s || '').toLowerCase().replace(/^the\s+/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// Home-network IPv4 addresses of this PC with their netmasks (no Tailscale, VPN or virtual adapters)
function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|Loopback|Tailscale|WSL|Hyper-V|ZeroTier|TAP|VPN|NordLynx/i.test(name)) continue;
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.') && !a.address.startsWith('100.')) out.push({ address: a.address, netmask: a.netmask });
  }
  return out;
}
const sameNet = (ip, a) => { const x = ip.split('.').map(Number), y = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number); return x.every((b, i) => (b & m[i]) === (y[i] & m[i])); };

// Only devices on one of this PC's own home-network subnets: never Tailscale (100.64.0.0/10, which can include
// nodes other people share with the user), never loopback or other VPNs.
function onHomeNetwork(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  if (a === 127 || (a === 100 && b >= 64 && b <= 127)) return false;
  return lanAddresses().some(x => sameNet(ip, x));
}

/**
 * ctx: { allVideos(), meta, titleOf(v), category(v), VIDEO_TYPES, THUMBS, ICON, streamFile(req,res,file,type,headers),
 *        getFfmpeg(), encoder(ffmpegPath), sidecarSubs(path), readSubAsVtt(file), onLibraryChange(fn), version }
 */
function createDlnaServer(ctx) {
  let httpSrv = null, ssdp = null, notifyTimer = null, port = 0, opts = null, updateId = 1;
  ctx.onLibraryChange?.(() => { updateId++; });

  // ---------------- the library as a tree of folders ----------------
  function videos() {
    const allowed = new Set(opts?.sections || ['none', 'anime']);
    return ctx.allVideos().filter(v => {
      const cat = ctx.category(v);
      return cat !== 'adult' && allowed.has(cat) && !ctx.meta[v.id]?.hidden && !v.external;
    });
  }
  const isEp = v => v.parsed?.season != null || v.parsed?.episode != null;
  const showName = v => ctx.meta[v.id]?.series || v.parsed?.title || 'Unknown show';
  const byTitle = (a, b) => norm(ctx.titleOf(a)).localeCompare(norm(ctx.titleOf(b)));
  const byEp = (a, b) => (a.parsed.season || 0) - (b.parsed.season || 0) || (a.parsed.episode || 0) - (b.parsed.episode || 0) || byTitle(a, b);

  // Returns { title, children: [{ id, title, container: true } | { id, video }] } for an object id, or null.
  function node(id) {
    const vids = videos();
    const cont = (cid, title, count) => ({ id: cid, title, container: true, count });
    if (id === '0') {
      const shows = vids.filter(v => isEp(v) && ctx.category(v) !== 'anime'), anime = vids.filter(v => ctx.category(v) === 'anime');
      const movies = vids.filter(v => !isEp(v) && ctx.category(v) !== 'anime');
      return { title: opts.name, children: [
        cont('recent', 'Recently added', Math.min(50, vids.length)),
        shows.length && cont('shows', 'Shows', new Set(shows.map(showName)).size),
        movies.length && cont('movies', 'Movies', movies.length),
        anime.length && cont('anime', 'Anime', new Set(anime.map(showName)).size),
        cont('folders', 'Folders', new Set(vids.map(v => v.root)).size),
      ].filter(Boolean) };
    }
    if (id === 'recent') return { title: 'Recently added', children: vids.slice().sort((a, b) => (b.mtime || 0) - (a.mtime || 0)).slice(0, 50).map(v => ({ id: 'v:' + v.id, video: v })) };
    if (id === 'movies') return { title: 'Movies', children: vids.filter(v => !isEp(v) && ctx.category(v) !== 'anime').sort(byTitle).map(v => ({ id: 'v:' + v.id, video: v })) };
    if (id === 'shows' || id === 'anime') {
      const pool = vids.filter(v => id === 'anime' ? ctx.category(v) === 'anime' : isEp(v) && ctx.category(v) !== 'anime');
      const groups = new Map(); for (const v of pool) { const n = showName(v); if (!groups.has(n)) groups.set(n, []); groups.get(n).push(v); }
      return { title: id === 'anime' ? 'Anime' : 'Shows', children: [...groups.entries()].sort((a, b) => norm(a[0]).localeCompare(norm(b[0])))
        .map(([n, list]) => cont(`show:${id}:${b64(n)}`, n, new Set(list.map(v => v.parsed.season ?? 0)).size > 1 ? new Set(list.map(v => v.parsed.season ?? 0)).size : list.length)) };
    }
    let m;
    if ((m = /^show:(shows|anime):([\w-]+)(?::(\d+))?$/.exec(id))) {
      const n = unb64(m[2]);
      const list = vids.filter(v => showName(v) === n && (m[1] === 'anime' ? ctx.category(v) === 'anime' : isEp(v) && ctx.category(v) !== 'anime')).sort(byEp);
      if (!list.length) return null;
      const seasons = [...new Set(list.map(v => v.parsed.season ?? 0))].sort((a, b) => a - b);
      if (m[3] == null && seasons.length > 1) return { title: n, children: seasons.map(s => cont(`show:${m[1]}:${m[2]}:${s}`, s ? `Season ${s}` : 'Specials', list.filter(v => (v.parsed.season ?? 0) === s).length)) };
      return { title: m[3] == null ? n : `${n} – Season ${m[3]}`, children: list.filter(v => m[3] == null || (v.parsed.season ?? 0) === +m[3]).map(v => ({ id: 'v:' + v.id, video: v })) };
    }
    if (id === 'folders') {
      const roots = [...new Set(vids.map(v => v.root))].sort();
      return { title: 'Folders', children: roots.map(r => cont('dir:' + b64(r + '\n'), path.basename(r) || r, vids.filter(v => v.root === r).length)) };
    }
    if ((m = /^dir:([\w-]+)$/.exec(id))) {
      const [root, sub = ''] = unb64(m[1]).split('\n');
      const here = vids.filter(v => v.root === root && (sub === '' || (v.folder || '') === sub || (v.folder || '').startsWith(sub + path.sep) || (v.folder || '').startsWith(sub + '/')));
      if (!here.length) return null;
      const subs = new Set(), files = [];
      for (const v of here) {
        const rest = (v.folder || '').slice(sub ? sub.length + 1 : 0);
        if ((v.folder || '') === sub) files.push(v); else if (rest) subs.add(rest.split(/[\\/]/)[0]);
      }
      return { title: sub ? path.basename(sub) : path.basename(root) || root, children: [
        ...[...subs].sort().map(s => cont('dir:' + b64(root + '\n' + (sub ? sub + path.sep : '') + s), s, null)),
        ...files.sort(byEp).map(v => ({ id: 'v:' + v.id, video: v })),
      ] };
    }
    return null;
  }
  function parentOf(id) {
    if (id === '0') return '-1';
    if (['recent', 'shows', 'movies', 'anime', 'folders'].includes(id)) return '0';
    let m;
    if ((m = /^show:(shows|anime):([\w-]+)(?::\d+)?$/.exec(id))) return /:\d+$/.test(id) ? `show:${m[1]}:${m[2]}` : m[1];
    if ((m = /^dir:([\w-]+)$/.exec(id))) { const [root, sub = ''] = unb64(m[1]).split('\n'); if (!sub) return 'folders'; const up = path.dirname(sub); return 'dir:' + b64(root + '\n' + (up === '.' ? '' : up)); }
    return '0';
  }

  // ---------------- DIDL-Lite ----------------
  function itemXml(v, parent, host) {
    const base = `http://${host}:${port}/dlna`;
    const ext = v.ext, mime = ctx.VIDEO_TYPES[ext] || 'video/mp4';
    const probe = ctx.meta[v.id]?.probe?.mtime === v.mtime ? ctx.meta[v.id].probe : null;
    const how = tv.plan('dlna', ext, probe);
    const dur = ctx.meta[v.id]?.duration || probe?.duration;
    const durAttr = dur ? ` duration="${tv.toHms(dur)}.000"` : '';
    const resAttr = probe?.video?.width ? ` resolution="${probe.video.width}x${probe.video.height}"` : '';
    const original = `<res protocolInfo="http-get:*:${mime}:DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000" size="${v.size || 0}"${durAttr}${resAttr}>${base}/media/${v.id}${ext}</res>`;
    const converted = ctx.getFfmpeg() ? `<res protocolInfo="http-get:*:video/mpeg:DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=0d500000000000000000000000000000"${durAttr}>${base}/stream/${v.id}.ts</res>` : '';
    const thumb = ctx.meta[v.id]?.thumb || fs.existsSync(path.join(ctx.THUMBS, v.id + '.jpg'))
      ? `<upnp:albumArtURI dlna:profileID="JPEG_TN">${base}/thumb/${v.id}.jpg</upnp:albumArtURI>` : '';
    const sub = subsFor.has(v.id) ? `<sec:CaptionInfoEx sec:type="srt">${base}/sub/${v.id}.srt</sec:CaptionInfoEx><res protocolInfo="http-get:*:text/srt:*">${base}/sub/${v.id}.srt</res>` : '';
    const title = ctx.titleOf(v) + (isEp(v) && v.parsed.episode != null ? '' : '');
    return `<item id="v:${v.id}" parentID="${xmlEsc(parent)}" restricted="1"><dc:title>${xmlEsc(title)}</dc:title><upnp:class>object.item.videoItem</upnp:class>${thumb}`
      + (how === 'direct' ? original + converted : converted + original) + sub + '</item>';
  }
  const containerXml = (c, parent) => `<container id="${xmlEsc(c.id)}" parentID="${xmlEsc(parent)}" restricted="1" searchable="0"${c.count != null ? ` childCount="${c.count}"` : ''}><dc:title>${xmlEsc(c.title)}</dc:title><upnp:class>object.container.storageFolder</upnp:class></container>`;
  const didl = inner => `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/" xmlns:sec="http://www.sec.co.kr/">${inner}</DIDL-Lite>`;

  // subtitle files next to videos, looked up while browsing (so the item can say it has them)
  const subsFor = new Map(); // id -> srt/vtt file
  async function findSubs(list) {
    await Promise.all(list.filter(v => !subsFor.has(v.id)).map(async v => {
      const s = (await ctx.sidecarSubs(v.path).catch(() => []))[0];
      if (s) subsFor.set(v.id, s.file);
    }));
  }

  // ---------------- SOAP ----------------
  async function browse(body, host) {
    const id = xmlText(body, 'ObjectID') || '0', flag = xmlText(body, 'BrowseFlag');
    const startAt = +xmlText(body, 'StartingIndex') || 0, count = +xmlText(body, 'RequestedCount') || 0;
    let inner = '', returned = 0, total = 0;
    if (flag === 'BrowseMetadata') {
      if (id.startsWith('v:')) {
        const v = videos().find(x => x.id === id.slice(2)); if (!v) return null;
        await findSubs([v]); inner = itemXml(v, '0', host);
      } else {
        const n = node(id); if (!n) return null;
        inner = containerXml({ id, title: n.title, count: n.children.length }, parentOf(id));
      }
      returned = total = 1;
    } else {
      const n = node(id); if (!n) return null;
      total = n.children.length;
      const page = n.children.slice(startAt, count ? startAt + count : undefined);
      await findSubs(page.filter(c => c.video).map(c => c.video));
      inner = page.map(c => c.container ? containerXml(c, id) : itemXml(c.video, id, host)).join('');
      returned = page.length;
    }
    return `<Result>${xmlEsc(didl(inner))}</Result><NumberReturned>${returned}</NumberReturned><TotalMatches>${total}</TotalMatches><UpdateID>${updateId}</UpdateID>`;
  }
  const soapReply = (res, action, svc, inner) => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action}Response xmlns:u="${svc}">${inner}</u:${action}Response></s:Body></s:Envelope>`;
    res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"', 'Content-Length': Buffer.byteLength(xml), EXT: '' }); res.end(xml);
  };
  const soapError = (res, code, desc) => {
    const xml = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${desc}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`;
    res.writeHead(500, { 'Content-Type': 'text/xml; charset="utf-8"' }); res.end(xml);
  };
  const CDS = 'urn:schemas-upnp-org:service:ContentDirectory:1', CMS = 'urn:schemas-upnp-org:service:ConnectionManager:1';
  const PROTOCOLS = ['video/mp4', 'video/x-matroska', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/mpeg', 'video/x-ms-wmv', 'video/x-flv', 'text/srt']
    .map(m => `http-get:*:${m}:*`).join(',');

  // ---------------- description documents ----------------
  const description = host => `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0" xmlns:sec="http://www.sec.co.kr/dlna"><specVersion><major>1</major><minor>0</minor></specVersion><device>
<deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType><friendlyName>${xmlEsc(opts.name)}</friendlyName>
<manufacturer>Smile Media Streamer</manufacturer><modelName>Smile Media Streamer</modelName><modelNumber>${xmlEsc(ctx.version)}</modelNumber><modelDescription>Video library</modelDescription>
<UDN>uuid:${opts.uuid}</UDN><dlna:X_DLNADOC>DMS-1.50</dlna:X_DLNADOC><sec:ProductCap>smi,DCM10,getMediaInfo.sec,getCaptionInfo.sec</sec:ProductCap>
<iconList><icon><mimetype>image/png</mimetype><width>192</width><height>192</height><depth>24</depth><url>/dlna/icon.png</url></icon></iconList>
<serviceList>
<service><serviceType>${CDS}</serviceType><serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId><SCPDURL>/dlna/cds.xml</SCPDURL><controlURL>/dlna/cds/control</controlURL><eventSubURL>/dlna/cds/event</eventSubURL></service>
<service><serviceType>${CMS}</serviceType><serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId><SCPDURL>/dlna/cms.xml</SCPDURL><controlURL>/dlna/cms/control</controlURL><eventSubURL>/dlna/cms/event</eventSubURL></service>
</serviceList><presentationURL>http://${host}:${port}/dlna/</presentationURL></device></root>`;
  const arg = (name, dir, rel) => `<argument><name>${name}</name><direction>${dir}</direction><relatedStateVariable>${rel}</relatedStateVariable></argument>`;
  const action = (name, args) => `<action><name>${name}</name><argumentList>${args.join('')}</argumentList></action>`;
  const svar = (name, type, ev = 'no') => `<stateVariable sendEvents="${ev}"><name>${name}</name><dataType>${type}</dataType></stateVariable>`;
  const scpd = (actions, vars) => `<?xml version="1.0" encoding="utf-8"?><scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><actionList>${actions.join('')}</actionList><serviceStateTable>${vars.join('')}</serviceStateTable></scpd>`;
  const CDS_SCPD = scpd([
    action('Browse', [arg('ObjectID', 'in', 'A_ARG_TYPE_ObjectID'), arg('BrowseFlag', 'in', 'A_ARG_TYPE_BrowseFlag'), arg('Filter', 'in', 'A_ARG_TYPE_Filter'), arg('StartingIndex', 'in', 'A_ARG_TYPE_Index'), arg('RequestedCount', 'in', 'A_ARG_TYPE_Count'), arg('SortCriteria', 'in', 'A_ARG_TYPE_SortCriteria'), arg('Result', 'out', 'A_ARG_TYPE_Result'), arg('NumberReturned', 'out', 'A_ARG_TYPE_Count'), arg('TotalMatches', 'out', 'A_ARG_TYPE_Count'), arg('UpdateID', 'out', 'A_ARG_TYPE_UpdateID')]),
    action('GetSearchCapabilities', [arg('SearchCaps', 'out', 'SearchCapabilities')]), action('GetSortCapabilities', [arg('SortCaps', 'out', 'SortCapabilities')]),
    action('GetSystemUpdateID', [arg('Id', 'out', 'SystemUpdateID')])], [
    svar('A_ARG_TYPE_ObjectID', 'string'), svar('A_ARG_TYPE_BrowseFlag', 'string'), svar('A_ARG_TYPE_Filter', 'string'), svar('A_ARG_TYPE_Index', 'ui4'), svar('A_ARG_TYPE_Count', 'ui4'),
    svar('A_ARG_TYPE_SortCriteria', 'string'), svar('A_ARG_TYPE_Result', 'string'), svar('A_ARG_TYPE_UpdateID', 'ui4'), svar('SearchCapabilities', 'string'), svar('SortCapabilities', 'string'), svar('SystemUpdateID', 'ui4', 'yes')]);
  const CMS_SCPD = scpd([
    action('GetProtocolInfo', [arg('Source', 'out', 'SourceProtocolInfo'), arg('Sink', 'out', 'SinkProtocolInfo')]),
    action('GetCurrentConnectionIDs', [arg('ConnectionIDs', 'out', 'CurrentConnectionIDs')])], [
    svar('SourceProtocolInfo', 'string', 'yes'), svar('SinkProtocolInfo', 'string', 'yes'), svar('CurrentConnectionIDs', 'string', 'yes')]);

  // ---------------- HTTP ----------------
  async function onHttp(req, res) {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!onHomeNetwork(ip)) { res.writeHead(403); return res.end(); }
    const host = String(req.socket.localAddress || '').replace(/^::ffff:/, '');
    const p = new URL(req.url, 'http://x').pathname;
    let m;
    try {
      if (req.method === 'SUBSCRIBE' || req.method === 'UNSUBSCRIBE') { // some TVs insist on event subscriptions; there are no events to send
        res.writeHead(200, { SID: req.headers.sid || `uuid:${crypto.randomUUID()}`, TIMEOUT: 'Second-1800', 'Content-Length': 0 }); return res.end();
      }
      if (req.method === 'POST' && (p === '/dlna/cds/control' || p === '/dlna/cms/control')) {
        let body = ''; for await (const c of req) { body += c; if (body.length > 64 * 1024) break; }
        const act = (/#(\w+)"?\s*$/.exec(req.headers.soapaction || '') || [])[1] || '';
        if (p === '/dlna/cms/control') {
          if (act === 'GetProtocolInfo') return soapReply(res, act, CMS, `<Source>${PROTOCOLS}</Source><Sink></Sink>`);
          if (act === 'GetCurrentConnectionIDs') return soapReply(res, act, CMS, '<ConnectionIDs>0</ConnectionIDs>');
          if (act === 'GetCurrentConnectionInfo') return soapReply(res, act, CMS, '<RcsID>-1</RcsID><AVTransportID>-1</AVTransportID><ProtocolInfo></ProtocolInfo><PeerConnectionManager></PeerConnectionManager><PeerConnectionID>-1</PeerConnectionID><Direction>Output</Direction><Status>OK</Status>');
          return soapError(res, 401, 'Invalid Action');
        }
        if (act === 'Browse') { const r = await browse(body, host); return r ? soapReply(res, act, CDS, r) : soapError(res, 701, 'No such object'); }
        if (act === 'GetSystemUpdateID') return soapReply(res, act, CDS, `<Id>${updateId}</Id>`);
        if (act === 'GetSearchCapabilities') return soapReply(res, act, CDS, '<SearchCaps></SearchCaps>');
        if (act === 'GetSortCapabilities') return soapReply(res, act, CDS, '<SortCaps></SortCaps>');
        if (act === 'X_GetFeatureList') return soapReply(res, act, CDS, `<FeatureList>${xmlEsc('<?xml version="1.0" encoding="UTF-8"?><Features xmlns="urn:schemas-upnp-org:av:avs"><Feature name="samsung.com_BASICVIEW" version="1"><container id="0" type="object.item.videoItem"/></Feature></Features>')}</FeatureList>`);
        if (act === 'X_SetBookmark') return soapReply(res, act, CDS, '');
        return soapError(res, 401, 'Invalid Action');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      if (p === '/dlna/desc.xml') { const x = description(host); res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"', 'Content-Length': Buffer.byteLength(x) }); return res.end(x); }
      if (p === '/dlna/cds.xml' || p === '/dlna/cms.xml') { const x = p === '/dlna/cds.xml' ? CDS_SCPD : CMS_SCPD; res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' }); return res.end(x); }
      if (p === '/dlna/icon.png') return ctx.streamFile(req, res, ctx.ICON, 'image/png');
      if (p === '/dlna/' || p === '/dlna') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(`${opts.name}: a Smile Media Streamer library for TVs and DLNA players.`); }
      const video = id => videos().find(v => v.id === id);
      if ((m = /^\/dlna\/media\/([a-f0-9]{16})\.[a-z0-9]+$/.exec(p))) {
        const v = video(m[1]); if (!v) { res.writeHead(404); return res.end(); }
        return ctx.streamFile(req, res, v.path, ctx.VIDEO_TYPES[v.ext] || 'application/octet-stream', { 'transferMode.dlna.org': 'Streaming',
          'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
          ...(subsFor.has(v.id) && req.headers['getcaptioninfo.sec'] ? { 'CaptionInfo.sec': `http://${host}:${port}/dlna/sub/${v.id}.srt` } : {}) });
      }
      if ((m = /^\/dlna\/stream\/([a-f0-9]{16})\.ts$/.exec(p))) {
        const v = video(m[1]), f = ctx.getFfmpeg(); if (!v || !f) { res.writeHead(404); return res.end(); }
        const probe = ctx.meta[v.id]?.probe;
        const how = probe?.video?.codec === 'h264' ? 'audio' : 'full';
        return tv.stream(req, res, { ffmpeg: f.path, encoder: how === 'full' ? await ctx.encoder(f.path) : null, input: v.path, how, format: 'ts',
          extraHeaders: { 'Content-Type': 'video/mpeg', 'transferMode.dlna.org': 'Streaming', 'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=0d500000000000000000000000000000' } });
      }
      if ((m = /^\/dlna\/thumb\/([a-f0-9]{16})\.jpg$/.exec(p))) {
        const f = path.join(ctx.THUMBS, m[1] + '.jpg');
        if (!video(m[1]) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
        return ctx.streamFile(req, res, f, 'image/jpeg', { 'contentFeatures.dlna.org': 'DLNA.ORG_PN=JPEG_TN' });
      }
      if ((m = /^\/dlna\/sub\/([a-f0-9]{16})\.srt$/.exec(p))) {
        const v = video(m[1]); if (!v) { res.writeHead(404); return res.end(); }
        await findSubs([v]); const file = subsFor.get(v.id); if (!file) { res.writeHead(404); return res.end(); }
        const text = /\.srt$/i.test(file) ? fs.readFileSync(file) : tv.vttToSrt(await ctx.readSubAsVtt(file));
        res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8' }); return res.end(text);
      }
      res.writeHead(404); res.end();
    } catch (e) { if (!res.headersSent) { res.writeHead(500); } res.end(); }
  }

  // ---------------- SSDP: answer searches and announce ourselves ----------------
  const TYPES = () => ['upnp:rootdevice', `uuid:${opts.uuid}`, 'urn:schemas-upnp-org:device:MediaServer:1', CDS, CMS];
  const usn = t => t.startsWith('uuid:') ? t : `uuid:${opts.uuid}::${t}`;
  const SERVER = `${os.type()}/${os.release()} UPnP/1.0 SmileVideoViewer/${ctx.version}`;
  function location(forIp) { const a = lanAddresses().find(x => sameNet(forIp, x)) || lanAddresses()[0]; return a ? `http://${a.address}:${port}/dlna/desc.xml` : null; }
  function onSearch(buf, rinfo) {
    const text = buf.toString();
    if (!/^M-SEARCH \* HTTP\/1\.1/i.test(text) || !/ssdp:discover/i.test(text)) return;
    const st = (/^ST:\s*(.+)$/im.exec(text) || [])[1]?.trim(); if (!st) return;
    const loc = location(rinfo.address); if (!loc || !onHomeNetwork(rinfo.address)) return;
    const matches = st === 'ssdp:all' ? TYPES() : TYPES().filter(t => t.toLowerCase() === st.toLowerCase());
    const mx = Math.min(5, +((/^MX:\s*(\d+)/im.exec(text) || [])[1] || 1));
    matches.forEach((t, i) => setTimeout(() => {
      const msg = `HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nDATE: ${new Date().toUTCString()}\r\nEXT:\r\nLOCATION: ${loc}\r\nSERVER: ${SERVER}\r\nST: ${t}\r\nUSN: ${usn(t)}\r\n\r\n`;
      ssdp?.send(msg, rinfo.port, rinfo.address);
    }, Math.random() * mx * 300 + i * 20));
  }
  function notify(kind) {
    for (const a of lanAddresses()) {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => { try { s.close(); } catch {} });
      s.bind(0, a.address, () => {
        try { s.setMulticastInterface(a.address); } catch {}
        const msgs = TYPES().map(t => `NOTIFY * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nCACHE-CONTROL: max-age=1800\r\nLOCATION: http://${a.address}:${port}/dlna/desc.xml\r\nNT: ${t}\r\nNTS: ssdp:${kind}\r\nSERVER: ${SERVER}\r\nUSN: ${usn(t)}\r\n\r\n`);
        let n = 0; for (const msg of msgs) s.send(msg, SSDP_PORT, SSDP_ADDR, () => { if (++n === msgs.length) setTimeout(() => { try { s.close(); } catch {} }, 100); });
      });
    }
  }

  // ---------------- start / stop ----------------
  async function start(o) {
    await stop();
    opts = { name: o.name || `Smile Media Streamer (${os.hostname()})`, uuid: o.uuid, sections: o.sections || ['none', 'anime'] };
    httpSrv = http.createServer(onHttp);
    await new Promise((resolve, reject) => {
      const tryPort = pt => {
        httpSrv.once('error', e => { if (e.code === 'EADDRINUSE' && pt) tryPort(0); else reject(e); });
        httpSrv.listen(pt, '0.0.0.0', () => { port = httpSrv.address().port; resolve(); });
      };
      tryPort(o.port || 8200);
    });
    ssdp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    ssdp.on('message', onSearch);
    ssdp.on('error', e => console.warn(`[dlna] SSDP: ${e.message}`));
    await new Promise(resolve => ssdp.bind(SSDP_PORT, () => {
      for (const a of lanAddresses()) { try { ssdp.addMembership(SSDP_ADDR, a.address); } catch (e) { console.warn(`[dlna] can't listen on ${a.address}: ${e.message}`); } }
      resolve();
    }));
    notify('alive'); setTimeout(() => notify('alive'), 2000);
    notifyTimer = setInterval(() => notify('alive'), 10 * 60 * 1000);
    console.log(`[dlna] media server "${opts.name}" on port ${port}`);
  }
  async function stop() {
    clearInterval(notifyTimer); notifyTimer = null;
    if (ssdp) { try { notify('byebye'); } catch {} try { ssdp.close(); } catch {} ssdp = null; }
    if (httpSrv) { await new Promise(r => httpSrv.close(() => r())); httpSrv = null; }
    port = 0;
  }
  const status = () => ({ on: !!httpSrv, port, name: opts?.name || null, addresses: lanAddresses().map(a => a.address), videos: httpSrv ? videos().length : 0 });
  return { start, stop, status };
}

module.exports = { createDlnaServer, lanAddresses, onHomeNetwork };
