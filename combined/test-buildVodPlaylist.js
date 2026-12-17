#!/usr/bin/env node
'use strict';

/**
 * Harness de test Node pour buildVodPlaylist (bypass des VODs sub-only).
 *
 * Les fonctions sont extraites de twitch-combined.user.js au runtime (même
 * mécanisme que le blob Worker : fn.toString()), puis exécutées dans un sandbox
 * avec fetch / GQL / postMessage mockés. Le round-trip GQL (gqlRequest →
 * postMessage → page → réponse) est simulé côté test.
 *
 * Couverture :
 *   - 3 branches : highlight / upload (>7j) / standard (archive)
 *   - usher v1 et v2 (formats de playlist différents)
 *   - multi-qualités (décrément de BANDWIDTH, AUTOSELECT, variants IVS)
 *   - cas limites : métadonnées manquantes, aucune qualité valide → 403
 *   - retry GQL (1er appel réseau KO → gqlRequestWithRetry rejoue)
 *   - message VodBypassed avec le vodId
 *
 * Usage : node combined/test-buildVodPlaylist.js
 */

const fs = require('fs');
const path = require('path');

if (typeof Response === 'undefined') {
    // Polyfill minimal (Node < 18) — les Node modernes ont Response global.
    globalThis.Response = class {
        constructor(body, init = {}) {
            this._body = body;
            this.status = init.status || 200;
            this.ok = this.status >= 200 && this.status < 300;
        }
        async text() { return String(this._body); }
        async json() { return JSON.parse(this._body); }
    };
}

const SCRIPT_PATH = path.join(__dirname, 'twitch-combined.user.js');
const SCRIPT_SRC = fs.readFileSync(SCRIPT_PATH, 'utf8');

const FUNCTION_NAMES = [
    'createServingID',
    'isValidQuality',
    'gqlRequest',
    'gqlRequestWithRetry',
    'buildVodPlaylist'
];

// Extraire une fonction par son nom (accolades appariées).
function extractFunction(src, name) {
    const start = src.indexOf('function ' + name + '(');
    if (start === -1) throw new Error('function ' + name + ' introuvable dans le script');
    let depth = 0;
    let i = src.indexOf('{', start);
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) break;
        }
    }
    return src.slice(start, i + 1);
}

// ─── Assertions ───
let passed = 0;
let failed = 0;
function assert(cond, msg) {
    if (cond) { passed++; console.log('   ✔ ' + msg); }
    else { failed++; console.error('   ✘ ' + msg); }
}

// ─── Constantes de test ───
const DOMAIN = 'd2nvs319pecx5r.cloudfront.net';
const VOD_SPECIAL_ID = '1409221430';
const VOD_ID = '123456789';
const SEEK_URL = 'https://' + DOMAIN + '/' + VOD_SPECIAL_ID + '/storyboards/' + VOD_SPECIAL_ID + '-1280x720.jpg';
const V1_URL = 'https://usher.ttvnw.net/vod/' + VOD_ID + '.m3u8';
const V2_URL = 'https://usher.ttvnw.net/vod/v2/' + VOD_ID + '.m3u8';

function gqlVideo({ broadcastType, createdAt, login }) {
    return {
        data: {
            video: {
                broadcastType: broadcastType,
                createdAt: createdAt,
                seekPreviewsURL: SEEK_URL,
                owner: { login: login || 'owner' }
            }
        }
    };
}

// Mock du CDN : renvoie un playlist contenant des segments .ts pour les qualités demandées.
function cdnFor(validQualities) {
    return (url) => {
        const pathname = new URL(url).pathname;
        const ok = validQualities.some((q) => pathname.includes('/' + q + '/'));
        return ok
            ? new Response('#EXTM3U\n#EXTINF:2,\nseg.ts\n', { status: 200 })
            : new Response('nf', { status: 404 });
    };
}

// ─── Sandbox : mêmes fonctions que le blob Worker, dans un scope mocké ───
function buildSandbox(postMessage, pendingFetchRequests, opts = {}) {
    const fns = FUNCTION_NAMES.map((n) => extractFunction(SCRIPT_SRC, n)).join('\n');
    const sandboxSrc = `
        let GQLDeviceID = null;
        let ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
        let AuthorizationHeader = null;
        let ClientIntegrityHeader = null;
        let ClientVersion = null;
        let ClientSession = null;
        const GQL_MAX_RETRIES = 3;
        const GQL_BASE_DELAY = ${opts.gqlBaseDelay || 1000};
        ${fns}
        return { buildVodPlaylist, createServingID };
    `;
    return new Function('pendingFetchRequests', 'postMessage', sandboxSrc)(pendingFetchRequests, postMessage);
}

function makeBuild({ gqlHandler, cdnHandler, opts }) {
    const pendingFetchRequests = new Map();
    const messages = [];
    const postMessage = (msg) => {
        messages.push(msg);
        if (msg.key !== 'FetchRequest') return;
        const fr = msg.value;
        const pending = pendingFetchRequests.get(fr.id);
        pendingFetchRequests.delete(fr.id);
        if (!pending) return;
        // Simule le round-trip page → worker (handleWorkerFetchRequest)
        Promise.resolve().then(() => gqlHandler(fr)).then(
            (resp) => pending.resolve(resp),
            (err) => pending.reject(err)
        );
    };
    const realFetch = async (url) => {
        const resp = cdnHandler(url);
        return resp || new Response('not found', { status: 404 });
    };
    const sandbox = buildSandbox(postMessage, pendingFetchRequests, opts);
    return { build: sandbox.buildVodPlaylist, realFetch, messages };
}

