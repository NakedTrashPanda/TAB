const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
const login = process.argv[2] || 'theburntpeanut';
const types = (process.argv[3] || 'site,embed,popout,picture-by-picture,autoplay,mobile').split(',');
async function token(playerType) {
  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: { 'Client-ID': CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { isLive: true, login, isVod: false, vodID: '', playerType, platform: 'web' }, extensions: { persistedQuery: { version: 1, sha256Hash: HASH } } }),
  });
  const j = await res.json();
  const t = j.data?.streamPlaybackAccessToken;
  if (!t) throw new Error(JSON.stringify(j));
  return t;
}
async function usher(token, sig, opts = {}) {
  const qp = new URLSearchParams({
    allow_source: 'true', browser_family: 'chrome', browser_version: '149.0', cdm: 'wv', enable_score: 'true', fast_bread: 'true',
    lang: 'en', os_name: 'Windows', os_version: 'NT 10.0', p: opts.p || '1941310', platform: 'web',
    player_backend: 'mediaplayer', player_version: '1.60.0-rc.2', playlist_include_framerate: 'true',
    reassignments_supported: 'true', supported_codecs: 'av1,h264', token, sig,
  });
  if (opts.full) { qp.set('acmb', 'eyJBcHBWZXJzaW9uIjoiZWVmY2I4ZDktODA5Mi00YWY4LWIxZWMtMjNhYTVjYTVjNWExIiwiQ2xpZW50QXBwIjoidHdpbGlnaHQiLCJVUkwiOiJodHRwczovL3d3dy50d2l0Y2gudHYvdGhlYnVybnRwZWFudXQifQ=='); qp.set('include_unavailable', 'true'); qp.set('transcode_mode', 'cbr_v1'); }
  if (opts.session) qp.set('play_session_id', opts.session);
  const res = await fetch(`https://usher.ttvnw.net/api/v2/channel/hls/${login}.m3u8?${qp}`);
  const text = await res.text();
  return { status: res.status, text };
}
for (const pt of types) {
  try {
    const t = await token(pt);
    const parsed = JSON.parse(t.value);
    for (const variant of [{ label: 'full', full: true, session: '0123456789abcdef0123456789abcdef' }, { label: 'minimal', full: false }]) {
      const u = await usher(t.value, t.signature, variant);
      const infs = [...u.text.matchAll(/#EXT-X-STREAM-INF:BANDWIDTH=(\d+),RESOLUTION=(\d+x\d+).*?STABLE-VARIANT-ID="([^"]+)"/g)].map(m => `${m[3]}(${m[1]})`);
      console.log(`\n${pt} [${variant.label}] token(max=${parsed.maximum_resolution},ads=${parsed.show_ads}/${parsed.server_ads}) usher=${u.status} len=${u.text.length} variants=${infs.join(', ') || 'none'}`);
      if (u.status !== 200) console.log('  ', u.text.slice(0, 200));
      else if (!infs.length) console.log('  ', u.text.slice(0, 300));
    }
  } catch (e) { console.log(pt, 'ERR', e.message.slice(0, 300)); }
}
