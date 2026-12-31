#!/usr/bin/env node
// Static verification for filters/twitch-adblock.txt + scriptlets/twitch-adblock.js.
//
// 1. Scriptlet resource: legacy resource header, valid JS, test-hook API.
// 2. Filter syntax: every line parsed with uBlock Origin's own filter parser.
// 3. Playlist stripper: synthetic HLS fixtures run against the real
//    stripLiveAdPlaylist() exposed by the scriptlet's test hook.
// 4. Network behavior: the list loaded into uBO's real static network engine
//    (SNFE from @gorhill/ubo-core) and checked against a request matrix.
//
// Run: npm run verify

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { StaticNetFilteringEngine } from '@gorhill/ubo-core';
import {
  AstFilterParser,
  AST_TYPE_COMMENT,
  AST_TYPE_NETWORK,
  AST_TYPE_EXTENDED,
  AST_FLAG_HAS_ERROR,
  AST_FLAG_IGNORE,
} from '@gorhill/ubo-core/js/static-filtering-parser.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFile(path.join(root, p), 'utf8');

const filterPath = 'filters/twitch-adblock.txt';
const scriptletPath = 'scriptlets/twitch-adblock.js';
const resourceHeader = 'twitch-adblock.js text/javascript';
const resourceName = 'twitch-adblock.js';
const scriptletToken = 'twitch-adblock';

const [filterText, scriptletText] = await Promise.all([read(filterPath), read(scriptletPath)]);

const failures = [];
const checks = [];
const pass = (name, detail = '') => checks.push({ ok: true, name, detail });
const fail = (name, detail = '') => {
  checks.push({ ok: false, name, detail });
  failures.push(name);
};

// ---------------------------------------------------------------------------
// 1. Scriptlet resource
// ---------------------------------------------------------------------------
const firstLine = scriptletText.split(/\r?\n/, 1)[0].trim();
firstLine === resourceHeader
  ? pass('scriptlet resource header', firstLine)
  : fail('unexpected scriptlet header', `got "${firstLine}", expected "${resourceHeader}"`);

// uBO parses userResourcesLocation files with its legacy resource parser:
// a blank line ends the current resource, and lines starting with '#' or
// '// ' are skipped. Simulate it so code after a blank line can never be
// silently truncated again (this happened before and disabled the scriptlet).
const scriptletBody = scriptletText.replace(/^[^\n]*text\/javascript\s*\r?\n/, '');
{
  const srcLines = scriptletText.replace(/\r?\n$/, '').split(/\r?\n/);
  const collected = [];
  let fields = null;
  let endedAt = -1;
  for (let i = 0; i < srcLines.length; i++) {
    const line = srcLines[i];
    if (line.startsWith('#') || line.startsWith('// ')) continue;
    if (fields === null) {
      if (line === '') continue;
      const head = line.trim().split(/\s+/);
      if (head.length === 2 && head[1].split(';')[0] === 'text/javascript') {
        fields = head;
      }
      continue;
    }
    if (/\S/.test(line)) {
      collected.push(line);
    } else {
      endedAt = i;
      break;
    }
  }
  const expected = scriptletBody
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#') && !line.startsWith('// ') && line !== '')
    .join('\n');
  const parsed = collected.join('\n');
  if (fields !== null && endedAt === -1 && parsed === expected) {
    pass('uBO legacy resource parser keeps entire scriptlet', `${parsed.length} chars, no blank-line truncation`);
  } else {
    fail(
      'uBO legacy resource parser would truncate scriptlet',
      `endedAtLine=${endedAt + 1} parsed=${parsed.length} expected=${expected.length}`
    );
  }
}

try {
  new vm.Script(scriptletBody, { filename: scriptletPath });
  pass('scriptlet is valid JavaScript', `${scriptletBody.length} chars after resource header`);
} catch (err) {
  fail('scriptlet syntax error', err.message);
}

// Load the real scriptlet in a minimal sandbox and capture its test hook.
let api = null;
try {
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
  vm.runInNewContext(scriptletBody, sandbox, { filename: scriptletPath, timeout: 1000 });
  if (api && typeof api.stripLiveAdPlaylist === 'function' && typeof api.workerPatch === 'function') {
    pass('test hook exposes stripLiveAdPlaylist + workerPatch');
  } else {
    fail('test hook did not expose expected functions');
  }
} catch (err) {
  fail('scriptlet failed to evaluate in sandbox', err.message);
}