// ─── Validation du format du playlist généré ───
function assertPlaylistFormat(playlist, { usherV2, expectedCount, expectedUrls, extraChecks }) {
    assert(playlist.startsWith('#EXTM3U'), 'commence par #EXTM3U');
    assert(
        playlist.includes('#EXT-X-TWITCH-INFO:ORIGIN="s3",B="false",REGION="EU",USER-IP="127.0.0.1",SERVING-ID="'),
        'ligne #EXT-X-TWITCH-INFO complète (ORIGIN/B/REGION/USER-IP/SERVING-ID)'
    );
    assert(/SERVING-ID="[a-z0-9]{32}"/.test(playlist), 'SERVING-ID = 32 caractères alphanumériques');
    assert(
        playlist.includes('CLUSTER="cloudfront_vod",USER-COUNTRY="BE",MANIFEST-CLUSTER="cloudfront_vod"'),
        'CLUSTER + MANIFEST-CLUSTER = cloudfront_vod'
    );
    const count = (playlist.match(/#EXT-X-STREAM-INF/g) || []).length;
    assert(count === expectedCount, count + ' ligne(s) #EXT-X-STREAM-INF (attendu : ' + expectedCount + ')');
    const lines = playlist.split('\n');
    for (const u of expectedUrls) {
        const idx = lines.indexOf(u);
        assert(idx !== -1, 'URL qualité présente : ' + u);
        assert(idx > 0 && lines[idx - 1].includes('#EXT-X-STREAM-INF'), 'URL précédée de #EXT-X-STREAM-INF');
    }
    if (usherV2) {
        assert(
            playlist.includes('STABLE-VARIANT-ID="chunked",IVS-NAME="chunked",IVS-VARIANT-SOURCE="source"'),
            'v2 : STABLE-VARIANT-ID / IVS-NAME / IVS-VARIANT-SOURCE="source"'
        );
    } else {
        assert(
            playlist.includes('#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="chunked",AUTOSELECT=YES,DEFAULT=YES'),
            'v1 : #EXT-X-MEDIA chunked AUTOSELECT=YES'
        );
    }
    (extraChecks || []).forEach(([cond, msg]) => assert(cond, msg));
}

// ─── Tests ───

async function testHighlight(usherV2) {
    console.log('  [' + (usherV2 ? 'usher v2' : 'usher v1') + '] broadcastType=highlight');
    const { build, realFetch, messages } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'HIGHLIGHT', createdAt: '2023-01-01T00:00:00Z' })), { status: 200 }),
        cdnHandler: cdnFor(['chunked'])
    });
    const resp = await build(usherV2 ? V2_URL : V1_URL, realFetch);
    assert(resp.status === 200, 'status 200');
    const playlist = await resp.text();
    assertPlaylistFormat(playlist, {
        usherV2,
        expectedCount: 1,
        expectedUrls: ['https://' + DOMAIN + '/' + VOD_SPECIAL_ID + '/chunked/highlight-' + VOD_ID + '.m3u8']
    });
    const vb = messages.find((m) => m.key === 'VodBypassed');
    assert(vb && vb.vodId === VOD_ID, 'postMessage VodBypassed avec vodId=' + VOD_ID);
}

async function testUpload(usherV2) {
    console.log('  [' + (usherV2 ? 'usher v2' : 'usher v1') + '] broadcastType=upload, createdAt > 7j → branche upload');
    const { build, realFetch } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'UPLOAD', createdAt: '2022-01-01T00:00:00Z', login: 'owner' })), { status: 200 }),
        cdnHandler: cdnFor(['chunked'])
    });
    const resp = await build(usherV2 ? V2_URL : V1_URL, realFetch);
    assert(resp.status === 200, 'status 200');
    const playlist = await resp.text();
    assertPlaylistFormat(playlist, {
        usherV2,
        expectedCount: 1,
        expectedUrls: ['https://' + DOMAIN + '/owner/' + VOD_ID + '/' + VOD_SPECIAL_ID + '/chunked/index-dvr.m3u8']
    });
}

async function testStandard(usherV2) {
    console.log('  [' + (usherV2 ? 'usher v2' : 'usher v1') + '] broadcastType=archive → branche standard');
    const { build, realFetch } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'ARCHIVE', createdAt: '2023-01-01T00:00:00Z' })), { status: 200 }),
        cdnHandler: cdnFor(['chunked'])
    });
    const resp = await build(usherV2 ? V2_URL : V1_URL, realFetch);
    assert(resp.status === 200, 'status 200');
    const playlist = await resp.text();
    assertPlaylistFormat(playlist, {
        usherV2,
        expectedCount: 1,
        expectedUrls: ['https://' + DOMAIN + '/' + VOD_SPECIAL_ID + '/chunked/index-dvr.m3u8']
    });
}

async function testMultiQuality(usherV2) {
    console.log('  [' + (usherV2 ? 'usher v2' : 'usher v1') + '] multi-qualités : chunked / 1080p60 / 720p60');
    const { build, realFetch } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'ARCHIVE', createdAt: '2023-01-01T00:00:00Z' })), { status: 200 }),
        cdnHandler: cdnFor(['chunked', '1080p60', '720p60'])
    });
    const resp = await build(usherV2 ? V2_URL : V1_URL, realFetch);
    assert(resp.status === 200, 'status 200');
    const playlist = await resp.text();
    const urls = ['chunked', '1080p60', '720p60'].map((q) =>
        'https://' + DOMAIN + '/' + VOD_SPECIAL_ID + '/' + q + '/index-dvr.m3u8'
    );
    const extraChecks = usherV2
        ? [
            [playlist.includes('BANDWIDTH=8534030'), 'chunked → BANDWIDTH=8534030'],
            [playlist.includes('BANDWIDTH=8533930'), '1080p60 → BANDWIDTH=8533930 (décrément)'],
            [playlist.includes('BANDWIDTH=8533830'), '720p60 → BANDWIDTH=8533830 (décrément)'],
            [(playlist.match(/IVS-VARIANT-SOURCE="transcode"/g) || []).length === 2, 'v2 : 2 variants transcode (1080p60, 720p60)']
        ]
        : [
            [playlist.includes('BANDWIDTH=8534030'), 'chunked → BANDWIDTH=8534030'],
            [playlist.includes('BANDWIDTH=8533930'), '1080p60 → BANDWIDTH=8533930 (décrément)'],
            [playlist.includes('BANDWIDTH=8533830'), '720p60 → BANDWIDTH=8533830 (décrément)'],
            [playlist.includes('GROUP-ID="1080p60",NAME="1080p60",AUTOSELECT=NO,DEFAULT=NO'), 'v1 : 1080p60 AUTOSELECT=NO']
        ];
    assertPlaylistFormat(playlist, { usherV2, expectedCount: 3, expectedUrls: urls, extraChecks });
}

