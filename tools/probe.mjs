#!/usr/bin/env node
// Live probe: loads a Twitch page in headless Chromium over CDP, records
// ad-related network hosts and checks the selectors our filter list targets.
//
// Usage: node tools/probe.mjs [url] [waitMs]
// Output: JSON to stdout, also written to evidence/probe-<timestamp>.json

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME } from './chrome-path.mjs';

const TARGET_URL = process.argv[2] || 'https://www.twitch.tv/directory';
const WAIT_MS = Number(process.argv[3] || 15000);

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
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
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

const userDataDir = await mkdtemp(path.join(tmpdir(), 'ttv-probe-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--mute-audio',
    '--window-size=1400,900',
    'about:blank',
  ],
  { stdio: 'ignore' }
);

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

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const requests = new Set();
  cdp.on('Network.requestWillBeSent', (p) => requests.add(p.request.url));

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Network.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url: TARGET_URL }, sessionId);
  await sleep(WAIT_MS);

  const probe = `(() => {
    const count = (s) => { try { return document.querySelectorAll(s).length; } catch { return -1; } };
    const selectors = [
      '.stream-display-ad__wrapper',
      '[data-test-selector="sda-wrapper"]',
      'button[aria-label="Learn more about this ad"]',
      '[data-a-target*="ad-"]',
      '[class*="ad-countdown"]',
      '[data-test-selector*="ad"]',
      'video[src^="https://m.media-amazon.com"]'
    ];
    const aria = [...document.querySelectorAll('[aria-label]')]
      .map((e) => e.getAttribute('aria-label'))
      .filter((t) => /\\bads?\\b|advert|sponsor|promot/i.test(t));
    const testSelectors = [...new Set([...document.querySelectorAll('[data-test-selector]')]
      .map((e) => e.getAttribute('data-test-selector'))
      .filter((t) => /ad|sponsor|promot/i.test(t)))];
    const describe = (el) => {
      const chain = [];
      for (let n = el, i = 0; n && i < 4; n = n.parentElement, i++) {
        chain.push({
          tag: n.tagName.toLowerCase(),
          class: (n.className && String(n.className).slice(0, 160)) || undefined,
          id: n.id || undefined,
          target: n.getAttribute('data-a-target') || undefined,
          test: n.getAttribute('data-test-selector') || undefined,
          aria: n.getAttribute('aria-label') || undefined
        });
      }
      return chain;
    };
    const adNodes = [...document.querySelectorAll('[aria-label]')]
      .filter((e) => /advert|sponsor|promot/i.test(e.getAttribute('aria-label')))
      .slice(0, 8)
      .map(describe);
    const snippets = Object.fromEntries(
      selectors.map((s) => [s, document.querySelector(s)?.outerHTML.slice(0, 700) ?? null])
    );
    const frames = [...document.querySelectorAll('iframe')].map((f) => f.src).filter(Boolean).slice(0, 20);
    const dataTargets = [...new Set([...document.querySelectorAll('[data-a-target]')]
      .map((e) => e.getAttribute('data-a-target'))
      .filter((t) => /ad|sponsor|promot/i.test(t)))].slice(0, 60);
    const sponsoredText = [...document.querySelectorAll('span,p,div')]
      .filter((e) => e.childElementCount === 0 && /^(sponsored|promoted)\\b/i.test((e.textContent || '').trim()))
      .slice(0, 10)
      .map(describe);
    return {
      title: document.title,
      url: location.href,
      selectorCounts: Object.fromEntries(selectors.map((s) => [s, count(s)])),
      snippets,
      frames,
      adAriaLabels: [...new Set(aria)].slice(0, 40),
      adTestSelectors: testSelectors.slice(0, 60),
      adNodes,
      dataTargets,
      sponsoredText,
      textSample: (document.body?.innerText || '').slice(0, 400)
    };
  })()`;

  const { result } = await cdp.send(
    'Runtime.evaluate',
    { expression: probe, returnByValue: true, awaitPromise: false },
    sessionId
  );

  const all = [...requests];
  const adish = all.filter((u) =>
    /(^|\/\/)([^/]*\.)?(ads?|adserv|advert|adsystem|amazon-adsystem|doubleclick|googlesyndication|imasdk|adservice|ad-stats)[.\/-]/i.test(u) ||
    /(ads?|advert|sponsor)/i.test(new URL(u).hostname)
  );

  const report = {
    probedAt: new Date().toISOString(),
    targetUrl: TARGET_URL,
    page: result.value,
    requestCount: all.length,
    adishRequests: [...new Set(adish)].slice(0, 80),
    hosts: [...new Set(all.map((u) => { try { return new URL(u).hostname; } catch { return null; } }).filter(Boolean))].sort()
  };

  await mkdir('evidence', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join('evidence', `probe-${stamp}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  ws.close();
} catch (err) {
  console.error('probe failed:', err);
  exitCode = 1;
} finally {
  chrome.kill();
  await sleep(300);
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
process.exit(exitCode);
