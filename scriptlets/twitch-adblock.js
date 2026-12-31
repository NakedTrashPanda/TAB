twitch-adblock.js text/javascript
// Twitch AdBlock scriptlet (our own small worker hook).
//
// What it does
//   Twitch's live player runs its HLS engine inside a dedicated blob Worker
//   (the Amazon IVS WASM worker). That worker fetches Twitch's media
//   playlists itself, so page-level fetch/XHR hooks never see them.
//
//   This scriptlet wraps window.Worker. When Twitch creates its blob worker,
//   the worker script is read synchronously, a small fetch() patch is put in
//   front of it, and the patched script is started in place of the original.
//   Inside the worker, every live media playlist fetched from
//   *.playlist.ttvnw.net is parsed:
//
//     - clean playlists pass through untouched (and are remembered)
//     - server-stitched ad playlists (CLASS="twitch-stitched-ad" /
//       "twitch-maf-ad" / "twitch-ad-quartile" / non-"live" EXTINF titles) lose
//       every ad segment, ad DATERANGE, discontinuity and prefetch hint
//     - only the real "live" segments at the end are returned, with
//       #EXT-X-MEDIA-SEQUENCE renumbered so the player sees the jump to the
//       live edge as normal sequence advancement, not a stale playlist
//     - while a playlist contains ads only (the first ~20s of an SSAI break,
//       before Twitch appends live segments), the last known-good playlist is
//       returned so the player keeps polling; it resumes at live as soon as
//       live segments appear
//
//   No player reloads, no backup streams, no pausing, no visual overlays.
//
// Install
//   Add scriptlets/twitch-adblock.js to uBlock Origin's userResourcesLocation
//   (the first line below is the resource header uBO needs), then enable
//   twitch.tv##+js(twitch-adblock) in filters/twitch-adblock.txt.
//
// Console prefix: [TAB]
(function () {
    'use strict';
    var host = '';
    try { host = String(location.hostname || ''); } catch (e) {}
    if (!/(^|\.)twitch\.tv$/i.test(host)) return;
    // ------------------------------------------------------------------
    // Pure playlist logic (unit-tested offline by tools/strip-test.mjs)
    // ------------------------------------------------------------------
    function stripLiveAdPlaylist(text, state) {
        if (typeof text !== 'string' || text.indexOf('#EXTM3U') === -1) return text;
        if (text.indexOf('#EXT-X-STREAM-INF') !== -1) return text;   // master playlist
        if (text.indexOf('#EXT-X-ENDLIST') !== -1) return text;      // VOD / replay / ended
        if (!/#EXT-X-TWITCH-(?:ELAPSED-SECS|TOTAL-SECS|LIVE-SEQUENCE)/.test(text)) return text;
        if (!state) state = {};
        var rawLines = text.split(/\r?\n/);
        var segs = [];       // { title, meta: [lines], block: [lines], url, metaKept, isLive }
        var pending = [];    // metadata lines seen since the previous segment URL
        var i, j, k, line;
        // --- 1. tokenize: metadata before each #EXTINF belongs to that segment
        for (i = 0; i < rawLines.length; i++) {
            line = rawLines[i];
            if (line.indexOf('#EXTINF:') === 0) {
                var meta = pending;
                pending = [];
                var comma = line.indexOf(',');
                var title = comma >= 0 ? line.slice(comma + 1).trim() : '';
                var block = [line];
                i++;
                while (i < rawLines.length && rawLines[i].indexOf('#') === 0) {
                    block.push(rawLines[i]);
                    i++;
                }
                while (i < rawLines.length && rawLines[i].trim() === '') i++;
                var url = '';
                if (i < rawLines.length && rawLines[i].indexOf('#') !== 0) {
                    url = rawLines[i].trim();
                } else {
                    i--;
                }
                segs.push({ title: title, meta: meta, block: block, url: url, metaKept: [], isLive: false });
                continue;
            }
            pending.push(line);
        }
        var tail = pending;
        // --- 2. DATERANGE classification
        function rangeKeep(l) {
            if (l.indexOf('#EXT-X-DATERANGE:') !== 0) return false;
            var cm = l.match(/CLASS="([^"]*)"/);
            var cls = cm ? cm[1] : '';
            if (cls === 'twitch-stream-source') {
                return /X-TV-TWITCH-STREAM-SOURCE="live"/.test(l);
            }
            if (cls === 'timestamp' || cls === 'twitch-session' || cls === 'twitch-trigger' ||
                cls === 'twitch-assignment') {
                return true;
            }
            // stitched-ad, maf-ad, ad-quartile, any other ad event class -> drop
            if (/twitch-(?:stitched|maf|ad)/i.test(cls) || /(^|-)ad(s|vert|vertise)?($|-)/i.test(cls)) return false;
            return true; // unknown event classes are left alone
        }
        // --- 3. global tags, kept DATERANGEs, live-sequence line
        var keptRanges = [];
        var structural = Object.create(null); // tag -> line (first occurrence wins)
        var liveSeqLine = '';
        var origSeq = 0;
        function seeRange(l) {
            if (l.indexOf('#EXT-X-DATERANGE:') !== 0) return false;
            if (rangeKeep(l) && keptRanges.indexOf(l) === -1) keptRanges.push(l);
            return true;
        }
        function seeGlobal(l) {
            if (l.indexOf('#EXT-X-TWITCH-LIVE-SEQUENCE:') === 0) { liveSeqLine = l; return true; }
            if (l.indexOf('#EXT-X-MEDIA-SEQUENCE:') === 0) {
                var n = parseInt(l.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10);
                if (isFinite(n)) origSeq = n;
                return true;
            }
            if (l === '#EXTM3U') return true;
            var tagMatch = l.match(/^#EXT-X-(?:VERSION|TARGETDURATION|INDEPENDENT-SEGMENTS|ALLOW-CACHE|START|TWITCH-ELAPSED-SECS|TWITCH-TOTAL-SECS)\b/);
            if (tagMatch) {
                if (!(tagMatch[0] in structural)) structural[tagMatch[0]] = l;
                return true;
            }
            if (l.indexOf('#EXT-X-TWITCH-PREFETCH:') === 0 || l.indexOf('#EXT-X-PRELOAD-HINT:') === 0) return true;
            if (l.indexOf('#EXT-X-DISCONTINUITY') === 0) return true;
            return false;
        }
        // --- 4. segments: CUE state, kept metadata (MAP/PDT/KEY), DATERANGEs
        var cue = 0;
        for (i = 0; i < segs.length; i++) {
            var seg = segs[i];
            for (j = 0; j < seg.meta.length; j++) {
                var ml = seg.meta[j];
                if (ml.indexOf('#EXT-X-CUE-OUT') === 0 && ml.indexOf('#EXT-X-CUE-OUT-CONT') !== 0) cue++;
                else if (ml.indexOf('#EXT-X-CUE-IN') === 0) { if (cue > 0) cue--; }
                if (ml.indexOf('#EXT-X-DATERANGE:') === 0) { seeRange(ml); continue; }
                if (seeGlobal(ml)) continue;
                if (/^#EXT-X-(?:CUE-|SCTE35|DATERANGE)/.test(ml)) continue;
                if (/^#EXT-X-(?:MAP|PROGRAM-DATE-TIME|KEY|BYTERANGE|BITRATE|GAP)\b/.test(ml)) {
                    seg.metaKept.push(ml);
                }
            }
            seg.isLive = seg.title === 'live' && cue === 0 && !!seg.url;
        }
        // trailing lines after the last segment URL (prefetch hints, leftovers)
        for (j = 0; j < tail.length; j++) {
            if (tail[j].indexOf('#EXT-X-DATERANGE:') === 0) { seeRange(tail[j]); continue; }
            seeGlobal(tail[j]);
        }
        // --- 5. decide: clean, ad-bearing, or ads-only
        // A stitched ad is a segment that is not titled "live" (or sits inside
        // a SCTE-35 CUE-OUT..CUE-IN window).  Annotation-only markers such as
        // `twitch-maf-ad` appended as a forecast to an otherwise clean playlist
        // do not make its segments ads, so leave those playlists untouched.
        var firstAd = -1;
        var lastAd = -1;
        for (i = 0; i < segs.length; i++) {
            if (!segs[i].isLive) {
                if (firstAd === -1) firstAd = i;
                lastAd = i;
            }
        }
        if (lastAd === -1) {
            state.lastClean = text;
            state.lastCleanAt = Date.now();
            return text;
        }
        // Two shapes occur in the wild:
        //   live ... live | ads            (ads at the live edge: drop the tail)
        //   ads            | live ... live (ads before the live window: drop the
        //                                    head and renumber to the live run)
        // Keeping the last live run makes the player jump to live after a
        // front-loaded ad pod; keeping the leading live run lets it play up to
        // the break when the pod sits at the live edge.
        var trailingLive = segs.slice(lastAd + 1);
        var leadingLive = firstAd > 0 ? segs.slice(0, firstAd) : [];
        var out;
        if (trailingLive.length) {
            out = buildOutput(trailingLive, origSeq + lastAd + 1, lastAd + 1);
        } else if (leadingLive.length) {
            out = buildOutput(leadingLive, origSeq, 0);
        } else {
            state.adOnlyPolls = (state.adOnlyPolls || 0) + 1;
            if (state.lastClean) return state.lastClean;
            // Ads before any clean poll: hand back a valid, segment-less live
            // playlist rather than the ad-laden original.
            return buildOutput([], origSeq, 0);
        }
        state.adOnlyPolls = 0;
        state.lastClean = out;
        state.lastCleanAt = Date.now();
        return out;
        function buildOutput(liveSegs, mediaSeq, firstIndex) {
            var outLines = ['#EXTM3U'];
            var head = ['#EXT-X-VERSION', '#EXT-X-TARGETDURATION', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-ALLOW-CACHE'];
            for (k = 0; k < head.length; k++) if (structural[head[k]]) outLines.push(structural[head[k]]);
            outLines.push('#EXT-X-MEDIA-SEQUENCE:' + mediaSeq);
            if (liveSeqLine) outLines.push(liveSeqLine);
            var mid = ['#EXT-X-TWITCH-ELAPSED-SECS', '#EXT-X-TWITCH-TOTAL-SECS', '#EXT-X-START'];
            for (k = 0; k < mid.length; k++) if (structural[mid[k]]) outLines.push(structural[mid[k]]);
            for (k = 0; k < keptRanges.length; k++) outLines.push(keptRanges[k]);
            for (var s = 0; s < liveSegs.length; s++) {
                var mk = liveSegs[s].metaKept || [];
                for (k = 0; k < mk.length; k++) outLines.push(mk[k]);
                for (k = 0; k < liveSegs[s].block.length; k++) outLines.push(liveSegs[s].block[k]);
                outLines.push(liveSegs[s].url);
            }
            return outLines.join('\n') + '\n';
        }
    }
    // ------------------------------------------------------------------
    // Worker-side patch.  Serialized with Function#toString() into the
    // wrapped worker, so it must be completely self-contained.
    // ------------------------------------------------------------------
    function workerPatch(stripFn) {
        'use strict';
        if (self.__tabWorkerHooked) return;
        self.__tabWorkerHooked = true;
        var origFetch = self.fetch;
        if (typeof origFetch !== 'function') return;
        var states = Object.create(null);
        var logged = 0;
        var masterLogged = 0;
        // Public Twitch web client + persisted PlaybackAccessToken query.
        var CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        var TOKEN_HASH = 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9';
        function log() {
            try { console.log.apply(console, ['[TAB]'].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
        }
        function urlOf(input) {
            try {
                if (typeof input === 'string') return input;
                if (input && typeof input.url === 'string') return input.url;
                if (input && typeof input.href === 'string') return input.href;
            } catch (e) {}
            return '';
        }
        function makeResponse(text, response, fallbackUrl) {
            var headers = new Headers(response.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            headers.delete('transfer-encoding');
            var res = new Response(text, {
                status: response.status,
                statusText: response.statusText,
                headers: headers
            });
            try {
                Object.defineProperty(res, 'url', { value: response.url || fallbackUrl || '', configurable: true });
                Object.defineProperty(res, 'redirected', { value: response.redirected, configurable: true });
                Object.defineProperty(res, 'type', { value: response.type, configurable: true });
            } catch (e) {}
            return res;
        }
        function playlistUrl(input) {
            var url = urlOf(input);
            try {
                var u = new URL(url, self.location.href);
                if (/\.m3u8$/i.test(u.pathname) && /(^|\.)playlist\.ttvnw\.net$/i.test(u.hostname)) return url;
            } catch (e) {}
            return '';
        }
        function usherLogin(input) {
            var url = urlOf(input);
            var m = /^https?:\/\/usher\.ttvnw\.net\/api\/v2\/channel\/hls\/([^/?#]+)\.m3u8(?:\?|$)/i.exec(url);
            if (!m) return '';
            try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
        }
        function randomHex(n) {
            var s = '';
            try {
                var a = new Uint8Array(Math.ceil(n / 2));
                crypto.getRandomValues(a);
                for (var i = 0; i < a.length; i++) s += (a[i] < 16 ? '0' : '') + a[i].toString(16);
                return s.slice(0, n);
            } catch (e) {}
            while (s.length < n) s += Math.floor(Math.random() * 16).toString(16);
            return s.slice(0, n);
        }
        // Ask Twitch for a playback session of a player type that does not
        // receive server-stitched ad breaks, then fetch that clean master.
        // playerType "embed" still offers the full 1080p60 variant ladder.
        function fetchCleanMaster(login, originalUrl) {
            var body = JSON.stringify({
                operationName: 'PlaybackAccessToken',
                variables: { isLive: true, login: login, isVod: false, vodID: '', playerType: 'embed', platform: 'web' },
                extensions: { persistedQuery: { version: 1, sha256Hash: TOKEN_HASH } }
            });
            function token(creds) {
                var opts = {
                    method: 'POST',
                    headers: { 'Client-ID': CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
                    body: body
                };
                if (creds) opts.credentials = 'include';
                return origFetch.call(self, 'https://gql.twitch.tv/gql', opts).then(function (r) {
                    if (!r || r.status !== 200) throw new Error('gql ' + (r && r.status));
                    return r.json();
                }).then(function (j) {
                    var t = j && j.data && j.data.streamPlaybackAccessToken;
                    if (!t || !t.value || !t.signature) throw new Error('gql no token');
                    return t;
                });
            }
            return token(true).catch(function () { return token(false); }).then(function (t) {
                var qp = new URLSearchParams({
                    allow_source: 'true', browser_family: 'chrome', browser_version: '149.0', cdm: 'wv',
                    enable_score: 'true', fast_bread: 'true', include_unavailable: 'true', lang: 'en',
                    os_name: 'Windows', os_version: 'NT 10.0', p: '1941310', platform: 'web',
                    play_session_id: randomHex(32), player_backend: 'mediaplayer', player_version: '1.60.0-rc.2',
                    playlist_include_framerate: 'true', reassignments_supported: 'true', supported_codecs: 'av1,h264',
                    token: t.value, sig: t.signature, transcode_mode: 'cbr_v1'
                });
                var cleanUrl = 'https://usher.ttvnw.net/api/v2/channel/hls/' + encodeURIComponent(login) + '.m3u8?' + qp.toString();
                return origFetch.call(self, cleanUrl, { credentials: 'omit' });
            }).then(function (r) {
                if (!r || r.status !== 200) throw new Error('usher ' + (r && r.status));
                return r.text().then(function (text) {
                    if (text.indexOf('#EXT-X-STREAM-INF') === -1) throw new Error('usher no variants');
                    if (masterLogged < 6) {
                        masterLogged++;
                        var n = (text.match(/#EXT-X-STREAM-INF/g) || []).length;
                        log('clean master: login=' + login + ' playerType=embed variants=' + n + ' len=' + text.length);
                    }
                    return makeResponse(text, r, originalUrl);
                });
            });
        }
        self.fetch = function (input, init) {
            var login = usherLogin(input);
            if (login) {
                return fetchCleanMaster(login, urlOf(input)).catch(function (err) {
                    if (masterLogged < 10) {
                        masterLogged++;
                        log('clean master failed (' + (err && err.message) + '), using original usher');
                    }
                    return origFetch.call(self, input, init);
                });
            }
            var m3u8 = playlistUrl(input);
            if (!m3u8) return origFetch.call(self, input, init);
            return origFetch.call(self, input, init).then(function (response) {
                if (!response || response.status !== 200) return response;
                return response.text().then(function (text) {
                    var out = text;
                    try {
                        var key = m3u8.split('?')[0];
                        var state = states[key];
                        if (!state) state = states[key] = { lastClean: null, lastCleanAt: 0, adOnlyPolls: 0 };
                        var before = state.lastClean;
                        out = stripFn(text, state);
                        if (out !== text && logged < 20) {
                            logged++;
                            var liveN = (out.match(/#EXTINF:[0-9.]+,\s*live/g) || []).length;
                            var seqOut = (out.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || '?';
                            var seqIn = (text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1] || '?';
                            log('playlist: in=' + text.length + 'b seq=' + seqIn +
                                ' -> out=' + out.length + 'b seq=' + seqOut + ' live=' + liveN +
                                (out === before ? ' (held last clean)' : ' (stripped)'));
                        }
                    } catch (err) {
                        out = text;
                        if (logged < 12) { logged++; log('strip error: ' + (err && err.message)); }
                    }
                    return makeResponse(out, response, m3u8);
                });
            });
        };
    }
    // Test hook: lets tools/strip-test.mjs pull the pure functions out of this
    // file without duplicating code.  Never defined on a real Twitch page.
    try {
        if (typeof globalThis.__TAB_TEST_HOOK__ === 'function') {
            globalThis.__TAB_TEST_HOOK__({ stripLiveAdPlaylist: stripLiveAdPlaylist, workerPatch: workerPatch });
        }
    } catch (e) {}
    // ------------------------------------------------------------------
    // Main-thread window.Worker hook
    // ------------------------------------------------------------------
    if (window.__twitchAdBlockInstalled) return;
    window.__twitchAdBlockInstalled = true;
    var NativeWorker = window.Worker;
    if (typeof NativeWorker !== 'function') return;
    var sourceCache = Object.create(null);
    function readWorkerSourceSync(url) {
        if (Object.prototype.hasOwnProperty.call(sourceCache, url)) return sourceCache[url];
        var text = null;
        try {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', url, false);
            xhr.overrideMimeType('text/javascript');
            xhr.send(null);
            if ((xhr.status >= 200 && xhr.status < 300) || xhr.status === 0) text = xhr.responseText || '';
        } catch (e) {
            text = null;
        }
        sourceCache[url] = text;
        return text;
    }
    function isTwitchBlobUrl(url) {
        try {
            var u = new URL(url, location.href);
            if (u.protocol !== 'blob:') return false;
            var origin = u.origin || '';
            return /(^|\.)twitch\.tv$/i.test(origin.replace(/^https?:\/\//, ''));
        } catch (e) {
            return false;
        }
    }
    var wrappedCount = 0;
    var TabWorker = function Worker(url, options) {
        if (!(this instanceof TabWorker)) {
            throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator.");
        }
        if (typeof url !== 'string' || !isTwitchBlobUrl(url)) {
            return new NativeWorker(url, options);
        }
        var source = readWorkerSourceSync(url);
        if (!source) {
            if (wrappedCount < 4) { wrappedCount++; console.log('[TAB] worker source unreadable, passing through'); }
            return new NativeWorker(url, options);
        }
        if (source.indexOf('__tabWorkerHooked') !== -1) {
            return new NativeWorker(url, options);
        }
        var prefix = '(' + workerPatch.toString() + ')(' + stripLiveAdPlaylist.toString() + ');\n';
        var blob = new Blob([prefix, source], { type: 'text/javascript' });
        var wrappedUrl = URL.createObjectURL(blob);
        if (wrappedCount < 4) { wrappedCount++; console.log('[TAB] wrapped Twitch worker (' + source.length + ' chars)'); }
        return new NativeWorker(wrappedUrl, options);
    };
    TabWorker.prototype = NativeWorker.prototype;
    Object.setPrototypeOf(TabWorker, NativeWorker);
    try {
        Object.defineProperty(window, 'Worker', {
            value: TabWorker,
            writable: true,
            configurable: true,
            enumerable: false
        });
    } catch (e) {
        try { window.Worker = TabWorker; } catch (e2) {}
    }
})();