async function testUploadRecent() {
    console.log('  upload récent (≤7j) → tombe dans la branche standard');
    const { build, realFetch } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'UPLOAD', createdAt: '2023-02-09T00:00:00Z', login: 'owner' })), { status: 200 }),
        cdnHandler: cdnFor(['chunked'])
    });
    const resp = await build(V1_URL, realFetch);
    assert(resp.status === 200, 'status 200');
    const playlist = await resp.text();
    assert(
        playlist.includes('https://' + DOMAIN + '/' + VOD_SPECIAL_ID + '/chunked/index-dvr.m3u8'),
        'URL standard utilisée (pas la branche upload)'
    );
    assert(
        !playlist.includes('/owner/' + VOD_ID + '/'),
        'pas de chemin upload (owner/vodId) dans le playlist'
    );
}

async function testMissingMetadata() {
    console.log('  métadonnées GQL manquantes (video: null)');
    const { build, realFetch, messages } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify({ data: { video: null } }), { status: 200 }),
        cdnHandler: cdnFor(['chunked'])
    });
    const resp = await build(V1_URL, realFetch);
    assert(resp.status === 403, 'status 403');
    assert((await resp.text()) === 'Missing VOD metadata', 'body "Missing VOD metadata"');
    assert(!messages.some((m) => m.key === 'VodBypassed'), 'aucun message VodBypassed');
}

async function testNoQuality() {
    console.log('  aucune qualité valide sur le CDN');
    const { build, realFetch, messages } = makeBuild({
        gqlHandler: () => new Response(JSON.stringify(gqlVideo({ broadcastType: 'ARCHIVE', createdAt: '2023-01-01T00:00:00Z' })), { status: 200 }),
        cdnHandler: () => new Response('nf', { status: 404 })
    });
    const resp = await build(V1_URL, realFetch);
    assert(resp.status === 403, 'status 403');
    assert((await resp.text()) === 'No valid quality found', 'body "No valid quality found"');
    assert(!messages.some((m) => m.key === 'VodBypassed'), 'aucun message VodBypassed');
}

async function testGqlRetry() {
    console.log('  retry GQL : 1er appel réseau KO, 2e OK');
    let gqlCalls = 0;
    const { build, realFetch } = makeBuild({
        gqlHandler: async () => {
            gqlCalls++;
            if (gqlCalls === 1) throw new Error('network down');
            return new Response(JSON.stringify(gqlVideo({ broadcastType: 'ARCHIVE', createdAt: '2023-01-01T00:00:00Z' })), { status: 200 });
        },
        cdnHandler: cdnFor(['chunked']),
        opts: { gqlBaseDelay: 1 }
    });
    const resp = await build(V1_URL, realFetch);
    assert(resp.status === 200, 'status 200 malgré l’échec initial');
    assert(gqlCalls === 2, 'gqlRequestWithRetry a rejoué (2 appels GQL)');
    const playlist = await resp.text();
    assert(playlist.includes('index-dvr.m3u8'), 'playlist généré après retry');
}

// ─── Portes pubs/VODs de hookWorkerFetch (simulation du blob) ───
function extractHook(name = 'hookWorkerFetch') {
    const start = SCRIPT_SRC.indexOf('function ' + name + '(');
    let depth = 0;
    let i = SCRIPT_SRC.indexOf('{', start);
    for (; i < SCRIPT_SRC.length; i++) {
        if (SCRIPT_SRC[i] === '{') depth++;
        else if (SCRIPT_SRC[i] === '}') {
            depth--;
            if (depth === 0) break;
        }
    }
    return SCRIPT_SRC.slice(start, i + 1);
}

function buildBlob(initialFlags) {
    const scope = `
        const pendingFetchRequests = new Map();
        const AdSegmentCache = new Map();
        let AdSignifier = 'stitched';
        let StreamInfos = {};
        let StreamInfosByUrl = {};
        let HasTriggeredPlayerReload = false;
        let V2API = false;
        let SimulatedAdsDepth = 0;
        let AllSegmentsAreAdSegments = false;
        let GQLDeviceID = null;
        let ClientID = 'x';
        let AuthorizationHeader = null;
        let ClientIntegrityHeader = null;
        let ClientVersion = null;
        let ClientSession = null;
        const GQL_MAX_RETRIES = 3;
        const GQL_BASE_DELAY = 1000;
        let tnsAdsEnabled = ${initialFlags.ads};
        let tnsVodsEnabled = ${initialFlags.vods};
        let tnsDiagEnabled = ${!!initialFlags.diag};
        let lastVodDiagCapture = null;
        let lastAdVodDiagCapture = null;
        let lastVodDiagSentKey = '';
        let lastVodDiagSentAt = 0;
        let lastVodDiagAdKey = '';
        let lastVodDiagAdAt = 0;
        const diagMessages = [];
        const postMessage = function (msg) { diagMessages.push(msg); };
        let processM3U8Calls = 0;
        let throwInProcessM3U8 = false;
        let SkipPlayerReloadOnHevc = false;
        let AlwaysReloadPlayerOnAd = false;
        let ForceAccessTokenPlayerType = '';
        function buildVodPlaylist() { return Promise.resolve(new Response('BY-PASSED-PLAYLIST', { status: 200 })); }
        function getServerTimeFromM3u8() { return null; }
        function replaceServerTimeInM3u8(text) { return text; }
        async function processM3U8(url, text) {
            processM3U8Calls++;
            if (throwInProcessM3U8) throw new Error('boom processM3U8');
            StreamInfosByUrl[url] = { HasBlockedAdSegments: text.includes('ADSEG.ts') && !url.includes('leak') };
            return text.replace(/ADSEG\.ts/g, 'STRIPPED.ts');
        }
        ${extractHook('parseAttributes')}
        ${extractHook('videoCodecFamily')}
        ${extractHook('absolutizePlaylistUris')}
        ${extractHook('isVodAdHost')}
        ${extractHook('isTwitchAdProxyUrl')}
        ${extractHook('removeAdSlotMarkers')}
        ${extractHook('isM3u8Url')}
        ${extractHook('isVodMediaPlaylistUrl')}
        ${extractHook('isVodAdDaterangeLine')}
        ${extractHook('isVodAdTitle')}
        ${extractHook('isVodAdUri')}
        ${extractHook('scanVodPlaylist')}
        ${extractHook('filterVodPlaylist')}
        ${extractHook('trimDiagText')}
        ${extractHook('collectVodPlaylistAdInfo')}
        ${extractHook('recordVodDiagPlaylist')}
        ${extractHook()}
        return {
            hookWorkerFetch,
            updateFlags: function(v) {
                if (v && typeof v.adsEnabled === 'boolean') { tnsAdsEnabled = v.adsEnabled; }
                if (v && typeof v.vodsEnabled === 'boolean') { tnsVodsEnabled = v.vodsEnabled; }
            },
            getFlags: function() { return { ads: tnsAdsEnabled, vods: tnsVodsEnabled }; },
            getProcessM3U8Calls: function() { return processM3U8Calls; },
            getStreamInfos: function() { return StreamInfos; },
            getStreamInfosByUrl: function() { return StreamInfosByUrl; },
            setThrowInProcessM3U8: function(v) { throwInProcessM3U8 = !!v; },
            AdSegmentCache: AdSegmentCache,
            setDiagEnabled: function(v) {
                tnsDiagEnabled = !!v;
                if (!tnsDiagEnabled) {
                    lastVodDiagCapture = null;
                    lastAdVodDiagCapture = null;
                    lastVodDiagSentKey = '';
                }
            },
            getDiagState: function() {
                return { lastVodDiagCapture: lastVodDiagCapture, lastAdVodDiagCapture: lastAdVodDiagCapture };
            },
            getDiagMessages: function() { return diagMessages; }
        };
    `;
    return new Function(scope)();
}

