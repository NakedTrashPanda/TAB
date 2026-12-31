#!/usr/bin/env node
// Offline tests for scriptlets/twitch-adblock.js stripLiveAdPlaylist(),
// run against every media playlist in a capture JSON.
//
// Usage: node tools/strip-test.mjs evidence/capture-<stamp>.json [--dump tMs]

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/strip-test.mjs <capture.json> [--dump tMs]');
  process.exit(2);
}

// --- load the scriptlet's pure functions through its test hook -------------
let api = null;
const scriptlet = readFileSync('scriptlets/twitch-adblock.js', 'utf8').replace(/^[^\n]*text\/javascript\s*\n/, '');
const sandbox = {
  console,
  location: { hostname: 'www.twitch.tv', href: 'https://www.twitch.tv/' },
  document: { location: { hostname: 'www.twitch.tv' } },
  URL,
  Blob,
  __TAB_TEST_HOOK__: (a) => { api = a; },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.runInNewContext(scriptlet, sandbox, { filename: 'twitch-adblock.js' });
if (!api || typeof api.stripLiveAdPlaylist !== 'function') {
  console.error('test hook did not expose stripLiveAdPlaylist');
  process.exit(1);
}
const strip = api.stripLiveAdPlaylist;

const r = JSON.parse(readFileSync(file, 'utf8'));
const playlists = (r.fetchBodies || [])
  .filter((e) => /EXTM3U/.test(e.body || '') && !/#EXT-X-STREAM-INF/.test(e.body))
  .sort((a, b) => a.t - b.t);

const dumpIdx = process.argv.indexOf('--dump');
const dumpT = dumpIdx > 0 ? Number(process.argv[dumpIdx + 1]) : null;

const states = new Map();
const seen = new Set();
let cleanCount = 0, adLiveCount = 0, adOnlyCount = 0, fallbackCount = 0, failures = 0;
const log = (ok, msg) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); };

function analyze(text) {
  const segs = text.split('\n').filter((l) => l.startsWith('#EXTINF:'));
  const live = segs.filter((l) => /^#EXTINF:[0-9.]+,\s*live\s*$/.test(l)).length;
  const firstNonLive = segs.findIndex((l) => !/^#EXTINF:[0-9.]+,\s*live\s*$/.test(l));
  const lastAd = (() => { let n = -1; segs.forEach((l, i) => { if (!/^#EXTINF:[0-9.]+,\s*live\s*$/.test(l)) n = i; }); return n; })();
  const seq = Number((text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
  return { segs: segs.length, live, ads: segs.length - live, firstNonLive, lastAd, seq };
}

for (const p of playlists) {
  if (seen.has(p.t)) continue;
  seen.add(p.t);
  const key = p.url;
  let state = states.get(key);
  if (!state) { state = { lastClean: null, lastCleanAt: 0, adOnlyPolls: 0 }; states.set(key, state); }
  const before = state.lastClean;
  const a = analyze(p.body);
  const hasMarkers = /twitch-stitched-ad|twitch-maf-ad|twitch-ad-quartile|#EXT-X-CUE-OUT/.test(p.body);
  const isAd = a.ads > 0;
  const out = strip(p.body, state);
  const o = analyze(out);

  if (dumpT === p.t) {
    console.log(`\n----- dump @${p.t}ms in=${p.body.length}b out=${out.length}b -----`);
    console.log(out.split('\n').slice(0, 70).map((l) => l.length > 220 ? l.slice(0, 200) + `…(${l.length})` : l).join('\n'));
    console.log('----- end dump -----\n');
  }

  if (!isAd) {
    cleanCount++;
    log(out === p.body, `clean @${p.t}ms unchanged (len=${p.body.length})`);
    log(state.lastClean === p.body, `clean @${p.t}ms remembered as lastClean`);
    continue;
  }

  const residual = /twitch-stitched-ad|twitch-maf-ad|twitch-ad-quartile|twitch-ad-|#EXT-X-CUE-OUT|#EXT-X-TWITCH-PREFETCH|#EXT-X-DISCONTINUITY/.test(out);
  if (a.live > 0) {
    adLiveCount++;
    const trailingLive = a.segs - 1 - a.lastAd;
    const leadingLive = a.firstNonLive;
    const expectLive = trailingLive > 0 ? trailingLive : leadingLive;
    const expectSeq = trailingLive > 0 ? a.seq + a.lastAd + 1 : a.seq;
    const ok = !residual && o.ads === 0 && o.live === expectLive && o.seq === expectSeq &&
      out.startsWith('#EXTM3U') && /#EXT-X-MEDIA-SEQUENCE:/.test(out);
    log(ok, `ad+live @${p.t}ms in(ads=${a.ads},live=${a.live},seq=${a.seq},firstAd=${a.firstNonLive},lastAd=${a.lastAd}) -> out(live=${o.live},seq=${o.seq},expectLive=${expectLive},expectSeq=${expectSeq}) residual=${residual}`);
    if (adLiveCount <= 3 || dumpT === p.t) {
      console.log(`        out head: ${out.split('\n').slice(0, 12).map((l) => l.slice(0, 110)).join(' | ')}`);
    }
  } else {
    adOnlyCount++;
    if (before) fallbackCount++;
    const adLeak = /twitch-stitched-ad|twitch-maf-ad|twitch-ad-quartile|twitch-ad-|#EXT-X-CUE-OUT/.test(out);
    const ok = !adLeak && out !== p.body;
    log(ok, `ad-only @${p.t}ms ads=${a.ads} -> ${out === before ? 'held lastClean' : 'header-only'} len=${out.length} adLeak=${adLeak}`);
  }
}

console.log(`\nsummary: clean=${cleanCount} ad+live=${adLiveCount} ad-only=${adOnlyCount} (fallback=${fallbackCount}) failures=${failures}`);
process.exit(failures ? 1 : 0);
