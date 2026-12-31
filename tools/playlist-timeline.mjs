#!/usr/bin/env node
// Summarize every distinct media playlist in a capture JSON (t, seq, live vs ad segments).
// Usage: node tools/playlist-timeline.mjs <capture.json> [--all]

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/playlist-timeline.mjs <capture.json> [--all]');
  process.exit(2);
}
const r = JSON.parse(readFileSync(file, 'utf8'));
const seen = new Set();
let n = -1;
for (const p of r.fetchBodies || []) {
  if (!/EXTM3U/.test(p.body || '') || /#EXT-X-STREAM-INF/.test(p.body)) continue;
  if (seen.has(p.t)) continue;
  seen.add(p.t);
  n++;
  const m = p.body;
  const seq = (m.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1];
  const liveSeq = (m.match(/#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/) || [])[1];
  let live = 0, ad = 0;
  const adNames = new Map();
  for (const line of m.split('\n')) {
    const x = line.match(/^#EXTINF:[0-9.]+,(.*)$/);
    if (!x) continue;
    if (x[1] === 'live') live++;
    else { ad++; adNames.set(x[1], (adNames.get(x[1]) || 0) + 1); }
  }
  const urls = (m.match(/^https?:/gm) || []).length;
  const maps = (m.match(/#EXT-X-MAP/g) || []).length;
  const disc = (m.match(/#EXT-X-DISCONTINUITY/g) || []).length;
  const adCls = /twitch-stitched-ad/.test(m) ? 'stitched' : /twitch-ad-quartile/.test(m) ? 'quartile' : '-';
  const summary = [...adNames.entries()].map(([k, v]) => `${k}x${v}`).join(', ');
  if (process.argv.includes('--all') || live === 0 || ad > 0 || n % 10 === 0) {
    console.log(`@${p.t}ms len=${m.length} seq=${seq} liveSeq=${liveSeq ?? '-'} ext=${live + ad} live=${live} ad=${ad} urls=${urls} maps=${maps} disc=${disc} cls=${adCls}${ad ? ' [' + summary.slice(0, 150) + ']' : ''}`);
  }
}