async function testEnhancedMaster() {
    console.log('  master 2K (HEVC/AV1) : swap AVC, groupes copiés, CODECS/RESOLUTION absents tolérés');
    const blob = buildBlob({ ads: true, vods: true });
    const MASTER_2K = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=9224531,CODECS="hev1.1.6.L150.90.0.0.0.0.0,mp4a.40.2",RESOLUTION=2560x1440,FRAME-RATE=60.000,AUDIO="aud2",VIDEO="chunked-hi",SUBTITLES="sub-hi"',
        'https://e1.playlist.ttvnw.net/v1/playlist/hevc1440.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=5224532,CODECS="hev1.1.6.L123.90.0.0.0.0.0,mp4a.40.2",RESOLUTION=1080x1920,FRAME-RATE=60.000',
        'https://e1.playlist.ttvnw.net/v1/playlist/hevcportrait.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=7635509,CODECS="avc1.4D402A,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=60.000,AUDIO="aud-avc",VIDEO="chunked",SUBTITLES="sub-avc"',
        'https://e1.playlist.ttvnw.net/v1/playlist/avc1080.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=3233003,CODECS="avc1.4D4020,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=60.000',
        'https://e1.playlist.ttvnw.net/v1/playlist/avc720.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=210452,CODECS="mp4a.40.2"',
        'https://e1.playlist.ttvnw.net/v1/playlist/audio.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=640360,RESOLUTION=640x360',
        'https://e1.playlist.ttvnw.net/v1/playlist/nocodecs.m3u8',
        ''
    ].join('\n');
    const MASTER_MISSING_RES = [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=9224531,CODECS="hev1.1.6.L150.90.0.0.0.0.0,mp4a.40.2"',
        'https://e1.playlist.ttvnw.net/v1/playlist/hevc-nores.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=7635509,CODECS="avc1.4D402A,mp4a.40.2",RESOLUTION=1920x1080',
        'https://e1.playlist.ttvnw.net/v1/playlist/avc1080.m3u8',
        ''
    ].join('\n');
    const MEDIA = '#EXTM3U\n#EXTINF:2.000,live\nhttps://cdn.example/seg.ts\n';
    globalThis.fetch = (url) => {
        url = String(url);
        if (url.includes('/channel/hls/chan2k.m3u8')) return Promise.resolve(new Response(MASTER_2K, { status: 200 }));
        if (url.includes('/channel/hls/chan-nores.m3u8')) {
            return Promise.resolve(new Response(MASTER_MISSING_RES, { status: 200 }));
        }
        if (url.includes('playlist.ttvnw.net')) return Promise.resolve(new Response(MEDIA, { status: 200 }));
        return Promise.resolve(new Response('nf', { status: 404 }));
    };
    blob.hookWorkerFetch();
    const hookedFetch = globalThis.fetch;
    let r = await hookedFetch('https://usher.ttvnw.net/api/v2/channel/hls/chan2k.m3u8?stamp=1', {});
    assert((await r.text()) === MASTER_2K, '2K : master brut servi au premier chargement');
    let si = blob.getStreamInfos()['chan2k'];
    assert(si && typeof si.ModifiedM3U8 === 'string', '2K : ModifiedM3U8 construit');
    const modLines = si.ModifiedM3U8.split('\n');
    const idx1440 = modLines.findIndex((l) => l.includes('RESOLUTION=2560x1440'));
    assert(idx1440 >= 0 && modLines[idx1440].includes('CODECS="avc1.4D402A,mp4a.40.2"'), '2K : variant 1440p HEVC → CODECS AVC');
    assert(
        modLines[idx1440].includes('AUDIO="aud-avc"') &&
            modLines[idx1440].includes('VIDEO="chunked"') &&
            modLines[idx1440].includes('SUBTITLES="sub-avc"'),
        '2K : groupes AUDIO/VIDEO/SUBTITLES copiés depuis le variant AVC cible'
    );
    assert(
        modLines[idx1440 + 1].startsWith('https://e1.playlist.ttvnw.net/v1/playlist/avc1080.m3u8') &&
            modLines[idx1440 + 1].endsWith(' '),
        '2K : URL 1440p remplacée par l’URL AVC 1080p unique (espaces finaux)'
    );
    const idxPortrait = modLines.findIndex((l) => l.includes('RESOLUTION=1080x1920'));
    assert(idxPortrait >= 0 && modLines[idxPortrait].includes('CODECS="avc1.4D402A,mp4a.40.2"'), '2K : variant portrait HEVC → AVC');
    assert(
        modLines.some((l) => l.startsWith('#EXT-X-STREAM-INF') && l.includes('CODECS="mp4a.40.2"')) &&
            modLines.some((l) => l.includes('RESOLUTION=640x360')),
        '2K : lignes sans CODECS ou sans RESOLUTION conservées sans exception'
    );
    assert(si.Urls['https://e1.playlist.ttvnw.net/v1/playlist/avc1080.m3u8'].Video === 'chunked', '2K : groupe VIDEO enregistré');
    assert(si.Urls['https://e1.playlist.ttvnw.net/v1/playlist/nocodecs.m3u8'].Codecs === '', '2K : CODECS absent → chaîne vide');
    // Reload sur le master (probe 200) : le cache ModifiedM3U8 est conservé et servi
    si.PendingCodecSwap = true;
    r = await hookedFetch('https://usher.ttvnw.net/api/v2/channel/hls/chan2k.m3u8?stamp=1', {});
    assert(
        (await r.text()) === si.ModifiedM3U8,
        '2K : master modifié AVC servi pendant la demande de swap (PendingCodecSwap)'
    );
    si.PendingCodecSwap = false;
    si.IsUsingModifiedM3U8 = true;
    r = await hookedFetch('https://usher.ttvnw.net/api/v2/channel/hls/chan2k.m3u8?stamp=1', {});
    const servedAfterReload = await r.text();
    assert(servedAfterReload === si.ModifiedM3U8, '2K : après reload, le master modifié AVC est resservi');
    // Master avec HEVC sans RESOLUTION : pas de throw, réponse servie
    r = await hookedFetch('https://usher.ttvnw.net/api/v2/channel/hls/chan-nores.m3u8?stamp=1', {});
    const noresText = await r.text();
    assert(noresText === MASTER_MISSING_RES, '2K : master HEVC sans RESOLUTION servi sans blocage');
    // Erreur dans processM3U8 → playlist d’origine servie (pas de promesse en suspens)
    blob.setThrowInProcessM3U8(true);
    r = await hookedFetch('https://e1.playlist.ttvnw.net/v1/playlist/broken.m3u8', {});
    const fallbackText = await r.text();
    assert(r.status === 200 && fallbackText === MEDIA, 'erreur processM3U8 : réponse d’origine servie (playlist inchangée, pas de hang)');
}

