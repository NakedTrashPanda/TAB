const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const login = process.argv[2] || 'theburntpeanut';
const platforms = (process.argv[3] || 'web,android,ios,ipad,android_tv,ios_tv,samsung,ps4,xbox,tv,nintendo_switch').split(',');
const playerTypes = (process.argv[4] || 'site,mobile').split(',');
const h = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
async function token(platform, playerType) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST', headers: { 'Client-ID': CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { isLive: true, login, isVod: false, vodID: '', playerType, platform }, extensions: { persistedQuery: { version: 1, sha256Hash: HASH } } }),
  });
  const j = await res.json();
  const t = j.data?.streamPlaybackAccessToken;
  if (!t) throw new Error(JSON.stringify(j).slice(0, 220));
  return t;
}
async function usher(t, platform, playerType) {
  const qp = new URLSearchParams({
    allow_source: 'true', browser_family: 'chrome', browser_version: '149.0', cdm: 'wv', enable_score: 'true', fast_bread: 'true', lang: 'en',
    os_name: 'Windows', os_version: 'NT 10.0', p: '1941310', platform, play_session_id: h(32), player_backend: 'mediaplayer', player_version: '1.60.0-rc.2',
    playlist_include_framerate: 'true', reassignments_supported: 'true', supported_codecs: 'av1,h264', token: t.value, sig: t.signature,
  });
  const res = await fetch(`https://usher.ttvnw.net/api/v2/channel/hls/${login}.m3u8?${qp}`);
  const text = await res.text();
  const infs = [...text.matchAll(/#EXT-X-STREAM-INF:BANDWIDTH=(\d+),RESOLUTION=(\d+x\d+).*?STABLE-VARIANT-ID="([^"]+)"/g)].map(m => m[3]);
  return { status: res.status, len: text.length, infs, head: res.status !== 200 ? text.slice(0, 120) : '' };
}
for (const pt of playerTypes) {
  for (const pf of platforms) {
    try {
      const t = await token(pf, pt);
      const v = JSON.parse(t.value);
      const u = await usher(t, pf, pt);
      console.log(`${pt}/${pf}: token(player_type=${v.player_type},platform=${v.platform},show_ads=${v.show_ads},server_ads=${v.server_ads},hide_ads=${v.hide_ads},max=${v.maximum_resolution},user=${v.user_id}) usher=${u.status} variants=${u.infs.join(',')} len=${u.len} ${u.head}`);
    } catch (e) { console.log(`${pt}/${pf}: ERR ${e.message.slice(0, 180)}`); }
  }
}
