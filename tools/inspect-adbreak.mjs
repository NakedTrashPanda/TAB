#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const r = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const fb = r.fetchBodies || [];

console.log('=== usher master bodies ===');
for (const e of fb.filter((x) => /usher\.ttvnw\.net/.test(x.url))) {
  console.log(`\n--- @${e.t} ${e.url.slice(0, 80)}... len=${e.body.length}`);
  console.log(e.body.split('\n').slice(0, 40).map((l) => l.length > 180 ? l.slice(0, 180) + `…(${l.length})` : l).join('\n'));
}

console.log('\n=== second-variant playlist samples (CtAG...) ===');
const alt = fb.filter((x) => /playlist\/CtAGZxb7/.test(x.url));
for (const e of [alt[0], alt[Math.floor(alt.length / 2)], alt[alt.length - 1]].filter(Boolean)) {
  const lines = e.body.split('\n');
  console.log(`\n--- @${e.t} len=${e.body.length} lines=${lines.length}`);
  console.log(lines.slice(0, 28).map((l) => l.length > 200 ? l.slice(0, 200) + `…(${l.length})` : l).join('\n'));
}

console.log('\n=== main-variant playlist around 300-320s ===');
const main = fb.filter((x) => /playlist\/Co4IDuu/.test(x.url) && x.t > 295000 && x.t < 322000);
for (const e of main) {
  const ad = /twitch-stitched-ad|twitch-ad-quartile|twitch-ad-/.test(e.body);
  const forecast = /CLASS="twitch-(?:stitched-ad|maf-ad)"/.test(e.body);
  const ext = (e.body.match(/#EXTINF:[^\n]*/g) || []);
  const live = ext.filter((l) => /,\s*live\s*$/.test(l)).length;
  const seq = (e.body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1];
  console.log(`@${e.t} len=${e.body.length} seq=${seq} live=${live} ext=${ext.length} ads=${ext.length - live} adClass=${ad} forecast=${forecast}`);
}

console.log('\n=== segment host / prefix counts 295-330s ===');
const segs = r.all.filter((e) => e.t > 295000 && e.t < 330000 && /\.ts(\?|$)|cloudfront\.hls|\/v1\/segment\//.test(e.url));
const by = new Map();
for (const e of segs) {
  const host = new URL(e.url).hostname;
  const kind = /rufio/.test(host) ? 'rufio' : host.replace(/^[^.]+\./, '*.');
  by.set(kind, (by.get(kind) || 0) + 1);
}
console.log([...by]);

// list alternate segment downloads (URLs not 87b24480 host and not rufio)
console.log('\n=== non-main cloudfront segment downloads (all capture) ===');
for (const e of r.all.filter((e) => /cloudfront\.hls\.ttvnw\.net\/v1\/segment\//.test(e.url) && !/87b24480e17e/.test(e.url))) {
  console.log(e.t, e.status ?? e.failed, e.url.slice(0, 120));
}

console.log('\n=== console logs 295-345s ===');
for (const l of (r.consoleLogs || []).filter((l) => l.t > 295000 && l.t < 345000)) {
  console.log(l.t, l.session, l.type, l.text.slice(0, 280));
}
