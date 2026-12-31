#!/usr/bin/env node
// Open a visible Chromium window using the persistent capture profile so you
// can log in to Twitch (and accept the cookie/ad consent banner) once.
// tools/capture.mjs reuses the same profile afterwards.
//
// Usage: node tools/login.mjs
// Then: log in to Twitch, accept the cookie banner, wait for a stream to load
// (optionally play one so the player is initialised), close the window.

import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CHROME } from './chrome-path.mjs';

const PROFILE_DIR = path.resolve('evidence', 'chromium-profile');
const START_URL = process.argv[2] || 'https://www.twitch.tv/';

if (!existsSync(CHROME)) {
  console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`);
  process.exit(2);
}

await mkdir(PROFILE_DIR, { recursive: true });

const chrome = spawn(
  CHROME,
  [
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1300,900',
    '--new-window',
    START_URL,
  ],
  { stdio: 'ignore', detached: true }
);
chrome.unref();

console.log(`Opened Chromium with profile: ${PROFILE_DIR}`);
console.log('In that window:');
console.log('  1. Log in to Twitch.');
console.log('  2. Accept the "Cookies and Advertising Choices" banner if shown.');
console.log('  3. Open a live channel so the player loads once.');
console.log('  4. Close the Chromium window when done.');
console.log('Then tell the assistant you are logged in.');
