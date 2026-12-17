/* globals window, document, console, localStorage, location, navigator,
         tnsAdsEnabled, tnsVodsEnabled, tnsDiagEnabled, ourScriptVersion,
         postTwitchWorkerMessage, playerForMonitoringBuffering */

/**
 * Mode diagnostic VOD.
 *
 * Quand il est activé (panneau stats ou `tnsDiag.enable()`), le script capture :
 * - les playlists média VOD (brutes Twitch + servies au player) et leurs
 *   marqueurs pub (DATERANGE stitched/maf/quartile, CUE-OUT/IN, titres/URI pub),
 *   côté worker (recordVodDiagPlaylist → message VodDiagPlaylist) ;
 * - les requêtes pub bloquées (page via shouldBlockVodAdRequest, worker via
 *   isBlockedAdUrl → message VodDiagAdRequest) ;
 * - l'UI pub affichée dans le player (reportDiagAdUi depuis hideTwitchAdOverlays).
 *
 * Ces événements sont journalisés dans la console et conservés dans un rapport
 * JSON récupérable avec `tnsDiag.copy()`, `tnsDiag.download()` ou
 * `tnsDiag.report()`. Rien n'est capturé quand le mode est désactivé.
 */

/**
 * Clé localStorage du toggle du mode diagnostic.
 * @type {string}
 */
const DIAG_MODE_KEY = 'twitchnosub-diag';

/**
 * Clé localStorage des données capturées.
 * @type {string}
 */
const DIAG_DATA_KEY = 'twitchnosub-diag-data';

/**
 * Nombre maximal de playlists conservées.
 * @type {number}
 */
const DIAG_MAX_PLAYLISTS = 4;

/**
 * Nombre maximal d'événements conservés.
 * @type {number}
 */
const DIAG_MAX_EVENTS = 80;

/**
 * Taille maximale d'un texte de playlist conservé (caractères).
 * @type {number}
 */
const DIAG_MAX_TEXT_LENGTH = 400000;

/**
 * Taille maximale des données persistées dans localStorage (caractères).
 * @type {number}
 */
const DIAG_MAX_STORAGE_CHARS = 2000000;

/**
 * État en mémoire du mode diagnostic (page).
 * @type {{playlists: Array<Object>, events: Array<Object>, lastDomReportAt: Object, lastSnapshotRequestAt: number}}
 */
const diagState = {
    playlists: [],
    events: [],
    lastDomReportAt: {},
    lastSnapshotRequestAt: 0
};

/**
 * Date ISO courante.
 *
 * @returns {string} Date au format ISO 8601
 */
function diagIsoNow() {
    return new Date().toISOString();
}

/**
 * Résume les compteurs de marqueurs pub d'un playlist analysé.
 *
 * @param {Object|null} info - Résultat de collectVodPlaylistAdInfo
 * @returns {string} Résumé lisible (ex. « 2 DATERANGE pub, 5 segment(s) pub »)
 */
function diagMarkerSummary(info) {
    if (!info || !info.markerCounts) return 'aucun marqueur connu';
    const c = info.markerCounts;
    const parts = [];
    if (c.daterangeAds) parts.push(c.daterangeAds + ' DATERANGE pub');
    if (c.cueOutIn) parts.push(c.cueOutIn + ' CUE-OUT/IN');
    if (c.adAttrs) parts.push(c.adAttrs + ' attribut(s) X-TV-TWITCH-AD');
    if (c.adSegments) parts.push(c.adSegments + ' segment(s) pub');
    if (c.prefetch) parts.push(c.prefetch + ' PREFETCH');
    return parts.length ? parts.join(', ') : 'aucun marqueur pub détecté';
}

/**
 * Efface les données capturées (mémoire + localStorage).
 *
 * @param {boolean} [silent=false] - true = pas de log
 * @returns {void}
 */
function clearDiagData(silent) {
    diagState.playlists = [];
    diagState.events = [];
    diagState.lastDomReportAt = {};
    diagState.lastSnapshotRequestAt = 0;
    try {
        localStorage.removeItem(DIAG_DATA_KEY);
    } catch (err) {}
    if (!silent) {
        console.log('[TwVodNoAdsJCed] 🩺 Données du mode diagnostic effacées');
    }
}

