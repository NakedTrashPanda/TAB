#!/usr/bin/env node
// Print a sanitized entry list for a HAR (no cookies/auth headers, query tokens redacted).
import { readFileSync } from 'node:fs';
const file = process.argv[2];
const har = JSON.parse(readFileSync(file, 'utf8'));
const entries = har.log.entries || [];
const t0 = Math.min(...entries.map((e) => Date.parse(e.startedDateTime)));
for (let i = 0; i < entries.length; i++) {
  const e = entries[i], req = e.request || {}, res = e.response || {};
  let u; try { u = new URL(req.url); } catch { u = null; }
  const q = [];
  if (u) for (const [k, v] of u.searchParams) {
    if (/token|sig|auth|session|hash|secret|key/i.test(k)) q.push(`${k}=<redacted:${v.length}>`);
    else q.push(`${k}=${v.slice(0, 50)}`);
  }
  console.log(`\n#${i + 1} @${Date.parse(e.startedDateTime) - t0}ms dur=${e.time}ms ${req.method} ${(u ? u.origin + u.pathname : req.url)} [${res.status} ${res.statusText || ''}] type=${e._resourceType || ''} ${res.content?.mimeType || ''} ${res.content?.size ?? 0}b initiator=${e._initiator?.type || ''}${e._initiator?.url ? ' ' + e._initiator.url.slice(0, 120) : ''}`);
  if (q.length) console.log(`   query (${q.length}): ${q.join(' | ').slice(0, 1200)}`);
  if (res._error) console.log(`   response._error: ${res._error}`);
  if (req.postData?.text) console.log(`   postData: ${req.postData.text.slice(0, 600)}`);
  const txt = res.content?.text || '';
  if (txt && !/mpegurl|mp4|octet-stream/i.test(res.content?.mimeType || '') && txt.length < 5000) console.log(`   body: ${txt.replace(/\s+/g, ' ').slice(0, 900)}`);
  for (const h of (req.headers || [])) if (/^(referer|origin|accept|sec-fetch-dest|x-requested-with|content-type)$/i.test(h.name)) console.log(`   req ${h.name}: ${h.value.slice(0, 180)}`);
  for (const h of (res.headers || [])) if (/^(content-type|content-length|access-control-allow-origin|cache-control|location|set-cookie)$/i.test(h.name)) console.log(`   res ${h.name}: ${h.name.toLowerCase() === 'set-cookie' ? '<redacted>' : h.value.slice(0, 180)}`);
  const timings = e.timings || {};
  console.log(`   timings: blocked=${timings.blocked} dns=${timings.dns} connect=${timings.connect} send=${timings.send} wait=${timings.wait} receive=${timings.receive}`);
}
