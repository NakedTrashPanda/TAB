#!/usr/bin/env node
// Summarize a tools/capture.mjs JSON: playlists, ad markers, ad requests, GQL ops.
// Usage: node tools/analyze-capture.mjs evidence/capture-<stamp>.json

import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/analyze-capture.mjs <capture.json>');
  process.exit(2);
}
const r = JSON.parse(readFileSync(file, 'utf8'));
console.log(`requests: ${r.requestCount}, duration: ${r.durationMs}ms, file: ${file}`);
console.log('pageState:', JSON.stringify(r.pageState));
console.log('');

const bodies = r.fetchBodies?.length ? r.fetchBodies : r.all.filter((e) => e.body).map((e) => ({ ...e, ct: e.mime }));
const playlists = bodies.filter((e) => /EXTM3U/.test(e.body || ''));
const classes = new Set();
const adlike = [];
for (const p of playlists) {
  for (const m of (p.body || '').matchAll(/CLASS="([^"]+)"/g)) classes.add(m[1]);
  if (/stitched|CUE-(?:OUT|IN)|STREAM-DISCONTINUITY|maf-ad|twitch-ad|ad-break|EXT-X-CUE/i.test(p.body || '')) adlike.push(p);
}
console.log(`--- HLS responses with bodies: ${playlists.length} (${new Set(playlists.map((e) => e.url.split('?')[0])).size} unique URLs)`);
console.log(`DATERANGE classes seen: ${[...classes].sort().join(', ') || '(none)'}`);
if (playlists.length) {
  const first = playlists[0];
  const last = playlists.at(-1);
  console.log(`first @${first.t}ms (${first.session}, ${first.status}, ${first.body.length}b), last @${last.t}ms (${last.session}, ${last.status}, ${last.body.length}b)`);
}
if (adlike.length) {
  console.log(`\n!!! ${adlike.length} ad-like playlist responses !!!`);
  const p = adlike[0];
  console.log(`first @${p.t}ms ${p.session} status=${p.status} len=${p.body.length} ct=${p.ct}`);
  const lines = p.body.split('\n');
  const keep = lines.filter((l, i) => /DATERANGE|CUE|DISCONTINUITY|stitched|MAF|trigger|#EXTINF|\.ts|\.m4s|segment/i.test(l) || (i > 0 && /segment|\.ts|\.m4s/i.test(lines[i - 1])));
  console.log(keep.slice(0, 45).join('\n').slice(0, 3500));
} else if (playlists.length) {
  const p = playlists.at(-1);
  console.log('sample last playlist head:');
  console.log(p.body.split('\n').slice(0, 18).join('\n').slice(0, 1200));
}
console.log('');

console.log('--- ad-related requests');
const ads = r.all.filter((e) => /edge\.ads\.twitch\.tv|amazon-adsystem\.com\/(x|aax|iu|iui)|\/ads\?|doubleclick|imasdk|googlesyndication|ads\.twitch/i.test(e.url));
const aseen = new Set();
for (const e of ads) {
  const k = `${e.status} ${e.session} ${e.url.split('?')[0].slice(0, 100)}`;
  if (aseen.has(k)) continue;
  aseen.add(k);
  console.log(`  ${e.t}ms ${e.status ?? ''} ${e.type} ${e.session} ${e.url.slice(0, 150)}`);
}
if (ads.length === 0) console.log('  (none)');
console.log('');

const posts = r.fetchPosts || [];
const ops = new Map();
for (const g of posts) {
  let name = '(unparsed)';
  try {
    const j = JSON.parse(g.post);
    if (Array.isArray(j)) name = j.map((x) => x.operationName || '?').join(',');
    else name = j.operationName || '?';
  } catch {
    const m = (g.post || '').match(/"operationName"\s*:\s*"([^"]+)"/);
    if (m) name = m[1];
  }
  if (!ops.has(name)) ops.set(name, { count: 0, sample: g.post });
  ops.get(name).count++;
}
console.log(`--- GQL/fetch POSTs (${posts.length})`);
for (const [name, v] of ops) console.log(`  ${name} x${v.count}: ${String(v.sample).replace(/\s+/g, ' ').slice(0, 220)}`);
