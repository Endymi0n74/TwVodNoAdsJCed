#!/usr/bin/env node
'use strict';

/**
 * Harness de test unitaire pour TwVodNoAdsJCed.
 *
 * Teste :
 *   - stripAdSegments (suppression des segments pub dans un m3u8)
 *   - parseAttributes (parsing des attributs #EXT-X-STREAM-INF)
 *   - hookFetch (filtrage des requêtes GQL : device ID, player type, picture-by-picture)
 *   - shouldBlockVodAdRequest (pubs CSAI VOD + live : edge.ads/ads.twitch.tv / amazon-adsystem.com / Tungsten / /r/ts/)
 *   - hookVodAdsXHR + garde anti-remplacement (Twitch écrase XMLHttpRequest.prototype.open)
 *   - hookVodAdsDOM (scripts / iframes pubs VOD)
 *   - processM3U8 + handleAdBlockBannerMessage (compteur pubs réellement bloquées)
 *   - panneau stats et persistance (vodAdsBlocked, loadStats, logStats)
 *
 * Usage : node combined/test-unit.js
 */

const fs = require('fs');
const path = require('path');

if (typeof Response === 'undefined') {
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

let passed = 0;
let failed = 0;
function assert(cond, msg) {
    if (cond) { passed++; console.log('   ✔ ' + msg); }
    else { failed++; console.error('   ✘ ' + msg); }
}

// ─── Extraction de fonction par nom (accolades appariées) ───
function extractFunction(src, name) {
    let start = src.indexOf('function ' + name + '(');
    if (start === -1) throw new Error('function ' + name + ' introuvable dans le script');
    if (start >= 6 && src.slice(start - 6, start) === 'async ') {
        start -= 6;
    }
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

// ─── 1. stripAdSegments ───
console.log('\n▶ stripAdSegments');
(function() {
    const src = extractFunction(SCRIPT_SRC, 'stripAdSegments');
    // sandbox minimal : on a besoin de AdSegmentCache, AllSegmentsAreAdSegments, streamInfo
    const AdSegmentCache = new Map();
    let AllSegmentsAreAdSegments = false;
    const sandboxSrc = `
        const AdSegmentCache = ${JSON.stringify([])};
        let AllSegmentsAreAdSegments = false;
        ${src}
        return stripAdSegments;
    `;
    // On ne peut pas directement injecter AdSegmentCache dans le scope de la fonction extraite
    // car elle utilise la variable globale du sandbox. On recrée donc un sandbox avec Map.
    const sandboxCode = `
        let AdSegmentCache = new Map();
        let AllSegmentsAreAdSegments = false;
        const AdSignifier = 'stitched';
        ${src}
        return { stripAdSegments, AdSegmentCache, setAllSegments: (v) => { AllSegmentsAreAdSegments = v; } };
    `;
    const fn = new Function(sandboxCode)();
    const stripAdSegments = fn.stripAdSegments;
    const cache = fn.AdSegmentCache;
    const setAllSegments = fn.setAllSegments;

    const m3u8 = '#EXTM3U\n#EXTINF:2,live\nseg-live.ts\n#EXTINF:2,\nad-segment.ts\n#EXT-X-TWITCH-PREFETCH:prefetch.ts\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nother.m3u8\n';
    const streamInfo = { NumStrippedAdSegments: 0, IsStrippingAdSegments: false };
    const result = stripAdSegments(m3u8, false, streamInfo);

    assert(result.includes('seg-live.ts'), 'segment live conservé dans le texte');
    assert(result.includes('ad-segment.ts'), 'segment pub présent dans le texte (suppression via cache, pas texte)');
    assert(cache.has('ad-segment.ts'), 'URL segment pub ajoutée au AdSegmentCache');
    assert(!cache.has('seg-live.ts'), 'segment live pas dans le cache');
    assert(streamInfo.NumStrippedAdSegments === 1, 'compteur incrémenté (1)');
    assert(streamInfo.IsStrippingAdSegments === true, 'flag IsStrippingAdSegments = true');
    assert(streamInfo.HasBlockedAdSegments === true, 'flag HasBlockedAdSegments = true (segment pub bloqué)');
    assert(!result.includes('#EXT-X-TWITCH-PREFETCH:'), 'ligne PREFETCH vidée');

    // Test avec AllSegmentsAreAdSegments = true : même les segments ,live sont mis en cache
    setAllSegments(true);
    cache.clear();
    streamInfo.NumStrippedAdSegments = 0;
    stripAdSegments(m3u8, false, streamInfo);
    assert(cache.has('seg-live.ts'), 'segment live dans le cache (AllSegments=true)');
    assert(cache.has('ad-segment.ts'), 'segment pub dans le cache (AllSegments=true)');
    assert(streamInfo.NumStrippedAdSegments === 2, 'compteur = 2 (live + ad)');

    // Marqueur AdSignifier seul, sans segment pub mis en cache : pas un blocage réel
    setAllSegments(false);
    cache.clear();
    streamInfo.NumStrippedAdSegments = 0;
    stripAdSegments('#EXTM3U\n#EXTINF:2,live\nseg-live.ts\n#EXT-X-TWITCH-AD-URL="stitched"\n', false, streamInfo);
    assert(streamInfo.IsStrippingAdSegments === true, 'marqueur seul : IsStrippingAdSegments = true');
    assert(streamInfo.HasBlockedAdSegments === false, 'marqueur seul : HasBlockedAdSegments = false');

    // Test nettoyage cache : entrées > 120s supprimées
    cache.set('old-seg.ts', Date.now() - 200000);
    cache.set('new-seg.ts', Date.now());
    stripAdSegments('#EXTM3U\n', false, streamInfo);
    assert(!cache.has('old-seg.ts'), 'entrée cache > 120s supprimée');
    assert(cache.has('new-seg.ts'), 'entrée cache < 120s conservée');
})();

// ─── 2. parseAttributes ───
console.log('\n▶ parseAttributes');
(function() {
    const src = extractFunction(SCRIPT_SRC, 'parseAttributes');
    const sandboxCode = `
        ${src}
        return parseAttributes;
    `;
    const parseAttributes = new Function(sandboxCode)();

    // Cas simple
    const a = parseAttributes('CODECS="avc1.4D001E,mp4a.40.2",RESOLUTION="1920x1080",FRAME-RATE=60');
    assert(a.CODECS === 'avc1.4D001E,mp4a.40.2', 'CODECS parsé');
    assert(a.RESOLUTION === '1920x1080', 'RESOLUTION parsé');
    assert(a['FRAME-RATE'] === 60, 'FRAME-RATE converti en nombre');

    // Avec valeurs non-quotées et nombres
    const b = parseAttributes('BANDWIDTH=8534030,AUTOSELECT=YES');
    assert(b.BANDWIDTH === 8534030, 'BANDWIDTH = nombre');
    assert(b.AUTOSELECT === 'YES', 'AUTOSELECT = string');

    // Chaîne vide
    const c = parseAttributes('');
    assert(Object.keys(c).length === 0, 'chaîne vide → objet vide');
})();

// ─── 3. hookFetch ───
async function testHookFetch() {
    console.log('\n▶ hookFetch');
    const src = extractFunction(SCRIPT_SRC, 'hookFetch');
    // Contexte sandbox : on doit fournir window.realFetch, window.fetch, GQLDeviceID, etc.
    const sandboxCode = `
        let GQLDeviceID = null;
        let ClientVersion = null;
        let ClientSession = null;
        let ClientIntegrityHeader = null;
        let AuthorizationHeader = null;
        let tnsAdsEnabled = true;
        let ForceAccessTokenPlayerType = 'popout';
        const postTwitchWorkerMessage = (key, value) => { window.__lastWM = {key, value}; };
        const realFetch = (url, init) => new Response('ok', { status: 200 });
        const shouldBlockVodAdRequest = () => false;
        const window = {
            realFetch: realFetch,
            fetch: null
        };
        ${src}
        // hookFetch assigne window.fetch
        hookFetch();
        return { fetch: window.fetch, realFetch, getLastWM: () => window.__lastWM };
    `;
    const { fetch, realFetch, getLastWM } = new Function(sandboxCode)();

    // Test 1 : requête GQL avec PlaybackAccessToken et picture-by-picture → body vidé
    let r = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { playerType: 'picture-by-picture' } })
    });
    assert(r.status === 200, 'requête picture-by-picture passe (status 200)');

    // Test 2 : requête GQL avec device ID → propage UpdateDeviceId
    r = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        headers: { 'X-Device-Id': 'test-device-123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName: 'PlaybackAccessToken', variables: { playerType: 'embed' } })
    });
    const wm = getLastWM();
    assert(wm && wm.key === 'UpdateDeviceId', 'UpdateDeviceId envoyé au worker');
    assert(wm.value === 'test-device-123', 'device ID = test-device-123');

    // Test 3 : requête non-GQL passe normalement
    r = await fetch('https://usher.ttvnw.net/api/channel/hls/channel.m3u8?token=abc', {
        method: 'GET'
    });
    assert(r.status === 200, 'requête non-GQL passe normalement');
}