/**
 * Restaure les données capturées depuis localStorage (si présentes).
 *
 * @returns {void}
 */
function loadDiagData() {
    try {
        const raw = localStorage.getItem(DIAG_DATA_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (data && Array.isArray(data.playlists)) {
            diagState.playlists = data.playlists.slice(-DIAG_MAX_PLAYLISTS);
        }
        if (data && Array.isArray(data.events)) {
            diagState.events = data.events.slice(-DIAG_MAX_EVENTS);
        }
    } catch (err) {}
}

/**
 * Persiste les données capturées dans localStorage (best-effort, sans dépasser
 * le quota : les textes sont tronqués en dernier recours).
 *
 * @returns {void}
 */
function saveDiagData() {
    const buildPayload = function (textLimit) {
        const playlists = diagState.playlists.map(function (p) {
            if (!textLimit) return p;
            return Object.assign({}, p, {
                rawText: typeof p.rawText === 'string' ? p.rawText.slice(0, textLimit) : p.rawText,
                servedText: typeof p.servedText === 'string' ? p.servedText.slice(0, textLimit) : p.servedText
            });
        });
        return { savedAt: Date.now(), playlists: playlists, events: diagState.events };
    };
    try {
        let json = JSON.stringify(buildPayload(0));
        if (json.length > DIAG_MAX_STORAGE_CHARS) {
            json = JSON.stringify(buildPayload(60000));
        }
        localStorage.setItem(DIAG_DATA_KEY, json);
    } catch (err) {
        try {
            localStorage.setItem(DIAG_DATA_KEY, JSON.stringify(buildPayload(20000)));
        } catch (err2) {}
    }
}

/**
 * Ajoute un événement diagnostique (horodaté) à la liste, sans dépasser
 * DIAG_MAX_EVENTS.
 *
 * @param {string} type - Type d'événement ('dom-ad-ui', 'ad-request', 'playlist-ad', 'playlist-snapshot')
 * @param {string} message - Résumé lisible
 * @param {Object} [details] - Détails structurés
 * @returns {Object} L'événement créé
 */
function addDiagEvent(type, message, details) {
    const event = {
        time: Date.now(),
        iso: diagIsoNow(),
        type: type,
        message: message,
        details: details || null
    };
    diagState.events.push(event);
    if (diagState.events.length > DIAG_MAX_EVENTS) {
        diagState.events.splice(0, diagState.events.length - DIAG_MAX_EVENTS);
    }
    return event;
}

/**
 * Stocke une playlist VOD capturée (dédupliquée par URL + texte brut).
 *
 * La playlist servie n'est conservée que si elle diffère de la playlist brute
 * (`servedIdentical: false`) pour ne pas doubler la taille du rapport.
 *
 * @param {Object} capture - { url, time, iso, rawText, servedText, servedIdentical, rawLength, servedLength, adsEnabled, info }
 * @returns {Object|null} La playlist normalisée stockée, ou null si doublon/invalide
 */
function storeDiagPlaylist(capture) {
    if (!capture || typeof capture !== 'object' || typeof capture.rawText !== 'string') return null;
    const servedProvided =
        typeof capture.servedText === 'string' && capture.servedText !== '' && capture.servedIdentical !== true;
    const servedSource = servedProvided ? capture.servedText : capture.rawText;
    const servedIdentical = !servedProvided || servedSource === capture.rawText;
    const normalized = {
        url: capture.url || '',
        time: capture.time || Date.now(),
        iso: capture.iso || diagIsoNow(),
        rawLength: capture.rawLength || capture.rawText.length,
        servedLength: capture.servedLength || servedSource.length,
        servedIdentical: servedIdentical,
        adsEnabled: capture.adsEnabled !== false,
        rawText: trimDiagText(capture.rawText, DIAG_MAX_TEXT_LENGTH),
        servedText: servedIdentical ? '' : trimDiagText(servedSource, DIAG_MAX_TEXT_LENGTH),
        info: capture.info || null
    };
    for (let i = 0; i < diagState.playlists.length; i++) {
        if (diagState.playlists[i].url === normalized.url && diagState.playlists[i].rawText === normalized.rawText) {
            return null;
        }
    }
    diagState.playlists.push(normalized);
    if (diagState.playlists.length > DIAG_MAX_PLAYLISTS) {
        diagState.playlists.splice(0, diagState.playlists.length - DIAG_MAX_PLAYLISTS);
    }
    return normalized;
}

/**
 * Journalise dans la console une playlist VOD capturée (résumé marqueurs,
 * lignes de marqueurs, segments pub, playlist brute et playlist servie).
 *
 * @param {Object} capture - Playlist stockée
 * @param {string} [reason] - Origine de la capture (ex. 'marqueurs détectés')
 * @returns {void}
 */
function logDiagPlaylistCapture(capture, reason) {
    if (!capture) return;
    const info = capture.info;
    const hasAds = !!(info && info.hasAds);
    console.log(
        '[TwVodNoAdsJCed] 🩺 DIAGNOSTIC — ' +
            (hasAds ? 'pub dans la playlist VOD' : 'playlist VOD') +
            (reason ? ' (' + reason + ')' : '') +
            ' — ' +
            diagMarkerSummary(info) +
            ' — ' +
            capture.url
    );
    if (hasAds && info.markerLines && info.markerLines.length) {
        console.log('[TwVodNoAdsJCed] 🩺 Marqueurs pub :\n' + info.markerLines.join('\n'));
    }
    if (hasAds && info.adSegments && info.adSegments.length) {
        console.log(
            '[TwVodNoAdsJCed] 🩺 Segments pub détectés :\n' +
                info.adSegments
                    .map(function (s) {
                        return '  [' + s.reason + '] ' + (s.title || '(sans titre)') + ' → ' + s.uri;
                    })
                    .join('\n')
        );
    }
    console.log(
        '[TwVodNoAdsJCed] 🩺 Playlist VOD brute (' + capture.rawText.length + ' caractères) :\n' + capture.rawText
    );
    if (capture.servedText && capture.servedText !== capture.rawText) {
        console.log(
            '[TwVodNoAdsJCed] 🩺 Playlist VOD servie au player (' +
                capture.servedText.length +
                ' caractères) :\n' +
                capture.servedText
        );
    }
    console.log(
        '[TwVodNoAdsJCed] 🩺 Rapport : tnsDiag.copy() (presse-papiers) · tnsDiag.download() (fichier) · tnsDiag.report() (texte)'
    );
}

/**
 * Demande aux workers leur dernière playlist VOD capturée (throttlé 1,5 s).
 *
 * @returns {void}
 */
function requestDiagSnapshot() {
    if (!tnsDiagEnabled) return;
    const now = Date.now();
    if (now - diagState.lastSnapshotRequestAt < 1500) return;
    diagState.lastSnapshotRequestAt = now;
    postTwitchWorkerMessage('RequestDiagSnapshot');
}

/**
 * Capture un instantané de l'état DOM/player au moment où une pub s'affiche.
 *
 * @returns {Object} { page, title, adUi, player, videos }
 */
function collectDiagDomSnapshot() {
    const snapshot = {
        page: location.pathname + location.search,
        title: document.title || '',
        adUi: []
    };
    const selectors = [
        '[data-test-selector="sda-wrapper"]',
        '.stream-display-ad__wrapper',
        '[data-a-target="video-ad-label"]',
        '[data-a-target="video-ad-countdown"]',
        '[data-test-selector="ad-banner-default-id"]',
        '[data-a-target="ax-overlay"]'
    ];
    try {
        for (let i = 0; i < selectors.length; i++) {
            const els = document.querySelectorAll(selectors[i]);
            for (let j = 0; j < els.length && snapshot.adUi.length < 12; j++) {
                const el = els[j];
                const text = ((el.textContent || '').replace(/\s+/g, ' ').trim() || '').slice(0, 200);
                snapshot.adUi.push({ selector: selectors[i], text: text });
            }
        }
    } catch (err) {}
    try {
        const player = playerForMonitoringBuffering && playerForMonitoringBuffering.player;
        if (player && player.core && player.core.state) {
            const content =
                playerForMonitoringBuffering.state &&
                playerForMonitoringBuffering.state.props &&
                playerForMonitoringBuffering.state.props.content;
            snapshot.player = {
                path: player.core.state.path || null,
                position: player.core.state.position,
                paused: typeof player.isPaused === 'function' ? player.isPaused() : null,
                type: (content && content.type) || null
            };
        }
    } catch (err) {}
    try {
        const videos = document.getElementsByTagName('video');
        snapshot.videos = [];
        for (let i = 0; i < videos.length && i < 6; i++) {
            const v = videos[i];
            snapshot.videos.push({
                src: String(v.currentSrc || (v.getAttribute && v.getAttribute('src')) || '').slice(0, 300),
                paused: !!v.paused,
                muted: !!v.muted,
                currentTime: typeof v.currentTime === 'number' ? v.currentTime : null,
                label: (v.getAttribute && v.getAttribute('aria-label')) || ''
            });
        }
    } catch (err) {}
    return snapshot;
}

/**
 * Indique si un élément d'UI pub est réellement visible à l'écran.
 *
 * Twitch garde en permanence un conteneur SDA caché (visibility:hidden,
 * opacity:0, classe `stream-display-ad__wrapper-hidden`) : il ne doit pas
 * être signalé comme une pub affichée. Un élément sans méthode de mesure
 * (tests) est considéré visible s'il n'a pas de classe `-hidden`.
 *
 * @param {Element} el - Élément DOM
 * @returns {boolean} true si l'élément est visible
 */
function isDiagAdElementVisible(el) {
    if (!el) return false;
    try {
        if (el.className && typeof el.className === 'string' && el.className.indexOf('-hidden') !== -1) return false;
        const style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (style) {
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        }
        if (typeof el.getBoundingClientRect === 'function') {
            const rect = el.getBoundingClientRect();
            if (rect && (rect.width === 0 || rect.height === 0)) return false;
        }
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
        return true;
    } catch (err) {
        return false;
    }
}

/**
 * Signale l'affichage d'une UI pub dans le player (throttlé par type, 1,5 s).
 * Appelée par hideTwitchAdOverlays quand un élément pub est masqué.
 *
 * @param {string} kind - 'ui', 'overlay' ou 'video'
 * @param {string} detail - Sélecteur, texte ou URL de la pub
 * @returns {void}
 */
function reportDiagAdUi(kind, detail) {
    if (!tnsDiagEnabled) return;
    const now = Date.now();
    const last = diagState.lastDomReportAt[kind] || 0;
    if (now - last < 1500) return;
    diagState.lastDomReportAt[kind] = now;
    const cleanDetail = String(detail || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    addDiagEvent('dom-ad-ui', 'UI pub affichée (' + kind + ') ' + cleanDetail, collectDiagDomSnapshot());
    console.log('[TwVodNoAdsJCed] 🩺 DIAGNOSTIC — pub affichée dans le player (' + kind + ') : ' + cleanDetail);
    requestDiagSnapshot();
    saveDiagData();
}

/**
 * Enregistre une requête pub bloquée (page ou worker) pour le diagnostic.
 *
 * @param {string} rawUrl - URL de la requête pub
 * @param {string} transport - 'fetch', 'xhr', 'script', 'iframe', 'worker fetch', ...
 * @returns {void}
 */
function recordDiagAdRequest(rawUrl, transport) {
    if (!tnsDiagEnabled) return;
    const url = String(rawUrl || '').slice(0, 500);
    if (!url) return;
    const now = Date.now();
    for (let i = diagState.events.length - 1; i >= 0 && i >= diagState.events.length - 10; i--) {
        const ev = diagState.events[i];
        if (
            ev.type === 'ad-request' &&
            ev.details &&
            ev.details.url === url &&
            ev.details.transport === transport &&
            now - ev.time < 2000
        ) {
            return;
        }
    }
    let host = '';
    try {
        host = new URL(url, location.href).hostname.toLowerCase();
    } catch (err) {}
    addDiagEvent('ad-request', 'Requête pub bloquée (' + transport + ') — ' + host, {
        url: url,
        transport: transport,
        host: host
    });
    console.log('[TwVodNoAdsJCed] 🩺 DIAGNOSTIC — requête pub bloquée (' + transport + ') : ' + url);
    requestDiagSnapshot();
    saveDiagData();
}

/**
 * Traite les messages diagnostiques envoyés par les workers (relayés par
 * hookWindowWorker) : VodDiagPlaylist, VodDiagAdRequest, VodDiagSnapshot.
 *
 * @param {Object} data - Message du worker ({ key, value })
 * @returns {void}
 */
function handleVodDiagWorkerMessage(data) {
    if (!data || !tnsDiagEnabled) return;
    const value = data.value;
    if (data.key === 'VodDiagPlaylist' && value) {
        const stored = storeDiagPlaylist(value);
        if (!stored) return;
        addDiagEvent('playlist-ad', 'Playlist VOD avec pub : ' + diagMarkerSummary(stored.info) + ' — ' + stored.url, {
            url: stored.url,
            info: stored.info
        });
        logDiagPlaylistCapture(stored, 'marqueurs détectés');
        saveDiagData();
    } else if (data.key === 'VodDiagAdRequest' && value) {
        recordDiagAdRequest(value.url, 'worker ' + (value.transport || 'fetch'));
    } else if (data.key === 'VodDiagSnapshot' && value) {
        let saved = false;
        let loggedRawText = '';
        if (value.lastAd) {
            const storedAd = storeDiagPlaylist(value.lastAd);
            if (storedAd) {
                addDiagEvent(
                    'playlist-ad',
                    'Dernière playlist VOD avec pub : ' + diagMarkerSummary(storedAd.info) + ' — ' + storedAd.url,
                    { url: storedAd.url, info: storedAd.info }
                );
                logDiagPlaylistCapture(storedAd, 'snapshot après pub');
                loggedRawText = storedAd.rawText;
                saved = true;
            }
        }
        if (value.latest) {
            const storedLatest = storeDiagPlaylist(value.latest);
            if (storedLatest) {
                addDiagEvent(
                    'playlist-snapshot',
                    'Playlist VOD courante : ' + diagMarkerSummary(storedLatest.info) + ' — ' + storedLatest.url,
                    { url: storedLatest.url, info: storedLatest.info }
                );
                if (storedLatest.rawText !== loggedRawText) {
                    logDiagPlaylistCapture(storedLatest, 'snapshot après pub');
                }
                saved = true;
            }
        }
        if (saved) saveDiagData();
    }
}

/**
 * Active/désactive le mode diagnostic (persisté dans localStorage, propagé aux
 * workers via UpdateDiagMode).
 *
 * @param {boolean} enabled - Nouvel état
 * @returns {boolean} L'état appliqué
 */
function setDiagMode(enabled) {
    const next = !!enabled;
    tnsDiagEnabled = next;
    try {
        localStorage.setItem(DIAG_MODE_KEY, next ? 'true' : 'false');
    } catch (err) {}
    postTwitchWorkerMessage('UpdateDiagMode', next);
    if (next) {
        console.log('%c🩺 Mode diagnostic VOD activé', 'color:#9146FF;font-weight:bold');
        console.log(
            '[TwVodNoAdsJCed] Playlists VOD, marqueurs pub, requêtes pubs et UI pub capturés. Console : tnsDiag.copy() (copier le rapport), tnsDiag.download() (fichier .json), tnsDiag.report(), tnsDiag.snapshot(), tnsDiag.clear(), tnsDiag.disable(). Recharge la VOD ou attends le prochain rafraîchissement du playlist.'
        );
        requestDiagSnapshot();
    } else {
        console.log('[TwVodNoAdsJCed] 🩺 Mode diagnostic VOD désactivé');
    }
    return next;
}

/**
 * Construit le rapport diagnostic (objet sérialisable).
 *
 * @returns {Object} { tool, version, generatedAt, page, userAgent, flags, playlists, events }
 */
function buildDiagReport() {
    return {
        tool: 'TwVodNoAdsJCed',
        version: ourScriptVersion,
        generatedAt: diagIsoNow(),
        page: location.href,
        userAgent: navigator.userAgent,
        flags: {
            adsEnabled: tnsAdsEnabled,
            vodsEnabled: tnsVodsEnabled,
            diagEnabled: tnsDiagEnabled
        },
        playlists: diagState.playlists,
        events: diagState.events
    };
}

/**
 * Formate le rapport diagnostic en JSON lisible.
 *
 * @param {Object} [report] - Rapport (sinon buildDiagReport())
 * @returns {string} JSON indenté
 */
function formatDiagReport(report) {
    try {
        return JSON.stringify(report || buildDiagReport(), null, 1);
    } catch (err) {
        return String(report);
    }
}

/**
 * Copie un texte dans le presse-papiers (navigator.clipboard puis fallback
 * textarea + execCommand).
 *
 * @param {string} text - Texte à copier
 * @returns {Promise<boolean>} true si la copie a réussi
 */
function copyTextWithFallback(text) {
    const fallback = function () {
        let ok = false;
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.top = '-1000px';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            ok = document.execCommand('copy');
            ta.remove();
        } catch (err) {}
        return ok;
    };
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard.writeText(text).then(
                function () {
                    return true;
                },
                function () {
                    return fallback();
                }
            );
        }
    } catch (err) {}
    return Promise.resolve(fallback());
}

