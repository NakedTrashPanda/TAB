#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const fb = r.fetchBodies || [];
// Build segment URL -> {url, variant, seq, t, dur, title}
const segInfo = new Map();
for (const e of fb) {
  if (!/\/v1\/playlist\//.test(e.url)) continue;
  const variant = /\/v1\/playlist\/Co4IDuu/.test(e.url) ? 'main1080' : /\/v1\/playlist\/CtAGZxb7/.test(e.url) ? 'alt360' : 'other';
  const lines = e.body.split('\n');
  let seq = Number((e.body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
  let pending = null;
  for (const l of lines) {
    if (l.startsWith('#EXTINF:')) pending = l;
    else if (l.startsWith('#EXT-X-MAP:URI="')) {
      const u = l.match(/URI="([^"]+)"/)?.[1];
      if (u && !segInfo.has(u)) segInfo.set(u, { variant, seq: 'init', t: e.t, pending: 'MAP' });
    } else if (l.startsWith('http')) {
      const u = l.trim();
      if (!segInfo.has(u)) segInfo.set(u, { variant, seq, t: e.t, pending });
      seq++;
    }
  }
}
const segs = r.all.filter((e) => /cloudfront\.hls\.ttvnw\.net\/v1\/segment\//.test(e.url));
console.log('total cloudfront segment reqs:', segs.length);
for (const e of segs) {
  const info = segInfo.get(e.url);
  console.log(String(e.t).padStart(7), e.status ?? e.failed, info ? `${info.variant} seq=${info.seq} firstPlaylist@${info.t}` : 'UNKNOWN', e.url.split('/v1/segment/')[1].slice(0, 20));
}