// ─── 4. shouldBlockVodAdRequest (pubs CSAI : edge.ads/ads.twitch.tv, amazon, Tungsten, /r/ts, live + VOD) ───
console.log('\n▶ shouldBlockVodAdRequest');
(function() {
    const src = [
        extractFunction(SCRIPT_SRC, 'isVodAdHost'),
        extractFunction(SCRIPT_SRC, 'isTwitchAdProxyUrl'),
        extractFunction(SCRIPT_SRC, 'shouldBlockVodAdRequest')
    ].join('\n');
    function makeBlocker({ pathname, hostname, search, ads }) {
        const sandboxCode = `
            let tnsAdsEnabled = ${ads};
            let vodAdBlockCount = 0;
            let csaiAdBlockCount = 0;
            const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
            let saveCalls = 0;
            let refreshCalls = 0;
            const saveStats = () => { saveCalls++; };
            const refreshStatsPanel = () => { refreshCalls++; };
            const logs = [];
            const console = { log: (...a) => logs.push(a.join(' ')) };
            const window = { location: { pathname: ${JSON.stringify(pathname)}, hostname: ${JSON.stringify(hostname)}, search: ${JSON.stringify(search || '')}, href: 'https://www.twitch.tv' + ${JSON.stringify(pathname)} + ${JSON.stringify(search || '')} } };
            ${src}
            return { shouldBlockVodAdRequest, stats, logs, getSaveCalls: () => saveCalls, getRefreshCalls: () => refreshCalls, getLogs: () => logs };
        `;
        return new Function(sandboxCode)();
    }
    const vodPage = makeBlocker({ pathname: '/videos/1234567890', hostname: 'www.twitch.tv', ads: true });
    assert(vodPage.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/2018-01-01/3p/ads?bp=preroll', 'fetch') === true, 'edge.ads.twitch.tv bloqué sur /videos/<id>');
    assert(vodPage.stats.vodAdsBlocked === 1, 'compteur vodAdsBlocked incrémenté (1)');
    assert(vodPage.getSaveCalls() === 1, 'saveStats appelé après blocage');
    assert(vodPage.getRefreshCalls() === 1, 'refreshStatsPanel appelé après blocage');
    assert(vodPage.shouldBlockVodAdRequest('https://s.amazon-adsystem.com/ads', 'xhr') === true, 'amazon-adsystem.com bloqué sur /videos/<id>');
    assert(vodPage.stats.vodAdsBlocked === 2, 'compteur vodAdsBlocked = 2 après 2 pubs bloquées');
    assert(vodPage.shouldBlockVodAdRequest('https://usher.ttvnw.net/vod/123.m3u8', 'fetch') === false, 'usher non bloqué');
    assert(vodPage.shouldBlockVodAdRequest('https://example.com/?r=edge.ads.twitch.tv', 'fetch') === false, 'hôte inconnu non bloqué (pas de sous-chaîne)');
    assert(vodPage.stats.vodAdsBlocked === 2, 'compteur inchangé pour requêtes non pub');
    assert(
        vodPage.shouldBlockVodAdRequest(new URL('https://edge.ads.twitch.tv/ads?bp=preroll'), 'fetch') === true,
        'URL objet : pub VOD bloquée'
    );
    assert(
        vodPage.shouldBlockVodAdRequest(new Request('https://edge.ads.twitch.tv/ads?bp=midroll'), 'fetch') === true,
        'Request objet : pub VOD bloquée'
    );
    assert(vodPage.stats.vodAdsBlocked === 4, 'URL + Request : compteur vodAdsBlocked = 4');
    assert(
        vodPage.shouldBlockVodAdRequest(new Request('https://usher.ttvnw.net/vod/1.m3u8'), 'fetch') === false,
        'Request non pub : pas de blocage'
    );

    const channelVodPage = makeBlocker({ pathname: '/somechannel/v/1234567890', hostname: 'www.twitch.tv', ads: true });
    assert(channelVodPage.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/ads', 'fetch') === true, '/<chaîne>/v/<id> : pub VOD bloquée');

    const livePage = makeBlocker({ pathname: '/somechannel', hostname: 'www.twitch.tv', ads: true });
    assert(
        livePage.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/ads?bp=midroll', 'fetch') === true,
        'page live : pub CSAI edge.ads.twitch.tv bloquée'
    );
    assert(
        livePage.shouldBlockVodAdRequest('https://ads.twitch.tv/ads', 'fetch') === true,
        'page live : hôte ads.twitch.tv bloqué'
    );
    assert(livePage.stats.vodAdsBlocked === 0, 'page live : compteur VOD non incrémenté');
    assert(
        livePage.getSaveCalls() === 0 && livePage.getRefreshCalls() === 0,
        'page live : pas de save/refresh du compteur VOD'
    );
    assert(
        livePage.getLogs().some((l) => l.includes('Pub CSAI bloquée') && l.includes('edge.ads.twitch.tv')),
        'page live : log Pub CSAI bloquée (fetch)'
    );

    const liveEmbed = makeBlocker({ pathname: '/', hostname: 'player.twitch.tv', search: '?channel=somechannel', ads: true });
    assert(
        liveEmbed.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/ads?bp=preroll', 'fetch') === true,
        'player embarqué live : pub CSAI bloquée'
    );
    assert(liveEmbed.stats.vodAdsBlocked === 0, 'player embarqué live : compteur VOD non incrémenté');

    const embedPage = makeBlocker({ pathname: '/', hostname: 'player.twitch.tv', search: '?video=v1234567890', ads: true });
    assert(embedPage.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/ads', 'fetch') === true, 'player embarqué ?video=v<id> : pub VOD bloquée');

    const adsOff = makeBlocker({ pathname: '/videos/1234567890', hostname: 'www.twitch.tv', ads: false });
    assert(adsOff.shouldBlockVodAdRequest('https://edge.ads.twitch.tv/ads', 'fetch') === false, 'blocage pubs OFF : pub VOD non bloquée');
    assert(adsOff.stats.vodAdsBlocked === 0, 'blocage pubs OFF : compteur VOD non incrémenté');

    const adCircuitPage = makeBlocker({ pathname: '/videos/1234567890', hostname: 'www.twitch.tv', ads: true });
    assert(
        adCircuitPage.shouldBlockVodAdRequest('https://www.btd-zaz.tq-tungsten.com/collect/twitchEvent', 'fetch') === true,
        'Tungsten (tq-tungsten.com) bloqué sur /videos/<id>'
    );
    assert(
        adCircuitPage.shouldBlockVodAdRequest('https://tungsten-service.prod.eu.adsqtungsten.a9.amazon.dev/csm/', 'fetch') === true,
        'Tungsten (adsqtungsten) bloqué sur /videos/<id>'
    );
    assert(
        adCircuitPage.shouldBlockVodAdRequest('https://www.twitch.tv/r/ts/?s=abc', 'script') === true,
        'script proxy Twitch /r/ts/?s= bloqué sur /videos/<id>'
    );
    assert(
        adCircuitPage.shouldBlockVodAdRequest(
            'https://www.twitch.tv/r/ts/rs/tq-forensics/adforensics_basicv3.js?x=1',
            'script'
        ) === true,
        'script proxy Twitch /r/ts/rs/... bloqué sur /videos/<id>'
    );
    assert(
        adCircuitPage.shouldBlockVodAdRequest('https://www.twitch.tv/r/tsfoo.js', 'script') === false,
        'chemin Twitch /r/tsfoo non bloqué'
    );
    assert(
        adCircuitPage.shouldBlockVodAdRequest('https://www.twitch.tv/videos/1234567890', 'fetch') === false,
        'URL Twitch normale non bloquée'
    );
    assert(adCircuitPage.stats.vodAdsBlocked === 4, 'compteur : 4 pubs du circuit Amazon/Tungsten bloquées');

    assert(
        livePage.shouldBlockVodAdRequest('https://www.twitch.tv/r/ts/?s=abc', 'script') === true,
        'page live : script /r/ts bloqué'
    );
    assert(
        livePage.shouldBlockVodAdRequest('https://www.btd-zaz.tq-tungsten.com/collect/twitchEvent', 'fetch') === true,
        'page live : requête Tungsten bloquée'
    );
    assert(livePage.stats.vodAdsBlocked === 0, 'page live : compteur VOD toujours à 0');

    assert(
        embedPage.shouldBlockVodAdRequest('https://player.twitch.tv/r/ts/ads.js', 'script') === true,
        'player embarqué : script /r/ts bloqué'
    );

    const amazonMediaPage = makeBlocker({ pathname: '/videos/1234567890', hostname: 'www.twitch.tv', ads: true });
    assert(
        amazonMediaPage.shouldBlockVodAdRequest('https://abc.media-amazon.com/ad.mp4', 'fetch') === true,
        'CDN pub media-amazon.com bloqué sur /videos/<id>'
    );
    assert(
        amazonMediaPage.shouldBlockVodAdRequest('https://notmedia-amazon.com/ad.mp4', 'fetch') === false,
        'hôte media-amazon usurpé non bloqué'
    );
    assert(amazonMediaPage.stats.vodAdsBlocked === 1, 'media-amazon.com : compteur vodAdsBlocked = 1');
})();

// ─── 5. Intégration : hookFetch rejette les pubs VOD + hookVodAdsXHR redirige ───
async function testVodAdHooks() {
    console.log('\n▶ hookFetch + hookVodAdsXHR (pubs VOD)');
    const fetchSrc = extractFunction(SCRIPT_SRC, 'hookFetch');
    const blockSrc = [
        extractFunction(SCRIPT_SRC, 'isVodAdHost'),
        extractFunction(SCRIPT_SRC, 'isTwitchAdProxyUrl'),
        extractFunction(SCRIPT_SRC, 'shouldBlockVodAdRequest')
    ].join('\n');
    const wrapXhrSrc = extractFunction(SCRIPT_SRC, 'wrapVodAdsXhrOpen');
    const guardSrc = extractFunction(SCRIPT_SRC, 'installVodAdsXhrGuard');
    const ensureXhrSrc = extractFunction(SCRIPT_SRC, 'ensureVodAdsXhrHook');
    const xhrSrc = extractFunction(SCRIPT_SRC, 'hookVodAdsXHR');
    const sandboxCode = `
        let GQLDeviceID = null;
        let ClientVersion = null;
        let ClientSession = null;
        let ClientIntegrityHeader = null;
        let AuthorizationHeader = null;
        let tnsAdsEnabled = true;
        let vodAdBlockCount = 0;
        let csaiAdBlockCount = 0;
        let ForceAccessTokenPlayerType = 'popout';
        const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
        let saveCalls = 0;
        const saveStats = () => { saveCalls++; };
        const refreshStatsPanel = () => {};
        const VOD_AD_BLOCKED_URL = 'https://blocked-vod-ad.invalid/';
        const setInterval = () => 1;
        let vodAdsXhrWrappedOpen = null;
        let vodAdsXhrNativeOpen = null;
        let vodAdsXhrGuardTimer = null;
        let vodAdsXhrGuardFailed = false;
        const postTwitchWorkerMessage = () => {};
        const console = { log: () => {} };
        const realFetch = (url, init) => new Response('ok', { status: 200 });
        const window = {
            location: { pathname: '/videos/1234567890', hostname: 'www.twitch.tv', search: '', href: 'https://www.twitch.tv/videos/1234567890' },
            realFetch: realFetch,
            fetch: null
        };
        const xhrOpened = [];
        function XMLHttpRequest() {}
        XMLHttpRequest.prototype.open = function (method, url) { xhrOpened.push(url); };
        ${blockSrc}
        ${fetchSrc}
        ${wrapXhrSrc}
        ${guardSrc}
        ${ensureXhrSrc}
        ${xhrSrc}
        hookFetch();
        hookVodAdsXHR();
        hookVodAdsXHR();
        return { hookedFetch: window.fetch, xhrOpened, MockXHR: XMLHttpRequest, stats, getSaveCalls: () => saveCalls, setAds: (v) => { tnsAdsEnabled = v; } };
    `;
    const { hookedFetch, xhrOpened, MockXHR, stats, getSaveCalls, setAds } = new Function(sandboxCode)();

    let error = null;
    try {
        await hookedFetch('https://edge.ads.twitch.tv/2018-01-01/3p/ads?bp=preroll', {});
    } catch (e) {
        error = e;
    }
    assert(
        error instanceof TypeError && error.message === 'Failed to fetch',
        'fetch : pub VOD rejetée (TypeError Failed to fetch)'
    );
    assert(stats.vodAdsBlocked === 1, 'fetch : compteur vodAdsBlocked = 1');
    assert(getSaveCalls() === 1, 'fetch : saveStats appelé');

    const okResp = await hookedFetch('https://usher.ttvnw.net/vod/123.m3u8', {});
    assert(okResp.status === 200, 'fetch : requête non pub passe normalement sur page VOD');
    assert(stats.vodAdsBlocked === 1, 'fetch : compteur inchangé pour requête non pub');

    const xhr = new MockXHR();
    xhr.open('GET', 'https://edge.ads.twitch.tv/ads?bp=midroll');
    assert(
        xhrOpened[xhrOpened.length - 1] === 'https://blocked-vod-ad.invalid/',
        'xhr : pub VOD redirigée vers .invalid'
    );
    assert(stats.vodAdsBlocked === 2, 'xhr : compteur vodAdsBlocked = 2');

    xhr.open('GET', 'https://gql.twitch.tv/gql');
    assert(xhrOpened[xhrOpened.length - 1] === 'https://gql.twitch.tv/gql', 'xhr : requête normale inchangée');

    assert(MockXHR.prototype.open.__twVodAdsHooked === true, 'hookVodAdsXHR idempotent (drapeau posé)');

    setAds(false);
    const offResp = await hookedFetch('https://edge.ads.twitch.tv/ads', {});
    assert(offResp.status === 200, 'fetch : toggle pubs OFF → pub VOD non bloquée');
    assert(stats.vodAdsBlocked === 2, 'fetch : toggle pubs OFF → compteur inchangé');
}

// ─── 6. Panneau stats : ligne Pubs VOD bloquées + rafraîchissement en direct ───
function testStatsPanel() {
    console.log('\n▶ Panneau stats (compteur pubs VOD)');
    const refreshSrc = extractFunction(SCRIPT_SRC, 'refreshStatsPanel');
    const toggleSrc = extractFunction(SCRIPT_SRC, 'toggleStatsPanel');
    const sandboxCode = `
        const stats = { adsBlocked: 3, vodAdsBlocked: 5, vodsUnlocked: 2 };
        let tnsAdsEnabled = true;
        let tnsVodsEnabled = true;
        const localStorage = { setItem() {} };
        const applyFeatureFlag = () => {};
        const panelState = { el: null, values: {} };
        const statsBtn = { getBoundingClientRect: () => ({ bottom: 40, left: 100 }) };
        function makePanel() {
            return {
                style: {},
                innerHTML: '',
                addEventListener() {},
                remove() { panelState.el = null; },
                querySelector(sel) {
                    const m = sel.match(/data-stat="(\\w+)"/);
                    if (!m) return null;
                    const key = m[1];
                    return {
                        get textContent() { return panelState.values[key]; },
                        set textContent(v) { panelState.values[key] = v; }
                    };
                }
            };
        }
        const document = {
            getElementById(id) {
                if (id === 'tns-panel') return panelState.el;
                if (id === 'tns-hstats') return statsBtn;
                return null;
            },
            createElement() { return makePanel(); },
            body: {
                appendChild(el) {
                    panelState.el = el;
                    panelState.values = { adsBlocked: 3, vodAdsBlocked: 5, vodsUnlocked: 2 };
                }
            }
        };
        ${refreshSrc}
        ${toggleSrc}
        return { toggleStatsPanel, refreshStatsPanel, stats, panelState };
    `;
    const { toggleStatsPanel, refreshStatsPanel, stats, panelState } = new Function(sandboxCode)();

    toggleStatsPanel();
    const html = panelState.el ? panelState.el.innerHTML : '';
    assert(html.includes('Pubs VOD bloquées'), 'panneau : ligne « Pubs VOD bloquées » présente');
    assert(
        html.includes('<span>Pubs VOD bloquées</span><b data-stat="vodAdsBlocked">5</b>'),
        'panneau : compteur VOD affiché (5)'
    );
    assert(html.includes('Pubs bloquées') && html.includes('VODs débloquées'), 'panneau : autres compteurs présents');

    stats.vodAdsBlocked = 9;
    refreshStatsPanel();
    assert(panelState.values.vodAdsBlocked === 9, 'refreshStatsPanel : compteur VOD mis à jour en direct (9)');

    toggleStatsPanel();
    assert(panelState.el === null, 'panneau : se referme au second clic');
    let noThrow = true;
    try {
        refreshStatsPanel();
    } catch (e) {
        noThrow = false;
    }
    assert(noThrow, 'refreshStatsPanel : sans effet si le panneau est fermé');
}

// ─── 7. Stats persistées : migration ancienne sauvegarde + résumé console ───
function testStatsPersistenceAndLog() {
    console.log('\n▶ loadStats + logStats');
    const readSrc = extractFunction(SCRIPT_SRC, 'readStat');
    const loadSrc = extractFunction(SCRIPT_SRC, 'loadStats');
    const logSrc = extractFunction(SCRIPT_SRC, 'logStats');
    const sandboxCode = `
        const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
        let stored = JSON.stringify({ adsBlocked: 3, vodsUnlocked: 2 });
        const localStorage = { getItem: () => stored };
        const logs = [];
        const console = { log: (...args) => logs.push(args.join(' ')) };
        ${readSrc}
        ${loadSrc}
        ${logSrc}
        return { stats, loadStats, logStats, logs, setStored: (v) => { stored = v; } };
    `;
    const { stats, loadStats, logStats, logs, setStored } = new Function(sandboxCode)();

    loadStats();
    assert(stats.adsBlocked === 3 && stats.vodsUnlocked === 2, 'loadStats : anciennes stats restaurées');
    assert(stats.vodAdsBlocked === 0, 'loadStats : ancienne sauvegarde sans vodAdsBlocked → 0');

    setStored(JSON.stringify({ adsBlocked: '4', vodAdsBlocked: '7', vodsUnlocked: null }));
    loadStats();
    assert(stats.adsBlocked === 4 && stats.vodAdsBlocked === 7, 'loadStats : valeurs numériques (chaînes) restaurées');
    assert(stats.vodsUnlocked === 0, 'loadStats : valeur invalide (null) → 0');

    setStored(JSON.stringify({ adsBlocked: -2, vodAdsBlocked: 'abc', vodsUnlocked: 1 }));
    loadStats();
    assert(stats.adsBlocked === 0 && stats.vodAdsBlocked === 0, 'loadStats : valeurs négative/non numérique → 0');

    logs.length = 0;
    logStats();
    const out = logs.join('\n');
    assert(out.includes('Pubs VOD bloquées : 0'), 'logStats : ligne Pubs VOD bloquées affichée');
    assert(out.includes('Pubs bloquées') && out.includes('VODs débloquées'), 'logStats : autres compteurs affichés');
}

// ─── 8. Garde XHR : réinstallation après remplacement par Twitch ───
function testVodAdsXhrGuard() {
    console.log('\n▶ hookVodAdsXHR (garde anti-remplacement)');
    const funcs = [
        'isVodAdHost',
        'isTwitchAdProxyUrl',
        'shouldBlockVodAdRequest',
        'wrapVodAdsXhrOpen',
        'installVodAdsXhrGuard',
        'ensureVodAdsXhrHook',
        'hookVodAdsXHR'
    ]
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    const sandboxCode = `
        let tnsAdsEnabled = true;
        let vodAdBlockCount = 0;
        let csaiAdBlockCount = 0;
        const VOD_AD_BLOCKED_URL = 'https://blocked-vod-ad.invalid/';
        const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
        const saveStats = () => {};
        const refreshStatsPanel = () => {};
        const logs = [];
        const console = { log: (...args) => logs.push(args.join(' ')) };
        const window = { location: { pathname: '/videos/1234567890', hostname: 'www.twitch.tv', search: '', href: 'https://www.twitch.tv/videos/1234567890' } };
        let vodAdsXhrWrappedOpen = null;
        let vodAdsXhrNativeOpen = null;
        let vodAdsXhrGuardTimer = null;
        let vodAdsXhrGuardFailed = false;
        let intervalFn = null;
        let intervalMs = null;
        const setInterval = (fn, ms) => { intervalFn = fn; intervalMs = ms; return 42; };
        const opened = [];
        function XMLHttpRequest() {}
        XMLHttpRequest.prototype.open = function (method, url) { opened.push(url); };
        ${funcs}
        hookVodAdsXHR();
        return { MockXHR: XMLHttpRequest, opened, logs, ensureVodAdsXhrHook, getIntervalFn: () => intervalFn, getIntervalMs: () => intervalMs };
    `;
    const { MockXHR, opened, logs, ensureVodAdsXhrHook, getIntervalFn, getIntervalMs } = new Function(sandboxCode)();
    assert(
        typeof getIntervalFn() === 'function' && getIntervalMs() === 1000,
        'garde : timer ensureVodAdsXhrHook enregistré (1 s)'
    );

    let xhr = new MockXHR();
    xhr.open('GET', 'https://edge.ads.twitch.tv/ads');
    assert(opened[opened.length - 1] === 'https://blocked-vod-ad.invalid/', 'xhr : pub bloquée après hook initial');

    // Twitch remplace open par simple assignation
    MockXHR.prototype.open = function (method, url) {
        opened.push('twitch:' + url);
    };
    assert(MockXHR.prototype.open.__twVodAdsHooked === true, 'garde : assignation Twitch ré-emballée automatiquement');
    xhr = new MockXHR();
    xhr.open('GET', 'https://edge.ads.twitch.tv/ads?bp=preroll');
    assert(
        opened[opened.length - 1] === 'twitch:https://blocked-vod-ad.invalid/',
        'garde : pub toujours bloquée après assignation'
    );
    xhr = new MockXHR();
    xhr.open('GET', 'https://gql.twitch.tv/gql');
    assert(opened[opened.length - 1] === 'twitch:https://gql.twitch.tv/gql', 'garde : requête normale inchangée après assignation');

    // Twitch remplace open via Object.defineProperty (contourne le setter)
    Object.defineProperty(MockXHR.prototype, 'open', {
        value: function (method, url) {
            opened.push('twitch2:' + url);
        },
        writable: true,
        configurable: true,
        enumerable: true
    });
    const reinstalled = getIntervalFn()();
    assert(reinstalled === true, 'timer : détecte le remplacement par defineProperty');
    assert(
        logs.some((l) => l.includes('hookVodAdsXHR réinstallé')),
        'ensureVodAdsXhrHook : log de réinstallation'
    );
    xhr = new MockXHR();
    xhr.open('GET', 'https://www.btd-zaz.tq-tungsten.com/collect/twitchEvent');
    assert(
        opened[opened.length - 1] === 'twitch2:https://blocked-vod-ad.invalid/',
        'garde : requête Tungsten bloquée après réinstallation'
    );
    assert(MockXHR.prototype.open.__twVodAdsHooked === true, 'garde : marqueur présent après réinstallation');
    xhr = new MockXHR();
    xhr.open('GET', 'https://usher.ttvnw.net/vod/1.m3u8');
    assert(
        opened[opened.length - 1] === 'twitch2:https://usher.ttvnw.net/vod/1.m3u8',
        'garde : requête normale inchangée après réinstallation'
    );

    // Twitch supprime open (non-fonction) : retour à l'open natif mémorisé
    Object.defineProperty(MockXHR.prototype, 'open', {
        value: undefined,
        writable: true,
        configurable: true
    });
    const restored = ensureVodAdsXhrHook();
    assert(restored === true, "garde : open supprimé → hook réinstallé via l'open natif");
    xhr = new MockXHR();
    xhr.open('GET', 'https://edge.ads.twitch.tv/ads?bp=preroll');
    assert(
        opened[opened.length - 1] === 'https://blocked-vod-ad.invalid/',
        'garde : pub toujours bloquée après restauration de l\'open natif'
    );
    xhr = new MockXHR();
    xhr.open('GET', 'https://gql.twitch.tv/gql');
    assert(opened[opened.length - 1] === 'https://gql.twitch.tv/gql', 'garde : requête normale OK après restauration');

    // open remplacé par une valeur non-fonction : aucun crash
    Object.defineProperty(MockXHR.prototype, 'open', {
        value: 'not-a-function',
        writable: true,
        configurable: true
    });
    let noThrow = true;
    let restoredNonFn = false;
    try {
        restoredNonFn = ensureVodAdsXhrHook();
    } catch (e) {
        noThrow = false;
    }
    assert(noThrow && restoredNonFn === true, 'garde : open non-fonction → réinstallation sans erreur');
    xhr = new MockXHR();
    xhr.open('GET', 'https://www.btd-zaz.tq-tungsten.com/collect/twitchEvent');
    assert(
        opened[opened.length - 1] === 'https://blocked-vod-ad.invalid/',
        'garde : Tungsten bloqué après open non-fonction'
    );
}

// ─── 9. Hook DOM : scripts et iframes pubs VOD ───
function testVodAdsDom() {
    console.log('\n▶ hookVodAdsDOM (scripts / iframes pubs : src, insertion, innerHTML, MutationObserver)');
    const funcs = ['isVodAdHost', 'isTwitchAdProxyUrl', 'shouldBlockVodAdRequest', 'hookVodAdsDOM']
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    function makeSandbox(pathname, hostname, search) {
        const sandboxCode = `
            let tnsAdsEnabled = true;
            let vodAdBlockCount = 0;
            let csaiAdBlockCount = 0;
            const VOD_AD_BLOCKED_URL = 'https://blocked-vod-ad.invalid/';
            const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
            const saveStats = () => {};
            const refreshStatsPanel = () => {};
            const console = { log: () => {} };
            const window = { location: { pathname: ${JSON.stringify(pathname)}, hostname: ${JSON.stringify(hostname)}, search: ${JSON.stringify(search || '')}, href: 'https://' + ${JSON.stringify(hostname)} + ${JSON.stringify(pathname)} + ${JSON.stringify(search || '')} } };
            function FakeNode() {}
            FakeNode.prototype.nodeType = 1;
            FakeNode.prototype.appendChild = function (node) { this.children = this.children || []; this.children.push(node); return node; };
            FakeNode.prototype.insertBefore = function (node) { this.children = this.children || []; this.children.push(node); return node; };
            FakeNode.prototype.replaceChild = function (node, old) { this.children = this.children || []; this.children.push(node); return old; };
            FakeNode.prototype.append = function () { this.children = this.children || []; for (let i = 0; i < arguments.length; i++) this.children.push(arguments[i]); };
            FakeNode.prototype.prepend = FakeNode.prototype.append;
            FakeNode.prototype.before = FakeNode.prototype.append;
            FakeNode.prototype.after = FakeNode.prototype.append;
            FakeNode.prototype.replaceWith = FakeNode.prototype.append;
            FakeNode.prototype.replaceChildren = function () { this.children = Array.prototype.slice.call(arguments); };
            function FakeElement() {}
            FakeElement.prototype = Object.create(FakeNode.prototype);
            FakeElement.prototype.constructor = FakeElement;
            FakeElement.prototype.setAttribute = function (name, value) { this['attr_' + name] = value; return value; };
            FakeElement.prototype.getAttribute = function (name) { return this['attr_' + name] !== undefined ? this['attr_' + name] : null; };
            FakeElement.prototype.setAttributeNS = function (ns, name, value) { this['attr_' + name] = value; return value; };
            FakeElement.prototype.setAttributeNode = function (attr) { this['attr_' + attr.name] = attr.value; return attr; };
            FakeElement.prototype.setAttributeNodeNS = FakeElement.prototype.setAttributeNode;
            FakeElement.prototype.insertAdjacentHTML = function (pos, html) { this._adjacent = html; };
            FakeElement.prototype.insertAdjacentElement = function (pos, el) { this.children = this.children || []; this.children.push(el); return el; };
            FakeElement.prototype.querySelectorAll = function (sel) {
                this._qsCalls = (this._qsCalls || 0) + 1;
                const wanted = String(sel).split(',').map((s) => s.trim().toLowerCase());
                const out = [];
                const walk = (n) => {
                    const kids = n.children || [];
                    for (let i = 0; i < kids.length; i++) {
                        const k = kids[i];
                        const tag = k && k.tagName ? String(k.tagName).toLowerCase() : '';
                        if (wanted.indexOf(tag) !== -1) out.push(k);
                        walk(k);
                    }
                };
                walk(this);
                return out;
            };
            Object.defineProperty(FakeElement.prototype, 'innerHTML', {
                configurable: true,
                enumerable: true,
                get() { return this._innerHTML || ''; },
                set(v) { this._innerHTML = v; }
            });
            Object.defineProperty(FakeElement.prototype, 'outerHTML', {
                configurable: true,
                enumerable: true,
                get() { return this._outerHTML || ''; },
                set(v) { this._outerHTML = v; }
            });
            function FakeScript() {}
            FakeScript.prototype = Object.create(FakeElement.prototype);
            Object.defineProperty(FakeScript.prototype, 'src', {
                configurable: true,
                enumerable: true,
                get() { return this._src; },
                set(v) { this._src = v; }
            });
            function FakeIFrame() {}
            FakeIFrame.prototype = Object.create(FakeElement.prototype);
            Object.defineProperty(FakeIFrame.prototype, 'src', {
                configurable: true,
                enumerable: true,
                get() { return this._src; },
                set(v) { this._src = v; }
            });
            function FakeRange() {}
            FakeRange.prototype.createContextualFragment = function (html) { return { html: html }; };
            function FakeCharacterData() {}
            FakeCharacterData.prototype = Object.create(FakeNode.prototype);
            FakeCharacterData.prototype.before = function (node) { this.children = this.children || []; this.children.push(node); };
            let observerCallback = null;
            let observerTarget = null;
            function MutationObserver(cb) { observerCallback = cb; }
            MutationObserver.prototype.observe = function (target, opts) { observerTarget = target; };
            const written = [];
            const document = {
                documentElement: {},
                write: function () { written.push(Array.prototype.slice.call(arguments)); },
                writeln: function () { written.push(Array.prototype.slice.call(arguments)); }
            };
            window.Node = FakeNode;
            window.Element = FakeElement;
            window.HTMLScriptElement = FakeScript;
            window.HTMLIFrameElement = FakeIFrame;
            window.Range = FakeRange;
            window.CharacterData = FakeCharacterData;
            ${funcs}
            hookVodAdsDOM();
            return {
                window, FakeNode, FakeElement, FakeScript, FakeIFrame, FakeRange, FakeCharacterData, stats, hookVodAdsDOM, document, written,
                setAdsEnabled: (v) => { tnsAdsEnabled = v; },
                triggerMutation: (nodes) => { if (observerCallback) observerCallback([{ addedNodes: nodes }]); },
                getObserverTarget: () => observerTarget
            };
        `;
        return new Function(sandboxCode)();
    }

    const vod = makeSandbox('/videos/1234567890', 'www.twitch.tv', '');
    const script = new vod.FakeScript();
    script.tagName = 'SCRIPT';
    script.src = 'https://www.twitch.tv/r/ts/?s=abc';
    assert(script.src === 'https://blocked-vod-ad.invalid/', 'DOM : script /r/ts redirigé');
    const iframe = new vod.FakeIFrame();
    iframe.tagName = 'IFRAME';
    iframe.src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=1';
    assert(iframe.src === 'https://blocked-vod-ad.invalid/', 'DOM : iframe aax-eu.amazon-adsystem.com redirigé');
    const normalScript = new vod.FakeScript();
    normalScript.src = 'https://assets.twitch.tv/app.js';
    assert(normalScript.src === 'https://assets.twitch.tv/app.js', 'DOM : script normal inchangé');
    const normalIframe = new vod.FakeIFrame();
    normalIframe.tagName = 'IFRAME';
    normalIframe.setAttribute('src', 'https://www.twitch.tv/embed/foo');
    assert(normalIframe.attr_src === 'https://www.twitch.tv/embed/foo', 'DOM : iframe normal inchangé (setAttribute)');
    const adIframe = new vod.FakeIFrame();
    adIframe.tagName = 'IFRAME';
    adIframe.setAttribute('src', '/r/ts/ad-frame');
    assert(adIframe.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM : iframe relatif /r/ts bloqué (setAttribute)');
    const adScript = new vod.FakeScript();
    adScript.tagName = 'SCRIPT';
    adScript.setAttribute('src', 'https://www.btd-zaz.tq-tungsten.com/x.js');
    assert(adScript.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM : script Tungsten bloqué (setAttribute)');
    const div = Object.create(vod.FakeElement.prototype);
    div.tagName = 'DIV';
    div.setAttribute('src', 'https://aax-eu.amazon-adsystem.com/s/iu3');
    assert(div.attr_src === 'https://aax-eu.amazon-adsystem.com/s/iu3', 'DOM : élément non script/iframe inchangé');
    assert(vod.stats.vodAdsBlocked === 4, 'DOM : compteur vodAdsBlocked incrémenté (4)');
    assert(vod.window.__twVodAdsDOMHooked === true, 'DOM : drapeau idempotent posé');
    const setAttrBefore = vod.window.Element.prototype.setAttribute;
    vod.hookVodAdsDOM();
    assert(vod.window.Element.prototype.setAttribute === setAttrBefore, 'DOM : second appel sans double wrap');

    const live = makeSandbox('/somechannel', 'www.twitch.tv', '');
    const liveScript = new live.FakeScript();
    liveScript.src = 'https://www.twitch.tv/r/ts/?s=abc';
    assert(liveScript.src === 'https://blocked-vod-ad.invalid/', 'DOM page live : script /r/ts bloqué');
    const liveIframe = new live.FakeIFrame();
    liveIframe.src = 'https://aax-eu.amazon-adsystem.com/s/iu3';
    assert(liveIframe.src === 'https://blocked-vod-ad.invalid/', 'DOM page live : iframe Amazon bloqué');
    const liveEdge = new live.FakeIFrame();
    liveEdge.src = 'https://edge.ads.twitch.tv/ads?bp=midroll';
    assert(liveEdge.src === 'https://blocked-vod-ad.invalid/', 'DOM page live : iframe edge.ads bloqué');
    assert(live.stats.vodAdsBlocked === 0, 'DOM page live : compteur VOD non incrémenté');

    // Insertion DOM : appendChild / append / insertBefore / replaceChild
    const parent = Object.create(vod.FakeElement.prototype);
    parent.tagName = 'DIV';
    const appendedIframe = new vod.FakeIFrame();
    appendedIframe.tagName = 'IFRAME';
    appendedIframe.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=2';
    parent.appendChild(appendedIframe);
    assert(
        appendedIframe.attr_src === 'https://blocked-vod-ad.invalid/',
        'DOM appendChild : iframe Amazon neutralisé avant insertion'
    );
    const appendedScript = new vod.FakeScript();
    appendedScript.tagName = 'SCRIPT';
    appendedScript.attr_src = 'https://www.twitch.tv/r/ts/?s=append';
    parent.append(appendedScript);
    assert(
        appendedScript.attr_src === 'https://blocked-vod-ad.invalid/',
        'DOM append : script /r/ts neutralisé avant insertion'
    );
    const container = Object.create(vod.FakeElement.prototype);
    container.tagName = 'DIV';
    const childScript = new vod.FakeScript();
    childScript.tagName = 'SCRIPT';
    childScript.attr_src = 'https://www.twitch.tv/r/ts/?s=child';
    container.children = [childScript];
    parent.insertBefore(container, null);
    assert(
        childScript.attr_src === 'https://blocked-vod-ad.invalid/',
        'DOM insertBefore : script /r/ts dans un sous-arbre neutralisé'
    );
    const normalAppended = new vod.FakeScript();
    normalAppended.tagName = 'SCRIPT';
    normalAppended.attr_src = 'https://assets.twitch.tv/app.js';
    parent.appendChild(normalAppended);
    assert(normalAppended.attr_src === 'https://assets.twitch.tv/app.js', 'DOM appendChild : script normal inchangé');
    const leafScript = new vod.FakeScript();
    leafScript.tagName = 'SCRIPT';
    leafScript.attr_src = 'https://www.twitch.tv/r/ts/?s=leaf';
    parent.appendChild(leafScript);
    assert(
        leafScript.attr_src === 'https://blocked-vod-ad.invalid/' && !leafScript._qsCalls,
        'DOM appendChild : nœud feuille neutralisé sans querySelectorAll'
    );
    const methodCases = [
        ['replaceChild', () => { const el = new vod.FakeScript(); el.tagName = 'SCRIPT'; el.attr_src = 'https://www.twitch.tv/r/ts/?s=replaceChild'; parent.replaceChild(el, null); return el; }],
        ['prepend', () => { const el = new vod.FakeIFrame(); el.tagName = 'IFRAME'; el.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=prepend'; parent.prepend(el); return el; }],
        ['before', () => { const el = new vod.FakeScript(); el.tagName = 'SCRIPT'; el.attr_src = 'https://www.twitch.tv/r/ts/?s=before'; parent.before(el); return el; }],
        ['after', () => { const el = new vod.FakeIFrame(); el.tagName = 'IFRAME'; el.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=after'; parent.after(el); return el; }],
        ['replaceWith', () => { const el = new vod.FakeScript(); el.tagName = 'SCRIPT'; el.attr_src = 'https://www.twitch.tv/r/ts/?s=replaceWith'; parent.replaceWith(el); return el; }],
        ['replaceChildren', () => { const el = new vod.FakeIFrame(); el.tagName = 'IFRAME'; el.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=replaceChildren'; parent.replaceChildren(el); return el; }]
    ];
    for (const [methodName, run] of methodCases) {
        const el = run();
        assert(el.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM ' + methodName + ' : pub neutralisée avant insertion');
    }
    const cd = new vod.FakeCharacterData();
    const cdScript = new vod.FakeScript();
    cdScript.tagName = 'SCRIPT';
    cdScript.attr_src = 'https://www.twitch.tv/r/ts/?s=chardata';
    cd.before(cdScript);
    assert(cdScript.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM CharacterData.before : script /r/ts neutralisé');

    // HTML injecté : innerHTML / outerHTML / insertAdjacentHTML / Range / document.write
    const countBeforeHtml = vod.stats.vodAdsBlocked;
    const htmlDiv = Object.create(vod.FakeElement.prototype);
    htmlDiv.tagName = 'DIV';
    htmlDiv.innerHTML =
        '<div><iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=3"></iframe><script src="https://www.twitch.tv/r/ts/?s=html"></script><script src="https://assets.twitch.tv/app.js"></script></div>';
    assert(
        htmlDiv._innerHTML.includes('https://blocked-vod-ad.invalid/') &&
            !htmlDiv._innerHTML.includes('amazon-adsystem') &&
            !htmlDiv._innerHTML.includes('/r/ts/'),
        'DOM innerHTML : iframe Amazon + script /r/ts réécrits avant parsing'
    );
    assert(htmlDiv._innerHTML.includes('https://assets.twitch.tv/app.js'), 'DOM innerHTML : script normal conservé');
    assert(
        vod.stats.vodAdsBlocked === countBeforeHtml,
        'DOM innerHTML détaché : pas de compteur incrémenté (HTML inerte)'
    );
    const connectedDiv = Object.create(vod.FakeElement.prototype);
    connectedDiv.tagName = 'DIV';
    connectedDiv.isConnected = true;
    connectedDiv.innerHTML = '<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=conn"></iframe>';
    assert(
        connectedDiv._innerHTML.includes('https://blocked-vod-ad.invalid/') &&
            vod.stats.vodAdsBlocked === countBeforeHtml + 1,
        'DOM innerHTML connecté : iframe réécrit + compteur incrémenté'
    );
    const inlineHtml =
        '<script>var s = "<iframe src=\\"https://aax-eu.amazon-adsystem.com/s/iu3\\"></iframe>";</script>' +
        '<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=inline"></iframe>';
    const inlineDiv = Object.create(vod.FakeElement.prototype);
    inlineDiv.tagName = 'DIV';
    inlineDiv.innerHTML = inlineHtml;
    assert(
        inlineDiv._innerHTML.includes('var s = "<iframe src=\\"https://aax-eu.amazon-adsystem.com/s/iu3\\"></iframe>"'),
        'DOM innerHTML : texte inline <script> non réécrit'
    );
    assert(
        inlineDiv._innerHTML.includes('<iframe src="https://blocked-vod-ad.invalid/"></iframe>'),
        'DOM innerHTML : iframe hors script réécrit'
    );
    const trusted = { __trusted: true, toString() { return '<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3"></iframe>'; } };
    const trustedDiv = Object.create(vod.FakeElement.prototype);
    trustedDiv.tagName = 'DIV';
    trustedDiv.innerHTML = trusted;
    assert(trustedDiv._innerHTML === trusted, 'DOM innerHTML : TrustedHTML (non-string) passé inchangé');
    htmlDiv.insertAdjacentHTML(
        'beforeend',
        '<iframe src="https://edge.ads.twitch.tv/ads?bp=midroll"></iframe>'
    );
    assert(
        htmlDiv._adjacent.includes('https://blocked-vod-ad.invalid/') && !htmlDiv._adjacent.includes('edge.ads'),
        'DOM insertAdjacentHTML : iframe edge.ads réécrit'
    );
    const outerDiv = Object.create(vod.FakeElement.prototype);
    outerDiv.tagName = 'DIV';
    outerDiv.outerHTML = '<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=8"></iframe>';
    assert(
        outerDiv._outerHTML.includes('https://blocked-vod-ad.invalid/') && !outerDiv._outerHTML.includes('amazon-adsystem'),
        'DOM outerHTML : iframe Amazon réécrit'
    );
    const range = new vod.FakeRange();
    const frag = range.createContextualFragment('<script src="https://www.twitch.tv/r/ts/?s=range"></script>');
    assert(
        frag.html.includes('https://blocked-vod-ad.invalid/') && !frag.html.includes('/r/ts/'),
        'DOM createContextualFragment : script /r/ts réécrit'
    );
    vod.document.write('<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=4"></iframe>');
    assert(
        vod.written.length === 1 &&
            vod.written[0][0].includes('https://blocked-vod-ad.invalid/') &&
            !vod.written[0][0].includes('amazon-adsystem'),
        'DOM document.write : iframe Amazon réécrit'
    );
    vod.document.writeln('<script src="https://www.twitch.tv/r/ts/?s=writeln"></script>');
    assert(
        vod.written.length === 2 &&
            vod.written[1][0].includes('https://blocked-vod-ad.invalid/') &&
            !vod.written[1][0].includes('/r/ts/'),
        'DOM document.writeln : script /r/ts réécrit'
    );

    // Attributs : setAttributeNS / setAttributeNode / insertAdjacentElement
    const nsIframe = new vod.FakeIFrame();
    nsIframe.tagName = 'IFRAME';
    nsIframe.setAttributeNS(null, 'src', 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=5');
    assert(nsIframe.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM setAttributeNS : iframe Amazon bloqué');
    const nodeIframe = new vod.FakeIFrame();
    nodeIframe.tagName = 'IFRAME';
    const srcAttr = { name: 'src', value: 'https://www.twitch.tv/r/ts/?s=node' };
    nodeIframe.setAttributeNode(srcAttr);
    assert(nodeIframe.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM setAttributeNode : script /r/ts bloqué');
    const nodeNsIframe = new vod.FakeIFrame();
    nodeNsIframe.tagName = 'IFRAME';
    const srcNsAttr = { name: 'src', value: 'https://www.twitch.tv/r/ts/?s=node-ns' };
    nodeNsIframe.setAttributeNodeNS(srcNsAttr);
    assert(nodeNsIframe.attr_src === 'https://blocked-vod-ad.invalid/', 'DOM setAttributeNodeNS : script /r/ts bloqué');
    const adjIframe = new vod.FakeIFrame();
    adjIframe.tagName = 'IFRAME';
    adjIframe.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=6';
    htmlDiv.insertAdjacentElement('beforeend', adjIframe);
    assert(
        adjIframe.attr_src === 'https://blocked-vod-ad.invalid/',
        'DOM insertAdjacentElement : iframe Amazon neutralisé'
    );

    // Filet de sécurité : MutationObserver
    assert(vod.getObserverTarget() !== null, 'DOM MutationObserver : observateur installé');
    const mutIframe = new vod.FakeIFrame();
    mutIframe.tagName = 'IFRAME';
    mutIframe.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=7';
    const mutScript = new vod.FakeScript();
    mutScript.tagName = 'SCRIPT';
    mutScript.attr_src = 'https://www.twitch.tv/r/ts/?s=mut';
    vod.triggerMutation([mutIframe, mutScript]);
    assert(
        mutIframe.attr_src === 'https://blocked-vod-ad.invalid/' &&
            mutScript.attr_src === 'https://blocked-vod-ad.invalid/',
        'DOM MutationObserver : iframe Amazon + script /r/ts ajoutés neutralisés'
    );

    // Toggle pubs OFF : aucun filtrage
    vod.setAdsEnabled(false);
    const offIframe = new vod.FakeIFrame();
    offIframe.tagName = 'IFRAME';
    offIframe.attr_src = 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=9';
    parent.appendChild(offIframe);
    assert(
        offIframe.attr_src === 'https://aax-eu.amazon-adsystem.com/s/iu3?cs=9',
        'DOM blocage OFF : appendChild ne modifie pas l’iframe pub'
    );
    const offDiv = Object.create(vod.FakeElement.prototype);
    offDiv.tagName = 'DIV';
    offDiv.innerHTML = '<iframe src="https://aax-eu.amazon-adsystem.com/s/iu3?cs=10"></iframe>';
    assert(offDiv._innerHTML.includes('amazon-adsystem'), 'DOM blocage OFF : innerHTML inchangé');
}

// ─── 10. Compteur pubs live : seulement les pubs réellement bloquées ───
function testAdBlockedCounter() {
    console.log('\n▶ handleAdBlockBannerMessage (compteur pubs réellement bloquées)');
    const src = extractFunction(SCRIPT_SRC, 'handleAdBlockBannerMessage');
    const sandboxCode = `
        const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
        let saveCalls = 0;
        let refreshCalls = 0;
        const saveStats = () => { saveCalls++; };
        const refreshStatsPanel = () => { refreshCalls++; };
        const logs = [];
        const console = { log: (...a) => logs.push(a.join(' ')) };
        ${src}
        return { handleAdBlockBannerMessage, stats, logs, getSaveCalls: () => saveCalls, getRefreshCalls: () => refreshCalls, makeState: () => ({ counted: false }) };
    `;
    const s = new Function(sandboxCode)();
    const state = s.makeState();
    assert(
        s.handleAdBlockBannerMessage({ hasAds: true, isStrippingAdSegments: false }, state) === false,
        'compteur : détection de pub sans adBlocked non comptée'
    );
    assert(
        s.handleAdBlockBannerMessage({ hasAds: true, adBlocked: false }, state) === false,
        'compteur : pub non bloquée (adBlocked false) non comptée'
    );
    assert(
        s.handleAdBlockBannerMessage({ hasAds: true, isStrippingAdSegments: true }, state) === false,
        'compteur : stripping sans preuve de blocage non compté'
    );
    assert(s.stats.adsBlocked === 0 && s.logs.length === 0, 'compteur : aucun incrément ni log sans blocage réel');
    assert(s.handleAdBlockBannerMessage({ hasAds: true, adBlocked: true }, state) === true, 'compteur : pub réellement bloquée comptée');
    assert(
        s.stats.adsBlocked === 1 && s.getSaveCalls() === 1 && s.getRefreshCalls() === 1,
        'compteur : stats/save/refresh après blocage'
    );
    assert(
        s.logs.length === 1 && s.logs[0].includes('📺 Pub bloquée') && s.logs[0].includes('total : 1'),
        'compteur : log « 📺 Pub bloquée — total : 1 »'
    );
    assert(
        s.handleAdBlockBannerMessage({ hasAds: true, adBlocked: true }, state) === false,
        'compteur : pas de double comptage pendant la même pub'
    );
    assert(s.stats.adsBlocked === 1 && s.logs.length === 1, 'compteur : stats et logs inchangés au 2e message');
    s.handleAdBlockBannerMessage({ hasAds: false }, state);
    assert(
        s.handleAdBlockBannerMessage({ hasAds: true, adBlocked: true }, state) === true,
        'compteur : nouvelle pub bloquée après reset comptée'
    );
    assert(
        s.stats.adsBlocked === 2 && s.logs.length === 2 && s.logs[1].includes('total : 2'),
        'compteur : total 2 après 2 pubs bloquées'
    );
}

async function testProcessM3U8AdBlockedFlag() {
    console.log('\n▶ processM3U8 (signal adBlocked)');
    const funcs = ['parseAttributes', 'stripAdSegments', 'getStreamUrlForResolution', 'processM3U8']
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    function makeSandbox(strippingEnabled) {
        const sandboxCode = `
            let StreamInfosByUrl = {};
            let HasTriggeredPlayerReload = false;
            let SimulatedAdsDepth = 0;
            const AdSignifier = 'stitched';
            let IsAdStrippingEnabled = ${strippingEnabled};
            let AllSegmentsAreAdSegments = false;
            let SkipPlayerReloadOnHevc = false;
            let AlwaysReloadPlayerOnAd = false;
            let V2API = false;
            let PlayerReloadMinimalRequestsTime = 1500;
            let PlayerReloadMinimalRequestsPlayerIndex = 0;
            const BackupPlayerTypes = ['embed'];
            const FallbackPlayerType = 'embed';
            const AdSegmentCache = new Map();
            const posted = [];
            const postMessage = (msg) => { posted.push(msg); };
            const console = { log: () => {} };
            const fetch = () => Promise.resolve({ blob: () => Promise.resolve() });
            const realFetch = async () => ({ status: 404, text: async () => '' });
            let getAccessToken = async () => ({ status: 404 });
            const setGetAccessToken = (fn) => { getAccessToken = fn; };
            ${funcs}
            return { processM3U8, posted, AdSegmentCache, realFetch, setGetAccessToken, StreamInfosByUrl };
        `;
        return new Function(sandboxCode)();
    }

    // 1. Marqueur stitched mais aucun segment pub bloqué → la pub peut passer
    const leak = makeSandbox(false);
    const leakM3u8 = '#EXTM3U\n#EXTINF:2,live\nseg-live.ts\n#EXT-X-TWITCH-AD-URL="stitched"\n';
    await leak.processM3U8('https://usher.ttvnw.net/api/channel/hls/test.m3u8', leakM3u8, leak.realFetch);
    const firstLeak = leak.posted[0];
    const finalLeak = leak.posted[leak.posted.length - 1];
    assert(
        firstLeak && firstLeak.key === 'UpdateAdBlockBanner' && firstLeak.hasAds === true && firstLeak.adBlocked === false,
        'processM3U8 : détection initiale → adBlocked false'
    );
    assert(finalLeak && finalLeak.hasAds === true && finalLeak.adBlocked === false, 'processM3U8 : pub non bloquée → adBlocked false');
    assert(leak.AdSegmentCache.size === 0, 'processM3U8 : pub non bloquée → aucun segment pub en cache');

    // 2. Stripping actif : segment pub mis en cache → adBlocked true
    const stripped = makeSandbox(true);
    const strippedM3u8 = '#EXTM3U\n#EXTINF:2,\nhttps://ads.example/ad1.ts\n#EXT-X-TWITCH-AD-URL="stitched"\n';
    await stripped.processM3U8('https://usher.ttvnw.net/api/channel/hls/test.m3u8', strippedM3u8, stripped.realFetch);
    const finalStripped = stripped.posted[stripped.posted.length - 1];
    assert(finalStripped && finalStripped.hasAds === true && finalStripped.adBlocked === true, 'processM3U8 : segments strippés → adBlocked true');
    assert(finalStripped.numStrippedAdSegments === 1, 'processM3U8 : 1 segment pub bloqué');
    assert(stripped.AdSegmentCache.has('https://ads.example/ad1.ts'), 'processM3U8 : segment pub ajouté au cache');

    // 3. Playlist de secours propre (sans stitched) → adBlocked true sans stripping
    const backup = makeSandbox(false);
    const backupUrl = 'https://usher.ttvnw.net/api/channel/hls/chan.m3u8';
    backup.StreamInfosByUrl[backupUrl] = {
        ChannelName: 'chan',
        IsShowingAd: false,
        LastPlayerReload: 0,
        EncodingsM3U8: null,
        ModifiedM3U8: null,
        IsUsingModifiedM3U8: false,
        UsherParams: '',
        RequestedAds: new Set(),
        Urls: {
            [backupUrl]: { Resolution: '1280x720', FrameRate: 60, Codecs: 'avc1.4D401F', Url: 'stream.m3u8' }
        },
        ResolutionList: [],
        BackupEncodingsM3U8Cache: {},
        ActiveBackupPlayerType: null,
        IsMidroll: false,
        IsStrippingAdSegments: false,
        HasBlockedAdSegments: false,
        NumStrippedAdSegments: 0
    };
    backup.setGetAccessToken(async () => ({
        status: 200,
        json: async () => ({ data: { streamPlaybackAccessToken: { signature: 'sig', value: 'tok' } } })
    }));
    backup.realFetch = async (u) => ({
        status: 200,
        text: async () =>
            u.includes('usher.ttvnw.net')
                ? '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720,CODECS="avc1.4D401F"\nstream.m3u8\n'
                : '#EXTM3U\n#EXTINF:2,live\nclean.ts\n'
    });
    await backup.processM3U8(backupUrl, '#EXTM3U\n#EXTINF:2,stitched\nhttps://ads.example/ad.ts\n', backup.realFetch);
    const finalBackup = backup.posted[backup.posted.length - 1];
    assert(
        finalBackup && finalBackup.hasAds === true && finalBackup.adBlocked === true,
        'processM3U8 : playlist de secours propre → adBlocked true'
    );
    assert(finalBackup.isStrippingAdSegments === false, 'processM3U8 : backup propre sans stripping');

    // 4. Playlist de secours contenant encore AdSignifier et stripping désactivé → pub peut passer
    const backupAd = makeSandbox(false);
    backupAd.StreamInfosByUrl[backupUrl] = {
        ChannelName: 'chan',
        IsShowingAd: false,
        LastPlayerReload: 0,
        EncodingsM3U8: null,
        ModifiedM3U8: null,
        IsUsingModifiedM3U8: false,
        UsherParams: '',
        RequestedAds: new Set(),
        Urls: {
            [backupUrl]: { Resolution: '1280x720', FrameRate: 60, Codecs: 'avc1.4D401F', Url: 'stream.m3u8' }
        },
        ResolutionList: [],
        BackupEncodingsM3U8Cache: {},
        ActiveBackupPlayerType: null,
        IsMidroll: false,
        IsStrippingAdSegments: false,
        HasBlockedAdSegments: false,
        NumStrippedAdSegments: 0
    };
    backupAd.setGetAccessToken(async () => ({
        status: 200,
        json: async () => ({ data: { streamPlaybackAccessToken: { signature: 'sig', value: 'tok' } } })
    }));
    backupAd.realFetch = async (u) => ({
        status: 200,
        text: async () =>
            u.includes('usher.ttvnw.net')
                ? '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720,CODECS="avc1.4D401F"\nstream.m3u8\n'
                : '#EXTM3U\n#EXTINF:2,live\nad.ts\n#EXT-X-TWITCH-AD-URL="stitched"\n'
    });
    await backupAd.processM3U8(backupUrl, '#EXTM3U\n#EXTINF:2,stitched\nhttps://ads.example/ad.ts\n', backupAd.realFetch);
    const finalBackupAd = backupAd.posted[backupAd.posted.length - 1];
    assert(
        finalBackupAd && finalBackupAd.hasAds === true && finalBackupAd.adBlocked === false,
        'processM3U8 : backup contenant encore stitched + stripping OFF → adBlocked false'
    );
}

// ─── 11. Branchement réel worker → page du compteur UpdateAdBlockBanner ───
function testWorkerAdBlockWiring() {
    console.log('\n▶ hookWindowWorker (branchement compteur UpdateAdBlockBanner)');
    const helperSrc = extractFunction(SCRIPT_SRC, 'handleAdBlockBannerMessage');
    const hookSrc = extractFunction(SCRIPT_SRC, 'hookWindowWorker');
    const workerHelperSrc = ['getCleanWorker', 'getWorkersForReinsert', 'reinsertWorkers', 'isValidWorker']
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    const sandboxCode = `
        const workerStringConflicts = ['twitch', 'isVariantA'];
        const workerStringReinsert = ['isVariantA', 'besuper/'];
        const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };
        let saveCalls = 0;
        let refreshCalls = 0;
        const saveStats = () => { saveCalls++; };
        const refreshStatsPanel = () => { refreshCalls++; };
        const logs = [];
        const console = { log: (...a) => logs.push(a.join(' ')) };
        const window = { Worker: FakeBaseWorker };
        function FakeBaseWorker(url, options) {
            this.url = url;
            this.options = options;
            this._listeners = {};
        }
        FakeBaseWorker.prototype.addEventListener = function (type, fn) {
            (this._listeners[type] = this._listeners[type] || []).push(fn);
        };
        const Blob = function (parts) { this.parts = parts; };
        const URL = function () { this.origin = 'https://www.twitch.tv'; };
        URL.createObjectURL = () => 'blob:fake';
        const twitchWorkers = [];
        const seenVodIds = new Set();
        const updateAdblockBanner = () => {};
        const doTwitchPlayerTask = () => {};
        let GQLDeviceID = null;
        let AuthorizationHeader = undefined;
        let ClientIntegrityHeader = null;
        let ClientVersion = null;
        let ClientSession = null;
        let tnsAdsEnabled = true;
        let tnsVodsEnabled = true;
        function stripAdSegments() {}
        function getStreamUrlForResolution() {}
        function processM3U8() {}
        function removeAdSlotMarkers() {}
        function isM3u8Url() {}
        function isVodMediaPlaylistUrl() {}
        function filterVodPlaylist() {}
        function hookWorkerFetch() {}
        function isVodAdHost() {}
        function isTwitchAdProxyUrl() {}
        function declareOptions() {}
        function getAccessToken() {}
        function gqlRequest() {}
        function gqlRequestWithRetry() {}
        function parseAttributes() {}
        function getWasmWorkerJs() {}
        function getServerTimeFromM3u8() {}
        function replaceServerTimeInM3u8() {}
        function buildVodPlaylist() {}
        function isValidQuality() {}
        function createServingID() {}
        ${workerHelperSrc}
        ${helperSrc}
        ${hookSrc}
        hookWindowWorker();
        const w = new window.Worker('https://www.twitch.tv/worker.js');
        return { w, stats, logs, getSaveCalls: () => saveCalls, getRefreshCalls: () => refreshCalls };
    `;
    const env = new Function(sandboxCode)();
    const send = (data) => {
        const listeners = env.w._listeners.message || [];
        listeners.forEach((fn) => fn({ data }));
    };

    send({ key: 'UpdateAdBlockBanner', hasAds: true, isStrippingAdSegments: false });
    send({ key: 'UpdateAdBlockBanner', hasAds: true, isStrippingAdSegments: true, adBlocked: false });
    assert(
        env.stats.adsBlocked === 0 && env.logs.length === 0,
        'wiring : détection / pub non bloquée → aucun compteur ni log'
    );
    send({ key: 'UpdateAdBlockBanner', hasAds: true, isStrippingAdSegments: true, adBlocked: true });
    assert(
        env.stats.adsBlocked === 1 && env.getSaveCalls() === 1 && env.getRefreshCalls() === 1,
        'wiring : pub bloquée → adsBlocked +1, save/refresh'
    );
    assert(
        env.logs.length === 1 && env.logs[0].includes('📺 Pub bloquée') && env.logs[0].includes('total : 1'),
        'wiring : log unique « 📺 Pub bloquée — total : 1 »'
    );
    send({ key: 'UpdateAdBlockBanner', hasAds: true, isStrippingAdSegments: true, adBlocked: true });
    assert(
        env.stats.adsBlocked === 1 && env.logs.length === 1,
        'wiring : second message de la même pub non recompté'
    );
    send({ key: 'UpdateAdBlockBanner', hasAds: false });
    send({ key: 'UpdateAdBlockBanner', hasAds: true, adBlocked: true });
    assert(
        env.stats.adsBlocked === 2 && env.logs.length === 2 && env.logs[1].includes('total : 2'),
        'wiring : pub suivante comptée après hasAds:false'
    );
}

// ─── 12. removeAdSlotMarkers (marqueurs pubs Twitch dans le m3u8) ───
function testRemoveAdSlotMarkers() {
    console.log('\n▶ removeAdSlotMarkers (marqueurs pubs Twitch)');
    const src = extractFunction(SCRIPT_SRC, 'removeAdSlotMarkers');
    const removeAdSlotMarkers = new Function(src + '\nreturn removeAdSlotMarkers;')();
    const media = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-maf-ad",START-DATE="2026-12-16T00:00:00Z",DURATION=10.0',
        '#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-stitched-ad",START-DATE="2026-12-16T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="ad3",CLASS="twitch-ad-quartile",START-DATE="2026-12-16T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-16T00:00:00Z"',
        '#EXTINF:2.000,live',
        'seg1.ts',
        '#EXTINF:2.000,live',
        'seg2.ts',
        ''
    ].join('\n');
    const mafOnly = removeAdSlotMarkers(media, false);
    assert(!mafOnly.includes('twitch-maf-ad'), 'média (includeStitched=false) : ligne twitch-maf-ad retirée');
    assert(
        mafOnly.includes('twitch-stitched-ad') && mafOnly.includes('twitch-ad-quartile'),
        'média (includeStitched=false) : marqueurs stitched/quartile conservés'
    );
    const out = removeAdSlotMarkers(media, true);
    assert(!out.includes('twitch-maf-ad'), 'média : ligne twitch-maf-ad retirée');
    assert(
        !out.includes('twitch-stitched-ad') && !out.includes('twitch-ad-quartile'),
        'média (includeStitched=true) : marqueurs stitched/quartile retirés'
    );
    assert(out.includes('CLASS="twitch-trigger"'), 'média : DATERANGE non pub conservée');
    assert(
        out.includes('#EXTINF:2.000,live\nseg1.ts') && out.includes('#EXTINF:2.000,live\nseg2.ts'),
        'média : segments conservés'
    );
    assert(!out.includes('\n\n'), 'média : aucune ligne vide ajoutée');
    const crlf = '#EXTM3U\r\n#EXT-X-DATERANGE:ID="a",CLASS="twitch-maf-ad"\r\n#EXTINF:2,live\r\nseg.ts\r\n';
    const outCrlf = removeAdSlotMarkers(crlf);
    assert(
        !outCrlf.includes('twitch-maf-ad') && outCrlf.includes('#EXTINF:2,live\r\nseg.ts'),
        'CRLF : marqueur retiré, segments intacts'
    );
    const master =
        '#EXTM3U\n#EXT-X-DATERANGE:ID="a",CLASS="twitch-maf-ad"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nstream.m3u8\n';
    assert(removeAdSlotMarkers(master) === master, 'master playlist : inchangée');
    const clean = '#EXTM3U\n#EXTINF:2,live\nseg.ts\n';
    assert(removeAdSlotMarkers(clean) === clean, 'playlist propre : inchangée');
    assert(removeAdSlotMarkers(null) === null, 'entrée non-string : retournée telle quelle');
}

// ─── 13. hideTwitchAdOverlays (UI pub Twitch + vidéos pubs autonomes) ───
function testHideTwitchAdOverlays() {
    console.log('\n▶ hideTwitchAdOverlays (UI pub Twitch + vidéos pubs autonomes)');
    const funcs = ['isStandaloneAdVideoSrc', 'isStandaloneAdVideoLabel', 'hideTwitchAdOverlays']
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    function makeStyle() {
        return {
            display: '',
            props: {},
            setProperty(name, value, priority) {
                this.props[name] = { value, priority };
                if (name === 'display') this.display = value;
            },
            removeProperty(name) {
                delete this.props[name];
                if (name === 'display') this.display = '';
            }
        };
    }
    function makeEl(opts) {
        opts = opts || {};
        return {
            style: makeStyle(),
            dataset: {},
            textContent: opts.textContent || '',
            muted: !!opts.muted,
            paused: opts.paused !== undefined ? opts.paused : true,
            pausedCalls: 0,
            pause() {
                this.pausedCalls++;
                this.paused = true;
            },
            _attrs: opts.attrs || {},
            getAttribute(name) {
                return this._attrs[name] !== undefined ? this._attrs[name] : null;
            },
            currentSrc: opts.currentSrc || ''
        };
    }
    const sda = makeEl();
    const displayAd = makeEl();
    const label = makeEl();
    const countdown = makeEl();
    const banner = makeEl();
    const adOverlay = makeEl({ textContent: 'Bytell2 fait une pause publicitaire ; restez pour soutenir le stream !' });
    const normalOverlay = makeEl({ textContent: 'Paramètres du lecteur' });
    const primaryVideo = makeEl({ currentSrc: 'blob:https://www.twitch.tv/abc' });
    const amazonAdVideo = makeEl({ currentSrc: 'https://abc.media-amazon.com/ad.mp4', paused: false });
    const labeledAdVideo = makeEl({
        currentSrc: 'https://cdn.example/ad.mp4',
        attrs: { 'aria-label': 'Video advertisement' },
        paused: false,
        muted: true
    });
    const normalVideo = makeEl({ currentSrc: 'https://video-weaver.ttvnw.net/v1/playlist/live.m3u8' });
    const emptyLabeledVideo = makeEl({ currentSrc: '', attrs: { 'aria-label': 'Video advertisement' } });
    const bySelector = {
        '[data-test-selector="sda-wrapper"]': [sda],
        '.stream-display-ad__wrapper': [displayAd],
        '[data-a-target="video-ad-label"]': [label],
        '[data-a-target="video-ad-countdown"]': [countdown],
        '[data-test-selector="ad-banner-default-id"]': [banner],
        '[data-a-target="ax-overlay"]': [adOverlay, normalOverlay]
    };
    const videos = [primaryVideo, amazonAdVideo, labeledAdVideo, normalVideo, emptyLabeledVideo];
    const sandboxCode = `
        let tnsAdsEnabled = true;
        let isActivelyStrippingAds = false;
        let playerForMonitoringBuffering = { player: { getHTMLVideoElement: () => primaryVideo } };
        const document = {
            location: { href: 'https://www.twitch.tv/bytell2' },
            querySelectorAll: (sel) => bySelector[sel] || [],
            getElementsByTagName: (tag) => (tag === 'video' ? videos : [])
        };
        ${funcs}
        return {
            hideTwitchAdOverlays,
            isStandaloneAdVideoSrc,
            isStandaloneAdVideoLabel,
            setAdsEnabled: (v) => { tnsAdsEnabled = v; },
            setStripping: (v) => { isActivelyStrippingAds = v; }
        };
    `;
    const env = new Function('bySelector', 'videos', 'primaryVideo', sandboxCode)(bySelector, videos, primaryVideo);

    assert(env.isStandaloneAdVideoSrc('blob:https://www.twitch.tv/x') === false, 'src blob: → pas une pub autonome');
    assert(env.isStandaloneAdVideoSrc('https://foo.media-amazon.com/ad.mp4') === true, 'src media-amazon.com → pub autonome');
    assert(env.isStandaloneAdVideoSrc('https://media-amazon.com/ad.mp4') === true, 'src media-amazon.com racine → pub autonome');
    assert(env.isStandaloneAdVideoSrc('https://notmedia-amazon.com/ad.mp4') === false, 'hôte usurpé → pas une pub');
    assert(env.isStandaloneAdVideoSrc('https://video-weaver.ttvnw.net/x') === false, 'CDN Twitch → pas une pub');
    assert(env.isStandaloneAdVideoLabel({ getAttribute: () => 'Video advertisement' }) === true, 'aria-label « Video advertisement »');
    assert(env.isStandaloneAdVideoLabel({ getAttribute: () => 'This advertisement is playing' }) === true, 'aria-label « This advertisement… »');
    assert(env.isStandaloneAdVideoLabel({ getAttribute: () => 'Publicité' }) === true, 'aria-label « Publicité »');
    assert(env.isStandaloneAdVideoLabel({ getAttribute: () => 'Live video' }) === false, 'aria-label normal → pas une pub');
    assert(env.isStandaloneAdVideoLabel({}) === false, 'sans aria-label → pas une pub');

    env.hideTwitchAdOverlays();
    assert(sda.style.display === 'none' && sda.style.props.display.priority === 'important', 'SDA wrapper masqué');
    assert(
        displayAd.style.display === 'none' && displayAd.style.props.display.priority === 'important',
        'wrapper stream-display-ad masqué'
    );
    assert(label.style.display === 'none' && countdown.style.display === 'none', 'étiquette + compte à rebours pubs masqués');
    assert(banner.style.display === 'none', 'bandeau pub par défaut masqué');
    assert(adOverlay.style.display === 'none', 'carte « pause publicitaire » (ax-overlay) masquée');
    assert(normalOverlay.style.display === '', 'ax-overlay non pub laissée visible');
    assert(primaryVideo.style.display === '', 'vidéo principale (blob:) jamais masquée');
    assert(
        amazonAdVideo.style.display === 'none' &&
            amazonAdVideo.muted === true &&
            amazonAdVideo.paused === true &&
            amazonAdVideo.pausedCalls === 1 &&
            amazonAdVideo.dataset.tnsAdHidden === '1' &&
            amazonAdVideo.dataset.tnsAdPrevMuted === '0',
        'vidéo pub media-amazon.com masquée, mute + pause, état mémorisé'
    );
    assert(
        labeledAdVideo.style.display === 'none' &&
            labeledAdVideo.muted === true &&
            labeledAdVideo.paused === true &&
            labeledAdVideo.dataset.tnsAdPrevMuted === '1',
        'vidéo pub aria-label masquée, mute + pause, état mute mémorisé'
    );
    assert(normalVideo.style.display === '' && !normalVideo.dataset.tnsAdHidden, 'vidéo normale non masquée');
    assert(
        emptyLabeledVideo.style.display === '' && !emptyLabeledVideo.dataset.tnsAdHidden,
        'vidéo sans src (chargement) jamais masquée même avec aria-label pub'
    );

    amazonAdVideo.currentSrc = 'https://video-weaver.ttvnw.net/v1/playlist/live.m3u8';
    env.hideTwitchAdOverlays();
    assert(
        amazonAdVideo.style.display === '' &&
            amazonAdVideo.muted === false &&
            amazonAdVideo.dataset.tnsAdHidden === undefined &&
            amazonAdVideo.dataset.tnsAdPrevMuted === undefined,
        'vidéo recyclée : style + mute restaurés, marqueurs retirés'
    );
    assert(labeledAdVideo.style.display === 'none', 'vidéo pub encore pub : reste masquée');

    sda.style.display = '';
    env.setAdsEnabled(false);
    env.hideTwitchAdOverlays();
    assert(sda.style.display === '', 'blocage pubs OFF : aucune UI masquée');
    env.setAdsEnabled(true);
    normalOverlay.textContent = '';
    env.setStripping(true);
    env.hideTwitchAdOverlays();
    assert(normalOverlay.style.display === 'none', 'stripping actif : ax-overlay masquée');
}

// ─── 14. filterVodPlaylist / isVodMediaPlaylistUrl / isM3u8Url (pubs VOD) ───
function testVodPlaylistFiltering() {
    console.log('\n▶ filterVodPlaylist (pubs VOD /v1/vod/ et index-dvr.m3u8)');
    const funcs = ['isM3u8Url', 'isVodMediaPlaylistUrl', 'filterVodPlaylist']
        .map((name) => extractFunction(SCRIPT_SRC, name))
        .join('\n');
    const logs = [];
    const sandboxSrc = `
        const AdSegmentCache = new Map();
        const console = { log: (...args) => __logs.push(args.join(' ')) };
        ${funcs}
        return { isM3u8Url, isVodMediaPlaylistUrl, filterVodPlaylist, AdSegmentCache };
    `;
    const env = new Function('__logs', sandboxSrc)(logs);

    assert(
        env.isVodMediaPlaylistUrl('https://euw32.playlist.ttvnw.net/v1/vod/abc123') === true &&
            env.isVodMediaPlaylistUrl('https://euw32.playlist.ttvnw.net/v1/vod/abc123?x=1') === true,
        'isVodMediaPlaylistUrl : playlist IVS /v1/vod/ (avec ou sans query)'
    );
    assert(
        env.isVodMediaPlaylistUrl('https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/index-dvr.m3u8') === true &&
            env.isVodMediaPlaylistUrl('https://d2nvs319pecx5r.cloudfront.net/1409221430/chunked/index-dvr.m3u8?x=1') ===
                true,
        'isVodMediaPlaylistUrl : ancien index-dvr.m3u8 (avec ou sans query)'
    );
    assert(
        env.isVodMediaPlaylistUrl('https://usher.ttvnw.net/vod/v2/2959698980.m3u8') === false &&
            env.isVodMediaPlaylistUrl('https://video-weaver.ttvnw.net/v1/playlist/abc.m3u8') === false &&
            env.isVodMediaPlaylistUrl('https://video-weaver.ttvnw.net/v1/channel/hls/foo.m3u8') === false &&
            env.isVodMediaPlaylistUrl('https://gql.twitch.tv/gql') === false &&
            env.isVodMediaPlaylistUrl(null) === false,
        'isVodMediaPlaylistUrl : master usher, live et non-playlist exclus'
    );
    assert(
        env.isM3u8Url('https://video-edge-xxx.hls.ttvnw.net/foo.m3u8?token=1') === true &&
            env.isM3u8Url('https://video-edge-xxx.hls.ttvnw.net/foo.m3u8') === true &&
            env.isM3u8Url('https://euw32.playlist.ttvnw.net/v1/vod/abc123') === false &&
            env.isM3u8Url(null) === false,
        'isM3u8Url : détecte .m3u8 même avec query string'
    );

    console.log('  playlist VOD propre /v1/vod/ → inchangée');
    const clean = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-DATERANGE:ID="timestamp",START-DATE="2026-12-17T00:00:00Z",X-TV-TWITCH-STREAM-SOURCE="live"',
        '#EXT-X-DATERANGE:ID="session",CLASS="twitch-session",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:10.000,live',
        'https://e809666c09e5.j.cloudfront.hls.ttvnw.net/v1/segment/clean1',
        '#EXTINF:10.000,live',
        'https://e809666c09e5.j.cloudfront.hls.ttvnw.net/v1/segment/clean2',
        ''
    ].join('\n');
    const cleanOut = env.filterVodPlaylist(clean, 'https://euw32.playlist.ttvnw.net/v1/vod/abc');
    assert(cleanOut === clean, 'playlist propre : texte strictement inchangé');
    assert(env.AdSegmentCache.size === 0 && logs.length === 0, 'playlist propre : aucun cache ni log');

    console.log('  playlist VOD SSAI marquée (segments Amazon|/DCM|/FT|/numérique/adsquared)');
    const ssai = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z",X-TV-TWITCH-AD-URL="https://edge.ads.twitch.tv/2018-01-01/ads?x=1",X-TV-TWITCH-AD-CLICK-TRACKING-URL="https://ads.twitch.tv/click"',
        '#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-maf-ad",START-DATE="2026-12-17T00:00:00Z",X-TV-TWITCH-AD-AD-SESSION-ID="sess"',
        '#EXT-X-DATERANGE:ID="ad3",CLASS="twitch-ad-quartile",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-CUE-OUT:30.000',
        '#EXTINF:2.000,Amazon|12345',
        'https://ads.example/a1.ts',
        '#EXTINF:2.000,DCM|99',
        'https://ads.example/a2.ts',
        '#EXTINF:2.000,FT|777',
        'https://ads.example/a3.ts',
        '#EXTINF:2.000,1234567890',
        'https://ads.example/a4.ts',
        '#EXTINF:2.000,',
        'https://ads.example/adsquared/seg.ts',
        '#EXTINF:10.000,live',
        'https://cdn.example/content1.ts',
        '#EXT-X-CUE-IN',
        '#EXT-X-TWITCH-PREFETCH:https://ads.example/a1.ts',
        ''
    ].join('\n');
    const ssaiOut = env.filterVodPlaylist(ssai, 'https://euw32.playlist.ttvnw.net/v1/vod/abc');
    assert(
        !ssaiOut.includes('twitch-stitched-ad') &&
            !ssaiOut.includes('twitch-maf-ad') &&
            !ssaiOut.includes('twitch-ad-quartile'),
        'SSAI : marqueurs pub stitched/maf/quartile retirés'
    );
    assert(
        !ssaiOut.includes('X-TV-TWITCH-AD-URL') &&
            !ssaiOut.includes('X-TV-TWITCH-AD-CLICK-TRACKING-URL') &&
            !ssaiOut.includes('X-TV-TWITCH-AD-AD-SESSION-ID'),
        'SSAI : attributs X-TV-TWITCH-AD-* absents du playlist servi'
    );
    assert(
        !ssaiOut.includes('#EXT-X-CUE-OUT') &&
            !ssaiOut.includes('#EXT-X-CUE-IN') &&
            !ssaiOut.includes('#EXT-X-TWITCH-PREFETCH'),
        'SSAI : CUE-OUT/CUE-IN et PREFETCH retirés'
    );
    assert(ssaiOut.includes('CLASS="twitch-trigger"'), 'SSAI : marqueur twitch-trigger conservé');
    assert(
        ssaiOut.includes('#EXTINF:10.000,live\nhttps://cdn.example/content1.ts'),
        'SSAI : segment de contenu live conservé'
    );
    assert(
        env.AdSegmentCache.has('https://ads.example/a1.ts') &&
            env.AdSegmentCache.has('https://ads.example/a2.ts') &&
            env.AdSegmentCache.has('https://ads.example/a3.ts') &&
            env.AdSegmentCache.has('https://ads.example/a4.ts') &&
            env.AdSegmentCache.has('https://ads.example/adsquared/seg.ts') &&
            !env.AdSegmentCache.has('https://cdn.example/content1.ts'),
        'SSAI : les 5 segments pub mis en cache (MP4 vide), contenu non caché'
    );
    assert(
        logs.length === 1 && logs[0].includes('Pub VOD (m3u8) bloquée') && logs[0].includes('5 segment(s)'),
        'SSAI : un seul log avec le nombre de segments pub neutralisés'
    );
    env.filterVodPlaylist(ssaiOut, 'https://euw32.playlist.ttvnw.net/v1/vod/abc');
    assert(logs.length === 1, 'SSAI : re-filtrage du même playlist sans nouveau log');

    console.log('  playlist VOD CSAI marquée-live (marqueurs seuls, segments live)');
    const csai = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z",X-TV-TWITCH-AD-URL="https://edge.ads.twitch.tv/ads"',
        '#EXT-X-DATERANGE:ID="ad2",CLASS="twitch-maf-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXT-X-DATERANGE:ID="trig",CLASS="twitch-trigger",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:2.000,live',
        'https://cdn.example/live-a.ts',
        '#EXTINF:2.000,live',
        'https://cdn.example/live-b.ts',
        ''
    ].join('\n');
    const csaiOut = env.filterVodPlaylist(csai, 'https://euw32.playlist.ttvnw.net/v1/vod/csai');
    assert(
        !csaiOut.includes('twitch-stitched-ad') &&
            !csaiOut.includes('twitch-maf-ad') &&
            !csaiOut.includes('X-TV-TWITCH-AD-URL'),
        'CSAI : marqueurs pub retirés du playlist servi'
    );
    assert(
        csaiOut.includes('#EXTINF:2.000,live\nhttps://cdn.example/live-a.ts') &&
            csaiOut.includes('#EXTINF:2.000,live\nhttps://cdn.example/live-b.ts'),
        'CSAI : segments live conservés'
    );
    assert(
        !env.AdSegmentCache.has('https://cdn.example/live-a.ts') &&
            !env.AdSegmentCache.has('https://cdn.example/live-b.ts'),
        'CSAI : aucun segment live mis en cache'
    );
    assert(logs.length === 1, 'CSAI : aucun nouveau log (pas de segment pub)');

    console.log('  twitch-maf-ad seul (playlist propre) → marqueur retiré, titre non live non classé pub');
    const mafOnly = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-maf-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:10.000,custom-title',
        'https://cdn.example/custom.ts',
        ''
    ].join('\n');
    const mafOut = env.filterVodPlaylist(mafOnly, 'https://euw32.playlist.ttvnw.net/v1/vod/maf');
    assert(!mafOut.includes('twitch-maf-ad'), 'maf seul : marqueur retiré');
    assert(!env.AdSegmentCache.has('https://cdn.example/custom.ts'), 'maf seul : segment conservé (pas de faux positif)');

    console.log('  ancien DVR index-dvr.m3u8 avec pub SSAI (contenu à titre vide)');
    const dvr = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-DATERANGE:ID="ad1",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:10.000,',
        'https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/content-dvr.ts',
        '#EXTINF:2.000,Amazon|555',
        'https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/ad-dvr.ts',
        ''
    ].join('\n');
    const dvrOut = env.filterVodPlaylist(
        dvr,
        'https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/index-dvr.m3u8'
    );
    assert(!dvrOut.includes('twitch-stitched-ad'), 'DVR : marqueur pub retiré');
    assert(
        env.AdSegmentCache.has('https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/ad-dvr.ts') &&
            !env.AdSegmentCache.has('https://d2nvs319pecx5r.cloudfront.net/1409221430/1080p60/content-dvr.ts'),
        'DVR : segment pub mis en cache, segment de contenu à titre vide non caché'
    );
    assert(dvrOut.includes('content-dvr.ts'), 'DVR : segment de contenu conservé');

    console.log('  URL de segment pub relative résolue contre le playlist');
    const rel = [
        '#EXTM3U',
        '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-stitched-ad",START-DATE="2026-12-17T00:00:00Z"',
        '#EXTINF:2.000,Amazon|1',
        'adrel.ts',
        '#EXTINF:10.000,live',
        'live.ts',
        ''
    ].join('\n');
    const relOut = env.filterVodPlaylist(rel, 'https://euw32.playlist.ttvnw.net/v1/vod/hash');
    assert(
        env.AdSegmentCache.has('https://euw32.playlist.ttvnw.net/v1/vod/adrel.ts') &&
            env.AdSegmentCache.has('adrel.ts') &&
            relOut.includes('live.ts'),
        'segment pub relatif : URL absolue et brute mises en cache'
    );

    const master =
        '#EXTM3U\n#EXT-X-DATERANGE:ID="a",CLASS="twitch-stitched-ad"\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nchunked.m3u8\n';
    assert(env.filterVodPlaylist(master, 'https://usher.ttvnw.net/vod/x.m3u8') === master, 'master : inchangé');
    assert(env.filterVodPlaylist(null, 'https://x') === null, 'entrée non-string : retournée telle quelle');
}

// ─── Lancement ───
(async function main() {
    testStatsPanel();
    testStatsPersistenceAndLog();
    testVodAdsXhrGuard();
    testVodAdsDom();
    testAdBlockedCounter();
    testWorkerAdBlockWiring();
    testRemoveAdSlotMarkers();
    testHideTwitchAdOverlays();
    testVodPlaylistFiltering();
    await testHookFetch();
    await testVodAdHooks();
    await testProcessM3U8AdBlockedFlag();
    console.log('\n═════════════════════════════════════════════════════');
    console.log('Résultat : ' + passed + ' assertions OK, ' + failed + ' échec(s)');
    console.log('══════════════════════════════════════════════════════');
    process.exit(failed ? 1 : 0);
})();
