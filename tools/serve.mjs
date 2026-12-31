#!/usr/bin/env node
// Small static server so uBlock Origin can fetch the filter list and the
// scriptlet resource from localhost (uBO needs URLs, not local file paths).
//
//   /filters/twitch-adblock.txt    -> filters/twitch-adblock.txt
//   /scriptlets/twitch-adblock.js  -> scriptlets/twitch-adblock.js
//   /                              -> install URLs
//
// Usage: npm run serve   (PORT=8787 by default)

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] || process.env.PORT || 8787);
const host = '127.0.0.1';

const routes = {
  '/filters/twitch-adblock.txt': 'filters/twitch-adblock.txt',
  '/scriptlets/twitch-adblock.js': 'scriptlets/twitch-adblock.js',
};

const rawBase = 'https://raw.githubusercontent.com/NakedTrashPanda/TAB/main';
const base = `http://${host}:${port}`;
const index = `Twitch AdBlock local server (optional, for testing local edits)

GitHub-hosted install (no local server or npm needed):
  Filter list:            ${rawBase}/filters/twitch-adblock.txt
  userResourcesLocation  ${rawBase}/scriptlets/twitch-adblock.js

Or use this local server:
1) uBO dashboard -> Filter lists -> Import... (or My filters paste):
   ${base}/filters/twitch-adblock.txt

2) uBO dashboard -> Settings -> enable "I am an advanced user" -> cog icon ->
   in the advanced settings box, include this line:
   userResourcesLocation ${base}/scriptlets/twitch-adblock.js

3) Disable/enable uBO (Firefox: fully restart uBO or the browser), then reload
   Twitch on a live channel. Open F12 -> Console on the Twitch page. Expected
   console lines prefixed [TAB]:
   wrapped Twitch worker / clean master: ... playerType=embed
`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, base);
  if (url.pathname === '/' || url.pathname === '/index.txt') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(index);
    return;
  }
  const rel = routes[url.pathname];
  if (!rel) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found\n');
    return;
  }
  try {
    const body = await readFile(path.join(root, rel));
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.end(body);
  } catch {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('failed to read file\n');
  }
});

server.listen(port, host, () => {
  console.log(`Twitch AdBlock server on ${base}\n`);
  console.log(index);
});