// ---------------------------------------------------------------------------
// 2. Filter list syntax (uBO's own parser)
// ---------------------------------------------------------------------------
const parser = new AstFilterParser({ interactive: true });
const filterLines = filterText.split(/\r?\n/);
const scriptletTokens = new Set();
const typeCount = { comment: 0, network: 0, extended: 0 };
let badSyntax = 0;

for (let i = 0; i < filterLines.length; i++) {
  const line = filterLines[i].trim();
  if (line === '') continue;
  parser.parse(line);
  const flags = parser.astFlags;
  if (flags & AST_FLAG_HAS_ERROR) {
    badSyntax++;
    fail('filter syntax error', `${filterPath}:${i + 1}  ${line}`);
    continue;
  }
  if (parser.astType === AST_TYPE_COMMENT) {
    typeCount.comment++;
  } else if (parser.astType === AST_TYPE_NETWORK) {
    typeCount.network++;
  } else if (parser.astType === AST_TYPE_EXTENDED) {
    typeCount.extended++;
    if (flags & AST_FLAG_IGNORE) {
      fail('filter ignored by uBO', `${filterPath}:${i + 1}  ${line}`);
    }
    const m = line.match(/##\+js\(([^,)]+)/);
    if (m) scriptletTokens.add(m[1].trim());
  } else {
    fail('unclassified filter line', `${filterPath}:${i + 1}  ${line}`);
  }
}
if (badSyntax === 0) {
  pass(
    'filter syntax parsed by uBO parser',
    `${typeCount.network} network, ${typeCount.extended} extended/cosmetic, ${typeCount.comment} comments`
  );
}

if (scriptletTokens.has(scriptletToken)) {
  pass('filter list invokes the scriptlet resource', `+js(${scriptletToken}) -> ${resourceName}`);
} else {
  fail('no +js() trigger for scriptlet resource', `expected +js(${scriptletToken})`);
}
if (scriptletTokens.has('twitch-videoad')) {
  fail('legacy third-party Twitch scriptlet trigger still present', '+js(twitch-videoad)');
} else {
  pass('only our Twitch scriptlet trigger is present');
}
if (/twitchAdSolutions_hideAdOverlay/.test(filterText)) {
  fail('legacy third-party overlay preseed still present');
} else {
  pass('no third-party Twitch scriptlet rules left in the list');
}

// ---------------------------------------------------------------------------
// 3. Real stripLiveAdPlaylist() regression fixtures
// ---------------------------------------------------------------------------
if (api && typeof api.stripLiveAdPlaylist === 'function') {
  const strip = api.stripLiveAdPlaylist;
  const LIVE = 'https://video-weaver.example/live.ts';

  const clean = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-TWITCH-ELAPSED-SECS:200.00',
    '#EXT-X-TWITCH-TOTAL-SECS:210.00',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:100',
    '#EXT-X-DATERANGE:ID="ts-1",CLASS="timestamp",START-DATE="2026-12-18T00:00:00.000Z"',
    '#EXTINF:2.000,live',
    LIVE + '?a=1',
    '#EXTINF:2.000,live',
    LIVE + '?a=2',
    '#EXT-X-TWITCH-PREFETCH:' + LIVE + '?a=3',
  ].join('\n') + '\n';

  const forecastOnly = clean.replace(
    '#EXT-X-TWITCH-PREFETCH:' + LIVE + '?a=3',
    '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-stitched-ad",START-DATE="2026-12-18T00:00:02.000Z"\n#EXT-X-TWITCH-PREFETCH:' + LIVE + '?a=3'
  );

  const adsBeforeLive = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:5570',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:5575',
    '#EXT-X-DATERANGE:ID="ts-1",CLASS="timestamp",START-DATE="2026-12-18T00:00:00.000Z"',
    '#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-18T00:00:01.000Z"',
    '#EXTINF:2.000,Amazon|588058270070025472_4',
    'https://video-weaver.example/ad1.ts',
    '#EXT-X-DATERANGE:ID="q-1",CLASS="twitch-ad-quartile",START-DATE="2026-12-18T00:00:02.000Z"',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,Amazon|588058270070025472_5',
    'https://video-weaver.example/ad2.ts',
    '#EXTINF:2.000,live',
    LIVE + '?l=1',
    '#EXTINF:2.000,live',
    LIVE + '?l=2',
    '#EXT-X-TWITCH-PREFETCH:' + LIVE + '?l=3',
  ].join('\n') + '\n';

  const liveBeforeAds = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:6450',
    '#EXT-X-TWITCH-LIVE-SEQUENCE:6450',
    '#EXTINF:2.000,live',
    LIVE + '?p=1',
    '#EXTINF:2.000,live',
    LIVE + '?p=2',
    '#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-18T00:00:01.000Z"',
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:2.000,Amazon|588058270070025472_6',
    'https://video-weaver.example/ad3.ts',
    '#EXTINF:2.000,Amazon|588058270070025472_7',
    'https://video-weaver.example/ad4.ts',
  ].join('\n') + '\n';

  const adOnly = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:6523',
    '#EXT-X-TWITCH-ELAPSED-SECS:900.00',
    '#EXT-X-TWITCH-TOTAL-SECS:910.00',
    '#EXT-X-DATERANGE:ID="ad-1",CLASS="twitch-stitched-ad",START-DATE="2026-12-18T00:00:01.000Z"',
    '#EXTINF:2.000,Amazon|588058270070025472_8',
    'https://video-weaver.example/ad5.ts',
    '#EXTINF:2.000,Amazon|588058270070025472_9',
    'https://video-weaver.example/ad6.ts',
  ].join('\n') + '\n';

  const freshState = () => ({ lastClean: null, lastCleanAt: 0, adOnlyPolls: 0 });
  const st1 = freshState();
  const cleanOut = strip(clean, st1);
  cleanOut === clean && st1.lastClean === clean
    ? pass('clean playlist passed through and remembered')
    : fail('clean playlist was modified or not remembered');

  // A forecast marker alone does not make the live segments ads.
  const st2 = freshState();
  strip(forecastOnly, st2) === forecastOnly && st2.lastClean === forecastOnly
    ? pass('forecast-only marker playlist left untouched')
    : fail('forecast-only marker playlist was modified');

  // Ads then live: keep only trailing live segments and renumber media sequence.
  const st3 = freshState();
  const adsBeforeOut = strip(adsBeforeLive, st3);
  {
    const lineArr = adsBeforeOut.split('\n');
    const liveCount = lineArr.filter((l) => l === '#EXTINF:2.000,live').length;
    const adCount = lineArr.filter((l) => /^#EXTINF:/.test(l) && l !== '#EXTINF:2.000,live').length;
    const seq = Number((adsBeforeOut.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
    const keptLiveSeq = adsBeforeOut.includes('#EXT-X-TWITCH-LIVE-SEQUENCE:5575');
    const noAds = !/twitch-stitched-ad|twitch-ad-quartile|#EXT-X-DISCONTINUITY|#EXT-X-TWITCH-PREFETCH|video-weaver\.example\/ad/.test(adsBeforeOut);
    const ok = liveCount === 2 && adCount === 0 && seq === 5572 && keptLiveSeq && noAds && adsBeforeOut.includes('?l=1') && adsBeforeOut.includes('?l=2') && !adsBeforeOut.includes('?l=3');
    ok
      ? pass('ads-before-live playlist stripped + renumbered', `live=2 seq=5572`)
      : fail('ads-before-live strip wrong', `live=${liveCount} ads=${adCount} seq=${seq} liveSeq=${keptLiveSeq} noAds=${noAds}`);
  }

  // Live then ads: keep the leading live run, drop the ad tail.
  const st4 = freshState();
  const liveBeforeOut = strip(liveBeforeAds, st4);
  {
    const liveCount = (liveBeforeOut.match(/#EXTINF:2\.000,live/g) || []).length;
    const seq = Number((liveBeforeOut.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
    const noAds = !/Amazon\|#EXT-X-DISCONTINUITY|#EXT-X-DISCONTINUITY|twitch-stitched-ad|video-weaver\.example\/ad/.test(liveBeforeOut);
    const ok = liveCount === 2 && seq === 6450 && noAds && liveBeforeOut.includes('?p=1') && liveBeforeOut.includes('?p=2') && !liveBeforeOut.includes('ad3.ts');
    ok
      ? pass('live-before-ads playlist keeps live prefix', `live=2 seq=6450`)
      : fail('live-before-ads strip wrong', `live=${liveCount} seq=${seq} noAds=${noAds}`);
  }

  // Ads-only: keep polling alive with last known-good playlist.
  const st5 = freshState();
  st5.lastClean = liveBeforeOut;
  const held = strip(adOnly, st5);
  held === liveBeforeOut && st5.adOnlyPolls === 1
    ? pass('ads-only playlist held last known-good playlist')
    : fail('ads-only fallback wrong', `held=${held === liveBeforeOut} polls=${st5.adOnlyPolls}`);

  const st6 = freshState();
  const headerOnly = strip(adOnly, st6);
  const headerOk = headerOnly.startsWith('#EXTM3U\n') && /#EXT-X-MEDIA-SEQUENCE:\d+/.test(headerOnly) &&
    !/#EXTINF|twitch-stitched-ad|twitch-ad-quartile/.test(headerOnly);
  headerOk
    ? pass('ads-only with no prior clean playlist returns header-only')
    : fail('ads-only no-prior-clean fallback wrong', headerOnly.slice(0, 120));
}

// ---------------------------------------------------------------------------
// 4. Network matching in uBO's real SNFE
// ---------------------------------------------------------------------------
const snfe = await StaticNetFilteringEngine.create();
await snfe.useLists([{ name: 'twitch-adblock', raw: filterText }]);
pass('SNFE loaded the list', 'network rules compiled');

const TW = 'https://www.twitch.tv/';
const TW_CH = 'https://www.twitch.tv/zackrawrr';
const matrix = [
  // [expected, url, originURL, type]
  ['block', 'https://edge.ads.twitch.tv/ads/format?dur=123&afmt=DIRECTORY_BANNER', 'https://www.twitch.tv/directory', 'xhr'],
  ['block', 'https://edge.ads.twitch.tv/ads?dur=60&afmt=OUTSTREAM_BROWSE_PAGE_VIDEO', 'https://www.twitch.tv/directory', 'xhr'],
  ['block', 'https://s.amazon-adsystem.com/iui3?pid=49226e71-48b6-4ccb-bf4c-f82acb404220', TW_CH, 'subdocument'],
  ['block', 'https://s.amazon-adsystem.com/iu3?cs=8ca758ff56cb4d948868213746d69438', TW_CH, 'image'],
  ['block', 'https://aax-us-east.amazon-adsystem.com/x/px/TWILIGHT_BLOCKER_PROBE_1797469927192/', TW_CH, 'image'],
  ['block', 'https://secure-sts-prod.imrworldwide.com/novms/js/2/ggcmb510.js', TW_CH, 'script'],
  ['block', 'https://f6b295331557c67beea73fb9461fa329.redinuid.imrworldwide.com/a.gif', TW_CH, 'image'],
  // Must stay reachable, or Twitch / the scriptlet breaks.
  ['allow', 'https://www.twitch.tv/', 'https://www.twitch.tv/', 'document'],
  ['allow', 'https://www.twitch.tv/zackrawrr', TW, 'document'],
  ['allow', 'https://gql.twitch.tv/gql', TW_CH, 'xhr'],
  ['allow', 'https://usher.ttvnw.net/api/v2/channel/hls/theburntpeanut.m3u8?player_type=embed&token=x', TW_CH, 'xhr'],
  ['allow', 'https://use21.playlist.ttvnw.net/v1/playlist/CleanVariant.m3u8', TW_CH, 'xhr'],
  ['allow', 'https://d1a2b3c4d5e6.cloudfront.hls.ttvnw.net/v1/segment/live-segment.ts', TW_CH, 'xhr'],
  ['allow', 'https://static-cdn.jtvnw.net/previews-ttv/live_user_zackrawrr-440x248.jpg', TW, 'image'],
  ['allow', 'https://k.twitchcdn.net/config/settings.js', TW_CH, 'script'],
  ['allow', 'https://spade.twitch.tv/track', TW_CH, 'ping'],
  ['allow', 'https://assets.twitch.tv/assets/core.js', TW_CH, 'script'],
  ['allow', 'https://s.amazon-adsystem.com/iui3?pid=49226e71-48b6-4ccb-bf4c-f82acb404220', 'https://example.com/', 'subdocument'],
  ['allow', 'https://edge.ads.twitch.tv/ads/format?dur=123', 'https://example.com/', 'xhr'],
];

for (const [expect, url, originURL, type] of matrix) {
  const matched = snfe.matchRequest({ originURL, url, type }) !== 0;
  const label = `${expect === 'block' ? 'block' : 'allow'} ${type} ${url.replace(/\?.*/, '')}`;
  if ((expect === 'block') === matched) {
    pass(label, matched ? (snfe.toLogData()?.raw ?? '') : '');
  } else {
    fail(label, matched ? `unexpectedly matched ${snfe.toLogData()?.raw}` : 'no rule matched');
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
const ok = checks.filter((c) => c.ok).length;
for (const c of checks) {
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  [${c.detail}]` : ''}`);
}
console.log(`\n${ok}/${checks.length} checks passed`);
process.exit(failures.length ? 1 : 0);
