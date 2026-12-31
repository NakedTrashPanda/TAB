#!/usr/bin/env node
// Deep-dive on HLS responses from a capture JSON.
// Usage: node tools/hls-report.mjs evidence/capture-<stamp>.json

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/hls-report.mjs <capture.json>');
  process.exit(2);
}
const r = JSON.parse(readFileSync(file, 'utf8'));
const pick = process.argv[3] || 'stitched';
const bodies = (r.fetchBodies || []).filter((e) => /EXTM3U/.test(e.body || ''));

// Timeline of every media playlist fetch (dedupe by t+len), flag ad breaks.
const seen = new Set();
let prevFlag = null;
const timeline = [];
for (const b of bodies) {
  const key = `${b.t}:${b.body.length}:${b.url.slice(30, 50)}`;
  if (seen.has(key)) continue;
  seen.add(key);
  const isMaster = /#EXT-X-STREAM-INF/.test(b.body);
  if (isMaster) continue;
  const flag = /twitch-stitched-ad|twitch-ad-quartile|EXT-X-CUE-OUT/i.test(b.body) ? 'AD' : prevFlag === 'AD' ? 'post-ad?' : 'clean';
  if (flag !== prevFlag || flag === 'AD') {
    const seq = (b.body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1];
    const infs = (b.body.match(/#EXTINF/g) || []).length;
    timeline.push(`${b.t}ms session=${b.session} len=${b.body.length} seq=${seq} EXTINF=${infs} -> ${flag}`);
  }
  prevFlag = flag;
}
console.log('--- playlist timeline transitions');
console.log(timeline.join('\n'));

// Extract DATERANGE lines of interest from every distinct ad-break playlist.
const interesting = new Map();
for (const b of bodies) {
  if (!/twitch-stitched-ad|twitch-ad-quartile|EXT-X-CUE-OUT/i.test(b.body)) continue;
  for (const line of b.body.split('\n')) {
    if (!/twitch-stitched-ad|twitch-ad-quartile|EXT-X-CUE-OUT|EXT-X-DISCONTINUITY|EXT-X-CUE-IN/.test(line)) continue;
    const id = line.split(',X-')[0].slice(0, 160);
    if (!interesting.has(id)) interesting.set(id, line);
  }
}
console.log('\n--- ad DATERANGE / cue lines (first 20, truncated)');
let n = 0;
for (const line of interesting.values()) {
  console.log(`  ${line.slice(0, 420)}${line.length > 420 ? ' …' : ''}`);
  if (++n >= 20) break;
}

// Segment hosts inside normal vs ad playlists.
const hostsIn = (body) => [...new Set([...body.matchAll(/^https?:\/\/([^/]+)\//gm)].map((m) => m[1]))];
for (const [label, re] of [['clean', /twitch-stitched-ad/], ['ad', /twitch-stitched-ad/]]) {
  const sample = bodies.find((b) => !/#EXT-X-STREAM-INF/.test(b.body) && (label === 'clean' ? !re.test(b.body) : re.test(b.body)));
  if (sample) console.log(`\nsegment hosts in ${label} playlist: ${hostsIn(sample.body).join(', ')}`);
}

// Ad-segment lines: print the URLs immediately following EXTINF inside a stitched-ad window.
const adPl = bodies.find((b) => /twitch-stitched-ad/.test(b.body));
if (adPl) {
  const lines = adPl.body.split('\n');
  console.log('\n--- first stitched-ad playlist: lines around first ad marker (indices)');
  const i = lines.findIndex((l) => /twitch-stitched-ad/.test(l));
  console.log(lines.slice(Math.max(0, i - 2), i + 8).map((l) => '  ' + l.slice(0, 300)).join('\n'));
  const segUrls = lines.filter((l) => /^https?:\/\//.test(l));
  console.log(`segments: ${segUrls.length}, first 3 hosts: ${[...new Set(segUrls.map((u) => { try { return new URL(u).host; } catch { return '?'; } }))].slice(0, 5).join(', ')}`);
}

// Requests in a window around the first ad playlist.
const adT = bodies.find((b) => /twitch-stitched-ad/.test(b.body))?.t;
if (adT != null) {
  console.log(`\n--- requests between ${adT - 4000}ms and ${adT + 4000}ms (excluding assets/images)`);
  const win = r.all.filter((e) => e.t >= adT - 4000 && e.t <= adT + 4000 && !/\.(js|css|png|jpg|webp|woff2?)(\?|$)/.test(e.url));
  const keys = new Set();
  for (const e of win) {
    const k = `${e.type} ${e.session} ${e.url.split('?')[0].slice(0, 90)}`;
    if (keys.has(k)) continue;
    keys.add(k);
    console.log(`  ${e.t}ms ${e.status ?? ''} ${e.type} ${e.session} ${e.url.slice(0, 140)}`);
  }
}
