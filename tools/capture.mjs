#!/usr/bin/env node
// Full network capture of a live Twitch page in headless Chromium over CDP.
// Unlike probe.mjs, this attaches to dedicated workers (where the IVS player
// fetches playlists) and saves response bodies for ad/playlist/GQL requests.
//
// Usage: node tools/capture.mjs [url] [durationMs] [--profile] [--headed]
//   --profile  reuse the persistent profile from tools/login.mjs (auto-used if it exists)
//   --headed   show the browser window instead of headless
// Output: evidence/capture-<stamp>.json + summary on stdout.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME } from './chrome-path.mjs';

const PROFILE_DIR = path.resolve('evidence', 'chromium-profile');
const rawArgs = process.argv.slice(2);
const flags = new Set();
let INJECT_FILE = null;
const posArgs = [];
for (let ai = 0; ai < rawArgs.length; ai++) {
  const a = rawArgs[ai];
  if (a === '--inject') { INJECT_FILE = rawArgs[++ai] || null; continue; }
  if (a.startsWith('--inject=')) { INJECT_FILE = a.slice('--inject='.length); continue; }
  if (a.startsWith('--')) { flags.add(a); continue; }
  posArgs.push(a);
}
const TARGET_URL = posArgs[0] || 'https://www.twitch.tv/zackrawrr';
const DURATION_MS = Number(posArgs[1] || 120000);
const HEADED = flags.has('--headed');
const USE_PROFILE = flags.has('--profile') || existsSync(PROFILE_DIR);

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`);
  process.exit(2);
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params, msg.sessionId);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPort(dir, timeoutMs = 20000) {
  const file = path.join(dir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const [port] = (await readFile(file, 'utf8')).split('\n');
      if (port) return Number(port);
    }
    await sleep(100);
  }
  throw new Error('Chromium did not open a debugging port');
}

const BODY_RE = /m3u8|playlist\.ttvnw\.net|edge\.ads\.twitch\.tv|amazon-adsystem|doubleclick|googlesyndication|PlaybackAccessToken|usher\.ttvnw\.net|video-weaver|video-edge|\.mpd|vast|vmap/i;
const MAX_BODY = 300 * 1024;
const bodies = new Map();

const ephemeralDir = USE_PROFILE ? null : await mkdtemp(path.join(tmpdir(), 'ttv-capture-'));
if (USE_PROFILE) {
  await mkdir(PROFILE_DIR, { recursive: true });
  // Stale DevToolsActivePort from a previous run would point us at a dead port.
  await rm(path.join(PROFILE_DIR, 'DevToolsActivePort'), { force: true });
}
const userDataDir = USE_PROFILE ? PROFILE_DIR : ephemeralDir;
const chrome = spawn(
  CHROME,
  [
    ...(HEADED ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--mute-audio',
    '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-media-suspend',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling,MediaSuspend',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1400,900',
    'about:blank',
  ],
  { stdio: 'ignore' }
);
console.error(`[capture] profile: ${USE_PROFILE ? PROFILE_DIR : 'ephemeral temp dir'}${HEADED ? ' (headed)' : ' (headless)'}`);

let exitCode = 0;
try {
  const port = await waitForPort(userDataDir);
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const cdp = new CDP(ws);

  const entries = [];
  const byKey = new Map();
  const sessions = new Map();
  const t0 = Date.now();

  const keyOf = (sessionId, requestId) => `${sessionId || 'page'}:${requestId}`;
  const rel = () => Date.now() - t0;

  // Console output (page + worker sessions): keeps our [TAB] lines plus errors.
  const consoleLines = [];
  const pushConsole = (sessionId, type, text) => {
    if (consoleLines.length >= 800) return;
    const t = String(text || '').slice(0, 600);
    if (!/\[TAB\]|\[AD DEBUG\]|\[capture\]/.test(t) && type !== 'error' && type !== 'warning' && type !== 'exception') return;
    consoleLines.push({ t: rel(), session: sessions.get(sessionId)?.type || sessionId || 'page', type, text: t });
  };
  cdp.on('Runtime.consoleAPICalled', (p, sessionId) => {
    try {
      const text = (p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type || '')).join(' ');
      pushConsole(sessionId, p.type || 'log', text);
    } catch {}
  });
  cdp.on('Runtime.exceptionThrown', (p, sessionId) => {
    try {
      const d = p.exceptionDetails || {};
      const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || '';
      pushConsole(sessionId, 'exception', text);
    } catch {}
  });

  async function enableSession(sessionId) {
    try {
      await cdp.send('Network.enable', { maxTotalBufferSize: 200000000, maxResourceBufferSize: 50000000 }, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
      await cdp.send('Fetch.enable', {
        patterns: [
          { urlPattern: '*playlist.ttvnw.net*', requestStage: 'Response' },
          { urlPattern: '*usher.ttvnw.net*', requestStage: 'Response' },
          { urlPattern: '*edge.ads.twitch.tv*', requestStage: 'Response' },
          { urlPattern: '*amazon-adsystem.com*', requestStage: 'Response' },
          { urlPattern: '*gql.twitch.tv/gql*', requestStage: 'Request' },
        ],
      }, sessionId);
    } catch (err) {
      console.error('session enable failed:', err.message);
    }
  }

  // Bodies captured at Response stage (covers dedicated workers, unlike Network.getResponseBody).
  const fetchBodies = [];
  const fetchPosts = [];
  cdp.on('Fetch.requestPaused', async (p, sessionId) => {
    try {
      if (p.responseStatusCode !== undefined) {
        let body = '';
        try {
          const b = await cdp.send('Fetch.getResponseBody', { requestId: p.requestId }, sessionId);
          body = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body;
        } catch (err) {
          body = `<<body unavailable: ${err.message}>>`;
        }
        const ct = (p.responseHeaders || []).find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
        fetchBodies.push({ t: rel(), session: sessions.get(sessionId)?.type || sessionId, url: p.request.url, status: p.responseStatusCode, ct, body: body.slice(0, MAX_BODY) });
        if (body.length > 0) {
          try { await cdp.send('Fetch.continueResponse', { requestId: p.requestId }, sessionId); }
          catch { await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId); }
        } else {
          await cdp.send('Fetch.continueResponse', { requestId: p.requestId }, sessionId).catch(() => cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId));
        }
      } else {
        if (p.request.postData) fetchPosts.push({ t: rel(), url: p.request.url, post: p.request.postData.slice(0, 4000) });
        await cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId);
      }
    } catch (err) {
      console.error(`[capture] Fetch.requestPaused failed ${p.request.url.slice(0, 60)}: ${err.message.slice(0, 120)}`);
      cdp.send('Fetch.continueRequest', { requestId: p.requestId }, sessionId).catch(() => {});
    }
  });

  cdp.on('Target.attachedToTarget', async (p, parentSessionId) => {
    const { sessionId, targetInfo } = p;
    sessions.set(sessionId, { type: targetInfo.type, url: targetInfo.url });
    console.error(`[capture] attached ${targetInfo.type} ${targetInfo.url.slice(0, 90)}`);
    await enableSession(sessionId);
  });

  cdp.on('Network.requestWillBeSent', (p, sessionId) => {
    const e = {
      session: sessionId || 'page',
      requestId: p.requestId,
      t: rel(),
      url: p.request.url,
      method: p.request.method,
      type: p.type,
      initiator: p.initiator?.type,
      post: /gql\.twitch\.tv/.test(p.request.url) && p.request.postData ? p.request.postData.slice(0, 4000) : undefined,
    };
    byKey.set(keyOf(sessionId, p.requestId), e);
    entries.push(e);
  });

  cdp.on('Network.responseReceived', (p, sessionId) => {
    const e = byKey.get(keyOf(sessionId, p.requestId));
    if (!e) return;
    e.status = p.response.status;
    e.mimeType = p.response.mimeType;
    e.fromWorker = sessions.get(sessionId)?.type === 'worker';
  });

  cdp.on('Network.loadingFinished', async (p, sessionId) => {
    const e = byKey.get(keyOf(sessionId, p.requestId));
    if (!e) return;
    e.encodedDataLength = p.encodedDataLength;
    e.done = true;
    if (!e.post && /gql\.twitch\.tv/.test(e.url)) {
      try {
        const { postData } = await cdp.send('Network.getRequestPostData', { requestId: p.requestId }, sessionId);
        if (postData) e.post = postData.slice(0, 4000);
      } catch {}
    }
    if (!BODY_RE.test(e.url) || bodies.size >= 80) return;
    try {
      const { body, base64Encoded } = await cdp.send('Network.getResponseBody', { requestId: p.requestId }, sessionId);
      const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      if (text.length <= MAX_BODY) {
        bodies.set(keyOf(sessionId, p.requestId), text);
      } else {
        bodies.set(keyOf(sessionId, p.requestId), text.slice(0, MAX_BODY) + `\n...[truncated ${text.length - MAX_BODY} chars]`);
      }
    } catch (err) {
      // Body unavailable (e.g. preflight, streamed media, redirect).
      console.error(`[capture] body failed ${e.url.slice(0, 90)}: ${err.message.slice(0, 120)}`);
    }
  });

  cdp.on('Network.loadingFailed', (p, sessionId) => {
    const e = byKey.get(keyOf(sessionId, p.requestId));
    if (!e) return;
    e.failed = p.errorText;
    e.done = true;
  });

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const sessionIdForCapture = sessionId;
  await cdp.send('Page.enable', {}, sessionId);
  await enableSession(sessionId);
  try { await cdp.send('Page.bringToFront', {}, sessionId); } catch (err) { console.error(`[capture] bringToFront failed: ${err.message.slice(0, 120)}`); }
  try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId); } catch (err) { console.error(`[capture] focus emulation failed: ${err.message.slice(0, 120)}`); }
  // Lightweight playback/visibility diagnostics for both normal runs and stalls.
  const diagSource = `(() => {
    const d = window.__capDiag = { events: [], videoHooked: false, base: Math.round(performance.now()) };
    const rec = (type, v) => {
      if (d.events.length >= 500) return;
      d.events.push({
        at: Math.round(performance.now()), type,
        vt: v ? Math.round((v.currentTime || 0) * 100) / 100 : undefined,
        rs: v ? v.readyState : undefined, ns: v ? v.networkState : undefined,
        paused: v ? v.paused : undefined, err: v && v.error ? v.error.code : undefined,
        vis: document.visibilityState, focus: document.hasFocus()
      });
    };
    const hook = () => {
      const v = document.querySelector('video');
      if (v && v !== d.video) {
        d.video = v; d.videoHooked = true;
        for (const ev of ['loadstart','loadedmetadata','canplay','play','playing','pause','waiting','stalled','emptied','ended','error','seeking','seeked','suspend','abort']) {
          v.addEventListener(ev, () => rec('video:' + ev, v));
        }
      }
    };
    for (const ev of ['visibilitychange','focus','blur','pageshow','pagehide','freeze','resume']) {
      window.addEventListener(ev, () => rec(ev, document.querySelector('video')));
    }
    hook(); setInterval(hook, 500);
  })();`;
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: diagSource }, sessionId);
  if (INJECT_FILE) {
    const raw = await readFile(path.resolve(INJECT_FILE), 'utf8');
    // uBO legacy resource files start with "<name> text/javascript"; strip it.
    const source = raw.replace(/^[^\n]*text\/javascript\s*\r?\n/, '');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
    console.error(`[capture] injected ${INJECT_FILE} (${source.length} chars)`);
  }
  await cdp.send('Page.navigate', { url: TARGET_URL }, sessionId);

  // Some channels/browsers need a real user gesture to start playback. Nudge
  // the player every 3s until the capture ends (also accepts the consent banner).
  const nudgeExpr = `(() => {
    const v = document.querySelector('video');
    if (v) { v.muted = true; if (v.paused) { const p = v.play?.(); if (p?.catch) p.catch(() => {}); } }
    const btn = document.querySelector('[data-a-target="player-play-pause-button"], button[aria-label="Play"]');
    if (btn && v?.paused) btn.click();
    const consent = [...document.querySelectorAll('button, [role="button"]')]
      .find(b => /^\\s*(accept|accept all|i accept|agree)\\s*$/i.test(b.textContent || ''));
    if (consent) consent.click();
    const r = v?.getBoundingClientRect?.();
    return { paused: v?.paused, readyState: v?.readyState, networkState: v?.networkState, error: v?.error?.code, vis: document.visibilityState, focus: document.hasFocus(), videoWidth: v?.videoWidth, currentTime: v?.currentTime, src: (v?.currentSrc || '').slice(-80), cx: r ? r.left + r.width / 2 : 0, cy: r ? r.top + r.height / 2 : 0 };
  })()`;
  let lastPlayerState = '';
  let lastVisState = '';
  for (let elapsed = 3000; elapsed <= DURATION_MS; elapsed += 3000) {
    await sleep(3000);
    let st = null;
    try {
      const { result } = await cdp.send('Runtime.evaluate', { expression: nudgeExpr, returnByValue: true }, sessionId);
      st = result.value;
    } catch { continue; }
    const visKey = `${st?.vis}/${st?.focus}`;
    if (visKey !== lastVisState) {
      console.error(`[capture] page @${elapsed}ms visibility=${st?.vis} focus=${st?.focus}`);
      lastVisState = visKey;
    }
    if (st && (st.vis !== 'visible' || !st.focus)) {
      try { await cdp.send('Page.bringToFront', {}, sessionId); } catch {}
    }
    if (st && st.paused && st.cx) {
      // A real click counts as a user gesture and may be needed to start the player.
      for (const type of ['mousePressed', 'mouseReleased']) {
        try { await cdp.send('Input.dispatchMouseEvent', { type, x: st.cx, y: st.cy, button: 'left', clickCount: 1 }, sessionId); } catch {}
      }
    }
    const key = `${st?.paused}/${st?.readyState}/${st?.networkState}/${st?.error}/${Math.round(st?.currentTime || 0)}`;
    if (key !== lastPlayerState) {
      console.error(`[capture] player @${elapsed}ms paused=${st?.paused} readyState=${st?.readyState} networkState=${st?.networkState} error=${st?.error} t=${Math.round(st?.currentTime || 0)} vis=${st?.vis} focus=${st?.focus} src=…${st?.src || ''}`);
      lastPlayerState = key;
    }
  }

  let diag = null;
  try {
    const { result } = await cdp.send(
      'Runtime.evaluate',
      { expression: `window.__capDiag ? { events: window.__capDiag.events.map(e => ({ ...e, at: e.at - (window.__capDiag.base || 0) })), videoHooked: window.__capDiag.videoHooked } : null`, returnByValue: true },
      sessionId
    );
    diag = result.value;
  } catch {}
  let pageState = null;
  try {
    const { result } = await cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const v = document.querySelector('video');
          return {
            title: document.title,
            url: location.href,
            video: v ? { paused: v.paused, readyState: v.readyState, networkState: v.networkState, error: v.error?.code, videoWidth: v.videoWidth, videoHeight: v.videoHeight, currentTime: v.currentTime, duration: v.duration, src: (v.currentSrc || '').slice(-120) } : null,
            sda: document.querySelectorAll('.stream-display-ad__wrapper').length,
            adAria: [...document.querySelectorAll('[aria-label]')].map(e => e.getAttribute('aria-label')).filter(t => /\\bads?\\b|advert|sponsor/i.test(t)).slice(0, 10),
            bodySample: (document.body?.innerText || '').slice(0, 300)
          };
        })()`,
        returnByValue: true,
      },
      sessionId
    );
    pageState = result.value;
  } catch {}

  const all = entries.map((e) => ({
    t: e.t,
    session: sessions.get(e.session)?.type || e.session,
    status: e.status ?? (e.failed ? `FAIL:${e.failed}` : undefined),
    type: e.type,
    mime: e.mimeType,
    bytes: e.encodedDataLength,
    url: e.url,
    body: bodies.get(keyOf(e.session, e.requestId)),
  }));

  const interesting = all.filter((e) => BODY_RE.test(e.url) || /ad[sy]?|sponsor|promot/i.test(e.url));
  const report = {
    capturedAt: new Date().toISOString(),
    targetUrl: TARGET_URL,
    durationMs: DURATION_MS,
    requestCount: all.length,
    hosts: [...new Set(all.map((e) => { try { return new URL(e.url).hostname; } catch { return null; } }).filter(Boolean))].sort(),
    pageState,
    diag,
    injected: INJECT_FILE || null,
    consoleLogs: consoleLines,
    interesting,
    fetchBodies,
    fetchPosts,
    all,
  };

  await mkdir('evidence', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join('evidence', `capture-${stamp}.json`);
  await writeFile(out, JSON.stringify(report, null, 2));

  console.log(`saved ${out}`);
  console.log(`requests: ${all.length}, interesting: ${interesting.length}`);
  console.log('pageState:', JSON.stringify(pageState));
  for (const e of interesting.slice(0, 80)) {
    console.log(`${String(e.t).padStart(7)}ms ${String(e.status ?? '').padStart(4)} ${String(e.type || '').padEnd(10)} ${e.session.padEnd(8)} ${e.url.slice(0, 160)}${e.bytes ? ` (${e.bytes}b)` : ''}`);
    if (e.body) {
      const preview = e.body.replace(/\r/g, '').split('\n').slice(0, 14).join('\n    ');
      console.log('    ' + preview.slice(0, 1200));
    }
  }

  const tabLines = consoleLines.filter((l) => /\[TAB\]|\[AD DEBUG\]/.test(l.text));
  if (tabLines.length) {
    console.log(`--- scriptlet console lines (${tabLines.length})`);
    for (const l of tabLines.slice(0, 60)) console.log(`  ${String(l.t).padStart(7)}ms ${l.session.padEnd(7)} ${l.text}`);
  }
  const errLines = consoleLines.filter((l) => l.type === 'exception' || l.text.includes('worker eval failed')).slice(0, 10);
  if (errLines.length) {
    console.log(`--- page/worker exceptions (${errLines.length})`);
    for (const l of errLines) console.log(`  ${String(l.t).padStart(7)}ms ${l.session.padEnd(7)} ${l.text.slice(0, 300)}`);
  }

  ws.close();
} catch (err) {
  console.error('capture failed:', err);
  exitCode = 1;
} finally {
  chrome.kill();
  await sleep(300);
  if (ephemeralDir) await rm(ephemeralDir, { recursive: true, force: true }).catch(() => {});
}
process.exit(exitCode);