async function testGates() {
    const blob = buildBlob({ ads: true, vods: true });
    const VOD_SSAI = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z",X-TV-TWITCH-AD-URL="https://edge.ads.twitch.tv/ads"',
        '#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-maf-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:2.000,Amazon|123',
        'https://ads.example/adseg.ts',
        '#EXTINF:10.000,live',
        'https://cdn.example/segment/content.ts',
        '#EXT-X-TWITCH-PREFETCH:https://ads.example/adseg.ts',
        ''
    ].join('\n');
    const VOD_CSAI = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-maf-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:2.000,live',
        'https://cdn.example/segment/live.ts',
        ''
    ].join('\n');
    const VOD_CLEAN = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:10.000,live',
        'https://cdn.example/segment/clean.ts',
        ''
    ].join('\n');
    const VOD_DVR = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:10.000,',
        'https://cdn.example/segment/dvr-content.ts',
        '#EXTINF:2.000,Amazon|9',
        'https://ads.example/dvr-ad.ts',
        ''
    ].join('\n');
    const fetchedUrls = [];
    globalThis.fetch = (url) => {
        if (url && typeof url === 'object' && typeof url.url === 'string') url = url.url;
        url = String(url);
        fetchedUrls.push(url);
        if (url.startsWith('data:video/mp4')) return Promise.resolve(new Response('BLANK-MP4', { status: 200 }));
        if (url.includes('usher.ttvnw.net/vod/')) return Promise.resolve(new Response('403', { status: 403 }));
        if (url.includes('/v1/vod/ssai')) return Promise.resolve(new Response(VOD_SSAI, { status: 200 }));
        if (url.includes('/v1/vod/csai')) return Promise.resolve(new Response(VOD_CSAI, { status: 200 }));
        if (url.includes('/v1/vod/clean')) return Promise.resolve(new Response(VOD_CLEAN, { status: 200 }));
        if (url.includes('index-dvr.m3u8')) return Promise.resolve(new Response(VOD_DVR, { status: 200 }));
        if (url.includes('.m3u8')) {
            const body = url.includes('cloudfront')
                ? '#EXTM3U\n#EXTINF:2,\nseg-unmuted.ts\n'
                : '#EXTM3U\n#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-maf-ad",START-DATE="2026-12-16T00:00:00Z"\n#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-stitched-ad",START-DATE="2026-12-16T00:00:00Z"\n#EXT-X-DATERANGE:ID="ad3",CLASS="twitch-ad-quartile",START-DATE="2026-12-16T00:00:00Z"\n#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-16T00:00:00Z"\n#EXTINF:2,\nADSEG.ts\n';
            return Promise.resolve(new Response(body, { status: 200 }));
        }
        if (url.includes('segment/')) return Promise.resolve(new Response('CONTENT-SEG', { status: 200 }));
        return Promise.resolve(new Response('nf', { status: 404 }));
    };
    const xhrOpened = [];
    globalThis.XMLHttpRequest = class {
        open(method, url) {
            this.openedUrl = url;
            xhrOpened.push(url);
        }
    };
    const importedScripts = [];
    globalThis.importScripts = function () {
        importedScripts.push(Array.prototype.slice.call(arguments));
    };
    blob.hookWorkerFetch();
    const hookedFetch = globalThis.fetch;

    console.log('  usher 403, VODs ON → bypass');
    let r = await hookedFetch('https://usher.ttvnw.net/vod/123.m3u8', {});
    assert((await r.text()) === 'BY-PASSED-PLAYLIST', 'buildVodPlaylist appelé (bypass)');

    console.log('  VODs OFF (UpdateFeatureFlags) → 403 passthrough');
    blob.updateFlags({ adsEnabled: true, vodsEnabled: false });
    assert(blob.getFlags().vods === false, 'flag vods = false après updateFlags');
    r = await hookedFetch('https://usher.ttvnw.net/vod/123.m3u8', {});
    assert(r.status === 403, 'réponse 403 d’origine (pas de bypass)');

    console.log('  m3u8 live avec pubs, ads ON → stripping + retrait des marqueurs');
    r = await hookedFetch('https://video-edge-xxx.hls.ttvnw.net/foo.m3u8', {});
    const txtOn = await r.text();
    assert(!txtOn.includes('ADSEG.ts') && txtOn.includes('STRIPPED.ts'), 'segments pubs strippés');
    assert(!txtOn.includes('twitch-maf-ad'), 'marqueur twitch-maf-ad retiré du m3u8 servi');
    assert(
        !txtOn.includes('twitch-stitched-ad') && !txtOn.includes('twitch-ad-quartile'),
        'marqueurs stitched/quartile retirés du m3u8 servi'
    );
    assert(txtOn.includes('CLASS="twitch-trigger"'), 'marqueur twitch-trigger conservé');
    r = await hookedFetch('https://video-edge-xxx.hls.ttvnw.net/leak.m3u8', {});
    const txtLeak = await r.text();
    assert(!txtLeak.includes('twitch-maf-ad'), 'fuite : marqueur twitch-maf-ad retiré quand même');
    assert(
        txtLeak.includes('twitch-stitched-ad') && txtLeak.includes('twitch-ad-quartile'),
        'fuite (segments non bloqués) : marqueurs stitched/quartile conservés'
    );

    console.log('  VOD /v1/vod/ SSAI, ads ON → marqueurs retirés, segment pub neutralisé, pas de processM3U8');
    blob.updateFlags({ adsEnabled: true, vodsEnabled: true });
    const processBeforeVod = blob.getProcessM3U8Calls();
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/ssai', {});
    const vodSsaiTxt = await r.text();
    assert(
        !vodSsaiTxt.includes('twitch-stitched-ad') && !vodSsaiTxt.includes('twitch-maf-ad'),
        'VOD SSAI : marqueurs pub retirés'
    );
    assert(!vodSsaiTxt.includes('#EXT-X-TWITCH-PREFETCH'), 'VOD SSAI : PREFETCH vidé');
    assert(
        vodSsaiTxt.includes('#EXTINF:10.000,live') && vodSsaiTxt.includes('segment/content.ts'),
        'VOD SSAI : segment de contenu conservé'
    );
    assert(blob.getProcessM3U8Calls() === processBeforeVod, 'VOD SSAI : processM3U8 (live) non appelé');
    r = await hookedFetch('https://ads.example/adseg.ts', {});
    assert((await r.text()) === 'BLANK-MP4', 'VOD SSAI : segment pub → MP4 vide (cache)');
    assert(!fetchedUrls.includes('https://ads.example/adseg.ts'), 'VOD SSAI : segment pub jamais requêté sur le réseau');
    r = await hookedFetch('https://cdn.example/segment/content.ts', {});
    assert((await r.text()) === 'CONTENT-SEG', 'VOD SSAI : segment de contenu servi normalement');

    console.log('  VOD /v1/vod/ CSAI marquée-live → marqueurs retirés, live intact');
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/csai', {});
    const vodCsaiTxt = await r.text();
    assert(
        !vodCsaiTxt.includes('twitch-stitched-ad') && !vodCsaiTxt.includes('twitch-maf-ad'),
        'VOD CSAI : marqueurs pub retirés'
    );
    assert(
        vodCsaiTxt.includes('segment/live.ts') && vodCsaiTxt.includes('CLASS="twitch-trigger"'),
        'VOD CSAI : live et twitch-trigger conservés'
    );
    r = await hookedFetch('https://cdn.example/segment/live.ts', {});
    assert((await r.text()) === 'CONTENT-SEG', 'VOD CSAI : segment live non mis en cache');

    console.log('  VOD /v1/vod/ demandée via Request/URL → filtrée aussi');
    r = await hookedFetch(new Request('https://euw32.playlist.ttvnw.net/v1/vod/csai'), {});
    assert(!(await r.text()).includes('twitch-stitched-ad'), 'VOD Request objet : marqueurs pub retirés');
    r = await hookedFetch(new URL('https://euw32.playlist.ttvnw.net/v1/vod/csai'), {});
    assert(!(await r.text()).includes('twitch-stitched-ad'), 'VOD URL objet : marqueurs pub retirés');

    console.log('  VOD /v1/vod/ propre → inchangée');
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/clean', {});
    assert((await r.text()) === VOD_CLEAN, 'VOD propre : playlist strictement inchangée');

    console.log('  ancien index-dvr.m3u8 → filtre VOD, pas processM3U8');
    const processBeforeDvr = blob.getProcessM3U8Calls();
    r = await hookedFetch('https://cdn.example/1409221430/1080p60/index-dvr.m3u8', {});
    const vodDvrTxt = await r.text();
    assert(
        !vodDvrTxt.includes('twitch-stitched-ad') && vodDvrTxt.includes('segment/dvr-content.ts'),
        'DVR : marqueur retiré, contenu conservé'
    );
    assert(blob.getProcessM3U8Calls() === processBeforeDvr, 'DVR : processM3U8 (live) non appelé');
    r = await hookedFetch('https://ads.example/dvr-ad.ts', {});
    assert((await r.text()) === 'BLANK-MP4', 'DVR : segment pub → MP4 vide');

    console.log('  m3u8 live avec query string (ads ON) → traité (processM3U8)');
    const processBeforeQuery = blob.getProcessM3U8Calls();
    r = await hookedFetch('https://video-edge-xxx.hls.ttvnw.net/foo.m3u8?token=1', {});
    const txtQuery = await r.text();
    assert(
        blob.getProcessM3U8Calls() === processBeforeQuery + 1 && txtQuery.includes('STRIPPED.ts'),
        'm3u8?query : processM3U8 appelé + stripping'
    );

    console.log('  VOD /v1/vod/ SSAI ads OFF → playlist brut');
    blob.updateFlags({ adsEnabled: false, vodsEnabled: true });
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/ssai', {});
    const vodRawOff = await r.text();
    assert(
        vodRawOff.includes('twitch-stitched-ad') && vodRawOff.includes('#EXT-X-TWITCH-PREFETCH'),
        'VOD ads OFF : marqueurs et PREFETCH conservés'
    );
    blob.updateFlags({ adsEnabled: true, vodsEnabled: true });

    console.log('  XHR / importScripts du worker : pubs bloquées');
    const xhrAd = new XMLHttpRequest();
    xhrAd.open('GET', 'https://edge.ads.twitch.tv/ads?bp=midroll');
    assert(xhrAd.openedUrl === 'https://blocked-vod-ad.invalid/', 'worker XHR : pub CSAI redirigée vers .invalid');
    const xhrOk = new XMLHttpRequest();
    xhrOk.open('GET', 'https://gql.twitch.tv/gql');
    assert(xhrOk.openedUrl === 'https://gql.twitch.tv/gql', 'worker XHR : requête normale inchangée');
    XMLHttpRequest.prototype.open = function (method, url) {
        this.openedUrl = url;
    };
    const xhrReinstalled = new XMLHttpRequest();
    xhrReinstalled.open('GET', 'https://edge.ads.twitch.tv/ads?bp=midroll');
    assert(
        xhrReinstalled.openedUrl === 'https://blocked-vod-ad.invalid/',
        'worker XHR : open remplacé par Twitch → ré-emballé (pub bloquée)'
    );
    const xhrReinstalledOk = new XMLHttpRequest();
    xhrReinstalledOk.open('GET', 'https://gql.twitch.tv/gql');
    assert(xhrReinstalledOk.openedUrl === 'https://gql.twitch.tv/gql', 'worker XHR : open remplacé → requête normale passe');
    importedScripts.length = 0;
    importScripts(
        'https://edge.ads.twitch.tv/ads.js',
        'https://assets.twitch.tv/worker.js',
        'https://www.twitch.tv/r/ts/?s=1'
    );
    assert(
        importedScripts.length === 1 &&
            importedScripts[0].length === 1 &&
            importedScripts[0][0] === 'https://assets.twitch.tv/worker.js',
        'worker importScripts : scripts pubs filtrés, script normal conservé'
    );
    importedScripts.length = 0;
    importScripts('https://edge.ads.twitch.tv/ads.js');
    assert(importedScripts.length === 0, 'worker importScripts : aucun appel si tous les scripts sont pubs');

    console.log('  ads OFF (UpdateFeatureFlags) → m3u8 brut');
    blob.updateFlags({ adsEnabled: false, vodsEnabled: false });
    assert(blob.getFlags().ads === false, 'flag ads = false après updateFlags');
    r = await hookedFetch('https://video-edge-xxx.hls.ttvnw.net/foo.m3u8', {});
    const txtOff = await r.text();
    assert(txtOff.includes('ADSEG.ts'), 'segments pubs conservés (pas de stripping)');
    assert(txtOff.includes('twitch-maf-ad'), 'marqueurs pubs conservés quand blocage OFF');

    console.log('  VODs ON : dé-mute cloudfront');
    blob.updateFlags({ adsEnabled: false, vodsEnabled: true });
    r = await hookedFetch('https://d2nvs319pecx5r.cloudfront.net/xxx.m3u8', {});
    let vodTxt = await r.text();
    assert(vodTxt.includes('seg-muted.ts') && !vodTxt.includes('-unmuted'), '-unmuted → -muted appliqué');

    console.log('  VODs OFF : pas de dé-mute cloudfront');
    blob.updateFlags({ adsEnabled: false, vodsEnabled: false });
    r = await hookedFetch('https://d2nvs319pecx5r.cloudfront.net/xxx.m3u8', {});
    vodTxt = await r.text();
    assert(vodTxt.includes('seg-unmuted.ts'), '-unmuted conservé (dé-mute inactif)');

    console.log('  pubs CSAI demandées depuis le worker (ads ON) → rejetées');
    blob.updateFlags({ adsEnabled: true, vodsEnabled: true });
    for (const adUrl of [
        'https://edge.ads.twitch.tv/ads?bp=midroll',
        'https://s.amazon-adsystem.com/ads',
        'https://abc.media-amazon.com/ad.mp4',
        'https://www.btd-zaz.tq-tungsten.com/collect/twitchEvent',
        'https://www.twitch.tv/r/ts/?s=abc'
    ]) {
        let err = null;
        try {
            await hookedFetch(adUrl, {});
        } catch (e) {
            err = e;
        }
        assert(
            err instanceof TypeError && err.message === 'Failed to fetch',
            'worker : pub CSAI rejetée (' + adUrl.split('/')[2] + ')'
        );
    }
    r = await hookedFetch('https://gql.twitch.tv/gql', {});
    assert(r.status === 404, 'worker : requête non pub passe (status 404 du mock)');
    let errUrlObj = null;
    try {
        await hookedFetch(new URL('https://edge.ads.twitch.tv/ads?bp=preroll'), {});
    } catch (e) {
        errUrlObj = e;
    }
    assert(
        errUrlObj instanceof TypeError && errUrlObj.message === 'Failed to fetch',
        'worker : pub CSAI rejetée (URL objet)'
    );
    let errReqObj = null;
    try {
        await hookedFetch(new Request('https://s.amazon-adsystem.com/ads'), {});
    } catch (e) {
        errReqObj = e;
    }
    assert(
        errReqObj instanceof TypeError && errReqObj.message === 'Failed to fetch',
        'worker : pub CSAI rejetée (Request objet)'
    );
    r = await hookedFetch(new Request('https://gql.twitch.tv/gql'), {});
    assert(r.status === 404, 'worker : Request non pub passe (status 404 du mock)');

    console.log('  pubs CSAI depuis le worker (ads OFF) → passthrough');
    blob.updateFlags({ adsEnabled: false, vodsEnabled: false });
    r = await hookedFetch('https://edge.ads.twitch.tv/ads?bp=midroll', {});
    assert(r.status === 404, 'worker : pub CSAI non bloquée quand blocage pubs OFF');
    const xhrOff = new XMLHttpRequest();
    xhrOff.open('GET', 'https://edge.ads.twitch.tv/ads?bp=midroll');
    assert(
        xhrOff.openedUrl === 'https://edge.ads.twitch.tv/ads?bp=midroll',
        'worker XHR : pub non bloquée quand blocage pubs OFF'
    );
    importedScripts.length = 0;
    importScripts('https://edge.ads.twitch.tv/ads.js');
    assert(
        importedScripts.length === 1 && importedScripts[0][0] === 'https://edge.ads.twitch.tv/ads.js',
        'worker importScripts : pub non filtrée quand blocage pubs OFF'
    );

    console.log('  mode diagnostic VOD : capture playlist brute/filtrée + marqueurs + requêtes pub');
    blob.updateFlags({ adsEnabled: true, vodsEnabled: true });
    blob.getDiagMessages().length = 0;
    blob.setDiagEnabled(true);
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/ssai', {});
    const diagSsaiTxt = await r.text();
    const diagPlaylistMsgs = blob.getDiagMessages().filter((m) => m.key === 'VodDiagPlaylist');
    assert(!!diagPlaylistMsgs.length, 'diag : message VodDiagPlaylist envoyé pour une playlist avec marqueurs');
    const diagCap = diagPlaylistMsgs[0] ? diagPlaylistMsgs[0].value : {};
    assert(
        diagCap.rawText && diagCap.rawText.includes('twitch-stitched-ad') && diagCap.rawText.includes('Amazon|123'),
        'diag : playlist brute Twitch capturée avec ses marqueurs pub'
    );
    assert(
        diagCap.servedText && !diagCap.servedText.includes('twitch-stitched-ad') && !diagCap.servedText.includes('#EXT-X-TWITCH-PREFETCH'),
        'diag : playlist servie (filtrée) capturée séparément'
    );
    assert(
        !diagSsaiTxt.includes('twitch-stitched-ad') && diagCap.servedText === diagSsaiTxt,
        'diag : playlist servie identique à la réponse du worker'
    );
    assert(
        diagCap.info && diagCap.info.hasAds === true && diagCap.info.markerCounts.adSegments >= 1 && diagCap.info.markerCounts.daterangeAds >= 1 && diagCap.info.adSegments.length >= 1,
        'diag : analyse marqueurs DATERANGE + segments pub jointe à la capture'
    );
    assert(
        diagCap.url === 'https://euw32.playlist.ttvnw.net/v1/vod/ssai' && diagCap.rawLength === diagCap.rawText.length && diagCap.adsEnabled === true,
        'diag : URL, taille et flags de la capture renseignés'
    );
    assert(
        blob.getDiagState().lastVodDiagCapture && blob.getDiagState().lastAdVodDiagCapture && blob.getDiagState().lastAdVodDiagCapture.url.includes('/v1/vod/ssai'),
        'diag : captures mémorisées pour le snapshot (dernière + dernière avec pub)'
    );
    const diagMsgsBeforeReplay = blob.getDiagMessages().length;
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/clean', {});
    await r.text();
    assert(
        blob.getDiagMessages().filter((m) => m.key === 'VodDiagPlaylist').length === diagPlaylistMsgs.length,
        'diag : playlist propre → aucun message VodDiagPlaylist'
    );
    assert(
        blob.getDiagState().lastVodDiagCapture && blob.getDiagState().lastVodDiagCapture.url.includes('/v1/vod/clean') && blob.getDiagState().lastVodDiagCapture.info.hasAds === false && blob.getDiagState().lastAdVodDiagCapture.url.includes('/v1/vod/ssai'),
        'diag : playlist propre mémorisée comme dernière, dernière pub conservée'
    );
    assert(blob.getDiagMessages().length >= diagMsgsBeforeReplay, 'diag : messages cohérents après playlist propre');
    let diagAdErr = null;
    try {
        await hookedFetch('https://edge.ads.twitch.tv/ads?bp=midroll', {});
    } catch (e) {
        diagAdErr = e;
    }
    assert(diagAdErr instanceof TypeError, 'diag : requête pub worker toujours bloquée');
    const diagAdMsgs = blob.getDiagMessages().filter((m) => m.key === 'VodDiagAdRequest');
    assert(
        diagAdMsgs.length === 1 && diagAdMsgs[0].value.url === 'https://edge.ads.twitch.tv/ads?bp=midroll' && diagAdMsgs[0].value.transport === 'fetch',
        'diag : requête pub bloquée (fetch worker) signalée une fois'
    );
    globalThis.fetch('https://edge.ads.twitch.tv/ads?bp=midroll', {}).catch(() => {});
    assert(
        blob.getDiagMessages().filter((m) => m.key === 'VodDiagAdRequest').length === 1,
        'diag : requête pub identique dédupliquée (2 s)'
    );
    const diagXhr = new XMLHttpRequest();
    diagXhr.open('GET', 'https://edge.ads.twitch.tv/ads?bp=preroll');
    const diagXhrMsgs = blob.getDiagMessages().filter((m) => m.key === 'VodDiagAdRequest' && m.value.transport === 'xhr');
    assert(diagXhrMsgs.length === 1 && diagXhrMsgs[0].value.url.includes('bp=preroll'), 'diag : requête pub XHR worker signalée');
    blob.setDiagEnabled(false);
    const diagMsgsCountOff = blob.getDiagMessages().length;
    r = await hookedFetch('https://euw32.playlist.ttvnw.net/v1/vod/ssai', {});
    await r.text();
    assert(blob.getDiagMessages().length === diagMsgsCountOff, 'diag OFF : aucune nouvelle capture' );
    assert(blob.getDiagState().lastVodDiagCapture === null && blob.getDiagState().lastAdVodDiagCapture === null, 'diag OFF : captures worker effacées');
    delete globalThis.XMLHttpRequest;
    delete globalThis.importScripts;
}

