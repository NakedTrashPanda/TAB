#!/usr/bin/env node
// Polls clean candidate playback sessions for a live channel across Twitch
// `playerType` values to see which sessions get SSAI ads inserted.
// Usage: node tools/player-type-monitor.mjs [login] [durationMs] [types]
import { appendFileSync, writeFileSync } from 'node:fs';

const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const login = process.argv[2] || 'theburntpeanut';
const durationMs = Number(process.argv[3] || 600000);
const types = (process.argv[4] || 'site,embed,popout,mobile,autoplay,picture-by-picture').split(',');
const LOG = 'evidence/session-monitor.log';
writeFileSync(LOG, '');
const started = Date.now();
function log(msg) {
  const line = `${String(Date.now() - started).padStart(7)}ms ${msg}`;
  console.log(line);
  appendFileSync(LOG, line + '\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');

async function getSession(playerType) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      operationName: 'PlaybackAccessToken',
      variables: { isLive: true, login, isVod: false, vodID: '', playerType, platform: 'web' },
      extensions: { persistedQuery: { version: 1, sha256Hash: HASH } },
    }),
  });
  const j = await res.json();
  const t = j.data?.streamPlaybackAccessToken;
  if (!t) throw new Error(`token failed: ${JSON.stringify(j).slice(0, 300)}`);
  const qp = new URLSearchParams({
    allow_source: 'true', browser_family: 'chrome', browser_version: '149.0', cdm: 'wv',
    enable_score: 'true', fast_bread: 'true', include_unavailable: 'true', lang: 'en',
    os_name: 'Windows', os_version: 'NT 10.0', p: '1941310', platform: 'web',
    play_session_id: hex(32), player_backend: 'mediaplayer', player_version: '1.60.0-rc.2',
    playlist_include_framerate: 'true', reassignments_supported: 'true', supported_codecs: 'av1,h264',
    token: t.value, sig: t.signature, transcode_mode: 'cbr_v1',
  });
  const uRes = await fetch(`https://usher.ttvnw.net/api/v2/channel/hls/${login}.m3u8?${qp}`);
  const master = await uRes.text();
  if (uRes.status !== 200) throw new Error(`usher ${uRes.status}: ${master.slice(0, 200)}`);
  const variants = [];
  const lines = master.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#EXT-X-STREAM-INF:BANDWIDTH=(\d+),RESOLUTION=(\d+x\d+).*?STABLE-VARIANT-ID="([^"]+)"/);
    if (m && lines[i + 1]) variants.push({ bw: Number(m[1]), res: m[2], id: m[3], url: lines[i + 1].trim() });
  }
  variants.sort((a, b) => b.bw - a.bw);
  return { token: JSON.parse(t.value), variants };
}

async function poll(url) {
  try {
    const r = await fetch(url, { cache: 'no-store' });
    const text = await r.text();
    if (r.status !== 200) return { status: r.status, len: text.length };
    const titles = [...text.matchAll(/^#EXTINF:[0-9.]+,(.*)$/gm)].map((m) => m[1].trim());
    const live = titles.filter((x) => x === 'live').length;
    const ads = titles.length - live;
    const seq = Number((text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1]);
    const liveSeq = (text.match(/#EXT-X-TWITCH-LIVE-SEQUENCE:(\d+)/) || [])[1] || '';
    const elapsed = (text.match(/#EXT-X-TWITCH-ELAPSED-SECS:([0-9.]+)/) || [])[1] || '';
    const classes = [...new Set([...text.matchAll(/CLASS="([^"]+)"/g)].map((m) => m[1]))].join(',');
    return { status: r.status, len: text.length, seq, liveSeq, elapsed, live, ads, classes, hasCue: /#EXT-X-CUE-OUT/.test(text) };
  } catch (e) {
    return { status: 'ERR:' + e.message.slice(0, 60), len: 0 };
  }
}

const sessions = [];
for (const pt of types) {
  try {
    const s = await getSession(pt);
    const v = s.variants[0];
    if (!v) throw new Error('no variants');
    const rec = { pt, variant: v.id, url: v.url, state: '', polls: 0, lastLog: 0 };
    sessions.push(rec);
    log(`session ${pt}: token(variants=${s.variants.length},max=${s.token.maximum_resolution},ads=${s.token.show_ads}/${s.token.server_ads},user=${s.token.user_id}) -> ${v.id} (${v.res}, ${v.bw})`);
  } catch (e) {
    log(`session ${pt} FAILED: ${e.message.slice(0, 220)}`);
  }
}

await Promise.all(sessions.map(async (s) => {
  while (Date.now() - started < durationMs) {
    const p = await poll(s.url);
    s.polls++;
    const phase = p.status !== 200 ? `HTTP${p.status}` : (p.ads === 0 ? 'clean' : (p.live === 0 ? 'ADONLY' : 'AD+LIVE'));
    const sig = `${phase}|${p.live}|${p.ads}`;
    const interesting = phase !== s.state || s.polls === 1 || s.polls % 15 === 0 || phase.startsWith('AD') || phase === 'HTTP';
    if (interesting) {
      s.state = phase;
      log(`${s.pt}/${s.variant} #${s.polls} ${phase} len=${p.len} seq=${p.seq} live=${p.live} ads=${p.ads} liveSeq=${p.liveSeq} elapsed=${p.elapsed} cls=[${p.classes || ''}]` + (p.hasCue ? ' CUE' : '') + (p.status !== 200 ? ` status=${p.status}` : ''));
    }
    await sleep(2000);
  }
}));
log('monitor done');
