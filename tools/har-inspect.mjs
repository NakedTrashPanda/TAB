#!/usr/bin/env node
// Summarize a Firefox/Chrome "Save All As HAR" capture of a Twitch mid-roll.
//
// Usage:
//   node tools/har-inspect.mjs evidence/midroll.har            # interesting requests only
//   node tools/har-inspect.mjs evidence/midroll.har --all      # every request
//   node tools/har-inspect.mjs evidence/midroll.har --bodies   # + response previews
//
// A HAR contains your Twitch auth cookies and stream tokens. Keep it local;
// this tool redacts obvious secrets before printing, but the file itself does not.

import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
if (!file) {
    console.error('usage: node tools/har-inspect.mjs <capture.har> [--all] [--bodies]');
    process.exit(2);
}
const showAll = args.includes('--all');
const showBodies = args.includes('--bodies');

const har = JSON.parse(readFileSync(file, 'utf8'));
const entries = har?.log?.entries ?? [];
if (entries.length === 0) {
    console.error('No entries found. Is this a HAR file?');
    process.exit(1);
}

// Hosts/keywords that matter for Twitch ad analysis.
const INTEREST = [
    /\/(playlist|index)\.m3u8|\.m3u8($|\?)/i,
    /edge\.ads\.twitch\.tv/i,
    /amazon-adsystem\.com/i,
    /gql\.twitch\.tv/i,
    /usher\.ttvnw\.net/i,
    /video-weaver|video-edge/i,
    /\.mp4($|\?)|\.ts($|\?)|\.m4s($|\?)|\.cmfv|\.mpd/i,
    /doubleclick\.net|googlesyndication\.com|google\.com\/(?=.*ima|.*ads)/i,
    /imrworldwide|scorecardresearch|sprig\.com|adsafeprotected|moatads/i,
];

const REDACT = [
    [/([?&](?:token|sig|rtok|x-auth-token|auth|oauth_token|access_token)=)[^&#]*/gi, '$1<redacted>'],
    [/("(?:token|signature|sig|rtok|authorization)"\s*:\s*")[^"]*("?)/gi, '$1<redacted>$2'],
    [/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '<jwt>'],
];
const redact = s => REDACT.reduce((acc, [re, sub]) => acc.replace(re, sub), String(s));

const t0 = Math.min(...entries.map(e => Date.parse(e.startedDateTime)));
const rel = e => {
    const ms = Date.parse(e.startedDateTime) - t0;
    return `${String(Math.floor(ms / 1000)).padStart(4)}.${String(ms % 1000).padStart(3, '0')}s`;
};

const interesting = e => INTEREST.some(re => re.test(e.request.url));
const rows = entries
    .map((e, i) => ({ i, e, hit: interesting(e) }))
    .filter(r => showAll || r.hit);

const hostOf = u => { try { return new URL(u).host; } catch { return ''; } };
const pathOf = u => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };

console.log(`# ${file}`);
console.log(`# ${entries.length} requests, ${rows.length} shown, span ${((Date.parse(entries.at(-1).startedDateTime) - t0) / 1000).toFixed(1)}s`);
console.log('');

for (const { i, e, hit } of rows) {
    const req = e.request;
    const res = e.response;
    const size = res.content?.size ?? res.bodySize ?? '';
    console.log(
        `#${String(i).padStart(3, '0')} ${rel(e)} ${String(res.status).padStart(3)} ` +
        `${String(req.method || '').padEnd(4)} ${hostOf(req.url)}${redact(pathOf(req.url)).slice(0, 170)} ` +
        `[${res.content?.mimeType || res.mimeType || ''}${size !== '' ? ' ' + size + 'b' : ''}]`
    );
    if (req.postData?.text && /gql\.twitch\.tv/i.test(req.url)) {
        const body = redact(req.postData.text).replace(/\s+/g, ' ');
        console.log(`      req: ${body.slice(0, 400)}`);
    }
    if (showBodies && hit) {
        const content = res.content ?? {};
        let text = content.text ?? '';
        if (content.encoding === 'base64') {
            try { text = Buffer.from(text, 'base64').toString('utf8'); } catch {}
        }
        if (text) {
            const clean = redact(text).replace(/\r/g, '').trim();
            const preview = clean.slice(0, /m3u8|ads\?|gql/i.test(req.url) ? 900 : 500);
            if (preview) console.log(`      res: ${preview.replace(/\n/g, '\n           ')}`);
        }
    }
}

if (!showAll && rows.length === entries.length) {
    console.log('\n(nothing filtered out; all requests shown)');
}