/**
 * Copie le rapport diagnostic JSON dans le presse-papiers. Si la copie échoue
 * (permission refusée), télécharge le rapport en fichier .json à la place.
 *
 * @returns {Promise<boolean>} true si la copie a réussi
 */
function copyDiagReport() {
    const text = formatDiagReport(buildDiagReport());
    return copyTextWithFallback(text).then(function (ok) {
        if (ok) {
            console.log(
                '[TwVodNoAdsJCed] 🩺 Rapport diagnostic copié dans le presse-papiers (' + text.length + ' caractères).'
            );
        } else {
            console.log(
                '[TwVodNoAdsJCed] 🩺 Copie impossible (presse-papiers refusé) — téléchargement du rapport à la place.'
            );
            console.log('[TwVodNoAdsJCed] 🩺 Rapport JSON affichable dans la console avec tnsDiag.report()');
            downloadDiagReport();
        }
        return ok;
    });
}

/**
 * Télécharge le rapport diagnostic en fichier .json.
 *
 * @returns {boolean} true si le téléchargement a été déclenché
 */
function downloadDiagReport() {
    const text = formatDiagReport(buildDiagReport());
    try {
        const blob = new Blob([text], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const d = new Date();
        const pad = function (n) {
            return String(n).padStart(2, '0');
        };
        const stamp =
            d.getFullYear() +
            pad(d.getMonth() + 1) +
            pad(d.getDate()) +
            '-' +
            pad(d.getHours()) +
            pad(d.getMinutes()) +
            pad(d.getSeconds());
        a.href = url;
        a.download = 'twvodnoadsjced-diag-' + stamp + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () {
            URL.revokeObjectURL(url);
        }, 5000);
        console.log(
            '[TwVodNoAdsJCed] 🩺 Rapport diagnostic téléchargé : ' + a.download + ' (' + text.length + ' caractères)'
        );
        return true;
    } catch (err) {
        console.log('[TwVodNoAdsJCed] 🩺 Téléchargement impossible (' + err.message + ') — utilise tnsDiag.copy()');
        return false;
    }
}

/**
 * API console du mode diagnostic : `window.tnsDiag`.
 */
window.tnsDiag = {
    enable: function () {
        return setDiagMode(true);
    },
    disable: function () {
        return setDiagMode(false);
    },
    status: function () {
        const status = {
            enabled: tnsDiagEnabled,
            playlists: diagState.playlists.length,
            events: diagState.events.length
        };
        console.log(
            '[TwVodNoAdsJCed] 🩺 Diagnostic ' +
                (status.enabled ? 'ON' : 'OFF') +
                ' — ' +
                status.playlists +
                ' playlist(s), ' +
                status.events +
                ' événement(s) capturés'
        );
        return status;
    },
    report: function () {
        return formatDiagReport(buildDiagReport());
    },
    copy: copyDiagReport,
    download: downloadDiagReport,
    snapshot: function () {
        diagState.lastSnapshotRequestAt = 0;
        requestDiagSnapshot();
    },
    clear: function () {
        clearDiagData(false);
    }
};

loadDiagData();
if (tnsDiagEnabled) {
    console.log(
        '[TwVodNoAdsJCed] 🩺 Mode diagnostic VOD actif — tnsDiag.copy() / tnsDiag.download() pour récupérer le rapport'
    );
}
