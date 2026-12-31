#!/usr/bin/env node
// Inspect HAR files from Downloads without printing cookies/tokens.
// Usage: node tools/har-download-inspect.mjs <file.har> [<file2.har>]

import { readFileSync } from 'node:fs';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node tools/har-download-inspect.mjs <file.har> [...]');
  process.exit(2);
}

const AD_RE = /(^|\.)(edge\.ads\.twitch\.tv|ads\.twitch\.tv|amazon-adsystem\.com|doubleclick\.net|googlesyndication\.com|googletagservices\.com|imrworldwide\.com|adsystem\.com|adnxs\.com|rubiconproject\.com|pubmatic\.com|adsrvr\.org|innovid\.com|serving-sys\.com|yieldmo\.com)(:\d+)?$/i;
const HLS_RE = /(usher\.ttvnw\.net|playlist\.ttvnw\.net|hls\.ttvnw\.net)/i;

function safeUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return raw.slice(0, 200); }
  const keys = [...u.searchParams.keys()];
  const keep = ['player_type', 'player', 'afmt', 'dur', 'ad_type', 'adunit', 'type', 'bp', 'p', 'allow_source', 'player_backend', 'player_version', 'platform', 'cdn', 'play_session_id'];
  const bits = [];
  for (const k of keep) if (u.searchParams.has(k)) bits.push(`${k}=${String(u.searchParams.get(k)).slice(0, 80)}`);
  return `${u.origin}${u.pathname}${bits.length ? ' ? ' + bits.join('&') : ''}${keys.length ? ` [${keys.length} params]` : ''}`;
}

function shortBody(text, max = 400) {
  if (!text) return '';
  return text.replace(/\s+/g, ' ').slice(0, max);
}

for (const file of files) {
  console.log(`\n================ ${file} ================`);
  let har;
  try { har = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { console.log('parse error:', e.message); continue; }
  const log = har.log || {};
  console.log('version:', log.version, 'creator:', log.creator?.name, log.creator?.version, 'pages:', (log.pages || []).length, 'entries:', (log.entries || []).length);
  if (log.pages?.length) for (const p of log.pages.slice(0, 5)) console.log('  page:', p.id, p.title, p.startedDateTime);
  const entries = log.entries || [];
  if (!entries.length) continue;
  const t0 = Math.min(...entries.map((e) => Date.parse(e.startedDateTime)));

  const hosts = new Map();
  const adEntries = [];
  const hlsEntries = [];
  const postAd = [];
  for (const e of entries) {
    const req = e.request || {};
    const res = e.response || {};
    let host = '';
    try { host = new URL(req.url).hostname; } catch {}
    hosts.set(host, (hosts.get(host) || 0) + 1);
    if (AD_RE.test(host)) adEntries.push(e);
    if (HLS_RE.test(host)) hlsEntries.push(e);
    const ct = (res.content?.mimeType || '').toLowerCase();
    if (ct.includes('mpegurl') || /EXTM3U/.test(res.content?.text || '')) hlsEntries.push(e);
    if (/gql/.test(req.url) && req.postData?.text && /Ad|ad|Playback|campaign|Commercial/i.test(req.postData.text)) postAd.push(e);
  }

  console.log('\nhosts:');
  for (const [h, n] of [...hosts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${String(n).padStart(5)} ${h}`);

  const seenAd = new Set();
  console.log(`\nad-like entries (${adEntries.length}):`);
  for (const e of adEntries) {
    const req = e.request || {}, res = e.response || {};
    const host = new URL(req.url).hostname;
    const key = host + new URL(req.url).pathname + (res.status);
    if (seenAd.has(key)) continue; seenAd.add(key);
    const t = Date.parse(e.startedDateTime) - t0;
    console.log(` @${t}ms ${req.method} ${safeUrl(req.url)} -> ${res.status} ${res.content?.mimeType || ''} ${res.content?.size ?? 0}b`);
    const txt = res.content?.text || '';
    if (txt) console.log('   body:', shortBody(txt, 700));
    if (req.postData?.text) console.log('   post:', shortBody(req.postData.text, 400));
  }

  const seenHls = new Set();
  console.log(`\nHLS entries (${hlsEntries.length}):`);
  for (const e of hlsEntries) {
    const req = e.request || {}, res = e.response || {};
    let u; try { u = new URL(req.url); } catch { continue; }
    const key = u.hostname + u.pathname + res.status;
    const body = res.content?.text || '';
    const seq = (body.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1];
    const ext = (body.match(/#EXTINF:/g) || []).length;
    const live = (body.match(/#EXTINF:[0-9.]+,\s*live/g) || []).length;
    const ads = ext - live;
    const markers = [...new Set((body.match(/twitch-[a-z-]+-ad|twitch-stitched-ad|twitch-ad-quartile|#EXT-X-CUE-OUT/g) || []))];
    const cls = (body.match(/CLASS="([^"]+)"/g) || []).map((s) => s.slice(7, -1)).filter((v, i, a) => a.indexOf(v) === i);
    console.log(` @${Date.parse(e.startedDateTime) - t0}ms ${req.method} ${safeUrl(req.url)} -> ${res.status} len=${body.length} seq=${seq ?? '-'} ext=${ext} live=${live} ads=${ads} markers=[${markers.join(',')}] classes=[${cls.join(',')}]`);
    if (seenHls.has(key)) continue; seenHls.add(key);
    if (res.status >= 400 || (ads > 0 && seenHls.size <= 8)) {
      const lines = body.split(/\r?\n/).filter((l) => /^#EXTINF|^#EXT-X-DATERANGE|^#EXT-X-MEDIA-SEQUENCE|^#EXT-X-TWITCH|^#EXT-X-DISCONTINUITY/.test(l));
      console.log('   sample lines:', lines.slice(0, 12).map((l) => l.slice(0, 180)).join(' | '));
    }
  }

  if (postAd.length) {
    console.log(`\nGQL-ish ad/playback POSTs (${postAd.length}):`);
    const seen = new Set();
    for (const e of postAd) {
      const body = (e.request.postData?.text || '').slice(0, 500);
      const key = body.slice(0, 120);
      if (seen.has(key)) continue; seen.add(key);
      console.log(` @${e.t - 0}ms ${safeUrl(e.request.url)} -> ${e.response?.status}`);
      console.log('   post:', body);
    }
  }

  const statuses = {};
  for (const e of entries) { const s = e.response?.status ?? 'err'; statuses[s] = (statuses[s] || 0) + 1; }
  console.log('\nstatuses:', JSON.stringify(statuses));
}