// ─── Lancement ───
async function main() {
    const tests = [
        ['highlight — branche highlight', () => testHighlight(false)],
        ['highlight — branche highlight (usher v2)', () => testHighlight(true)],
        ['upload > 7 jours — branche upload', () => testUpload(false)],
        ['upload > 7 jours — branche upload (usher v2)', () => testUpload(true)],
        ['archive — branche standard', () => testStandard(false)],
        ['archive — branche standard (usher v2)', () => testStandard(true)],
        ['archive — multi-qualités', () => testMultiQuality(false)],
        ['archive — multi-qualités (usher v2)', () => testMultiQuality(true)],
        ['upload récent (≤7j) → standard', () => testUploadRecent()],
        ['métadonnées manquantes → 403', () => testMissingMetadata()],
        ['aucune qualité valide → 403', () => testNoQuality()],
        ['retry GQL (1 échec puis succès)', () => testGqlRetry()],
        ['master 2K (simulation blob)', () => testEnhancedMaster()],
        ['portes pubs/VODs (simulation blob)', () => testGates()]
    ];
    for (const [name, fn] of tests) {
        console.log('\n▶ ' + name);
        try { await fn(); } catch (e) { failed++; console.error('   ✘ EXCEPTION : ' + (e.stack || e.message)); }
    }
    console.log('\n════════════════════════════════════════');
    console.log('Résultat : ' + passed + ' assertions OK, ' + failed + ' échec(s)');
    console.log('════════════════════════════════════════');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
