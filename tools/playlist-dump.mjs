#!/usr/bin/env node
// Print a readable structural dump of a playlist response from a capture JSON.
// Usage: node tools/playlist-dump.mjs <capture.json> [tMs] [maxLines]

import { readFileSync } from 'node:fs';

const [file, tArg, maxArg] = process.argv.slice(2);
if (!file) {
  console.error('usage: node tools/playlist-dump.mjs <capture.json> [tMs] [maxLines]');
  process.exit(2);
}
const r = JSON.parse(readFileSync(file, 'utf8'));
const playlists = (r.fetchBodies || []).filter((e) => /EXTM3U/.test(e.body || '') && !/#EXT-X-STREAM-INF/.test(e.body));
const ad = playlists.filter((e) => /twitch-stitched-ad/.test(e.body));
const pick = tArg ? playlists.find((e) => String(e.t) === tArg) : (ad[0] || playlists[0]);
if (!pick) {
  console.log('no playlist found');
  process.exit(1);
}
console.log(`t=${pick.t}ms session=${pick.session} status=${pick.status} len=${pick.body.length} url=${pick.url.slice(0, 80)}...\n`);
const maxLines = Number(maxArg || 400);
const lines = pick.body.split('\n');
let n = 0;
for (const raw of lines) {
  let l = raw;
  if (/^#EXT-X-DATERANGE:/.test(l)) {
    // Collapse the long X-TV-* attribute blobs to their names + short values.
    const attrs = l.slice('#EXT-X-DATERANGE:'.length).match(/(?:[A-Z0-9-]+)=(?:"[^"]*"|[^,]*)/g) || [];
    l = '#EXT-X-DATERANGE:' + attrs.map((a) => {
      const eq = a.indexOf('=');
      const k = a.slice(0, eq);
      let v = a.slice(eq + 1);
      if (v.length > 70) v = v.slice(0, 55) + `…(${v.length})`;
      return k + '=' + v;
    }).join(',');
  } else if (/^https?:\/\//.test(l)) {
    try {
      const u = new URL(l);
      l = `${u.protocol}//${u.host}${u.pathname.slice(0, 28)}…${u.pathname.slice(-18)} (${l.length}b)`;
    } catch {}
  } else if (l.startsWith('#EXT-X-MAP:')) {
    l = l.slice(0, 90) + ' … ' + (l.match(/URI="([^"]+)"/) || ['', ''])[1].replace(/^https?:\/\/([^/]+).*/, 'URI=$1/…');
  }
  console.log(String(n).padStart(3, ' ') + ' ' + l.slice(0, 260));
  if (++n >= maxLines) { console.log(`... (${lines.length - n} more lines)`); break; }
}
