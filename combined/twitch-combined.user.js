// ==UserScript==
// @name         TwVodNoAdsJCed
// @namespace    https://github.com/Endymi0n74/TwVodNoAdsJCed
// @version      1.1.14
// @description  Block Twitch ads + watch sub-only VODs (with unmute)
// @updateURL    https://raw.githubusercontent.com/Endymi0n74/TwVodNoAdsJCed/master/combined/twitch-combined.user.js
// @downloadURL  https://raw.githubusercontent.com/Endymi0n74/TwVodNoAdsJCed/master/combined/twitch-combined.user.js
// @author       Endymi0n74
// @match        *://*.twitch.tv/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==
(function() {
    'use strict';


// === core/globals.js ===

/* globals window, document, localStorage, location, console */

/**
 * Variables globales partagées entre tous les modules.
 * Déclarées en premier pour éviter les erreurs de référence temporelle (TDZ)
 * liées à l'ordre de concaténation des modules.
 */

/** @type {Array<Function>} Liste des workers Twitch interceptés. */
const twitchWorkers = [];

/**
 * État du stripping de publicités (mis à jour par le worker via UpdateAdBlockBanner).
 * @type {boolean}
 */
let isActivelyStrippingAds = false;

/**
 * Indique si le hook localStorage a échoué (Firefox).
 * @type {boolean}
 */
let localStorageHookFailed = false;

/**
 * Statistiques persistantes (pubs bloquées / pubs VOD bloquées / VODs débloquées).
 * @type {{adsBlocked: number, vodAdsBlocked: number, vodsUnlocked: number}}
 */
const stats = { adsBlocked: 0, vodAdsBlocked: 0, vodsUnlocked: 0 };

/**
 * Ensemble des IDs de VOD déjà débloquées (session en cours).
 * @type {Set<string>}
 */
const seenVodIds = new Set();

/**
 * Kill-switch pour le blocage de pubs.
 * @type {boolean}
 */
let tnsAdsEnabled = localStorage.getItem('twitchnosub-ads') !== 'false';

/**
 * Kill-switch pour le bypass VOD sub-only.
 * @type {boolean}
 */
let tnsVodsEnabled = localStorage.getItem('twitchnosub-vods') !== 'false';

/**
 * État global du script (ON/OFF via le bouton header).
 * @type {boolean}
 */
let isEnabled = localStorage.getItem('twitchnosub-enabled') !== 'false';

/**
 * Mode diagnostic VOD (capture des playlists VOD et marqueurs pub).
 * Activé via le panneau stats ou `tnsDiag.enable()` ; persisté dans localStorage.
 * @type {boolean}
 */
let tnsDiagEnabled = localStorage.getItem('twitchnosub-diag') === 'true';

/**
 * Référence au player pour la surveillance du buffering.
 * @type {Object|null}
 */
let playerForMonitoringBuffering = null;

/**
 * État du buffering du player.
 * @type {Object}
 */
const playerBufferState = {
    channelName: null,
    hasStreamStarted: false,
    position: 0,
    bufferedPosition: 0,
    bufferDuration: 0,
    numSame: 0,
    lastFixTime: 0,
    lastReloadAt: 0,
    isLive: true
};

/**
 * État de la récupération d'erreur player (overlay #1000/#2000/#3000/#4000).
 * @type {{firstSeenAt: number, logged: boolean, recoveries: Array<number>, gaveUpAt: number}}
 */
const playerErrorState = {
    firstSeenAt: 0,
    logged: false,
    recoveries: [],
    gaveUpAt: 0
};


// === fin core/globals.js ===


// === core/declareOptions.js ===

/**
 * Déclare les options par défaut du script dans le scope donné (page ou worker).
 *
 * Ces options configurent le comportement du blocage de pubs, du buffering,
 * du choix des joueurs de secours, et les en-têtes GQL.
 *
 * @param {Object} scope - Objet cible (window pour le contexte page, self pour le worker)
 * @returns {void}
 *
 * @example
 * declareOptions(window);
 * declareOptions(self); // dans le worker
 */
function declareOptions(scope) {
    /** @type {string} Marqueur identifiant les segments publicitaires dans les m3u8 */
    scope.AdSignifier = 'stitched';
    /** @type {string} Client ID public de l'API Twitch */
    scope.ClientID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
    /** @type {Array<string>} Types de joueurs utilisés comme source de secours pendant les pubs */
    scope.BackupPlayerTypes = [
        'embed', //Source
        'popout', //Source
        'autoplay' //360p
        //'picture-by-picture-CACHED'//360p (-CACHED is an internal suffix and is removed)
    ];
    /** @type {string} Type de joueur de fallback quand aucun backup n'est disponible */
    scope.FallbackPlayerType = 'embed';
    /** @type {string} Type de joueur forcé pour les tokens d'accès */
    scope.ForceAccessTokenPlayerType = 'popout';
    /** @type {boolean} Si true, saute le reload du player sur les streams HEVC (2k/4k) */
    scope.SkipPlayerReloadOnHevc = false;
    /** @type {boolean} Si true, fait pause/play à chaque entrée/sortie de pub */
    scope.AlwaysReloadPlayerOnAd = false;
    /** @type {boolean} Si true, reload le player après la fin des pubs au lieu de pause/play */
    scope.ReloadPlayerAfterAd = true;
    /** @type {number} Délai minimal (ms) entre deux requêtes de reload du player */
    scope.PlayerReloadMinimalRequestsTime = 1500;
    /** @type {number} Index du joueur utilisé pour les requêtes minimales pendant le reload */
    scope.PlayerReloadMinimalRequestsPlayerIndex = 2; //autoplay
    /** @type {boolean} Si true, le reload du player a déjà été déclenché */
    scope.HasTriggeredPlayerReload = false;
    /** @type {Array} Infos des streams (indexé par nom de chaîne) */
    scope.StreamInfos = [];
    /** @type {Array} Infos des streams (indexé par URL m3u8) */
    scope.StreamInfosByUrl = [];
    /** @type {string|null} ID de périphérique GQL généré ou récupéré */
    scope.GQLDeviceID = null;
    /** @type {string|null} Version du client Twitch */
    scope.ClientVersion = null;
    /** @type {string|null} Session client Twitch */
    scope.ClientSession = null;
    /** @type {string|null} En-tête d'intégrité client Twitch */
    scope.ClientIntegrityHeader = null;
    /** @type {string|undefined} En-tête d'autorisation Twitch */
    scope.AuthorizationHeader = undefined;
    /** @type {number} Profondeur de pubs simulées (0 = aucune) */
    scope.SimulatedAdsDepth = 0;
    /** @type {boolean} Active la correction de buffering du player */
    scope.PlayerBufferingFix = true;
    /** @type {number} Fréquence de vérification du buffering (ms) */
    scope.PlayerBufferingDelay = 600;
    /** @type {number} Nombre d'états identiques avant déclenchement du fix */
    scope.PlayerBufferingSameStateCount = 3;
    /** @type {number} Délai de buffer restant (s) sous lequel on ignore la position */
    scope.PlayerBufferingDangerZone = 1;
    /** @type {boolean} Si true, fait un reload du player au lieu de pause/play pour le buffering */
    scope.PlayerBufferingDoPlayerReload = false;
    /** @type {number} Délai minimal (ms) entre deux pause/play de buffering */
    scope.PlayerBufferingMinRepeatDelay = 8000;
    /** @type {boolean} Active la vérification de pré-roll pour le buffering */
    scope.PlayerBufferingPrerollCheckEnabled = false;
    /** @type {number} Position minimale (s) avant vérification de pré-roll */
    scope.PlayerBufferingPrerollCheckOffset = 5;
    /** @type {boolean} Utilise l'API v2 pour les requêtes usher */
    scope.V2API = false;
    /** @type {boolean} Active le stripping de segments publicitaires */
    scope.IsAdStrippingEnabled = true;
    /** @type {Map<string, number>} Cache des URLs de segments publicitaires (URL → timestamp) */
    scope.AdSegmentCache = new Map();
    /** @type {boolean} Si true, tous les segments sont considérés comme des pubs */
    scope.AllSegmentsAreAdSegments = false;
}


// === fin core/declareOptions.js ===


// === core/server-time.js ===

/**
 * Extrait l'heure du serveur depuis un playlist m3u8 d'encodages.
 *
 * Selon la version de l'API (V2API), le format est soit
 * `#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="..."` (v2),
 * soit `SERVER-TIME="..."` (v1).
 *
 * @param {string} encodingsM3u8 - Contenu du playlist d'encodages m3u8
 * @returns {string|null} L'heure du serveur, ou null si non trouvée
 */
function getServerTimeFromM3u8(encodingsM3u8) {
    if (!encodingsM3u8) {
        return null;
    }
    if (V2API) {
        const matches = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
        return matches.length > 1 ? matches[1] : null;
    }
    const matches = encodingsM3u8.match('SERVER-TIME="([0-9.]+)"');
    return matches.length > 1 ? matches[1] : null;
}

/**
 * Remplace l'heure du serveur dans un playlist m3u8.
 *
 * @param {string} encodingsM3u8 - Contenu du playlist m3u8
 * @param {string|null} newServerTime - Nouvelle heure du serveur, ou null pour ne pas modifier
 * @returns {string} Le playlist avec l'heure du serveur remplacée
 */
function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
    if (V2API) {
        return newServerTime
            ? encodingsM3u8.replace(
                  /(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/,
                  `$1${newServerTime}$2`
              )
            : encodingsM3u8;
    }
    return newServerTime
        ? encodingsM3u8.replace(new RegExp('(SERVER-TIME=")[0-9.]+"'), `SERVER-TIME="${newServerTime}"`)
        : encodingsM3u8;
}


// === fin core/server-time.js ===


// === core/attributes.js ===

/**
 * Parse les attributs d'une ligne #EXT-X-STREAM-INF d'un playlist m3u8.
 *
 * Supporte les formats :
 * - `CODECS="avc1.4D001E,mp4a.40.2"` (valeur entre guillemets)
 * - `BANDWIDTH=8534030` (valeur non quotée, convertie en nombre si possible)
 * - `AUTOSELECT=YES` (valeur non quotée, laissée en chaîne)
 *
 * @param {string} str - Chaîne d'attributs (après les deux-points du #EXT-X-STREAM-INF)
 * @returns {Object} Dictionnaire clé → valeur (les valeurs numériques sont converties en Number)
 *
 * @example
 * parseAttributes('CODECS="avc1.4D001E",RESOLUTION="1920x1080",BANDWIDTH=1000')
 * // → { CODECS: 'avc1.4D001E', RESOLUTION: '1920x1080', BANDWIDTH: 1000 }
 */
function parseAttributes(str) {
    return Object.fromEntries(
        str
            .split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/)
            .filter(Boolean)
            .map((x) => {
                const idx = x.indexOf('=');
                const key = x.substring(0, idx);
                const value = x.substring(idx + 1);
                const num = Number(value);
                return [key, Number.isNaN(num) ? (value.startsWith('"') ? JSON.parse(value) : value) : num];
            })
    );
}


// === fin core/attributes.js ===


// === core/vod.js ===

/**
 * Crée un Serving-ID aléatoire de 32 caractères alphanumériques.
 *
 * Utilisé pour simuler l'en-tête #EXT-X-TWITCH-INFO des playlists VOD.
 *
 * @returns {string} Serving-ID de 32 caractères
 */
function createServingID() {
    const w = '0123456789abcdefghijklmnopqrstuvwxyz'.split('');
    let id = '';
    for (let i = 0; i < 32; i++) {
        id += w[Math.floor(Math.random() * w.length)];
    }
    return id;
}

/**
 * Vérifie qu'une qualité de playlist VOD est valide sur le CDN et détecte le codec.
 *
 * Récupère le playlist, puis s'il contient des segments .ts → codec avc1.
 * S'il contient des segments .mp4 → récupère init-0.mp4 pour détecter hev1 ou avc1.
 *
 * @param {string} playlistUrl - URL du playlist qualité sur le CDN
 * @param {Function} realFetch - Fonction fetch du contexte worker
 * @returns {Promise<{codec: string}|null>} Objet { codec } si valide, null sinon
 */
function isValidQuality(playlistUrl, realFetch) {
    return realFetch(playlistUrl, { cache: 'force-cache' }).then(function (response) {
        if (!response.ok) {
            return null;
        }
        return response.text().then(function (data) {
            if (data.includes('.ts')) {
                return { codec: 'avc1.4D001E' };
            }
            if (data.includes('.mp4')) {
                return realFetch(playlistUrl.replace('index-dvr.m3u8', 'init-0.mp4'), { cache: 'force-cache' }).then(
                    function (mp4Request) {
                        if (mp4Request.ok) {
                            return mp4Request.text().then(function (content) {
                                return { codec: content.includes('hev1') ? 'hev1.1.6.L93.B0' : 'avc1.4D001E' };
                            });
                        }
                        return { codec: 'hev1.1.6.L93.B0' };
                    }
                );
            }
            return null;
        });
    });
}

/**
 * Bypass usher 403 pour les VODs sub-only.
 *
 * Quand usher.ttvnw.net/vod/ répond 403 (VOD réservée aux abonnés),
 * construit un playlist CDN direct à partir des métadonnées GQL
 * (seekPreviewsURL révèle le chemin CDN). Méthode basée sur TwitchNoSub.
 *
 * Gère les trois types de broadcast :
 * - highlight : `{domain}/{vodSpecialID}/{quality}/highlight-{vodId}.m3u8`
 * - upload (>7j) : `{domain}/{owner}/{vodId}/{vodSpecialID}/{quality}/index-dvr.m3u8`
 * - standard : `{domain}/{vodSpecialID}/{quality}/index-dvr.m3u8`
 *
 * @param {string} url - URL usher du VOD (ex: usher.ttvnw.net/vod/{id}.m3u8)
 * @param {Function} realFetch - Fonction fetch du contexte worker
 * @returns {Promise<Response>} Playlist m3u8 généré (status 200) ou erreur (status 403)
 *
 * @example
 * const resp = await buildVodPlaylist('https://usher.ttvnw.net/vod/123456789.m3u8', fetch);
 * // status 200 avec un playlist #EXTM3U contenant les variantes de qualité
 */
function buildVodPlaylist(url, realFetch) {
    return (async function () {
        const vodId = new URL(url).pathname
            .split('/')
            .pop()
            .replace(/\.m3u8.*$/, '');
        const isUsherV2 = url.includes('/vod/v2');
        console.log('Building bypass playlist for VOD ' + vodId);
        let gqlData;
        try {
            const gqlResp = await gqlRequestWithRetry(
                {
                    query:
                        'query { video(id: "' +
                        vodId +
                        '") { broadcastType, createdAt, seekPreviewsURL, owner { login } } }'
                },
                'site'
            );
            gqlData = await gqlResp.json();
        } catch (err) {
            console.log('VOD bypass: GQL failed after retries: ' + err.message);
            return new Response('VOD bypass: GQL failed', { status: 403 });
        }
        const vodData = gqlData && gqlData.data && gqlData.data.video;
        if (!vodData || !vodData.seekPreviewsURL) {
            console.log('VOD bypass: missing metadata for ' + vodId);
            return new Response('Missing VOD metadata', { status: 403 });
        }
        const seekUrl = new URL(vodData.seekPreviewsURL);
        const domain = seekUrl.host;
        const paths = seekUrl.pathname.split('/');
        const vodSpecialID =
            paths[
                paths.findIndex(function (p) {
                    return p.includes('storyboards');
                }) - 1
            ];
        const broadcastType = vodData.broadcastType.toLowerCase();
        const created = new Date(vodData.createdAt);
        const daysSince = (new Date('2023-02-10').getTime() - created.getTime()) / (1000 * 3600 * 24);
        const defaultResolutions = {
            '160p30': { name: '160p', resolution: '284x160', frameRate: 30 },
            '360p30': { name: '360p', resolution: '640x360', frameRate: 30 },
            '480p30': { name: '480p', resolution: '854x480', frameRate: 30 },
            '720p60': { name: '720p60', resolution: '1280x720', frameRate: 60 },
            '1080p60': { name: '1080p60', resolution: '1920x1080', frameRate: 60 },
            '1440p60': { name: '1440p60', resolution: '2560x1440', frameRate: 60 },
            chunked: { name: 'chunked', resolution: 'chunked', frameRate: 60 }
        };
        let fakePlaylist =
            '#EXTM3U\n#EXT-X-TWITCH-INFO:ORIGIN="s3",B="false",REGION="EU",USER-IP="127.0.0.1",SERVING-ID="' +
            createServingID() +
            '",CLUSTER="cloudfront_vod",USER-COUNTRY="BE",MANIFEST-CLUSTER="cloudfront_vod"';
        let bitrate = 8534030;
        const resKeys = ['chunked', '1440p60', '1080p60', '720p60', '480p30', '360p30', '160p30'];
        for (let i = 0; i < resKeys.length; i++) {
            const resKey = resKeys[i];
            let playlistUrl;
            if (broadcastType === 'highlight') {
                playlistUrl = 'https://' + domain + '/' + vodSpecialID + '/' + resKey + '/highlight-' + vodId + '.m3u8';
            } else if (broadcastType === 'upload' && daysSince > 7) {
                playlistUrl =
                    'https://' +
                    domain +
                    '/' +
                    vodData.owner.login +
                    '/' +
                    vodId +
                    '/' +
                    vodSpecialID +
                    '/' +
                    resKey +
                    '/index-dvr.m3u8';
            } else {
                playlistUrl = 'https://' + domain + '/' + vodSpecialID + '/' + resKey + '/index-dvr.m3u8';
            }
            const quality = await isValidQuality(playlistUrl, realFetch);
            if (quality) {
                const resValue = defaultResolutions[resKey];
                if (isUsherV2) {
                    const variantSource = resKey == 'chunked' ? 'source' : 'transcode';
                    fakePlaylist +=
                        '\n#EXT-X-STREAM-INF:BANDWIDTH=' +
                        bitrate +
                        ',CODECS="' +
                        quality.codec +
                        ',mp4a.40.2",RESOLUTION=' +
                        resValue.resolution +
                        ',FRAME-RATE=' +
                        resValue.frameRate +
                        ',STABLE-VARIANT-ID="' +
                        resKey +
                        '",IVS-NAME="' +
                        resValue.name +
                        '",IVS-VARIANT-SOURCE="' +
                        variantSource +
                        '"\n' +
                        playlistUrl;
                } else {
                    const enabled = resKey == 'chunked' ? 'YES' : 'NO';
                    fakePlaylist +=
                        '\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="' +
                        resKey +
                        '",NAME="' +
                        resKey +
                        '",AUTOSELECT=' +
                        enabled +
                        ',DEFAULT=' +
                        enabled +
                        '\n#EXT-X-STREAM-INF:BANDWIDTH=' +
                        bitrate +
                        ',CODECS="' +
                        quality.codec +
                        ',mp4a.40.2",RESOLUTION=' +
                        resValue.resolution +
                        ',VIDEO="' +
                        resValue.name +
                        '",FRAME-RATE=' +
                        resValue.frameRate +
                        '\n' +
                        playlistUrl;
                }
                bitrate -= 100;
            }
        }
        if (!fakePlaylist.includes('#EXT-X-STREAM-INF')) {
            console.log('VOD bypass: no valid quality found for ' + vodId);
            return new Response('No valid quality found', { status: 403 });
        }
        console.log('VOD bypass: serving generated playlist for ' + vodId);
        postMessage({ key: 'VodBypassed', vodId: vodId });
        return new Response(fakePlaylist, {
            status: 200,
            headers: { 'Content-Type': 'application/vnd.apple.mpegurl' }
        });
    })();
}


// === fin core/vod.js ===


// === core/gql.js ===

/* globals ClientID, GQLDeviceID, AuthorizationHeader, ClientIntegrityHeader,
         ClientVersion, ClientSession, postTwitchWorkerMessage, pendingFetchRequests,
         gqlRequestWithRetry */

/** @type {number} Nombre maximum de tentatives pour les requêtes GQL. */
const GQL_MAX_RETRIES = 3;

/** @type {number} Délai de base (ms) pour le backoff exponentiel des requêtes GQL. */
const GQL_BASE_DELAY = 1000;

/**
 * Construit et envoie une requête GQL via le round-trip worker <-> page.
 *
 * La requête est envoyée au contexte page via postMessage (FetchRequest),
 * qui l'exécute avec window.realFetch et retourne la réponse via FetchResponse.
 * Cela permet de garder les cookies et en-têtes du navigateur.
 *
 * Génère un GQLDeviceID aléatoire si aucun n'est défini.
 *
 * @param {Object} body - Corps de la requête GQL (query, variables, extensions)
 * @param {string} playerType - Type de joueur (contexte, non utilisé directement ici)
 * @returns {Promise<Response>} Réponse GQL simulée (status, body JSON)
 * @throws {Error} Si la requête échoue après toutes les tentatives (via gqlRequestWithRetry)
 */
function gqlRequest(body, playerType) {
    if (!GQLDeviceID) {
        GQLDeviceID = '';
        const dcharacters = 'abcdefghijklmnopqrstuvwxyz0123456789';
        const dcharactersLength = dcharacters.length;
        for (let i = 0; i < 32; i++) {
            GQLDeviceID += dcharacters.charAt(Math.floor(Math.random() * dcharactersLength));
        }
    }
    let headers = {
        'Client-ID': ClientID,
        'X-Device-Id': GQLDeviceID,
        Authorization: AuthorizationHeader,
        ...(ClientIntegrityHeader && { 'Client-Integrity': ClientIntegrityHeader }),
        ...(ClientVersion && { 'Client-Version': ClientVersion }),
        ...(ClientSession && { 'Client-Session-Id': ClientSession })
    };
    return new Promise((resolve, reject) => {
        const requestId = Math.random().toString(36).substring(2, 15);
        const fetchRequest = {
            id: requestId,
            url: 'https://gql.twitch.tv/gql',
            options: {
                method: 'POST',
                body: JSON.stringify(body),
                headers
            }
        };
        pendingFetchRequests.set(requestId, {
            resolve,
            reject
        });
        postMessage({
            key: 'FetchRequest',
            value: fetchRequest
        });
    });
}

/**
 * Requête GQL avec retry (backoff exponentiel 1s/2s/4s, 3 tentatives).
 *
 * @param {Object} body - Corps de la requête GQL
 * @param {string} playerType - Type de joueur
 * @param {number} [attempt=0] - Numéro de la tentative en cours
 * @returns {Promise<Response>} Réponse GQL
 * @throws {Error} Si la requête échoue après toutes les tentatives
 */
function gqlRequestWithRetry(body, playerType, attempt) {
    attempt = attempt || 0;
    return gqlRequest(body, playerType).catch(function (err) {
        if (attempt < GQL_MAX_RETRIES - 1) {
            var delay = GQL_BASE_DELAY * Math.pow(2, attempt);
            console.log('GQL retry ' + (attempt + 1) + '/' + GQL_MAX_RETRIES + ': ' + err.message);
            return new Promise(function (r) {
                setTimeout(r, delay);
            }).then(function () {
                return gqlRequestWithRetry(body, playerType, attempt + 1);
            });
        }
        console.error('GQL failed after ' + GQL_MAX_RETRIES + ' attempts: ' + err.message);
        throw err;
    });
}


// === fin core/gql.js ===


// === core/access-token.js ===

/* globals gqlRequestWithRetry */

/**
 * Récupère le token d'accès pour la lecture d'un stream Twitch.
 *
 * Utilise la requête GQL persistée PlaybackAccessToken avec le hash
 * SHA256 connu. Le platform est 'android' pour le player 'autoplay',
 * 'web' pour les autres.
 *
 * @param {string} channelName - Nom de la chaîne Twitch
 * @param {string} playerType - Type de joueur (embed, popout, autoplay, etc.)
 * @returns {Promise<Response>} Réponse GQL contenant le token d'accès
 *
 * @example
 * const resp = await getAccessToken('nomchain', 'popout');
 * const token = await resp.json();
 * // token.data.streamPlaybackAccessToken.value
 */
function getAccessToken(channelName, playerType) {
    const body = {
        operationName: 'PlaybackAccessToken',
        variables: {
            isLive: true,
            login: channelName,
            isVod: false,
            vodID: '',
            playerType: playerType,
            platform: playerType == 'autoplay' ? 'android' : 'web'
        },
        extensions: {
            persistedQuery: {
                version: 1,
                sha256Hash: 'ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9'
            }
        }
    };
    return gqlRequestWithRetry(body, playerType);
}


// === fin core/access-token.js ===


// === core/fetch-worker.js ===

/* globals AdSegmentCache, tnsVodsEnabled, buildVodPlaylist, processM3U8, AdSignifier,
         StreamInfos, StreamInfosByUrl, V2API, ForceAccessTokenPlayerType, parseAttributes,
         getServerTimeFromM3u8, replaceServerTimeInM3u8, AlwaysReloadPlayerOnAd,
         SkipPlayerReloadOnHevc, PlayerReloadMinimalRequestsTime,
         PlayerReloadMinimalRequestsPlayerIndex, BackupPlayerTypes, FallbackPlayerType,
         getAccessToken, gqlRequestWithRetry, postMessage, HasTriggeredPlayerReload,
         ReloadPlayerAfterAd, streamInfo, IsAdStrippingEnabled, AllSegmentsAreAdSegments,
         SimulatedAdsDepth, URL, Request, XMLHttpRequest, importScripts, isVodAdHost,
         isTwitchAdProxyUrl, removeAdSlotMarkers, isM3u8Url, isVodMediaPlaylistUrl, filterVodPlaylist,
         tnsDiagEnabled, recordVodDiagPlaylist, lastVodDiagAdKey, lastVodDiagAdAt, videoCodecFamily */

/**
 * Hook du fetch à l'intérieur du Worker Twitch.
 *
 * Intercepte les requêtes m3u8, usher (VODs) et channel/hls (encodages live)
 * pour appliquer :
 * - le blocage de pubs (stripping des segments, backup player)
 * - le bypass VOD sub-only (quand usher répond 403)
 * - le dé-mute des VODs (-unmuted → -muted sur cloudfront)
 *
 * Dérivé de vaft (pixeltris/TwitchAdSolutions).
 *
 * Le hook remplace `fetch` dans le scope du worker. Les requêtes sont traitées
 * comme suit :
 *
 * 1. Segments dans AdSegmentCache → réponse vidéo vide (pub bloquée)
 * 2. usher.ttvnw.net/vod/ → si 403 et tnsVodsEnabled, buildVodPlaylist() ; sinon passthrough
 * 3. .m3u8 sur cloudfront et tnsVodsEnabled → remplace -unmuted par -muted (dé-mute)
 * 4. Playlists média VOD (IVS /v1/vod/..., index-dvr.m3u8) → dé-mute cloudfront puis,
 *    si tnsAdsEnabled, filterVodPlaylist() (marqueurs pubs retirés, segments pubs neutralisés) ;
 *    jamais processM3U8 (pas de reload/backup live). Si tnsDiagEnabled, la playlist
 *    brute et la playlist servie sont capturées (recordVodDiagPlaylist)
 * 5. .m3u8 (autres, query string tolérée ; hors master /channel/hls/) → si tnsAdsEnabled,
 *    processM3U8() (stripping pubs) ; sinon passthrough
 * 6. /channel/hls/ (hors picture-by-picture) → si tnsAdsEnabled, build des infos de stream,
 *    recherche d'un backup player sans pubs, remplacement des codecs HEVC/AV1 (2K/4K) si nécessaire
 *
 * Un traitement qui échoue sert la réponse d'origine (non modifiée) au player au lieu
 * de laisser la promesse du fetch en suspens (le stream ne démarrerait pas).
 *
 * @returns {void} Remplace window.fetch dans le scope du worker
 */
function hookWorkerFetch() {
    console.log('hookWorkerFetch (vaft)');
    const realFetch = fetch;
    // En cas d'erreur de traitement d'un playlist, sert la réponse d'origine (clone)
    // au lieu de laisser la promesse du fetch en suspens (le player resterait bloqué).
    let playlistProcessingFailures = 0;
    const servePlaylistUnmodified = function (err, response, resolve, reject) {
        if (err && err.name === 'AbortError') {
            reject(err);
            return;
        }
        playlistProcessingFailures++;
        if (playlistProcessingFailures === 1 || playlistProcessingFailures % 30 === 0) {
            console.log(
                'Playlist processing failed, served it unmodified: ' +
                    (err && err.message ? err.message : err) +
                    ' | ' +
                    playlistProcessingFailures
            );
        }
        resolve(response);
    };
    // Remplace OU ajoute un attribut d'une ligne #EXT-X-STREAM-INF (ex. AUDIO, VIDEO, SUBTITLES).
    const replaceOrAppendStreamInfAttr = function (line, key, value) {
        if (typeof value !== 'string' || !value) return line;
        const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        const next = key + '="' + escaped + '"';
        const pattern = new RegExp('(^|,)' + key + '=("[^"]*"|[^,]*)');
        return pattern.test(line) ? line.replace(pattern, '$1' + next) : line + ',' + next;
    };
    // Pubs CSAI (VOD et live) demandées depuis le worker : edge.ads.twitch.tv,
    // amazon-adsystem.com, Tungsten, scripts proxy /r/ts/. Accepte string, URL ou Request.
    const getAdCheckUrl = function (url) {
        if (typeof url === 'string') return url.trimEnd();
        if (typeof URL !== 'undefined' && url instanceof URL) return url.href;
        if (typeof Request !== 'undefined' && url instanceof Request) return url.url;
        return '';
    };
    const isBlockedAdUrl = function (url, transport) {
        if (!tnsAdsEnabled) return false;
        const adCheckUrl = getAdCheckUrl(url);
        if (!adCheckUrl) return false;
        try {
            const parsedUrl = new URL(adCheckUrl, 'https://www.twitch.tv/');
            const host = parsedUrl.hostname.toLowerCase();
            if (!isVodAdHost(host) && !isTwitchAdProxyUrl(host, parsedUrl.pathname)) {
                return false;
            }
            if (tnsDiagEnabled) {
                try {
                    const now = Date.now();
                    const key = (transport || 'fetch') + '|' + adCheckUrl;
                    if (key !== lastVodDiagAdKey || now - lastVodDiagAdAt > 2000) {
                        lastVodDiagAdKey = key;
                        lastVodDiagAdAt = now;
                        postMessage({
                            key: 'VodDiagAdRequest',
                            value: { url: adCheckUrl.slice(0, 500), time: now, transport: transport || 'fetch' }
                        });
                    }
                } catch (diagErr) {}
            }
            return true;
        } catch (err) {
            return false;
        }
    };
    const fetchVodPlaylist = function (playlistUrl, fetchArg, options) {
        return new Promise(function (resolve, reject) {
            const processAfter = async function (response) {
                if (response.status === 200) {
                    let m3u8Text = await response.text();
                    const rawM3u8Text = m3u8Text;
                    if (playlistUrl.includes('cloudfront') && tnsVodsEnabled) {
                        // TwitchNoSub trick: muted VOD segments are served under '-unmuted' names,
                        // the original-audio versions exist as '-muted' — swap to unmute VODs
                        m3u8Text = m3u8Text.replace(/-unmuted/g, '-muted');
                    }
                    if (tnsAdsEnabled) {
                        m3u8Text = filterVodPlaylist(m3u8Text, playlistUrl);
                    }
                    if (tnsDiagEnabled) {
                        try {
                            recordVodDiagPlaylist(playlistUrl, rawM3u8Text, m3u8Text);
                        } catch (diagErr) {}
                    }
                    resolve(new Response(m3u8Text));
                } else {
                    resolve(response);
                }
            };
            const send = function () {
                return realFetch(fetchArg, options).then(
                    function (response) {
                        const fallbackResponse = response.clone();
                        return processAfter(response)['catch'](function (err) {
                            servePlaylistUnmodified(err, fallbackResponse, resolve, reject);
                        });
                    },
                    function (err) {
                        reject(err);
                    }
                );
            };
            send();
        });
    };
    fetch = async function (url, options) {
        if (isBlockedAdUrl(url, 'fetch')) {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (typeof url !== 'string') {
            const nonStringUrl = getAdCheckUrl(url);
            if (nonStringUrl && isVodMediaPlaylistUrl(nonStringUrl)) {
                return fetchVodPlaylist(nonStringUrl, url, options);
            }
        }
        if (typeof url === 'string') {
            if (AdSegmentCache.has(url)) {
                return new Promise(function (resolve, reject) {
                    const send = function () {
                        return realFetch(
                            'data:video/mp4;base64,AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA',
                            options
                        )
                            .then(function (response) {
                                resolve(response);
                            })
                            ['catch'](function (err) {
                                reject(err);
                            });
                    };
                    send();
                });
            }
            url = url.trimEnd();
            if (url.includes('usher.ttvnw.net/vod/')) {
                // VOD playlist: usher returns 403 for sub-only VODs, build a direct CDN playlist instead
                return new Promise(function (resolve, reject) {
                    const processAfter = async function (response) {
                        if (response.status === 200 || !tnsVodsEnabled) {
                            // VODs désactivées : on laisse Twitch gérer (pas de bypass)
                            resolve(response);
                        } else {
                            console.log(
                                'Usher VOD request failed (' + response.status + ') — building bypass playlist'
                            );
                            resolve(await buildVodPlaylist(url, realFetch));
                        }
                    };
                    const send = function () {
                        return realFetch(url, options).then(
                            function (response) {
                                const fallbackResponse = response.clone();
                                return processAfter(response)['catch'](function (err) {
                                    servePlaylistUnmodified(err, fallbackResponse, resolve, reject);
                                });
                            },
                            function (err) {
                                reject(err);
                            }
                        );
                    };
                    send();
                });
            }
            if (isVodMediaPlaylistUrl(url)) {
                return fetchVodPlaylist(url, url, options);
            }
            // Le master live (/channel/hls/...m3u8?...) finit par .m3u8 : ne pas le
            // passer à processM3U8 (playlist média), sinon la branche master ci-dessous
            // n'est jamais atteinte et le swap HEVC/AV1 (2K/4K) n'est jamais construit.
            if (isM3u8Url(url) && !url.includes('/channel/hls/')) {
                return new Promise(function (resolve, reject) {
                    const processAfter = async function (response) {
                        if (response.status === 200) {
                            let m3u8Text = await response.text();
                            if (url.includes('cloudfront') && tnsVodsEnabled) {
                                // TwitchNoSub trick: muted VOD segments are served under '-unmuted' names,
                                // the original-audio versions exist as '-muted' — swap to unmute VODs
                                m3u8Text = m3u8Text.replace(/-unmuted/g, '-muted');
                            }
                            // Pubs désactivées : on renvoie le m3u8 brut, sans stripping.
                            // Pubs activées : stripping puis retrait des marqueurs de pub.
                            // twitch-maf-ad est toujours retiré ; stitched/quartile
                            // seulement si des segments pub ont réellement été bloqués.
                            if (tnsAdsEnabled) {
                                const processedM3U8 = await processM3U8(url, m3u8Text, realFetch);
                                const processedInfo = StreamInfosByUrl[url];
                                const includeStitched = !!(processedInfo && processedInfo.HasBlockedAdSegments);
                                resolve(new Response(removeAdSlotMarkers(processedM3U8, includeStitched)));
                            } else {
                                resolve(new Response(m3u8Text));
                            }
                        } else {
                            resolve(response);
                        }
                    };
                    const send = function () {
                        return realFetch(url, options).then(
                            function (response) {
                                const fallbackResponse = response.clone();
                                return processAfter(response)['catch'](function (err) {
                                    servePlaylistUnmodified(err, fallbackResponse, resolve, reject);
                                });
                            },
                            function (err) {
                                reject(err);
                            }
                        );
                    };
                    send();
                });
            } else if (url.includes('/channel/hls/') && !url.includes('picture-by-picture')) {
                if (!tnsAdsEnabled) {
                    // Pubs désactivées : pas de hook, Twitch joue les pubs normalement
                    return realFetch(url, options);
                }
                V2API = url.includes('/api/v2/');
                const channelName = new URL(url).pathname.match(/([^\/]+)(?=\.\w+$)/)[0];
                if (ForceAccessTokenPlayerType) {
                    // parent_domains is used to determine if the player is embeded and stripping it gets rid of fake ads
                    const tempUrl = new URL(url);
                    tempUrl.searchParams.delete('parent_domains');
                    url = tempUrl.toString();
                }
                return new Promise(function (resolve, reject) {
                    const processAfter = async function (response) {
                        if (response.status == 200) {
                            const encodingsM3u8 = await response.text();
                            const serverTime = getServerTimeFromM3u8(encodingsM3u8);
                            let streamInfo = StreamInfos[channelName];
                            if (streamInfo != null && streamInfo.EncodingsM3U8 != null) {
                                let cachedEncodingsAlive = false;
                                try {
                                    const cachedEncodingUrl = streamInfo.EncodingsM3U8.match(
                                        /^https?:\/\/\S+\.m3u8(?:\?\S*)?$/m
                                    );
                                    if (cachedEncodingUrl) {
                                        const probeResponse = await realFetch(cachedEncodingUrl[0]);
                                        cachedEncodingsAlive = probeResponse.status === 200;
                                        try {
                                            if (probeResponse.body && probeResponse.body.cancel) {
                                                probeResponse.body.cancel();
                                            }
                                        } catch (cancelErr) {}
                                    }
                                } catch (probeErr) {
                                    cachedEncodingsAlive = false;
                                }
                                if (!cachedEncodingsAlive) {
                                    // The cached encodings are dead (the stream probably restarted)
                                    streamInfo = null;
                                }
                            }
                            if (streamInfo == null || streamInfo.EncodingsM3U8 == null) {
                                // Un reload déclenché sur l'ancien flux ne doit pas bloquer
                                // le swap codec du nouveau flux (garde 8 s de processM3U8).
                                HasTriggeredPlayerReload = false;
                                StreamInfos[channelName] = streamInfo = {
                                    ChannelName: channelName,
                                    IsShowingAd: false,
                                    LastPlayerReload: 0,
                                    LastCodecSwapAttempt: 0,
                                    EncodingsM3U8: encodingsM3u8,
                                    ModifiedM3U8: null,
                                    IsUsingModifiedM3U8: false,
                                    PendingCodecSwap: false,
                                    UsherParams: new URL(url).search,
                                    RequestedAds: new Set(),
                                    Urls: [], // xxx.m3u8 -> { Resolution: "284x160", FrameRate: 30.0 }
                                    ResolutionList: [],
                                    BackupEncodingsM3U8Cache: [],
                                    ActiveBackupPlayerType: null,
                                    IsMidroll: false,
                                    IsStrippingAdSegments: false,
                                    HasBlockedAdSegments: false,
                                    NumStrippedAdSegments: 0
                                };
                                const lines = encodingsM3u8.replaceAll('\r', '').split('\n');
                                for (let i = 0; i < lines.length - 1; i++) {
                                    const nextLine = lines[i + 1] ? lines[i + 1].trim() : '';
                                    if (
                                        lines[i].startsWith('#EXT-X-STREAM-INF') &&
                                        nextLine &&
                                        !nextLine.startsWith('#') &&
                                        (nextLine.includes('.m3u8') || nextLine.includes('://'))
                                    ) {
                                        const attributes = parseAttributes(lines[i]);
                                        const resolution = attributes['RESOLUTION'];
                                        if (resolution) {
                                            const resolutionInfo = {
                                                Resolution: resolution,
                                                FrameRate: attributes['FRAME-RATE'],
                                                Codecs: attributes['CODECS'] || '',
                                                Audio: attributes['AUDIO'] || '',
                                                Video: attributes['VIDEO'] || '',
                                                Subtitles: attributes['SUBTITLES'] || '',
                                                Url: nextLine
                                            };
                                            streamInfo.Urls[nextLine] = resolutionInfo;
                                            streamInfo.ResolutionList.push(resolutionInfo);
                                        }
                                        StreamInfosByUrl[nextLine] = streamInfo;
                                    }
                                }
                                // Cibles du swap : AVC uniquement. AV1 (av0*) est un codec
                                // « enhanced » qui peut aussi rester noir comme HEVC.
                                const decodableResolutionList = streamInfo.ResolutionList.filter(
                                    (element) => videoCodecFamily(element.Codecs) === 'avc'
                                );
                                const hasEnhancedVariant = streamInfo.ResolutionList.some((element) => {
                                    const family = videoCodecFamily(element.Codecs);
                                    return family === 'hevc' || family === 'av1';
                                });
                                if (
                                    AlwaysReloadPlayerOnAd ||
                                    (decodableResolutionList.length > 0 &&
                                        hasEnhancedVariant &&
                                        !SkipPlayerReloadOnHevc)
                                ) {
                                    if (decodableResolutionList.length > 0) {
                                        for (let i = 0; i < lines.length - 1; i++) {
                                            if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                                                const resSettings = parseAttributes(
                                                    lines[i].substring(lines[i].indexOf(':') + 1)
                                                );
                                                const codecsKey = 'CODECS';
                                                const lineFamily = videoCodecFamily(resSettings[codecsKey]);
                                                if (lineFamily === 'hevc' || lineFamily === 'av1') {
                                                    const oldResolution = resSettings['RESOLUTION'];
                                                    if (typeof oldResolution !== 'string') continue;
                                                    const [targetWidth, targetHeight] = oldResolution
                                                        .split('x')
                                                        .map(Number);
                                                    if (
                                                        !Number.isFinite(targetWidth) ||
                                                        !Number.isFinite(targetHeight)
                                                    ) {
                                                        continue;
                                                    }
                                                    const targetArea = targetWidth * targetHeight;
                                                    let newResolutionInfo = null;
                                                    let closestDiff = Infinity;
                                                    for (let j = 0; j < decodableResolutionList.length; j++) {
                                                        const candidate = decodableResolutionList[j];
                                                        const [streamWidth, streamHeight] =
                                                            candidate.Resolution.split('x').map(Number);
                                                        const diff = Math.abs(streamWidth * streamHeight - targetArea);
                                                        if (diff < closestDiff) {
                                                            closestDiff = diff;
                                                            newResolutionInfo = candidate;
                                                        }
                                                    }
                                                    if (!newResolutionInfo) continue;
                                                    console.log(
                                                        'ModifiedM3U8 swap ' +
                                                            resSettings[codecsKey] +
                                                            ' to ' +
                                                            newResolutionInfo.Codecs +
                                                            ' oldRes:' +
                                                            oldResolution +
                                                            ' newRes:' +
                                                            newResolutionInfo.Resolution
                                                    );
                                                    lines[i] = lines[i].replace(
                                                        /CODECS="[^"]+"/,
                                                        `CODECS="${newResolutionInfo.Codecs}"`
                                                    );
                                                    lines[i] = replaceOrAppendStreamInfAttr(
                                                        lines[i],
                                                        'AUDIO',
                                                        newResolutionInfo.Audio
                                                    );
                                                    lines[i] = replaceOrAppendStreamInfAttr(
                                                        lines[i],
                                                        'VIDEO',
                                                        newResolutionInfo.Video
                                                    );
                                                    lines[i] = replaceOrAppendStreamInfAttr(
                                                        lines[i],
                                                        'SUBTITLES',
                                                        newResolutionInfo.Subtitles
                                                    );
                                                    lines[i + 1] = newResolutionInfo.Url + ' '.repeat(i + 1); // The stream doesn't load unless each url line is unique
                                                }
                                            }
                                        }
                                    }
                                    if (decodableResolutionList.length > 0 || AlwaysReloadPlayerOnAd) {
                                        streamInfo.ModifiedM3U8 = lines.join('\n');
                                    }
                                }
                            }
                            resolve(
                                new Response(
                                    replaceServerTimeInM3u8(
                                        streamInfo.IsUsingModifiedM3U8 || streamInfo.PendingCodecSwap
                                            ? streamInfo.ModifiedM3U8
                                            : streamInfo.EncodingsM3U8,
                                        serverTime
                                    )
                                )
                            );
                        } else {
                            resolve(response);
                        }
                    };
                    const send = function () {
                        return realFetch(url, options).then(
                            function (response) {
                                const fallbackResponse = response.clone();
                                return processAfter(response)['catch'](function (err) {
                                    servePlaylistUnmodified(err, fallbackResponse, resolve, reject);
                                });
                            },
                            function (err) {
                                reject(err);
                            }
                        );
                    };
                    send();
                });
            }
        }
        return realFetch.apply(this, arguments);
    };
    // Pubs CSAI demandées en XHR depuis le worker : redirigées vers un hôte .invalid.
    // Garde accesseur : si Twitch remplace XMLHttpRequest.prototype.open, le
    // nouveau open est ré-emballé automatiquement.
    if (
        typeof XMLHttpRequest !== 'undefined' &&
        XMLHttpRequest.prototype &&
        typeof XMLHttpRequest.prototype.open === 'function'
    ) {
        const wrapXhrOpen = function (realOpen) {
            return function (method, url) {
                if (isBlockedAdUrl(url, 'xhr')) {
                    const args = Array.prototype.slice.call(arguments);
                    args[1] = 'https://blocked-vod-ad.invalid/';
                    return realOpen.apply(this, args);
                }
                return realOpen.apply(this, arguments);
            };
        };
        let currentXhrOpen = wrapXhrOpen(XMLHttpRequest.prototype.open);
        try {
            Object.defineProperty(XMLHttpRequest.prototype, 'open', {
                configurable: true,
                enumerable: true,
                get: function () {
                    return currentXhrOpen;
                },
                set: function (fn) {
                    currentXhrOpen = typeof fn === 'function' ? wrapXhrOpen(fn) : fn;
                }
            });
        } catch (err) {
            XMLHttpRequest.prototype.open = currentXhrOpen;
        }
    }
    // Scripts pubs chargés dans le worker via importScripts : filtrés
    if (typeof importScripts === 'function') {
        const realImportScripts = importScripts;
        importScripts = function () {
            const kept = [];
            for (let i = 0; i < arguments.length; i++) {
                if (!isBlockedAdUrl(arguments[i], 'importScripts')) {
                    kept.push(arguments[i]);
                }
            }
            if (kept.length === 0) return;
            return realImportScripts.apply(this, kept);
        };
    }
}


// === fin core/fetch-worker.js ===


// === core/worker-utils.js ===

/* globals declareOptions, getAccessToken, gqlRequest, gqlRequestWithRetry, parseAttributes,
         getServerTimeFromM3u8, replaceServerTimeInM3u8, buildVodPlaylist, isValidQuality,
         createServingID, postMessage, hookWorkerFetch, streamInfo, StreamInfos, StreamInfosByUrl,
         HasTriggeredPlayerReload, V2API, SimulatedAdsDepth, AllSegmentsAreAdSegments,
         GQLDeviceID, ClientID, AuthorizationHeader, ClientIntegrityHeader, ClientVersion,
         ClientSession, tnsAdsEnabled, tnsVodsEnabled, AdSegmentCache, AdSignifier,
         IsAdStrippingEnabled, SkipPlayerReloadOnHevc, AlwaysReloadPlayerOnAd,
         PlayerReloadMinimalRequestsTime, PlayerReloadMinimalRequestsPlayerIndex,
         ForceAccessTokenPlayerType, FallbackPlayerType, BackupPlayerTypes,
         stats, saveStats, refreshStatsPanel, isVodAdHost, isTwitchAdProxyUrl,
         removeAdSlotMarkers, isM3u8Url, isVodMediaPlaylistUrl, scanVodPlaylist, filterVodPlaylist, tnsDiagEnabled,
         handleVodDiagWorkerMessage, trimDiagText, isVodAdTitle, isVodAdUri, isVodAdDaterangeLine,
         collectVodPlaylistAdInfo, recordVodDiagPlaylist */

/**
 * Sélecteurs de chaînes à détecter dans le source d'un Worker pour identifier les conflits.
 * @type {ReadonlyArray<string>}
 */
const workerStringConflicts = [
    'twitch',
    'isVariantA' // TwitchNoSub
];

/**
 * Sélecteurs de chaînes à détecter pour réinsérer les couches de prototype TwitchNoSub.
 * @type {ReadonlyArray<string>}
 */
const workerStringReinsert = [
    'isVariantA', // TwitchNoSub (prior to 0.9)
    'besuper/' // TwitchNoSub (0.9)
];

/**
 * Nettoie le prototype du Worker Twitch en supprimant les couches en conflit
 * (ex. TwitchNoSub) et en retournant la racine saine.
 *
 * Parcourt la chaîne de prototypes du Worker. Lorsqu'une couche contient un
 * marqueur de conflit, on la "saute" en reliant directement son parent à son
 * propre prototype. Les couches saines sont conservées.
 *
 * @param {Function} worker - Constructeur Worker à nettoyer
 * @returns {Function|null} Le prototype racine sain, ou null si aucun
 */
function getCleanWorker(worker) {
    /** @type {Function|null} */
    let root = null;
    /** @type {Function|null} */
    let parent = null;
    let proto = worker;
    while (proto) {
        const workerString = proto.toString();
        if (workerStringConflicts.some((x) => workerString.includes(x))) {
            if (parent !== null) {
                Object.setPrototypeOf(parent, Object.getPrototypeOf(proto));
            }
        } else {
            if (root === null) {
                root = proto;
            }
            parent = proto;
        }
        proto = Object.getPrototypeOf(proto);
    }
    return root;
}

/**
 * Retourne les couches de prototype du Worker à réinsérer (TwitchNoSub).
 *
 * @param {Function} worker - Constructeur Worker à inspecter
 * @returns {Array<Function>} Couches de prototype à réinsérer
 */
function getWorkersForReinsert(worker) {
    /** @type {Array<Function>} */
    const result = [];
    let proto = worker;
    while (proto) {
        const workerString = proto.toString();
        if (workerStringReinsert.some((x) => workerString.includes(x))) {
            result.push(proto);
        }
        proto = Object.getPrototypeOf(proto);
    }
    return result;
}

/**
 * Réinsère les couches de prototype dans l'ordre donné.
 *
 * @param {Function} worker - Constructeur Worker de base
 * @param {Array<Function>} reinsert - Couches à réinsérer, dans l'ordre
 * @returns {Function} Le dernier prototype de la chaîne réinsérée
 */
function reinsertWorkers(worker, reinsert) {
    /** @type {Function} */
    let parent = worker;
    for (let i = 0; i < reinsert.length; i++) {
        Object.setPrototypeOf(reinsert[i], parent);
        parent = reinsert[i];
    }
    return parent;
}

/**
 * Vérifie si un Worker est valide (pas en conflit irrémédiable).
 *
 * Un Worker est considéré comme invalide s'il contient un marqueur de conflit
 * ET qu'il ne contient pas de marqueur de réinsertion (ce qui signifierait
 * qu'il s'agit d'une couche TwitchNoSub qu'on doit conserver).
 *
 * @param {Function} worker - Constructeur Worker à valider
 * @returns {boolean} true si le Worker est valide
 */
function isValidWorker(worker) {
    const workerString = worker.toString();
    return (
        !workerStringConflicts.some((x) => workerString.includes(x)) ||
        workerStringReinsert.some((x) => workerString.includes(x))
    );
}

/**
 * Lit de manière synchrone le source du worker blob Twitch.
 *
 * ⚠️ Cette fonction est synchrone car elle est appelée depuis le constructeur
 * `new Worker()` de Twitch, qui est lui-même synchrone. Remplacer par `fetch`
 * asynchrone n'est pas possible ici sans restructurer profondément l'interception
 * du constructeur Worker.
 *
 * @param {string} twitchBlobUrl - URL blob du worker Twitch
 * @returns {string} Le code source JavaScript du worker
 * @throws {Error} Si la requête XHR échoue
 */
function getWasmWorkerJs(twitchBlobUrl) {
    const req = new XMLHttpRequest();
    req.open('GET', twitchBlobUrl, false);
    req.overrideMimeType('text/javascript');
    try {
        req.send();
    } catch (err) {
        throw new Error(`Impossible de charger le worker Twitch ${twitchBlobUrl}: ${err.message}`);
    }
    if (req.status !== 200) {
        throw new Error(`Échec du chargement du worker Twitch ${twitchBlobUrl}: HTTP ${req.status}`);
    }
    return req.responseText;
}

/**
 * Version asynchrone de getWasmWorkerJs utilisant fetch.
 * Disponible pour les usages futurs en dehors du constructeur Worker synchrone.
 *
 * @param {string} twitchBlobUrl - URL blob du worker Twitch
 * @returns {Promise<string>} Le code source JavaScript du worker
 */
async function getWasmWorkerJsAsync(twitchBlobUrl) {
    const res = await fetch(twitchBlobUrl);
    if (!res.ok) {
        throw new Error(`Impossible de charger le worker Twitch ${twitchBlobUrl}: ${res.status}`);
    }
    return res.text();
}

/**
 * Compte une pub live bloquée à partir d'un message `UpdateAdBlockBanner` du worker.
 *
 * Ne compte et ne loggue que si le worker confirme un blocage réel (`adBlocked`),
 * une seule fois par épisode publicitaire. Un message `hasAds: false` termine
 * l'épisode. Une pub simplement détectée (ou qui fuit) n'est jamais comptée.
 *
 * @param {Object} data - Message du worker ({ hasAds, adBlocked, ... })
 * @param {{counted: boolean}} state - État de l'épisode pour ce worker
 * @returns {boolean} true si la pub vient d'être comptée
 */
function handleAdBlockBannerMessage(data, state) {
    if (!data || !data.hasAds) {
        if (state) state.counted = false;
        return false;
    }
    if (!data.adBlocked || !state || state.counted) return false;
    state.counted = true;
    stats.adsBlocked++;
    saveStats();
    refreshStatsPanel();
    console.log('%c📺 Pub bloquée', 'color:#9146FF', '— total : ' + stats.adsBlocked);
    return true;
}

/**
 * Intercepte le constructeur window.Worker de Twitch pour injecter le hook fetch
 * dans le blob du worker. Dérivé de vaft (pixeltris/TwitchAdSolutions).
 *
 * Le nouveau Worker :
 * 1. Détecte s'il s'agit d'un worker Twitch (origine *.twitch.tv)
 * 2. Construit un blob contenant tous les hooks (fetch, m3u8, VOD bypass, etc.)
 * 3. Remplace le worker original par ce blob injecté
 * 4. Relaye les messages entre le worker et le contexte page (stats, flags, reload)
 *
 * @returns {void}
 */
function hookWindowWorker() {
    const reinsert = getWorkersForReinsert(window.Worker);
    const NewWorker = class Worker extends getCleanWorker(window.Worker) {
        /**
         * @param {string} twitchBlobUrl - URL blob du worker Twitch
         * @param {any} options - Options passées au constructeur Worker
         */
        constructor(twitchBlobUrl, options) {
            let isTwitchWorker = false;
            try {
                isTwitchWorker = new URL(twitchBlobUrl).origin.endsWith('.twitch.tv');
            } catch {}
            if (!isTwitchWorker) {
                super(twitchBlobUrl, options);
                return;
            }
            const newBlobStr = `
                const pendingFetchRequests = new Map();
                const GQL_MAX_RETRIES = ${GQL_MAX_RETRIES};
                const GQL_BASE_DELAY = ${GQL_BASE_DELAY};
                let playerReloadRequestSeq = 0;
                const pendingPlayerReloadRequests = new Map();
                ${videoCodecFamily.toString()}
                ${absolutizePlaylistUris.toString()}
                ${requestPlayerReload.toString()}
                ${handlePlayerReloadResult.toString()}
                ${stripAdSegments.toString()}
                ${getStreamUrlForResolution.toString()}
                ${processM3U8.toString()}
                ${isVodAdHost.toString()}
                ${isTwitchAdProxyUrl.toString()}
                ${removeAdSlotMarkers.toString()}
                ${isM3u8Url.toString()}
                ${isVodMediaPlaylistUrl.toString()}
                ${isVodAdDaterangeLine.toString()}
                ${isVodAdTitle.toString()}
                ${isVodAdUri.toString()}
                ${scanVodPlaylist.toString()}
                ${filterVodPlaylist.toString()}
                ${trimDiagText.toString()}
                ${collectVodPlaylistAdInfo.toString()}
                ${recordVodDiagPlaylist.toString()}
                ${hookWorkerFetch.toString()}
                ${declareOptions.toString()}
                ${getAccessToken.toString()}
                ${gqlRequest.toString()}
                ${gqlRequestWithRetry.toString()}
                ${parseAttributes.toString()}
                ${getWasmWorkerJs.toString()}
                ${getServerTimeFromM3u8.toString()}
                ${replaceServerTimeInM3u8.toString()}
                ${buildVodPlaylist.toString()}
                ${isValidQuality.toString()}
                ${createServingID.toString()}
                const workerString = getWasmWorkerJs('${twitchBlobUrl.replaceAll("'", '%27')}');
                declareOptions(self);
                GQLDeviceID = ${GQLDeviceID ? "'" + GQLDeviceID + "'" : null};
                AuthorizationHeader = ${AuthorizationHeader ? "'" + AuthorizationHeader + "'" : undefined};
                ClientIntegrityHeader = ${ClientIntegrityHeader ? "'" + ClientIntegrityHeader + "'" : null};
                ClientVersion = ${ClientVersion ? "'" + ClientVersion + "'" : null};
                ClientSession = ${ClientSession ? "'" + ClientSession + "'" : null};
                let tnsAdsEnabled = ${tnsAdsEnabled};
                let tnsVodsEnabled = ${tnsVodsEnabled};
                let tnsDiagEnabled = ${tnsDiagEnabled};
                let lastVodDiagCapture = null;
                let lastAdVodDiagCapture = null;
                let lastVodDiagSentKey = '';
                let lastVodDiagSentAt = 0;
                let lastVodDiagAdKey = '';
                let lastVodDiagAdAt = 0;
                self.addEventListener('message', function(e) {
                    if (e.data.key == 'UpdateClientVersion') {
                        ClientVersion = e.data.value;
                    } else if (e.data.key == 'UpdateClientSession') {
                        ClientSession = e.data.value;
                    } else if (e.data.key == 'UpdateClientId') {
                        ClientID = e.data.value;
                    } else if (e.data.key == 'UpdateDeviceId') {
                        GQLDeviceID = e.data.value;
                    } else if (e.data.key == 'UpdateClientIntegrityHeader') {
                        ClientIntegrityHeader = e.data.value;
                    } else if (e.data.key == 'UpdateAuthorizationHeader') {
                        AuthorizationHeader = e.data.value;
                    } else if (e.data.key == 'FetchResponse') {
                        const responseData = e.data.value;
                        if (pendingFetchRequests.has(responseData.id)) {
                            const { resolve, reject } = pendingFetchRequests.get(responseData.id);
                            pendingFetchRequests.delete(responseData.id);
                            if (responseData.error) {
                                reject(new Error(responseData.error));
                            } else {
                                const response = new Response(responseData.body, {
                                    status: responseData.status,
                                    statusText: responseData.statusText,
                                    headers: responseData.headers
                                });
                                resolve(response);
                            }
                        }
                    } else if (e.data.key == 'TriggeredPlayerReload') {
                        HasTriggeredPlayerReload = true;
                    } else if (e.data.key == 'PlayerReloadResult') {
                        handlePlayerReloadResult(e.data.requestId, e.data.reloaded === true);
                    } else if (e.data.key == 'UpdateFeatureFlags') {
                        if (e.data.value && typeof e.data.value.adsEnabled === 'boolean') { tnsAdsEnabled = e.data.value.adsEnabled; }
                        if (e.data.value && typeof e.data.value.vodsEnabled === 'boolean') { tnsVodsEnabled = e.data.value.vodsEnabled; }
                        console.log('tns flags à chaud: ads=' + tnsAdsEnabled + ' vods=' + tnsVodsEnabled);
                        postMessage({ key: 'FeatureFlagsAck', value: { adsEnabled: tnsAdsEnabled, vodsEnabled: tnsVodsEnabled } });
                    } else if (e.data.key == 'SimulateAds') {
                        SimulatedAdsDepth = e.data.value;
                        console.log('SimulatedAdsDepth: ' + SimulatedAdsDepth);
                    } else if (e.data.key == 'AllSegmentsAreAdSegments') {
                        AllSegmentsAreAdSegments = !AllSegmentsAreAdSegments;
                        console.log('AllSegmentsAreAdSegments: ' + AllSegmentsAreAdSegments);
                    } else if (e.data.key == 'UpdateDiagMode') {
                        tnsDiagEnabled = !!e.data.value;
                        if (!tnsDiagEnabled) {
                            lastVodDiagCapture = null;
                            lastAdVodDiagCapture = null;
                            lastVodDiagSentKey = '';
                        }
                        postMessage({ key: 'DiagModeAck', value: tnsDiagEnabled });
                    } else if (e.data.key == 'RequestDiagSnapshot') {
                        if (tnsDiagEnabled) {
                            postMessage({
                                key: 'VodDiagSnapshot',
                                value: { latest: lastVodDiagCapture, lastAd: lastAdVodDiagCapture }
                            });
                        }
                    }
                });
                hookWorkerFetch();
                eval(workerString);
            `;
            super(URL.createObjectURL(new Blob([newBlobStr])), options);
            twitchWorkers.push(this);
            const adBannerState = { counted: false };
            this.addEventListener('message', (e) => {
                if (e.data.key == 'UpdateAdBlockBanner') {
                    handleAdBlockBannerMessage(e.data, adBannerState);
                    updateAdblockBanner(e.data);
                } else if (e.data.key == 'VodBypassed') {
                    if (e.data.vodId) {
                        if (seenVodIds.has(e.data.vodId)) {
                            return;
                        }
                        seenVodIds.add(e.data.vodId);
                    }
                    stats.vodsUnlocked++;
                    saveStats();
                    refreshStatsPanel();
                    console.log('%c🎬 VOD sub-only débloquée', 'color:#9146FF', '— total : ' + stats.vodsUnlocked);
                } else if (e.data.key == 'FeatureFlagsAck') {
                    console.log(
                        '%c✅ Flags appliqués dans le worker: pubs=' +
                            (e.data.value.adsEnabled ? 'ON' : 'OFF') +
                            ' · VODs=' +
                            (e.data.value.vodsEnabled ? 'ON' : 'OFF'),
                        'color:#9146FF'
                    );
                } else if (e.data.key == 'PauseResumePlayer') {
                    doTwitchPlayerTask(true, false);
                } else if (e.data.key == 'ReloadPlayer') {
                    let reloaded = false;
                    try {
                        reloaded = doTwitchPlayerTask(false, true, e.data.kind) === true;
                    } catch (reloadErr) {
                        console.log(
                            'Player reload failed: ' + (reloadErr && reloadErr.message ? reloadErr.message : reloadErr)
                        );
                    }
                    if (e.data.requestId) {
                        this.postMessage({
                            key: 'PlayerReloadResult',
                            requestId: e.data.requestId,
                            reloaded: reloaded
                        });
                    }
                } else if (
                    e.data.key == 'VodDiagPlaylist' ||
                    e.data.key == 'VodDiagAdRequest' ||
                    e.data.key == 'VodDiagSnapshot'
                ) {
                    try {
                        handleVodDiagWorkerMessage(e.data);
                    } catch (diagErr) {}
                }
            });
            this.addEventListener('message', async (event) => {
                if (event.data.key == 'FetchRequest') {
                    const fetchRequest = event.data.value;
                    const responseData = await handleWorkerFetchRequest(fetchRequest);
                    this.postMessage({
                        key: 'FetchResponse',
                        value: responseData
                    });
                }
            });
        }
    };
    let workerInstance = reinsertWorkers(NewWorker, reinsert);
    Object.defineProperty(window, 'Worker', {
        get: function () {
            return workerInstance;
        },
        set: function (value) {
            if (isValidWorker(value)) {
                workerInstance = value;
            } else {
                console.log('Attempt to set twitch worker denied');
            }
        }
    });
}


// === fin core/worker-utils.js ===


// === core/ads.js ===

/* globals StreamInfosByUrl, streamInfo, HasTriggeredPlayerReload, postMessage,
         SimulatedAdsDepth, IsAdStrippingEnabled, SkipPlayerReloadOnHevc,
         AlwaysReloadPlayerOnAd, AdSignifier, PlayerReloadMinimalRequestsTime,
         PlayerReloadMinimalRequestsPlayerIndex, BackupPlayerTypes, FallbackPlayerType,
         ForceAccessTokenPlayerType, V2API, getAccessToken, realFetch, gqlRequestWithRetry,
         parseAttributes, getServerTimeFromM3u8, replaceServerTimeInM3u8, AdSegmentCache,
         AllSegmentsAreAdSegments, tnsAdsEnabled, tnsDiagEnabled, lastVodDiagCapture,
         lastAdVodDiagCapture, lastVodDiagSentKey, lastVodDiagSentAt */

/**
 * Supprime les segments publicitaires d'un playlist m3u8.
 *
 * ⚠️ Cette fonction ne retire pas physiquement les lignes de segments du texte
 * retourné. Elle ajoute les URLs des segments pubs à AdSegmentCache et incrémente
 * le compteur. La suppression effective est faite par le hook fetch (qui retourne
 * une réponse vidéo vide pour les URLs en cache).
 *
 * @param {string} textStr - Contenu du playlist m3u8
 * @param {boolean} stripAllSegments - Si true, tous les segments sont considérés comme pubs
 * @param {Object} streamInfo - Informations du stream (compteurs, flags)
 * @returns {string} Le playlist m3u8 (lignes PREFETCH vidées si des pubs détectées)
 */
function stripAdSegments(textStr, stripAllSegments, streamInfo) {
    let hasStrippedAdSegments = false;
    let hasBlockedAdSegments = false;
    const lines = textStr.replaceAll('\r', '').split('\n');
    const newAdUrl = 'https://twitch.tv';
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        line = line
            .replaceAll(/(X-TV-TWITCH-AD-URL=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`)
            .replaceAll(/(X-TV-TWITCH-AD-CLICK-TRACKING-URL=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`);
        if (
            i < lines.length - 1 &&
            line.startsWith('#EXTINF') &&
            (!line.includes(',live') || stripAllSegments || AllSegmentsAreAdSegments)
        ) {
            const segmentUrl = lines[i + 1];
            if (!AdSegmentCache.has(segmentUrl)) {
                streamInfo.NumStrippedAdSegments++;
            }
            AdSegmentCache.set(segmentUrl, Date.now());
            hasStrippedAdSegments = true;
            hasBlockedAdSegments = true;
        }
        if (line.includes(AdSignifier)) {
            hasStrippedAdSegments = true;
        }
    }
    if (hasStrippedAdSegments) {
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                lines[i] = '';
            }
        }
    } else {
        streamInfo.NumStrippedAdSegments = 0;
    }
    streamInfo.IsStrippingAdSegments = hasStrippedAdSegments;
    streamInfo.HasBlockedAdSegments = hasBlockedAdSegments;
    AdSegmentCache.forEach((value, key, map) => {
        if (value < Date.now() - 120000) {
            map.delete(key);
        }
    });
    return lines.join('\n');
}

/**
 * Retourne la famille du codec vidéo d'un attribut CODECS de playlist m3u8.
 *
 * Analyse chaque entrée séparée par une virgule (le codec vidéo n'est pas
 * toujours en premier) et retourne `unknown` si CODECS est absent ou inconnu,
 * sans jamais lever d'exception.
 *
 * @param {string} codecs - Attribut CODECS (ex. `hev1.1.6.L150.90.0.0.0.0.0,mp4a.40.2`)
 * @returns {'avc'|'hevc'|'av1'|'unknown'} Famille du codec vidéo
 */
function videoCodecFamily(codecs) {
    if (!codecs) return 'unknown';
    const parts = String(codecs).toLowerCase().split(',');
    for (let i = 0; i < parts.length; i++) {
        const c = parts[i].trim();
        if (c.startsWith('avc')) return 'avc';
        if (c.startsWith('hev') || c.startsWith('hvc')) return 'hevc';
        if (c.startsWith('av0')) return 'av1';
    }
    return 'unknown';
}

/**
 * Résout les URIs relatives d'un playlist (segments et attributs `URI="..."`)
 * par rapport à l'URL de base du playlist.
 *
 * Utilisé quand un playlist média de secours est servi à la place du playlist
 * principal : ses URIs relatives doivent être résolues contre son propre hôte,
 * pas contre l'URL demandée par le player.
 *
 * @param {string} textStr - Contenu du playlist
 * @param {string} baseUrl - URL de base (URL du playlist de secours)
 * @returns {string} Playlist avec URIs absolues (inchangé si déjà absolues)
 */
function absolutizePlaylistUris(textStr, baseUrl) {
    if (typeof textStr !== 'string' || !textStr || typeof baseUrl !== 'string' || !baseUrl) return textStr;
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i;
    const resolve = (uri) => {
        if (!uri || hasScheme.test(uri)) return uri;
        try {
            return new URL(uri, baseUrl).href;
        } catch (err) {
            return uri;
        }
    };
    let rewritten = 0;
    const lines = textStr.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        if (line.charCodeAt(0) === 35) {
            if (line.indexOf('URI="') === -1) continue;
            const next = line.replace(/URI="([^"]*)"/, (m, uri) => {
                const abs = resolve(uri);
                return abs === uri ? m : 'URI="' + abs + '"';
            });
            if (next !== line) {
                lines[i] = next;
                rewritten++;
            }
            continue;
        }
        const trimmed = line.trim();
        if (!trimmed) continue;
        const abs = resolve(trimmed);
        if (abs !== trimmed) {
            lines[i] = abs;
            rewritten++;
        }
    }
    return rewritten === 0 ? textStr : lines.join('\n');
}

/**
 * Retire d'un playlist média les marqueurs publicitaires Twitch.
 *
 * Twitch signale ses coupures pubs dans le m3u8 par des lignes
 * `#EXT-X-DATERANGE` :
 * - `CLASS="twitch-maf-ad"` : slot pub côté client (CSAI) — c'est lui qui
 *   déclenche l'UI pub du player (« Publicité (0:XX) », bandeau, réduction du
 *   stream) et la requête `edge.ads.twitch.tv`, même quand la requête est
 *   bloquée par ailleurs ;
 * - `CLASS="twitch-stitched-ad"` / `CLASS="twitch-ad-quartile"` : marqueurs
 *   des pubs SSAI dont les segments sont déjà blanchis par stripAdSegments.
 *   Ces deux marqueurs ne sont retirés que si `includeStitched` est true
 *   (segments pub réellement bloqués), pour ne pas masquer l'UI pub d'une
 *   coupure qui fuitirait encore.
 *
 * Les retirer du playlist servi au player empêche Twitch d'afficher son UI pub
 * et de traiter le slot comme une coupure publicitaire. Les playlists master
 * (sans #EXTINF) et les playlists sans marqueur sont retournées telles quelles.
 *
 * @param {string} textStr - Contenu du playlist m3u8
 * @param {boolean} [includeStitched=false] - Retire aussi stitched-ad / ad-quartile
 * @returns {string} Playlist sans marqueurs de pub Twitch
 */
function removeAdSlotMarkers(textStr, includeStitched) {
    if (typeof textStr !== 'string') return textStr;
    const hasMafAd = textStr.includes('twitch-maf-ad');
    const hasStitchedAd =
        !!includeStitched && (textStr.includes('twitch-stitched-ad') || textStr.includes('twitch-ad-quartile'));
    if (!hasMafAd && !hasStitchedAd) {
        return textStr;
    }
    if (!textStr.includes('#EXTINF:') || textStr.includes('#EXT-X-STREAM-INF')) {
        return textStr;
    }
    return textStr.replace(/^#EXT-X-DATERANGE:[^\r\n]*(?:\r?\n|$)/gm, function (line) {
        if (line.includes('CLASS="twitch-maf-ad"')) {
            return '';
        }
        if (
            includeStitched &&
            (line.includes('CLASS="twitch-stitched-ad"') || line.includes('CLASS="twitch-ad-quartile"'))
        ) {
            return '';
        }
        return line;
    });
}

/**
 * Indique si une URL est un playlist m3u8, même avec une query string.
 *
 * @param {string} url - URL à tester
 * @returns {boolean} true si le chemin se termine par .m3u8
 */
function isM3u8Url(url) {
    if (typeof url !== 'string') return false;
    try {
        return new URL(url, 'https://www.twitch.tv/').pathname.toLowerCase().endsWith('.m3u8');
    } catch (err) {
        return url.toLowerCase().includes('.m3u8');
    }
}

/**
 * Indique si une URL est un playlist média de VOD (replay).
 *
 * Les VOD récentes utilisent des playlists IVS `/v1/vod/<opaque>` sans
 * extension `.m3u8` ; les anciennes utilisent `index-dvr.m3u8` ou un chemin
 * `/vod/`. Les playlists master usher (`usher.ttvnw.net/vod/...`) et les
 * playlists live `/channel/hls/` sont exclues.
 *
 * @param {string} url - URL à tester
 * @returns {boolean} true si l'URL est un playlist média de VOD
 */
function isVodMediaPlaylistUrl(url) {
    if (typeof url !== 'string') return false;
    let parsed;
    try {
        parsed = new URL(url, 'https://www.twitch.tv/');
    } catch (err) {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'usher.ttvnw.net' || host.endsWith('.usher.ttvnw.net')) return false;
    if (pathname.includes('/channel/hls/') || pathname.includes('picture-by-picture')) return false;
    if (pathname.startsWith('/v1/vod/')) return true;
    if (pathname.includes('/vod/') && pathname.endsWith('.m3u8')) return true;
    if (pathname.endsWith('/index-dvr.m3u8')) return true;
    return false;
}

/**
 * Indique si une ligne `#EXT-X-DATERANGE` est un marqueur publicitaire Twitch.
 *
 * @param {string} line - Ligne du playlist
 * @returns {boolean} true si marqueur pub (stitched, quartile, maf, X-TV-TWITCH-AD)
 */
function isVodAdDaterangeLine(line) {
    return /CLASS="(?:twitch-stitched-ad|twitch-stitched[^"]*|twitch-ad-quartile|twitch-maf-ad)"|X-TV-TWITCH-AD/i.test(
        line
    );
}

/**
 * Indique si un titre de segment `#EXTINF` désigne une pub VOD
 * (Amazon, DCM, FT, titre numérique, stitched).
 *
 * @param {string} title - Titre du segment (après la virgule)
 * @returns {boolean} true si le titre est un titre pub connu
 */
function isVodAdTitle(title) {
    return /^(?:Amazon|DCM|FT\||stitched)/i.test(title) || /^\d{6,}$/.test(title);
}

/**
 * Indique si l'URI d'un segment désigne une pub VOD (adsquared, 404, processing).
 *
 * @param {string} uri - URI du segment
 * @returns {boolean} true si l'URI correspond à un segment pub
 */
function isVodAdUri(uri) {
    return /\/adsquared\/|\/_404\/|\/processing/i.test(uri);
}

/**
 * Analyse un playlist média de VOD en une seule passe (filtre + diagnostic).
 *
 * Fonction unique partagée par filterVodPlaylist (qui applique le filtre et
 * remplit AdSegmentCache) et collectVodPlaylistAdInfo (diagnostic, sans effet
 * de bord) : les critères des marqueurs et segments pub ne sont définis qu'ici,
 * le diagnostic ne peut donc pas diverger du filtre.
 *
 * Les VOD récentes sont servies par des playlists IVS `/v1/vod/...` que
 * `processM3U8` (prévu pour le live) ne traite pas. L'analyse :
 * - repère les marqueurs pub `#EXT-X-DATERANGE` (twitch-stitched-ad,
 *   twitch-maf-ad, twitch-ad-quartile, X-TV-TWITCH-AD-*) et `#EXT-X-CUE-OUT`/`CUE-IN` ;
 * - neutralise les attributs `X-TV-TWITCH-AD-*-URL` ;
 * - repère les segments pub (titres `Amazon|…`, `DCM|…`, `FT|…`, numériques,
 *   segments `/adsquared/`, `/_404/`, `/processing`, ou titre non `live`
 *   lorsqu'un marqueur `twitch-stitched` / `EXT-X-CUE-OUT` est présent) ;
 * - compte marqueurs, segments et classes DATERANGE pour le diagnostic.
 *
 * Ne référence que des variables disponibles dans le blob Worker.
 *
 * @param {string} textStr - Contenu du playlist m3u8
 * @param {string} [playlistUrl] - URL du playlist (pour résoudre les URLs relatives)
 * @param {boolean} [applyToCache=false] - true = ajoute les segments pub à AdSegmentCache (filtre)
 * @returns {{text: string, info: Object, modified: boolean, hasAdSegments: boolean, removedMarkers: number, newAdSegments: number}} Playlist filtré, résumé diagnostic et compteurs
 */
function scanVodPlaylist(textStr, playlistUrl, applyToCache) {
    const info = {
        isMediaPlaylist: false,
        hasAds: false,
        totalLines: 0,
        segmentCount: 0,
        flags: {
            hasMafMarker: false,
            hasAdAttrs: false,
            hasStitchedMarker: false,
            hasExplicitAdTitle: false,
            hasAdUriPattern: false
        },
        markerCounts: { daterangeAds: 0, cueOutIn: 0, adAttrs: 0, prefetch: 0, adSegments: 0 },
        daterangeClasses: {},
        markerLines: [],
        adSegments: [],
        signature: ''
    };
    const result = {
        text: textStr,
        info: info,
        modified: false,
        hasAdSegments: false,
        removedMarkers: 0,
        newAdSegments: 0
    };
    if (typeof textStr !== 'string' || !textStr) return result;
    const lines = textStr.replaceAll('\r', '').split('\n');
    info.totalLines = lines.length;
    info.isMediaPlaylist = textStr.includes('#EXTINF:') && !textStr.includes('#EXT-X-STREAM-INF');
    if (!info.isMediaPlaylist) return result;
    // Seul critère évalué avant la boucle (il classe les titres non « live » ; même règle pour le filtre et le diagnostic).
    // Les autres flags sont dérivés des détections de la boucle (helpers isVodAdTitle/isVodAdUri et lignes vues).
    const adBreakMarked = /twitch-stitched|EXT-X-CUE-OUT/i.test(textStr);
    info.flags.hasStitchedMarker = adBreakMarked;
    const addMarkerLine = function (line) {
        if (info.markerLines.length < 30) info.markerLines.push(line.slice(0, 400));
    };
    const out = [];
    const newAdUrl = 'https://twitch.tv';
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const hasAdAttr = rawLine.includes('X-TV-TWITCH-AD');
        const line = hasAdAttr
            ? rawLine
                  .replaceAll(/(X-TV-TWITCH-AD(?:-[A-Z]+)*-URLS?=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`)
                  .replaceAll(/(X-TV-TWITCH-AD-CLICK-TRACKING-URL=")(?:[^"]*)(")/g, `$1${newAdUrl}$2`)
            : rawLine;
        if (rawLine.includes('twitch-maf-ad')) info.flags.hasMafMarker = true;
        if (hasAdAttr) {
            info.flags.hasAdAttrs = true;
            info.markerCounts.adAttrs++;
            if (!rawLine.startsWith('#EXT-X-DATERANGE:')) addMarkerLine(rawLine);
        }
        if (line.startsWith('#EXT-X-DATERANGE:') && isVodAdDaterangeLine(line)) {
            info.markerCounts.daterangeAds++;
            const classMatch = /CLASS="([^"]+)"/.exec(rawLine);
            const cls = classMatch ? classMatch[1] : '(sans classe)';
            info.daterangeClasses[cls] = (info.daterangeClasses[cls] || 0) + 1;
            addMarkerLine(rawLine);
            result.removedMarkers++;
            continue;
        }
        if (/^#EXT-X-CUE-(?:OUT|IN)\b/i.test(line)) {
            info.markerCounts.cueOutIn++;
            addMarkerLine(rawLine);
            result.removedMarkers++;
            continue;
        }
        if (rawLine.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
            info.markerCounts.prefetch++;
        }
        if (line.startsWith('#EXTINF')) {
            info.segmentCount++;
            const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
            const uri = nextLine.trim();
            const commaIdx = line.indexOf(',');
            const title = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
            const isAdTitle = isVodAdTitle(title);
            const isAdUri = isVodAdUri(uri);
            const isAd = isAdTitle || isAdUri || (adBreakMarked && title !== '' && !/^live\b/i.test(title));
            if (isAd) {
                result.hasAdSegments = true;
                if (isAdTitle) info.flags.hasExplicitAdTitle = true;
                if (isAdUri) info.flags.hasAdUriPattern = true;
                info.markerCounts.adSegments++;
                let resolvedUri = uri;
                if (uri && playlistUrl && !/^https?:\/\//i.test(uri)) {
                    try {
                        resolvedUri = new URL(uri, playlistUrl).href;
                    } catch (err) {
                        resolvedUri = uri;
                    }
                }
                if (info.adSegments.length < 40) {
                    info.adSegments.push({
                        title: title.slice(0, 120),
                        uri: resolvedUri.slice(0, 500),
                        reason: isAdTitle ? 'titre' : isAdUri ? 'uri' : 'titre-non-live'
                    });
                }
                if (applyToCache && uri && uri.charAt(0) !== '#') {
                    let cacheUrl = uri;
                    if (!/^https?:\/\//i.test(uri) && playlistUrl) {
                        try {
                            cacheUrl = new URL(uri, playlistUrl).href;
                        } catch (err) {
                            cacheUrl = uri;
                        }
                    }
                    if (!AdSegmentCache.has(cacheUrl) && !AdSegmentCache.has(uri)) {
                        result.newAdSegments++;
                    }
                    AdSegmentCache.set(cacheUrl, Date.now());
                    if (cacheUrl !== uri) AdSegmentCache.set(uri, Date.now());
                }
            }
        }
        out.push(line);
    }
    info.hasAds = !!(
        info.markerCounts.daterangeAds ||
        info.markerCounts.cueOutIn ||
        info.markerCounts.adAttrs ||
        info.markerCounts.adSegments
    );
    info.signature = [
        info.totalLines,
        info.segmentCount,
        info.markerCounts.daterangeAds,
        info.markerCounts.cueOutIn,
        info.markerCounts.adAttrs,
        info.markerCounts.adSegments,
        info.flags.hasStitchedMarker ? 1 : 0,
        info.flags.hasMafMarker ? 1 : 0
    ].join(':');
    result.modified = result.hasAdSegments || result.removedMarkers > 0;
    if (result.modified) {
        let filteredText = out.join('\n');
        if (result.hasAdSegments) {
            filteredText = filteredText.replace(/^#EXT-X-TWITCH-PREFETCH:[^\r\n]*$/gm, '');
        }
        result.text = filteredText;
    }
    return result;
}

/**
 * Filtre un playlist média de VOD (replay) contre les pubs Twitch.
 *
 * S'appuie sur scanVodPlaylist (analyse unique partagée avec le diagnostic) :
 * - retire les marqueurs pub `#EXT-X-DATERANGE` (twitch-stitched-ad,
 *   twitch-maf-ad, twitch-ad-quartile, X-TV-TWITCH-AD-*) et `#EXT-X-CUE-OUT`/`CUE-IN`,
 *   ce qui empêche le player IVS d'afficher son UI pub et de déclencher une
 *   coupure CSAI à partir des marqueurs du playlist ;
 * - neutralise les attributs `X-TV-TWITCH-AD-*-URL` restants ;
 * - ajoute les segments pub à AdSegmentCache (le hook fetch renvoie alors un
 *   MP4 vide à leur place) et vide les lignes PREFETCH ;
 * - laisse intactes les playlists sans marqueur (cas normal) et les masters.
 *
 * Ne référence que des variables disponibles dans le blob Worker.
 *
 * @param {string} textStr - Contenu du playlist m3u8
 * @param {string} [playlistUrl] - URL du playlist (pour résoudre les URLs relatives)
 * @returns {string} Playlist filtré (inchangé si aucune pub)
 */
function filterVodPlaylist(textStr, playlistUrl) {
    if (typeof textStr !== 'string' || !textStr) return textStr;
    const scan = scanVodPlaylist(textStr, playlistUrl, true);
    if (!scan.modified) return textStr;
    if (scan.newAdSegments > 0) {
        console.log(
            '[TwVodNoAdsJCed] Pub VOD (m3u8) bloquée — ' + scan.newAdSegments + ' segment(s) pub neutralisé(s)'
        );
    }
    return scan.text;
}

/**
 * Tronque un texte capturé pour le mode diagnostic.
 *
 * @param {string} text - Texte à capturer
 * @param {number} [maxLength=400000] - Taille maximale conservée
 * @returns {string} Texte (tronqué avec un marqueur si trop long)
 */
function trimDiagText(text, maxLength) {
    if (typeof text !== 'string') return '';
    const limit = maxLength || 400000;
    if (text.length <= limit) return text;
    if (text.indexOf('\n# [diagnostic] texte tronqué') !== -1) return text;
    return text.slice(0, limit) + '\n# [diagnostic] texte tronqué (' + text.length + ' caractères au total)';
}

/**
 * Analyse un playlist VOD pour le mode diagnostic : marqueurs pub, segments
 * pub et classes DATERANGE. Simple lecture du résultat de scanVodPlaylist
 * (mêmes critères que filterVodPlaylist, sans modifier le playlist ni le cache).
 *
 * @param {string} textStr - Contenu du playlist m3u8
 * @param {string} [playlistUrl] - URL du playlist (résolution des URIs relatives)
 * @returns {Object} Résumé { isMediaPlaylist, hasAds, totalLines, segmentCount, flags, markerCounts, daterangeClasses, markerLines, adSegments, signature }
 */
function collectVodPlaylistAdInfo(textStr, playlistUrl) {
    return scanVodPlaylist(textStr, playlistUrl, false).info;
}

/**
 * Enregistre une playlist média VOD pour le mode diagnostic et prévient la
 * page si elle contient des marqueurs pub (message VodDiagPlaylist).
 *
 * Les variables `lastVodDiag*` sont déclarées dans le blob Worker
 * (worker-utils.js).
 *
 * @param {string} playlistUrl - URL du playlist
 * @param {string} rawText - Playlist brut servi par Twitch
 * @param {string} servedText - Playlist servi au player (après filtre)
 * @returns {void}
 */
function recordVodDiagPlaylist(playlistUrl, rawText, servedText) {
    if (!tnsDiagEnabled || typeof rawText !== 'string') return;
    const info = collectVodPlaylistAdInfo(rawText, playlistUrl);
    const servedIdentical = servedText === rawText;
    const capture = {
        url: playlistUrl,
        time: Date.now(),
        iso: new Date().toISOString(),
        rawText: trimDiagText(rawText),
        servedText: servedIdentical ? '' : trimDiagText(servedText),
        servedIdentical: servedIdentical,
        rawLength: rawText.length,
        servedLength: typeof servedText === 'string' ? servedText.length : 0,
        adsEnabled: tnsAdsEnabled,
        info: info
    };
    if (
        lastVodDiagCapture &&
        lastVodDiagCapture.url === playlistUrl &&
        lastVodDiagCapture.rawText === capture.rawText
    ) {
        return;
    }
    lastVodDiagCapture = capture;
    if (!info.hasAds) return;
    lastAdVodDiagCapture = capture;
    const now = Date.now();
    const key = playlistUrl + '|' + info.signature;
    const samePlaylist = lastVodDiagSentKey.indexOf(playlistUrl + '|') === 0;
    if (lastVodDiagSentKey === key && now - lastVodDiagSentAt < 10000) return;
    if (samePlaylist && now - lastVodDiagSentAt < 4000) return;
    lastVodDiagSentKey = key;
    lastVodDiagSentAt = now;
    postMessage({ key: 'VodDiagPlaylist', value: capture });
}

/**
 * Trouve l'URL du stream pour une résolution donnée dans un playlist d'encodages.
 *
 * Privilégie un variant de la même famille de codec (un variant HEVC/AV1 servi
 * à un player AVC provoque l'erreur #4000), puis le groupe VIDEO identique
 * (`chunked` = Source), puis la résolution la plus proche. Un variant sans
 * CODECS reste préféré à un variant d'une famille connue différente.
 * Accepte les URLs de variants v2 sans `.m3u8` (URLs CDN absolues).
 *
 * @param {string} encodingsM3u8 - Contenu du playlist d'encodages m3u8
 * @param {Object} resolutionInfo - { Resolution, FrameRate, Codecs, Video, Url }
 * @returns {string|null} URL du stream correspondant, ou null
 */
function getStreamUrlForResolution(encodingsM3u8, resolutionInfo) {
    if (!encodingsM3u8 || !resolutionInfo || typeof resolutionInfo.Resolution !== 'string') return null;
    const encodingsLines = encodingsM3u8.replaceAll('\r', '').split('\n');
    const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
    const targetFamily = videoCodecFamily(resolutionInfo.Codecs);
    const targetGroup = resolutionInfo.Video || '';
    let matchedResolutionUrl = null;
    let matchedFrameRate = false;
    let namedGroupUrl = null;
    let closestResolutionUrl = null;
    let closestResolutionDifference = Infinity;
    let unknownClosestUrl = null;
    let unknownClosestDifference = Infinity;
    let fallbackClosestUrl = null;
    let fallbackClosestDifference = Infinity;
    for (let i = 0; i < encodingsLines.length - 1; i++) {
        const nextLine = encodingsLines[i + 1] ? encodingsLines[i + 1].trim() : '';
        if (
            encodingsLines[i].startsWith('#EXT-X-STREAM-INF') &&
            nextLine &&
            !nextLine.startsWith('#') &&
            (nextLine.includes('.m3u8') || nextLine.includes('://'))
        ) {
            const attributes = parseAttributes(encodingsLines[i]);
            const resolution = attributes['RESOLUTION'];
            const frameRate = attributes['FRAME-RATE'];
            const family = videoCodecFamily(attributes['CODECS']);
            if (!resolution) continue;
            const [width, height] = resolution.split('x').map(Number);
            const difference = Math.abs(width * height - targetWidth * targetHeight);
            const knownSameFamily = targetFamily === 'unknown' || (family === targetFamily && family !== 'unknown');
            const unknownFamily = family === 'unknown';
            if (knownSameFamily) {
                if (targetGroup && attributes['VIDEO'] === targetGroup && !namedGroupUrl) {
                    namedGroupUrl = nextLine;
                }
                if (
                    resolution == resolutionInfo.Resolution &&
                    (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))
                ) {
                    matchedResolutionUrl = nextLine;
                    matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                    if (matchedFrameRate) {
                        return matchedResolutionUrl;
                    }
                }
                if (difference < closestResolutionDifference) {
                    closestResolutionUrl = nextLine;
                    closestResolutionDifference = difference;
                }
            } else if (unknownFamily) {
                if (difference < unknownClosestDifference) {
                    unknownClosestUrl = nextLine;
                    unknownClosestDifference = difference;
                }
            } else if (difference < fallbackClosestDifference) {
                fallbackClosestUrl = nextLine;
                fallbackClosestDifference = difference;
            }
        }
    }
    return (
        matchedResolutionUrl || namedGroupUrl || closestResolutionUrl || unknownClosestUrl || fallbackClosestUrl || null
    );
}

/**
 * Identifiant de la prochaine requête de reload du player (worker → page → worker).
 * @type {number}
 */
let playerReloadRequestSeq = 0;

/**
 * Requêtes de reload du player en attente de confirmation de la page.
 * @type {Map<string, Function>}
 */
const pendingPlayerReloadRequests = new Map();

/**
 * Demande un reload du player à la page et attend sa confirmation.
 *
 * Le worker ne bascule sur `ModifiedM3U8` et ne blanke la playlist enhanced
 * que si la page confirme avoir rechargé le player. La page répond
 * `PlayerReloadResult` avec le résultat de `doTwitchPlayerTask` ; sans réponse
 * dans le délai, la demande est considérée comme refusée.
 *
 * @param {string} reloadKind - Type de reload ('codec-swap', …)
 * @param {number} [timeoutMs=1500] - Délai maximal d'attente de la confirmation (ms)
 * @returns {Promise<boolean>} true si la page confirme le reload, false sinon
 */
function requestPlayerReload(reloadKind, timeoutMs) {
    return new Promise(function (resolve) {
        let settled = false;
        const requestId = 'reload-' + ++playerReloadRequestSeq + '-' + Date.now();
        const waitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 1500;
        let timer = null;
        const finish = function (reloaded) {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            pendingPlayerReloadRequests.delete(requestId);
            resolve(reloaded === true);
        };
        timer = setTimeout(function () {
            finish(false);
        }, waitMs);
        pendingPlayerReloadRequests.set(requestId, finish);
        postMessage({
            key: 'ReloadPlayer',
            kind: reloadKind,
            requestId: requestId
        });
    });
}

/**
 * Traite la confirmation de reload envoyée par la page (`PlayerReloadResult`).
 *
 * @param {string} requestId - Identifiant de la requête de reload
 * @param {boolean} reloaded - true si le reload a été effectué
 * @returns {void}
 */
function handlePlayerReloadResult(requestId, reloaded) {
    const finish = pendingPlayerReloadRequests.get(requestId);
    if (finish) {
        finish(reloaded === true);
    }
}

/**
 * Traite un playlist m3u8 : détection des pubs, switching vers un backup player,
 * stripping des segments publicitaires.
 *
 * Appelé par hookWorkerFetch pour chaque requête .m3u8 quand tnsAdsEnabled est true.
 *
 * @param {string} url - URL du m3u8
 * @param {string} textStr - Contenu du m3u8
 * @param {Function} realFetch - Fonction fetch du contexte worker
 * @returns {Promise<string>} Le m3u8 traité (backup player ou stripping appliqué)
 */
async function processM3U8(url, textStr, realFetch) {
    let streamInfo = StreamInfosByUrl[url];
    let adBlocked = false;
    if (!streamInfo) {
        // Midroll / playlist inconnue (URL pas encore enregistrée via /channel/hls/) :
        // on crée un contexte minimal pour permettre le stripping des segments pubs
        // même sans infos de résolution. L'objet n'est pas stocké (les tokens midroll
        // changent souvent) mais le stripping s'applique via AdSegmentCache partagé.
        streamInfo = {
            ChannelName: '',
            IsShowingAd: false,
            LastPlayerReload: 0,
            LastCodecSwapAttempt: 0,
            EncodingsM3U8: null,
            ModifiedM3U8: null,
            IsUsingModifiedM3U8: false,
            PendingCodecSwap: false,
            UsherParams: '',
            RequestedAds: new Set(),
            Urls: {},
            ResolutionList: [],
            BackupEncodingsM3U8Cache: {},
            ActiveBackupPlayerType: null,
            IsMidroll: false,
            IsStrippingAdSegments: false,
            HasBlockedAdSegments: false,
            NumStrippedAdSegments: 0,
            IsTemporary: true
        };
        // Persiste l'état pour ne pas re-poster « pub bloquée » à chaque refresh du playlist
        StreamInfosByUrl[url] = streamInfo;
    }
    if (HasTriggeredPlayerReload) {
        HasTriggeredPlayerReload = false;
        streamInfo.LastPlayerReload = Date.now();
    }
    const haveAdTags = textStr.includes(AdSignifier) || SimulatedAdsDepth > 0;
    if (haveAdTags) {
        streamInfo.IsMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
        if (!streamInfo.IsShowingAd) {
            streamInfo.IsShowingAd = true;
            postMessage({
                key: 'UpdateAdBlockBanner',
                isMidroll: streamInfo.IsMidroll,
                hasAds: streamInfo.IsShowingAd,
                isStrippingAdSegments: false,
                adBlocked: false
            });
        }
        if (!streamInfo.IsMidroll) {
            const lines = textStr.replaceAll('\r', '').split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (line.startsWith('#EXTINF') && lines.length > i + 1) {
                    if (!line.includes(',live') && !streamInfo.RequestedAds.has(lines[i + 1])) {
                        streamInfo.RequestedAds.add(lines[i + 1]);
                        fetch(lines[i + 1]).then((response) => {
                            response.blob();
                        });
                        break;
                    }
                }
            }
        }
        const currentResolution = streamInfo.Urls[url];
        const currentCodecFamily = currentResolution ? videoCodecFamily(currentResolution.Codecs) : 'unknown';
        const isEnhanced = currentCodecFamily === 'hevc' || currentCodecFamily === 'av1';
        if (currentResolution) {
            // Garde anti-boucle : ne pas re-déclencher le reload codec juste après un reload.
            const postAdReentryGuardMs = 8000;
            const recentlyReloaded =
                streamInfo.LastPlayerReload && Date.now() - streamInfo.LastPlayerReload < postAdReentryGuardMs;
            // Retente la bascule AVC 3 s après un refus (player en pause ou absent).
            const codecSwapRetryMs = 3000;
            const recentlyAttempted =
                streamInfo.LastCodecSwapAttempt && Date.now() - streamInfo.LastCodecSwapAttempt < codecSwapRetryMs;
            if (
                ((isEnhanced && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) &&
                streamInfo.ModifiedM3U8 &&
                !streamInfo.IsUsingModifiedM3U8 &&
                !recentlyReloaded &&
                !recentlyAttempted
            ) {
                streamInfo.LastCodecSwapAttempt = Date.now();
                // Pendant la confirmation, le master peut déjà servir ModifiedM3U8 au nouveau
                // player ; la playlist enhanced n'est blankée qu'après confirmation.
                streamInfo.PendingCodecSwap = true;
                let reloaded = false;
                try {
                    reloaded = await requestPlayerReload('codec-swap', 1500);
                } catch (reloadErr) {
                    console.log(
                        'Demande de reload codec-swap en erreur : ' +
                            (reloadErr && reloadErr.message ? reloadErr.message : reloadErr)
                    );
                }
                streamInfo.PendingCodecSwap = false;
                if (reloaded) {
                    streamInfo.IsUsingModifiedM3U8 = true;
                    streamInfo.LastPlayerReload = Date.now();
                    console.log(
                        'Variante ' +
                            currentCodecFamily +
                            ' (' +
                            (currentResolution.Resolution || '?') +
                            ') — rechargement du player sur les variantes AVC'
                    );
                } else {
                    console.log(
                        'Reload codec-swap non confirmé (player en pause ou absent) — playlist ' +
                            currentCodecFamily +
                            ' servie sans blankage' +
                            (isEnhanced ? ' (backup AVC désactivé)' : '')
                    );
                }
            }
            let backupPlayerType = null;
            let backupM3u8 = null;
            let backupBaseUrl = null;
            let fallbackM3u8 = null;
            let fallbackBaseUrl = null;
            let startIndex = 0;
            let isDoingMinimalRequests = false;
            if (streamInfo.LastPlayerReload > Date.now() - PlayerReloadMinimalRequestsTime) {
                startIndex = PlayerReloadMinimalRequestsPlayerIndex;
                isDoingMinimalRequests = true;
            }
            // Flux enhanced-only (aucune variante AVC dans le master) ou bascule AVC non
            // confirmée : pas de backup AVC, un player HEVC/AV1 ne peut pas décoder les
            // segments AVC (erreur #4000) et le contenu enhanced doit rester lisible.
            const allowBackup = !isEnhanced || !!streamInfo.IsUsingModifiedM3U8;
            if (!allowBackup && !streamInfo.ModifiedM3U8) {
                console.log('Flux enhanced-only sans variante AVC — backup désactivé');
            }
            for (
                let playerTypeIndex = startIndex;
                allowBackup && !backupM3u8 && playerTypeIndex < BackupPlayerTypes.length;
                playerTypeIndex++
            ) {
                const playerType = BackupPlayerTypes[playerTypeIndex];
                const realPlayerType = playerType.replace('-CACHED', '');
                const isFullyCachedPlayerType = playerType != realPlayerType;
                for (let i = 0; i < 2; i++) {
                    let isFreshM3u8 = false;
                    let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType];
                    if (!encodingsM3u8) {
                        isFreshM3u8 = true;
                        try {
                            const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, realPlayerType);
                            if (accessTokenResponse.status === 200) {
                                const accessToken = await accessTokenResponse.json();
                                const urlInfo = new URL(
                                    'https://usher.ttvnw.net/api/' +
                                        (V2API ? 'v2/' : '') +
                                        'channel/hls/' +
                                        streamInfo.ChannelName +
                                        '.m3u8' +
                                        streamInfo.UsherParams
                                );
                                urlInfo.searchParams.set('sig', accessToken.data.streamPlaybackAccessToken.signature);
                                urlInfo.searchParams.set('token', accessToken.data.streamPlaybackAccessToken.value);
                                const encodingsM3u8Response = await realFetch(urlInfo.href);
                                if (encodingsM3u8Response.status === 200) {
                                    encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[playerType] =
                                        await encodingsM3u8Response.text();
                                }
                            }
                        } catch (err) {}
                    }
                    if (encodingsM3u8) {
                        try {
                            const streamM3u8Url = getStreamUrlForResolution(encodingsM3u8, currentResolution);
                            if (!streamM3u8Url) throw new Error('no backup variant url');
                            const streamM3u8Response = await realFetch(streamM3u8Url);
                            if (streamM3u8Response.status == 200) {
                                const m3u8Text = await streamM3u8Response.text();
                                if (m3u8Text) {
                                    if (playerType == FallbackPlayerType) {
                                        fallbackM3u8 = m3u8Text;
                                        fallbackBaseUrl = streamM3u8Url;
                                    }
                                    if (
                                        (!m3u8Text.includes(AdSignifier) &&
                                            (SimulatedAdsDepth == 0 || playerTypeIndex >= SimulatedAdsDepth - 1)) ||
                                        (!fallbackM3u8 && playerTypeIndex >= BackupPlayerTypes.length - 1)
                                    ) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        backupBaseUrl = streamM3u8Url;
                                        break;
                                    }
                                    if (isFullyCachedPlayerType) {
                                        break;
                                    }
                                    if (isDoingMinimalRequests) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        backupBaseUrl = streamM3u8Url;
                                        break;
                                    }
                                }
                            }
                        } catch (err) {}
                    }
                    streamInfo.BackupEncodingsM3U8Cache[playerType] = null;
                    if (isFreshM3u8) {
                        break;
                    }
                }
            }
            if (!backupM3u8 && fallbackM3u8) {
                backupPlayerType = FallbackPlayerType;
                backupM3u8 = fallbackM3u8;
                backupBaseUrl = fallbackBaseUrl;
            }
            if (backupM3u8) {
                textStr = backupBaseUrl ? absolutizePlaylistUris(backupM3u8, backupBaseUrl) : backupM3u8;
                adBlocked = !backupM3u8.includes(AdSignifier);
                if (streamInfo.ActiveBackupPlayerType != backupPlayerType) {
                    streamInfo.ActiveBackupPlayerType = backupPlayerType;
                    console.log(`Blocking${streamInfo.IsMidroll ? ' midroll ' : ' '}ads (${backupPlayerType})`);
                }
            }
        } else {
            console.log('Ads may leak due to missing resolution info for ' + url);
        }
        const stripEnhanced = isEnhanced && streamInfo.IsUsingModifiedM3U8;
        if (IsAdStrippingEnabled || stripEnhanced) {
            textStr = stripAdSegments(textStr, stripEnhanced, streamInfo);
            if (streamInfo.HasBlockedAdSegments) {
                adBlocked = true;
            }
        }
    } else if (streamInfo.IsShowingAd) {
        console.log('Finished blocking ads');
        streamInfo.IsShowingAd = false;
        streamInfo.IsStrippingAdSegments = false;
        streamInfo.NumStrippedAdSegments = 0;
        streamInfo.ActiveBackupPlayerType = null;
        if (streamInfo.IsUsingModifiedM3U8 || ReloadPlayerAfterAd) {
            streamInfo.IsUsingModifiedM3U8 = false;
            streamInfo.LastPlayerReload = Date.now();
            postMessage({
                key: 'ReloadPlayer',
                kind: 'early'
            });
        } else {
            postMessage({
                key: 'PauseResumePlayer'
            });
        }
    }
    postMessage({
        key: 'UpdateAdBlockBanner',
        isMidroll: streamInfo.IsMidroll,
        hasAds: streamInfo.IsShowingAd,
        isStrippingAdSegments: streamInfo.IsStrippingAdSegments,
        numStrippedAdSegments: streamInfo.NumStrippedAdSegments,
        adBlocked: adBlocked
    });
    // Fin de pub sur un streamInfo temporaire : libère l'entrée (l'URL midroll ne resservira pas)
    if (streamInfo.IsTemporary && !streamInfo.IsShowingAd) {
        delete StreamInfosByUrl[url];
    }
    return textStr;
}


// === fin core/ads.js ===


// === core/player.js ===

/* globals document, console, Date, localStorage, localStorageHookFailed,
         URL, tnsAdsEnabled, PlayerBufferingFix, PlayerBufferingDelay,
         PlayerBufferingSameStateCount, PlayerBufferingMinRepeatDelay,
         PlayerBufferingDangerZone, PlayerBufferingDoPlayerReload,
         PlayerBufferingPrerollCheckEnabled, PlayerBufferingPrerollCheckOffset,
         updateAdblockBanner, postTwitchWorkerMessage, playerBufferState,
         monitorPlayerBuffering, isActivelyStrippingAds, doTwitchPlayerTask,
         playerForMonitoringBuffering, tnsDiagEnabled, reportDiagAdUi, isDiagAdElementVisible,
         playerErrorState */

/**
 * Récupère l'instance du player Twitch et son état React en parcourant l'arbre React.
 *
 * ⚠️ Cette fonction accède à des propriétés internes de React
 * (`_reactRootContainer._internalRoot.current`, `__reactContainer`) qui
 * peuvent changer à toute mise à jour de Twitch.
 *
 * @returns {{player: Object, state: Object}|null} Le player et son état, ou null
 */
function getPlayerAndState() {
    function findReactNode(root, constraint) {
        if (root.stateNode && constraint(root.stateNode)) {
            return root.stateNode;
        }
        let node = root.child;
        while (node) {
            const result = findReactNode(node, constraint);
            if (result) {
                return result;
            }
            node = node.sibling;
        }
        return null;
    }
    function findReactRootNode() {
        let reactRootNode = null;
        const rootNode = document.querySelector('#root');
        if (
            rootNode &&
            rootNode._reactRootContainer &&
            rootNode._reactRootContainer._internalRoot &&
            rootNode._reactRootContainer._internalRoot.current
        ) {
            reactRootNode = rootNode._reactRootContainer._internalRoot.current;
        }
        if (reactRootNode == null && rootNode != null) {
            const containerName = Object.keys(rootNode).find((x) => x.startsWith('__reactContainer'));
            if (containerName != null) {
                reactRootNode = rootNode[containerName];
            }
        }
        return reactRootNode;
    }
    const reactRootNode = findReactRootNode();
    if (!reactRootNode) {
        return null;
    }
    let player = findReactNode(
        reactRootNode,
        (node) => node.setPlayerActive && node.props && node.props.mediaPlayerInstance
    );
    player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
    if (player?.playerInstance) {
        player = player.playerInstance;
    }
    const playerState = findReactNode(reactRootNode, (node) => node.setSrc && node.setInitialPlaybackSettings);
    return {
        player: player,
        state: playerState
    };
}

/**
 * Effectue une action sur le player Twitch (pause/play ou reload).
 *
 * Préserve la qualité, le mute et le volume dans localStorage pendant le reload
 * (utilisé quand le hook localStorage a échoué, ex. Firefox).
 *
 * @param {boolean} isPausePlay - Si true, fait pause puis play
 * @param {boolean} isReload - Si true, recharge le player (setSrc)
 * @param {string} [reloadKind] - Type de reload ('codec-swap', 'early', 'error-recovery', …)
 * @returns {boolean} true si l'action a été effectuée, false sinon
 */
function doTwitchPlayerTask(isPausePlay, isReload, reloadKind) {
    const playerAndState = getPlayerAndState();
    if (!playerAndState) {
        console.log('Could not find react root');
        return false;
    }
    const player = playerAndState.player;
    const playerState = playerAndState.state;
    if (!player) {
        console.log('Could not find player');
        return false;
    }
    if (!playerState) {
        console.log('Could not find player state');
        return false;
    }
    const wasPaused = player.isPaused() || player.core?.paused;
    // Un player arrêté sur erreur (#4000…) est vu comme en pause : seul
    // 'error-recovery' est autorisé à remplacer un player en pause.
    if (wasPaused && !(isReload && reloadKind === 'error-recovery')) {
        if (isReload) {
            console.log('Reload request (' + (reloadKind || 'no kind') + ') ignored — player is paused');
        }
        return false;
    }
    playerBufferState.lastFixTime = Date.now();
    playerBufferState.numSame = 0;
    if (isPausePlay) {
        player.pause();
        player.play();
        return true;
    }
    if (isReload) {
        const lsKeyQuality = 'video-quality';
        const lsKeyMuted = 'video-muted';
        const lsKeyVolume = 'volume';
        let currentQualityLS = null;
        let currentMutedLS = null;
        let currentVolumeLS = null;
        try {
            currentQualityLS = localStorage.getItem(lsKeyQuality);
            currentMutedLS = localStorage.getItem(lsKeyMuted);
            currentVolumeLS = localStorage.getItem(lsKeyVolume);
            if (localStorageHookFailed && player?.core?.state) {
                localStorage.setItem(lsKeyMuted, JSON.stringify({ default: player.core.state.muted }));
                localStorage.setItem(lsKeyVolume, player.core.state.volume);
            }
            if (localStorageHookFailed && player?.core?.state?.quality?.group) {
                localStorage.setItem(lsKeyQuality, JSON.stringify({ default: player.core.state.quality.group }));
            }
        } catch {}
        playerBufferState.lastReloadAt = Date.now();
        console.log('Reloading Twitch player (hard' + (reloadKind ? ' — ' + reloadKind : '') + ')');
        playerState.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
        postTwitchWorkerMessage('TriggeredPlayerReload');
        player.play();
        if (localStorageHookFailed && (currentQualityLS || currentMutedLS || currentVolumeLS)) {
            setTimeout(() => {
                try {
                    if (currentQualityLS) {
                        localStorage.setItem(lsKeyQuality, currentQualityLS);
                    }
                    if (currentMutedLS) {
                        localStorage.setItem(lsKeyMuted, currentMutedLS);
                    }
                    if (currentVolumeLS) {
                        localStorage.setItem(lsKeyVolume, currentVolumeLS);
                    }
                } catch {}
            }, 3000);
        }
        return true;
    }
}

window.reloadTwitchPlayer = () => {
    doTwitchPlayerTask(false, true);
};

/**
 * Met à jour le bandeau « Blocking ads » affiché sur le player.
 *
 * Crée l'overlay au premier appel puis met à jour son texte et sa visibilité.
 * Adapté de vaft (pixeltris/TwitchAdSolutions).
 *
 * @param {Object} data - { hasAds, isMidroll, isStrippingAdSegments }
 * @returns {void}
 */
function updateAdblockBanner(data) {
    isActivelyStrippingAds = data.isStrippingAdSegments;
    hideTwitchAdOverlays();
    const playerRootDiv = document.querySelector('.video-player');
    if (playerRootDiv != null) {
        let adBlockDiv = null;
        adBlockDiv = playerRootDiv.querySelector('.adblock-overlay');
        if (adBlockDiv == null) {
            adBlockDiv = document.createElement('div');
            adBlockDiv.className = 'adblock-overlay';
            adBlockDiv.innerHTML =
                '<div class="player-adblock-notice" style="color: white; background-color: rgba(0, 0, 0, 0.8); position: absolute; top: 0px; left: 0px; padding: 5px;"><p></p></div>';
            adBlockDiv.style.display = 'none';
            adBlockDiv.P = adBlockDiv.querySelector('p');
            playerRootDiv.appendChild(adBlockDiv);
        }
        if (adBlockDiv != null) {
            adBlockDiv.P.textContent =
                'Blocking' +
                (data.isMidroll ? ' midroll' : '') +
                ' ads' +
                (data.isStrippingAdSegments ? ' (stripping)' : '');
            adBlockDiv.style.display = data.hasAds && playerBufferState.isLive ? 'block' : 'none';
        }
    }
}

/**
 * Indique si une URL de vidéo correspond à une pub vidéo autonome Twitch
 * (CDN Amazon Ads). Les vidéos du player principal utilisent des URLs blob:
 * et ne sont jamais concernées.
 *
 * @param {string} src - URL de la vidéo
 * @returns {boolean} true si l'URL pointe vers le CDN pub Amazon
 */
function isStandaloneAdVideoSrc(src) {
    if (!src || src.indexOf('blob:') === 0) return false;
    try {
        const host = new URL(src, document.location.href).hostname.toLowerCase();
        return host === 'media-amazon.com' || host.endsWith('.media-amazon.com');
    } catch (err) {
        return false;
    }
}

/**
 * Indique si une vidéo est une pub séparée d'après son libellé accessible
 * (ex. « Video advertisement », « This advertisement »).
 *
 * @param {Element} video - Élément <video>
 * @returns {boolean} true si le libellé désigne une pub
 */
function isStandaloneAdVideoLabel(video) {
    const label = ((video && video.getAttribute && video.getAttribute('aria-label')) || '').trim().toLowerCase();
    return (
        label === 'video advertisement' ||
        label.indexOf('this advertisement') === 0 ||
        label.indexOf('publicité') === 0 ||
        label.indexOf('annonce publicitaire') === 0
    );
}

/**
 * Masque l'UI publicitaire de Twitch et les vidéos pubs autonomes pendant que
 * le blocage des pubs est actif.
 *
 * - Bandeau/étiquette de pub, compte à rebours, carte « pause publicitaire »
 *   (ax-overlay), wrapper SDA ;
 * - <video> pubs séparées (CDN media-amazon.com ou aria-label pub), sans
 *   toucher aux vidéos blob: du player principal ;
 * - les vidéos recyclées par Twitch sont restaurées quand elles ne sont plus pubs.
 *
 * Appelée à chaque tick de monitorPlayerBuffering (600 ms) et à chaque
 * UpdateAdBlockBanner. Adapté de vaft (ryanbr/TwitchAdSolutions).
 *
 * @returns {void}
 */
function hideTwitchAdOverlays() {
    if (!tnsAdsEnabled) return;
    try {
        const adUiSelectors = [
            '[data-test-selector="sda-wrapper"]',
            '.stream-display-ad__wrapper',
            '[data-a-target="video-ad-label"]',
            '[data-a-target="video-ad-countdown"]',
            '[data-test-selector="ad-banner-default-id"]'
        ];
        for (let i = 0; i < adUiSelectors.length; i++) {
            const els = document.querySelectorAll(adUiSelectors[i]);
            for (let j = 0; j < els.length; j++) {
                if (els[j].style && els[j].style.display !== 'none') {
                    if (tnsDiagEnabled && isDiagAdElementVisible(els[j])) {
                        reportDiagAdUi('ui', adUiSelectors[i]);
                    }
                    els[j].style.setProperty('display', 'none', 'important');
                }
            }
        }
        const overlays = document.querySelectorAll('[data-a-target="ax-overlay"]');
        for (let i = 0; i < overlays.length; i++) {
            const el = overlays[i];
            const txt = ((el.textContent || '').replace(/\s+/g, ' ').trim() || '').slice(0, 240);
            if (isActivelyStrippingAds || /publicit|ad break|stick around|taking an ad|après la pub/i.test(txt)) {
                if (el.style) {
                    if (tnsDiagEnabled && el.style.display !== 'none') reportDiagAdUi('overlay', txt);
                    el.style.setProperty('display', 'none', 'important');
                }
            }
        }
        const primaryVideo =
            (playerForMonitoringBuffering &&
                playerForMonitoringBuffering.player &&
                typeof playerForMonitoringBuffering.player.getHTMLVideoElement === 'function' &&
                playerForMonitoringBuffering.player.getHTMLVideoElement()) ||
            null;
        const videos = document.getElementsByTagName('video');
        for (let i = 0; i < videos.length; i++) {
            const vid = videos[i];
            const src = vid.currentSrc || (vid.getAttribute && vid.getAttribute('src')) || '';
            const isAd =
                vid !== primaryVideo &&
                (isStandaloneAdVideoSrc(src) || (isStandaloneAdVideoLabel(vid) && !!src && src.indexOf('blob:') !== 0));
            if (isAd) {
                if (vid.dataset && vid.dataset.tnsAdHidden !== '1') {
                    if (tnsDiagEnabled) reportDiagAdUi('video', src);
                    vid.dataset.tnsAdHidden = '1';
                    vid.dataset.tnsAdPrevMuted = vid.muted ? '1' : '0';
                    vid.dataset.tnsAdPrevDisplay = (vid.style && vid.style.display) || '';
                }
                if (vid.style) vid.style.setProperty('display', 'none', 'important');
                try {
                    vid.muted = true;
                    if (!vid.paused) vid.pause();
                } catch (err) {}
            } else if (vid.dataset && vid.dataset.tnsAdHidden === '1') {
                delete vid.dataset.tnsAdHidden;
                if (vid.style) {
                    vid.style.removeProperty('display');
                    if (vid.dataset.tnsAdPrevDisplay) {
                        vid.style.display = vid.dataset.tnsAdPrevDisplay;
                    }
                }
                delete vid.dataset.tnsAdPrevDisplay;
                try {
                    vid.muted = vid.dataset.tnsAdPrevMuted === '1';
                } catch (err) {}
                delete vid.dataset.tnsAdPrevMuted;
            }
        }
    } catch (err) {}
}

/**
 * Détecte le code d'erreur player affiché par Twitch (overlay #1000/#2000/#3000/#4000).
 *
 * @returns {string|null} Code d'erreur ('4000', …) ou null
 */
function findPlayerErrorCode() {
    const root = document.querySelector('[data-a-target="video-player"]') || document.querySelector('.video-player');
    const match = root ? /(?:Error|Erreur|Fehler)\s*#([1-4]000)\b/i.exec(root.textContent || '') : null;
    return match ? match[1] : null;
}

/**
 * Décide si l'overlay d'erreur player doit déclencher un reload de récupération.
 *
 * Seulement si l'erreur est visible depuis au moins 2 s et qu'un reload du script
 * vient d'avoir lieu (60 s) ou qu'une pub est en cours. Limites : 15 s entre deux
 * tentatives, 2 tentatives par 10 minutes, puis abandon temporaire.
 *
 * @param {string|null} code - Code d'erreur détecté
 * @param {number} now - Timestamp courant (ms)
 * @param {number} errorVisibleMs - Durée d'affichage de l'erreur (ms)
 * @param {number} sinceVaftReloadMs - Temps depuis le dernier reload du script (ms)
 * @param {boolean} inAdBreak - true si une pub est en cours de blocage
 * @returns {{reload: boolean, log: string}|null} Plan d'action ou null
 */
function planPlayerErrorRecovery(code, now, errorVisibleMs, sinceVaftReloadMs, inAdBreak) {
    if (!code) return null;
    if (!(sinceVaftReloadMs <= 60000) && !inAdBreak) return null;
    if (errorVisibleMs < 2000) return null;
    const recoveries = playerErrorState.recoveries;
    while (recoveries.length > 0 && now - recoveries[0] > 600000) {
        recoveries.shift();
    }
    if (recoveries.length > 0 && now - recoveries[recoveries.length - 1] < 15000) return null;
    if (recoveries.length >= 2) {
        if (now - playerErrorState.gaveUpAt < 600000) return null;
        playerErrorState.gaveUpAt = now;
        return {
            reload: false,
            log:
                'Player error #' +
                code +
                ' toujours présent après 2 reloads de récupération en 10 min — abandon temporaire (F5 pour recharger la page)'
        };
    }
    recoveries.push(now);
    return {
        reload: true,
        log:
            'Player error #' +
            code +
            ' après un reload du script ou pendant une pub — remplacement du player (' +
            recoveries.length +
            '/2 en 10 min)'
    };
}

/**
 * Surveille l'overlay d'erreur Twitch et remplace le player si l'erreur suit un
 * reload du script (ex. swap HEVC→AVC en 2K/4K) ou survient pendant une pub.
 *
 * @returns {void}
 */
function checkPlayerErrorRecovery() {
    try {
        if (!document.querySelector) return;
        const code = findPlayerErrorCode();
        if (!code) {
            playerErrorState.firstSeenAt = 0;
            playerErrorState.logged = false;
            return;
        }
        const now = Date.now();
        if (!playerErrorState.firstSeenAt) playerErrorState.firstSeenAt = now;
        const sinceReloadMs = playerBufferState.lastReloadAt ? now - playerBufferState.lastReloadAt : Infinity;
        if (!playerErrorState.logged) {
            playerErrorState.logged = true;
            console.log(
                'Player error #' +
                    code +
                    ' affiché — dernier reload du script : ' +
                    (playerBufferState.lastReloadAt ? (sinceReloadMs / 1000).toFixed(1) + 's' : 'aucun') +
                    ', pub en cours : ' +
                    (isActivelyStrippingAds ? 'oui' : 'non')
            );
        }
        const plan = planPlayerErrorRecovery(
            code,
            now,
            now - playerErrorState.firstSeenAt,
            sinceReloadMs,
            !!isActivelyStrippingAds
        );
        if (plan) {
            console.log(plan.log);
            if (plan.reload) {
                doTwitchPlayerTask(false, true, 'error-recovery');
            }
        }
    } catch (err) {
        return;
    }
}

/**
 * Boucle de surveillance du buffering du player.
 *
 * Détecte quand le player est coincé (position et buffer qui n'évoluent plus)
 * et déclenche pause/play ou reload du player. La boucle s'arrête quand
 * tnsAdsEnabled est false et est relancée par applyFeatureFlag.
 *
 * @returns {void}
 */
function monitorPlayerBuffering() {
    if (!tnsAdsEnabled) {
        return;
    }
    hideTwitchAdOverlays();
    checkPlayerErrorRecovery();
    if (playerForMonitoringBuffering) {
        try {
            const player = playerForMonitoringBuffering.player;
            const state = playerForMonitoringBuffering.state;
            if (!player.core) {
                playerForMonitoringBuffering = null;
            } else if (
                state.props?.content?.type === 'live' &&
                !player.isPaused() &&
                !player.getHTMLVideoElement()?.ended &&
                playerBufferState.lastFixTime <= Date.now() - PlayerBufferingMinRepeatDelay &&
                !isActivelyStrippingAds
            ) {
                const m3u8Url = player.core?.state?.path;
                if (m3u8Url) {
                    const fileName = new URL(m3u8Url).pathname.split('/').pop();
                    if (fileName?.endsWith('.m3u8')) {
                        const channelName = fileName.slice(0, -5);
                        if (playerBufferState.channelName != channelName) {
                            playerBufferState.channelName = channelName;
                            playerBufferState.hasStreamStarted = false;
                            playerBufferState.numSame = 0;
                        }
                    }
                }
                if (player.getState() === 'Playing') {
                    playerBufferState.hasStreamStarted = true;
                }
                const position = player.core?.state?.position;
                const bufferedPosition = player.core?.state?.bufferedPosition;
                const bufferDuration = player.getBufferDuration();
                if (position !== undefined && bufferedPosition !== undefined) {
                    if (
                        playerBufferState.hasStreamStarted &&
                        (!PlayerBufferingPrerollCheckEnabled || position > PlayerBufferingPrerollCheckOffset) &&
                        (playerBufferState.position == position || bufferDuration < PlayerBufferingDangerZone) &&
                        playerBufferState.bufferedPosition == bufferedPosition &&
                        playerBufferState.bufferDuration >= bufferDuration &&
                        (position != 0 || bufferedPosition != 0 || bufferDuration != 0)
                    ) {
                        playerBufferState.numSame++;
                        if (playerBufferState.numSame == PlayerBufferingSameStateCount) {
                            console.log(
                                'Attempt to fix buffering position:' +
                                    playerBufferState.position +
                                    ' bufferedPosition:' +
                                    playerBufferState.bufferedPosition +
                                    ' bufferDuration:' +
                                    playerBufferState.bufferDuration
                            );
                            const isPausePlay = !PlayerBufferingDoPlayerReload;
                            const isReload = PlayerBufferingDoPlayerReload;
                            doTwitchPlayerTask(isPausePlay, isReload);
                            playerBufferState.lastFixTime = Date.now();
                            playerBufferState.numSame = 0;
                        }
                    } else {
                        playerBufferState.numSame = 0;
                    }
                    playerBufferState.position = position;
                    playerBufferState.bufferedPosition = bufferedPosition;
                    playerBufferState.bufferDuration = bufferDuration;
                } else {
                    playerBufferState.numSame = 0;
                }
            }
        } catch (err) {
            console.error('error when monitoring player for buffering: ' + err);
            playerForMonitoringBuffering = null;
        }
    }
    if (!playerForMonitoringBuffering) {
        const playerAndState = getPlayerAndState();
        if (playerAndState && playerAndState.player && playerAndState.state) {
            playerForMonitoringBuffering = {
                player: playerAndState.player,
                state: playerAndState.state
            };
        }
    }
    const isLive = playerForMonitoringBuffering?.state?.props?.content?.type === 'live';
    if (playerBufferState.isLive && !isLive) {
        updateAdblockBanner({
            hasAds: false
        });
    }
    playerBufferState.isLive = isLive;
    setTimeout(monitorPlayerBuffering, PlayerBufferingDelay);
}


// === fin core/player.js ===


// === core/fetch-hook.js ===

/* globals window, document, URL, Request, XMLHttpRequest, MutationObserver, console, GQLDeviceID, ClientID,
         AuthorizationHeader, ClientIntegrityHeader, ClientVersion, ClientSession,
         tnsAdsEnabled, ForceAccessTokenPlayerType, postTwitchWorkerMessage, realFetch,
         twitchWorkers, stats, saveStats, refreshStatsPanel, tnsDiagEnabled, recordDiagAdRequest */

/**
 * Stocke la référence au fetch d'origine avant écrasement par le hook.
 * @type {Function}
 */
window.realFetch = window.fetch;

/**
 * Compteur de requêtes publicitaires VOD bloquées (pour limiter les logs).
 * @type {number}
 */
let vodAdBlockCount = 0;

/**
 * Compteur de requêtes publicitaires CSAI bloquées hors pages VOD (live, accueil, embed live).
 * @type {number}
 */
let csaiAdBlockCount = 0;

/**
 * Hôte `.invalid` (jamais résolu) utilisé pour neutraliser les pubs vidéo.
 * @type {string}
 */
const VOD_AD_BLOCKED_URL = 'https://blocked-vod-ad.invalid/';

/**
 * Indique si un hôte appartient au circuit pub vidéo Twitch (edge.ads.twitch.tv,
 * ads.twitch.tv, Amazon Ads, CDN pub media-amazon.com, Tungsten).
 *
 * @param {string} host - Nom d'hôte en minuscules
 * @returns {boolean} true si l'hôte est un hôte publicitaire
 */
function isVodAdHost(host) {
    return (
        /(^|\.)ads\.twitch\.tv$/.test(host) ||
        /(^|\.)amazon-adsystem\.com$/.test(host) ||
        /(^|\.)media-amazon\.com$/.test(host) ||
        host.includes('tungsten')
    );
}

/**
 * Indique si une URL est un script proxy pub Twitch (`/r/ts/...`).
 *
 * @param {string} host - Nom d'hôte en minuscules
 * @param {string} pathname - Chemin de l'URL
 * @returns {boolean} true si c'est une URL pub servie par Twitch (`/r/ts`)
 */
function isTwitchAdProxyUrl(host, pathname) {
    return /(^|\.)(www\.|player\.)?twitch\.tv$/.test(host) && /^\/r\/ts(\/|$)/.test(pathname);
}

/**
 * Indique si une requête publicitaire CSAI doit être bloquée sur une page Twitch.
 *
 * Twitch sert des pubs côté client (CSAI) hors m3u8, via `edge.ads.twitch.tv`,
 * `amazon-adsystem.com` ou le circuit Amazon/Tungsten (iframe
 * `aax-eu.amazon-adsystem.com`, scripts proxy `twitch.tv/r/ts/...`, requêtes
 * `tungsten`). Ces pubs existent sur les VODs et aussi sur les lives (marqueur
 * `twitch-maf-ad`, requêtes `edge.ads.twitch.tv/ads?bp=preroll|midroll`) : le
 * blocage s'applique donc sur toutes les pages Twitch (live, VOD, player
 * embarqué), seulement si le blocage des pubs est activé (tnsAdsEnabled).
 *
 * Les requêtes bloquées sur une page VOD incrémentent `stats.vodAdsBlocked`.
 * Celles bloquées sur les autres pages (live, accueil, embed live) sont
 * seulement journalisées pour ne pas gonfler le compteur VOD.
 *
 * @param {string|URL|Request} url - URL de la requête
 * @param {string} transport - 'fetch', 'xhr', 'script' ou 'iframe' (pour les logs)
 * @param {boolean} [count=true] - false = classification seule (pas de stats ni de log)
 * @returns {boolean} true si la requête est une pub CSAI à bloquer
 */
function shouldBlockVodAdRequest(url, transport, count) {
    if (!tnsAdsEnabled) return false;
    const loc = window.location;
    let raw = '';
    if (typeof url === 'string') raw = url;
    else if (typeof URL !== 'undefined' && url instanceof URL) raw = url.href;
    else if (typeof Request !== 'undefined' && url instanceof Request) raw = url.url;
    if (!raw) return false;
    let parsed;
    try {
        parsed = new URL(raw, loc.href);
    } catch (err) {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (!isVodAdHost(host) && !isTwitchAdProxyUrl(host, parsed.pathname)) {
        return false;
    }
    if (count === false) return true;
    if (tnsDiagEnabled) {
        try {
            recordDiagAdRequest(raw, transport);
        } catch (diagErr) {}
    }
    const isVodPage =
        /^\/(videos\/\d+|[^/]+\/v\/\d+)/.test(loc.pathname) ||
        (loc.hostname === 'player.twitch.tv' && /[?&]video=v?\d+/.test(loc.search));
    if (isVodPage) {
        const n = ++vodAdBlockCount;
        stats.vodAdsBlocked++;
        saveStats();
        refreshStatsPanel();
        if (n === 1 || n % 10 === 0) {
            console.log(
                '[TwVodNoAdsJCed] Pub VOD bloquée (' +
                    transport +
                    ') #' +
                    n +
                    ' — ' +
                    host +
                    ' — total VOD : ' +
                    stats.vodAdsBlocked
            );
        }
    } else {
        const n = ++csaiAdBlockCount;
        if (n === 1 || n % 10 === 0) {
            console.log('[TwVodNoAdsJCed] Pub CSAI bloquée (' + transport + ') #' + n + ' — ' + host);
        }
    }
    return true;
}

/**
 * Hook DOM : neutralise les scripts et iframes du circuit pub vidéo CSAI
 * (VOD et live : Amazon Ads, Tungsten, scripts proxy Twitch `/r/ts/`).
 *
 * Twitch injecte ces éléments dynamiquement par plusieurs chemins :
 * - setters `src` / `setAttribute` / `setAttributeNS` / `setAttributeNode` ;
 * - insertion DOM (`appendChild`, `insertBefore`, `replaceChild`, `append`,
 *   `prepend`, `before`, `after`, `replaceWith`, `replaceChildren`,
 *   `insertAdjacentElement`) : le nœud est neutralisé avant l'insertion ;
 * - HTML injecté (`innerHTML`, `outerHTML`, `insertAdjacentHTML`,
 *   `Range.createContextualFragment`, `document.write`) : les balises
 *   `<script>` / `<iframe>` pubs sont réécrites avant parsing ;
 * - filet de sécurité : un MutationObserver neutralise tout script/iframe pub
 *   ajouté par un chemin non couvert.
 *
 * Les URLs pubs sont remplacées par un hôte `.invalid` (même méthode que le
 * hook XHR) pour que le circuit pub ne charge plus en 200.
 *
 * @returns {void}
 */
function hookVodAdsDOM() {
    if (window.__twVodAdsDOMHooked) return;
    window.__twVodAdsDOMHooked = true;

    /**
     * Retourne l'URL à charger (origine ou `.invalid` si c'est une pub).
     *
     * @param {string} url - URL demandée
     * @param {string} transport - Type d'élément ('script' | 'iframe')
     * @param {boolean} [count=true] - false = pas de stats/log (HTML inerte)
     * @returns {string} URL d'origine ou URL bloquée
     */
    function filterUrl(url, transport, count) {
        return shouldBlockVodAdRequest(url, transport, count) ? VOD_AD_BLOCKED_URL : url;
    }

    /**
     * Nom de balise en minuscules.
     *
     * @param {Element} el - Élément
     * @returns {string} Nom de balise ou ''
     */
    function getTagName(el) {
        return el && el.tagName ? String(el.tagName).toLowerCase() : '';
    }

    /**
     * Lit l'attribut `src` d'un élément (sans déclencher le getter `src`).
     *
     * @param {Element} el - Élément
     * @returns {string} URL ou ''
     */
    function getElementSrc(el) {
        if (!el) return '';
        try {
            if (typeof el.getAttribute === 'function') {
                const attr = el.getAttribute('src');
                if (attr !== null && attr !== undefined) return String(attr);
            }
        } catch (err) {}
        try {
            if (el.src !== undefined && el.src !== null) return String(el.src);
        } catch (err) {}
        return '';
    }

    /**
     * Écrit l'attribut `src` d'un élément.
     *
     * @param {Element} el - Élément
     * @param {string} value - URL à écrire
     * @returns {void}
     */
    function setElementSrc(el, value) {
        try {
            if (typeof el.setAttribute === 'function') {
                el.setAttribute('src', value);
                return;
            }
        } catch (err) {}
        try {
            el.src = value;
        } catch (err) {}
    }

    /**
     * Neutralise un script/iframe pub et tous ceux de son sous-arbre.
     *
     * @param {Node} node - Nœud à examiner
     * @returns {void}
     */
    function sanitizeElement(node) {
        if (!node) return;
        const nodeType = node.nodeType;
        if (nodeType === 1) {
            const tag = getTagName(node);
            if (tag === 'script' || tag === 'iframe') {
                const src = getElementSrc(node);
                if (src && src !== VOD_AD_BLOCKED_URL) {
                    const blocked = filterUrl(src, tag);
                    if (blocked !== src) {
                        setElementSrc(node, blocked);
                    }
                }
            }
        }
        const hasElementChildren =
            (node.firstElementChild !== undefined && node.firstElementChild !== null) ||
            (node.children && node.children.length > 0);
        if (
            (nodeType === 1 || nodeType === 9 || nodeType === 11) &&
            hasElementChildren &&
            typeof node.querySelectorAll === 'function'
        ) {
            let children = null;
            try {
                children = node.querySelectorAll('script,iframe');
            } catch (err) {}
            if (children && children.length) {
                for (let i = 0; i < children.length; i++) {
                    sanitizeElement(children[i]);
                }
            }
        }
    }

    /**
     * Réécrit l'attribut `src` pub d'une balise ouvrante `<script>` / `<iframe>`.
     *
     * @param {string} tagHtml - Balise ouvrante
     * @param {string} tagName - 'script' ou 'iframe'
     * @param {boolean} count - true = compter/logguer le blocage
     * @returns {string} Balise avec URL pub remplacée par `.invalid`
     */
    function sanitizeTagSrc(tagHtml, tagName, count) {
        const transport = tagName.toLowerCase();
        return tagHtml.replace(
            /(\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
            function (match, prefix, dq, sq, uq) {
                const rawUrl = dq !== undefined ? dq : sq !== undefined ? sq : uq;
                const decoded = rawUrl.replace(/&amp;/gi, '&');
                const blocked = filterUrl(decoded, transport, count);
                if (blocked === decoded) return match;
                return prefix + '"' + blocked + '"';
            }
        );
    }

    /**
     * Réécrit les balises `<script>` / `<iframe>` pubs d'une chaîne HTML.
     *
     * Le contenu inline des `<script>...</script>` n'est jamais modifié : seule
     * la balise ouvrante est filtrée. Les valeurs non-string (TrustedHTML) sont
     * retournées telles quelles pour ne pas casser Trusted Types.
     *
     * @param {*} html - HTML à insérer
     * @param {boolean} [count=false] - true = compter/logguer les blocages
     * @returns {*} HTML avec URLs pubs remplacées par `.invalid`
     */
    function sanitizeHtmlString(html, count) {
        if (typeof html !== 'string' || !tnsAdsEnabled) return html;
        if (!/<(script|iframe)\b/i.test(html)) return html;
        return html.replace(
            /<script\b[^>]*>[\s\S]*?<\/script\s*>|<script\b[^>]*\/>|<script\b[^>]*>|<iframe\b[^>]*>/gi,
            function (match) {
                const tagName = /^<([a-z]+)/i.exec(match)[1].toLowerCase();
                if (tagName === 'script') {
                    const openEnd = match.indexOf('>') + 1;
                    const openTag = match.slice(0, openEnd);
                    return sanitizeTagSrc(openTag, 'script', count) + match.slice(openEnd);
                }
                return sanitizeTagSrc(match, tagName, count);
            }
        );
    }

    /**
     * Remplace le setter `src` d'un prototype d'élément HTML.
     *
     * @param {Object} proto - Prototype (HTMLScriptElement / HTMLIFrameElement)
     * @param {string} transport - Type d'élément
     * @returns {void}
     */
    function wrapSrcProperty(proto, transport) {
        if (!proto) return;
        const desc = Object.getOwnPropertyDescriptor(proto, 'src');
        if (!desc || typeof desc.set !== 'function' || !desc.configurable) return;
        Object.defineProperty(proto, 'src', {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set: function (value) {
                desc.set.call(this, filterUrl(String(value), transport));
            }
        });
    }

    /**
     * Remplace le setter `innerHTML` / `outerHTML` d'un prototype.
     *
     * @param {Object} proto - Prototype (Element / ShadowRoot)
     * @param {string} prop - 'innerHTML' ou 'outerHTML'
     * @returns {void}
     */
    function wrapHtmlProperty(proto, prop) {
        if (!proto) return;
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        if (!desc || typeof desc.set !== 'function' || !desc.configurable) return;
        Object.defineProperty(proto, prop, {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set: function (value) {
                desc.set.call(this, sanitizeHtmlString(value, !!(this && this.isConnected)));
            }
        });
    }

    /**
     * Emballe une méthode d'insertion de nœuds pour neutraliser les scripts /
     * iframes pubs avant leur insertion dans le DOM.
     *
     * @param {Object} proto - Prototype portant la méthode
     * @param {string} methodName - Nom de la méthode
     * @returns {void}
     */
    function wrapInsertionMethod(proto, methodName) {
        if (!proto || typeof proto[methodName] !== 'function') return;
        const real = proto[methodName];
        if (real.__twVodAdsDomWrapped) return;
        const wrapped = function () {
            if (tnsAdsEnabled) {
                for (let i = 0; i < arguments.length; i++) {
                    const arg = arguments[i];
                    if (arg && typeof arg === 'object' && (arg.nodeType === 1 || arg.nodeType === 11)) {
                        sanitizeElement(arg);
                    }
                }
            }
            return real.apply(this, arguments);
        };
        wrapped.__twVodAdsDomWrapped = true;
        try {
            proto[methodName] = wrapped;
        } catch (err) {}
    }

    try {
        if (window.HTMLScriptElement) {
            wrapSrcProperty(window.HTMLScriptElement.prototype, 'script');
        }
        if (window.HTMLIFrameElement) {
            wrapSrcProperty(window.HTMLIFrameElement.prototype, 'iframe');
        }
        if (window.Element && window.Element.prototype) {
            const elementProto = window.Element.prototype;
            if (typeof elementProto.setAttribute === 'function') {
                const realSetAttribute = elementProto.setAttribute;
                elementProto.setAttribute = function (name, value) {
                    if (typeof name === 'string' && name.toLowerCase() === 'src') {
                        const tag = getTagName(this);
                        if (tag === 'script' || tag === 'iframe') {
                            return realSetAttribute.call(this, name, filterUrl(String(value), tag));
                        }
                    }
                    return realSetAttribute.apply(this, arguments);
                };
            }
            if (typeof elementProto.setAttributeNS === 'function') {
                const realSetAttributeNS = elementProto.setAttributeNS;
                elementProto.setAttributeNS = function (ns, name, value) {
                    if (typeof name === 'string' && name.toLowerCase() === 'src') {
                        const tag = getTagName(this);
                        if (tag === 'script' || tag === 'iframe') {
                            return realSetAttributeNS.call(this, ns, name, filterUrl(String(value), tag));
                        }
                    }
                    return realSetAttributeNS.apply(this, arguments);
                };
            }
            const wrapSetAttributeNode = function (methodName) {
                if (typeof elementProto[methodName] !== 'function') return;
                const realSetAttributeNode = elementProto[methodName];
                elementProto[methodName] = function (attr) {
                    const tag = getTagName(this);
                    if (
                        attr &&
                        (tag === 'script' || tag === 'iframe') &&
                        String(attr.name || '').toLowerCase() === 'src'
                    ) {
                        const blocked = filterUrl(String(attr.value), tag);
                        if (blocked !== attr.value) {
                            try {
                                attr.value = blocked;
                            } catch (err) {}
                        }
                    }
                    return realSetAttributeNode.apply(this, arguments);
                };
            };
            wrapSetAttributeNode('setAttributeNode');
            wrapSetAttributeNode('setAttributeNodeNS');
            wrapHtmlProperty(elementProto, 'innerHTML');
            wrapHtmlProperty(elementProto, 'outerHTML');
            if (typeof elementProto.insertAdjacentHTML === 'function') {
                const realInsertAdjacentHTML = elementProto.insertAdjacentHTML;
                elementProto.insertAdjacentHTML = function (position, text) {
                    return realInsertAdjacentHTML.call(
                        this,
                        position,
                        sanitizeHtmlString(text, !!(this && this.isConnected))
                    );
                };
            }
            if (typeof elementProto.insertAdjacentElement === 'function') {
                const realInsertAdjacentElement = elementProto.insertAdjacentElement;
                elementProto.insertAdjacentElement = function (position, element) {
                    if (tnsAdsEnabled) sanitizeElement(element);
                    return realInsertAdjacentElement.apply(this, arguments);
                };
            }
        }
        if (window.ShadowRoot && window.ShadowRoot.prototype) {
            wrapHtmlProperty(window.ShadowRoot.prototype, 'innerHTML');
        }
        const nodeProtos = [
            window.Node && window.Node.prototype,
            window.Element && window.Element.prototype,
            window.Document && window.Document.prototype,
            window.DocumentFragment && window.DocumentFragment.prototype,
            window.CharacterData && window.CharacterData.prototype
        ];
        const insertionMethods = [
            'appendChild',
            'insertBefore',
            'replaceChild',
            'append',
            'prepend',
            'before',
            'after',
            'replaceWith',
            'replaceChildren'
        ];
        for (let p = 0; p < nodeProtos.length; p++) {
            for (let m = 0; m < insertionMethods.length; m++) {
                wrapInsertionMethod(nodeProtos[p], insertionMethods[m]);
            }
        }
        if (
            window.Range &&
            window.Range.prototype &&
            typeof window.Range.prototype.createContextualFragment === 'function'
        ) {
            const realCreateContextualFragment = window.Range.prototype.createContextualFragment;
            window.Range.prototype.createContextualFragment = function (html) {
                return realCreateContextualFragment.call(this, sanitizeHtmlString(html, false));
            };
        }
        if (typeof document !== 'undefined') {
            const writeMethods = ['write', 'writeln'];
            for (let w = 0; w < writeMethods.length; w++) {
                const methodName = writeMethods[w];
                if (typeof document[methodName] !== 'function') continue;
                const realWrite = document[methodName];
                try {
                    document[methodName] = function () {
                        const args = Array.prototype.slice.call(arguments);
                        for (let i = 0; i < args.length; i++) {
                            if (typeof args[i] === 'string') {
                                args[i] = sanitizeHtmlString(args[i], true);
                            }
                        }
                        return realWrite.apply(this, args);
                    };
                } catch (err) {}
            }
        }
        if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
            const observer = new MutationObserver(function (mutations) {
                if (!tnsAdsEnabled) return;
                for (let i = 0; i < mutations.length; i++) {
                    const added = mutations[i].addedNodes;
                    for (let j = 0; j < added.length; j++) {
                        sanitizeElement(added[j]);
                    }
                }
            });
            observer.observe(document.documentElement || document, { childList: true, subtree: true });
            window.__twVodAdsDOMObserver = observer;
        }
    } catch (err) {
        console.log('[TwVodNoAdsJCed] Erreur hookVodAdsDOM: ' + err);
    }
}

/**
 * Fabrique un wrapper de XMLHttpRequest.open qui bloque les pubs VOD.
 *
 * @param {Function} realOpen - open réel (natif ou wrapper Twitch)
 * @returns {Function} open wrappé (marqueur `__twVodAdsHooked`)
 */
function wrapVodAdsXhrOpen(realOpen) {
    if (typeof realOpen !== 'function') return null;
    if (realOpen.__twVodAdsHooked) return realOpen;
    const wrappedOpen = function (method, url) {
        if (shouldBlockVodAdRequest(url, 'xhr')) {
            arguments[1] = VOD_AD_BLOCKED_URL;
        }
        return realOpen.apply(this, arguments);
    };
    wrappedOpen.__twVodAdsHooked = true;
    return wrappedOpen;
}

/**
 * Wrapper XHR actif (retourné par le garde `open`).
 * @type {Function|null}
 */
let vodAdsXhrWrappedOpen = null;

/**
 * `open` natif d'origine, conservé comme secours si `open` est supprimé ou
 * remplacé par une non-fonction.
 * @type {Function|null}
 */
let vodAdsXhrNativeOpen = null;

/**
 * Timer du garde XHR (vérifie que Twitch n'a pas remplacé `open`).
 * @type {*}
 */
let vodAdsXhrGuardTimer = null;

/**
 * Indique qu'une erreur du garde XHR a déjà été journalisée (évite le spam
 * toutes les secondes par le timer).
 * @type {boolean}
 */
let vodAdsXhrGuardFailed = false;

/**
 * Installe un garde sur `XMLHttpRequest.prototype.open` : toute réassignation
 * de `open` (Twitch remplace la méthode après le démarrage) est ré-emballée
 * automatiquement au lieu d'écraser notre hook. Si `defineProperty` échoue, le
 * wrapper est posé par assignation simple.
 *
 * @returns {void}
 */
function installVodAdsXhrGuard() {
    if (!vodAdsXhrWrappedOpen) return;
    try {
        Object.defineProperty(XMLHttpRequest.prototype, 'open', {
            configurable: true,
            enumerable: true,
            get: function () {
                return vodAdsXhrWrappedOpen;
            },
            set: function (fn) {
                if (typeof fn !== 'function') return;
                if (fn === vodAdsXhrWrappedOpen || fn.__twVodAdsHooked) {
                    vodAdsXhrWrappedOpen = fn;
                } else {
                    vodAdsXhrWrappedOpen = wrapVodAdsXhrOpen(fn);
                    console.log('[TwVodNoAdsJCed] hookVodAdsXHR réinstallé (open remplacé par Twitch)');
                }
            }
        });
        vodAdsXhrGuardFailed = false;
    } catch (err) {
        if (!vodAdsXhrGuardFailed) {
            vodAdsXhrGuardFailed = true;
            console.log('[TwVodNoAdsJCed] Erreur garde XHR: ' + err);
        }
        try {
            XMLHttpRequest.prototype.open = vodAdsXhrWrappedOpen;
        } catch (err2) {
            // open non modifiable : le wrapper ne peut pas être installé
        }
    }
}

/**
 * Vérifie que `XMLHttpRequest.prototype.open` est toujours notre wrapper et le
 * réinstalle si Twitch l'a remplacé (ex: via Object.defineProperty, qui
 * contourne le garde accesseur), ou si `open` a été supprimé / remplacé par
 * une non-fonction (retour à l'`open` natif mémorisé).
 *
 * @returns {boolean} true si le hook a été réinstallé
 */
function ensureVodAdsXhrHook() {
    const current = XMLHttpRequest.prototype.open;
    if (typeof current === 'function' && current.__twVodAdsHooked) return false;
    const base = typeof current === 'function' ? current : vodAdsXhrNativeOpen;
    const wrapped = wrapVodAdsXhrOpen(base);
    if (!wrapped) return false;
    vodAdsXhrWrappedOpen = wrapped;
    installVodAdsXhrGuard();
    console.log('[TwVodNoAdsJCed] hookVodAdsXHR réinstallé après remplacement par Twitch');
    return true;
}

/**
 * Hook XMLHttpRequest sur le contexte page pour bloquer les pubs vidéo CSAI (VOD et live).
 *
 * Twitch demande ses pubs en XHR et remplace `XMLHttpRequest.prototype.open`
 * après le démarrage du script : on redirige la requête pub vers un hôte
 * `.invalid` et on pose un garde accesseur + une vérification périodique pour
 * que le hook survive au remplacement.
 *
 * @returns {void}
 */
function hookVodAdsXHR() {
    const current = XMLHttpRequest.prototype.open;
    if (typeof current === 'function' && current.__twVodAdsHooked) {
        return;
    }
    const base = typeof current === 'function' ? current : vodAdsXhrNativeOpen;
    if (!base) return;
    if (!vodAdsXhrNativeOpen) vodAdsXhrNativeOpen = base;
    vodAdsXhrWrappedOpen = wrapVodAdsXhrOpen(base);
    if (!vodAdsXhrWrappedOpen) return;
    installVodAdsXhrGuard();
    if (!vodAdsXhrGuardTimer && typeof setInterval === 'function') {
        vodAdsXhrGuardTimer = setInterval(ensureVodAdsXhrHook, 1000);
    }
}

/**
 * Hook du fetch dans le contexte page.
 *
 * Encapsule l'assignation de window.fetch pour conserver la compatibilité
 * avec l'appel `hookFetch()` depuis main.js.
 *
 * @returns {void}
 */
function hookFetch() {
    window.fetch = function (url, init, ...args) {
        if (typeof url === 'string') {
            if (url.includes('gql')) {
                let deviceId = init.headers['X-Device-Id'];
                if (typeof deviceId !== 'string') {
                    deviceId = init.headers['Device-ID'];
                }
                if (typeof deviceId === 'string' && GQLDeviceID != deviceId) {
                    GQLDeviceID = deviceId;
                    postTwitchWorkerMessage('UpdateDeviceId', GQLDeviceID);
                }
                if (
                    typeof init.headers['Client-Version'] === 'string' &&
                    init.headers['Client-Version'] !== ClientVersion
                ) {
                    postTwitchWorkerMessage('UpdateClientVersion', (ClientVersion = init.headers['Client-Version']));
                }
                if (
                    typeof init.headers['Client-Session-Id'] === 'string' &&
                    init.headers['Client-Session-Id'] !== ClientSession
                ) {
                    postTwitchWorkerMessage('UpdateClientSession', (ClientSession = init.headers['Client-Session-Id']));
                }
                if (
                    typeof init.headers['Client-Integrity'] === 'string' &&
                    init.headers['Client-Integrity'] !== ClientIntegrityHeader
                ) {
                    postTwitchWorkerMessage(
                        'UpdateClientIntegrityHeader',
                        (ClientIntegrityHeader = init.headers['Client-Integrity'])
                    );
                }
                if (
                    typeof init.headers['Authorization'] === 'string' &&
                    init.headers['Authorization'] !== AuthorizationHeader
                ) {
                    postTwitchWorkerMessage(
                        'UpdateAuthorizationHeader',
                        (AuthorizationHeader = init.headers['Authorization'])
                    );
                }
                // Get rid of mini player above chat - TODO: Reject this locally instead of having server reject it
                if (
                    init &&
                    typeof init.body === 'string' &&
                    init.body.includes('PlaybackAccessToken') &&
                    init.body.includes('picture-by-picture')
                ) {
                    init.body = '';
                }
                if (
                    tnsAdsEnabled &&
                    ForceAccessTokenPlayerType &&
                    typeof init.body === 'string' &&
                    init.body.includes('PlaybackAccessToken')
                ) {
                    let replacedPlayerType = '';
                    const newBody = JSON.parse(init.body);
                    if (Array.isArray(newBody)) {
                        for (let i = 0; i < newBody.length; i++) {
                            if (
                                newBody[i]?.variables?.playerType &&
                                newBody[i]?.variables?.playerType !== ForceAccessTokenPlayerType
                            ) {
                                replacedPlayerType = newBody[i].variables.playerType;
                                newBody[i].variables.playerType = ForceAccessTokenPlayerType;
                            }
                        }
                    } else {
                        if (
                            newBody?.variables?.playerType &&
                            newBody?.variables?.playerType !== ForceAccessTokenPlayerType
                        ) {
                            replacedPlayerType = newBody.variables.playerType;
                            newBody.variables.playerType = ForceAccessTokenPlayerType;
                        }
                    }
                    if (replacedPlayerType) {
                        console.log(
                            `Replaced '${replacedPlayerType}' player type with '${ForceAccessTokenPlayerType}' player type`
                        );
                        init.body = JSON.stringify(newBody);
                    }
                }
            }
        }
        // Pubs CSAI (VOD et live) : requêtes vers edge.ads.twitch.tv / amazon-adsystem.com
        if (shouldBlockVodAdRequest(url, 'fetch')) {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        return realFetch.apply(this, arguments);
    };
}

/**
 * Gère une requête fetch relayée depuis le worker (round-trip page -> worker).
 *
 * Le worker ne peut pas faire de fetch directement (CORS, cookies). Il envoie
 * donc une FetchRequest au contexte page, qui exécute le fetch avec
 * window.realFetch et retourne les données via FetchResponse.
 *
 * @param {Object} fetchRequest - { id, url, options }
 * @returns {Promise<Object>} { id, status, statusText, headers, body } ou { id, error }
 */
async function handleWorkerFetchRequest(fetchRequest) {
    try {
        const response = await window.realFetch(fetchRequest.url, fetchRequest.options);
        const responseBody = await response.text();
        const responseObject = {
            id: fetchRequest.id,
            status: response.status,
            statusText: response.statusText,
            headers: Object.fromEntries(response.headers.entries()),
            body: responseBody
        };
        return responseObject;
    } catch (error) {
        return {
            id: fetchRequest.id,
            error: error.message
        };
    }
}

/**
 * Envoie un message à tous les workers Twitch interceptés.
 *
 * @param {string} key - Clé du message (ex: 'UpdateFeatureFlags', 'SimulateAds')
 * @param {any} value - Valeur associée
 * @returns {void}
 */
function postTwitchWorkerMessage(key, value) {
    twitchWorkers.forEach((worker) => {
        worker.postMessage({ key: key, value: value });
    });
}


// === fin core/fetch-hook.js ===


// === core/storage.js ===

/* globals localStorage, console, stats, seenVodIds, saveStats, logStats,
         tnsAdsEnabled, tnsVodsEnabled, isEnabled, applyFeatureFlag, toggleEnabled,
         postTwitchWorkerMessage, twitchWorkers, monitorPlayerBuffering,
         PlayerBufferingFix, doTwitchPlayerTask, location */

/**
 * Statistiques persistantes (pubs bloquées / VODs débloquées).
 * Les valeurs sont restaurées depuis localStorage au chargement et
 * persédées à chaque événement via saveStats().
 * Déclarées dans globals.js.
 */

/**
 * Ensemble des IDs de VOD déjà débloquées (session en cours).
 * Évite le sur-comptage quand le player re-fetche la même VOD
 * (switch de qualité, retries).
 * Déclarée dans globals.js.
 */

/**
 * Convertit une valeur de statistique en nombre valide (0 par défaut).
 *
 * @param {*} value - Valeur brute issue de localStorage
 * @returns {number} Nombre >= 0, ou 0 si la valeur est absente/invalide
 */
function readStat(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Restaure les stats depuis localStorage au chargement.
 * Les champs absents (anciennes sauvegardes sans vodAdsBlocked) ou invalides
 * prennent la valeur 0.
 *
 * @returns {void}
 */
function loadStats() {
    try {
        const savedStats = JSON.parse(localStorage.getItem('twitchnosub-stats') || '{}');
        stats.adsBlocked = readStat(savedStats.adsBlocked);
        stats.vodAdsBlocked = readStat(savedStats.vodAdsBlocked);
        stats.vodsUnlocked = readStat(savedStats.vodsUnlocked);
    } catch (e) {}
}

// Restaure les stats depuis localStorage au chargement
loadStats();

/**
 * Persiste les stats dans localStorage.
 *
 * @returns {void}
 */
function saveStats() {
    try {
        localStorage.setItem('twitchnosub-stats', JSON.stringify(stats));
    } catch (e) {}
}

/**
 * Affiche le résumé des stats en console au chargement du script.
 *
 * @returns {void}
 */
function logStats() {
    console.log('%c📊 TwitchNoSub+Ads', 'color:#9146FF;font-weight:bold;font-size:13px');
    console.log('   📺 Pubs bloquées     : ' + stats.adsBlocked);
    console.log('   📺 Pubs VOD bloquées : ' + stats.vodAdsBlocked);
    console.log('   🎬 VODs débloquées   : ' + stats.vodsUnlocked);
}

/**
 * Désactive/réactive le script entièrement et recharge la page.
 *
 * @returns {void}
 */
function toggleEnabled() {
    const next = localStorage.getItem('twitchnosub-enabled') === 'false';
    localStorage.setItem('twitchnosub-enabled', next);
    location.reload();
}

/**
 * Applique un flag de feature à chaud dans tous les workers et recharge le player.
 *
 * Met à jour localStorage, les flags en mémoire, envoie UpdateFeatureFlags
 * à tous les workers via postMessage, puis tente un reload du player.
 * Si le reload du player échoue, fait un fallback location.reload().
 *
 * @param {string} flag - "twitchnosub-ads" ou "twitchnosub-vods"
 * @param {boolean} enabled - Nouvel état du flag
 * @returns {void}
 */
function applyFeatureFlag(flag, enabled) {
    if (flag === 'twitchnosub-ads') {
        tnsAdsEnabled = enabled;
        if (enabled && PlayerBufferingFix) {
            monitorPlayerBuffering();
        }
    } else if (flag === 'twitchnosub-vods') {
        tnsVodsEnabled = enabled;
    }
    console.log(
        '%c🎛️ Pubs: ' +
            (tnsAdsEnabled ? 'ON' : 'OFF') +
            ' · VODs: ' +
            (tnsVodsEnabled ? 'ON' : 'OFF') +
            ' — flags envoyés à ' +
            twitchWorkers.length +
            ' worker(s)',
        'color:#9146FF'
    );
    postTwitchWorkerMessage('UpdateFeatureFlags', { adsEnabled: tnsAdsEnabled, vodsEnabled: tnsVodsEnabled });
    setTimeout(function () {
        try {
            const reloaded = doTwitchPlayerTask(false, true);
            if (!reloaded) {
                console.log(
                    '%c🔄 Reload du player impossible — rechargement de la page pour appliquer',
                    'color:#ff7b72'
                );
                location.reload();
            }
        } catch (err) {
            console.log(
                '%c🔄 Reload du player en erreur (' + err.message + ') — rechargement de la page pour appliquer',
                'color:#ff7b72'
            );
            location.reload();
        }
    }, 150);
}


// === fin core/storage.js ===


// === core/diag.js ===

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


// === fin core/diag.js ===


// === ui.js ===

/* globals document, console, tnsAdsEnabled, tnsVodsEnabled, tnsDiagEnabled, stats, toggleEnabled,
         applyFeatureFlag, setDiagMode, isEnabled */

/**
 * Injecte le style CSS des boutons header et du panneau stats.
 * Le style n'est injecté qu'une seule fois (gardé par l'ID `tns-hbtn-style`).
 *
 * @returns {void}
 */
function injectStyles() {
    if (document.getElementById('tns-hbtn-style') || !document.head) {
        return;
    }
    try {
        const style = document.createElement('style');
        style.id = 'tns-hbtn-style';
        style.textContent =
            '.tns-hbtn{display:inline-flex;align-items:center;gap:5px;height:26px;margin-right:8px;padding:0 10px;border:none;border-radius:6px;background:#26262c;color:#efeff1;font:600 12px/1 system-ui;cursor:pointer;transition:background .15s}' +
            '.tns-hbtn:hover{background:#3a3a3d}' +
            '.tns-hbtn.off{background:#3a2430;color:#ff7b72}' +
            '.tns-panel{position:fixed;z-index:999999;min-width:235px;background:#1e222d;border:1px solid #3a4150;border-radius:10px;padding:12px;box-shadow:0 8px 24px rgba(0,0,0,.5);font:13px/1.6 system-ui;color:#efeff1}' +
            '.tns-p-title{font-weight:700;color:#9146FF;margin-bottom:8px}' +
            '.tns-p-stats{display:flex;justify-content:space-between;align-items:center;padding:2px 0}' +
            '.tns-p-sep{height:1px;background:#3a4150;margin:8px 0}' +
            '.tns-p-row{display:flex;justify-content:space-between;align-items:center;padding:4px 6px;margin:0 -6px;cursor:pointer;border-radius:6px}' +
            '.tns-p-row:hover{background:#26262c}' +
            '.tns-p-pill{width:40px;height:20px;border-radius:10px;background:#3a3a3d;position:relative;flex:none;transition:background .15s}' +
            ".tns-p-pill::after{content:'';position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#efeff1;transition:left .15s}" +
            '.tns-p-pill.on{background:#9146FF}' +
            '.tns-p-pill.on::after{left:22px}';
        document.head.appendChild(style);
        document.addEventListener(
            'click',
            function (e) {
                const panel = document.getElementById('tns-panel');
                const inside = e.target.closest ? !!e.target.closest('#tns-panel') : false;
                if (panel && !inside && e.target.id !== 'tns-hstats') {
                    panel.remove();
                }
            },
            true
        );
    } catch (err) {
        console.log('[TwVodNoAdsJCed] Erreur injectStyles: ' + err);
    }
}

/**
 * Met à jour les compteurs affichés dans le panneau stats s'il est ouvert.
 *
 * @returns {void}
 */
function refreshStatsPanel() {
    const panel = document.getElementById('tns-panel');
    if (!panel) {
        return;
    }
    ['adsBlocked', 'vodAdsBlocked', 'vodsUnlocked'].forEach(function (key) {
        const el = panel.querySelector('[data-stat="' + key + '"]');
        if (el) {
            el.textContent = stats[key];
        }
    });
}

/**
 * Ouvre/ferme le panneau déroulant des stats et toggles.
 * Positionné sous le bouton 📊 Stats.
 *
 * @returns {void}
 */
function toggleStatsPanel() {
    const existing = document.getElementById('tns-panel');
    if (existing) {
        existing.remove();
        return;
    }
    const statsBtn = document.getElementById('tns-hstats');
    if (!statsBtn) {
        return;
    }
    const panel = document.createElement('div');
    panel.id = 'tns-panel';
    panel.className = 'tns-panel';
    panel.innerHTML =
        '<div class="tns-p-title">📊 TwitchNoSub+Ads</div>' +
        '<div class="tns-p-stats"><span>Pubs bloquées</span><b data-stat="adsBlocked">' +
        stats.adsBlocked +
        '</b></div>' +
        '<div class="tns-p-stats"><span>Pubs VOD bloquées</span><b data-stat="vodAdsBlocked">' +
        stats.vodAdsBlocked +
        '</b></div>' +
        '<div class="tns-p-stats"><span>VODs débloquées</span><b data-stat="vodsUnlocked">' +
        stats.vodsUnlocked +
        '</b></div>' +
        '<div class="tns-p-sep"></div>' +
        '<div class="tns-p-row" data-flag="twitchnosub-ads" data-on="' +
        tnsAdsEnabled +
        '"><span>📺 Blocage pubs</span><span class="tns-p-pill' +
        (tnsAdsEnabled ? ' on' : ' off') +
        '"></span></div>' +
        '<div class="tns-p-row" data-flag="twitchnosub-vods" data-on="' +
        tnsVodsEnabled +
        '"><span>🎬 VODs sub-only</span><span class="tns-p-pill' +
        (tnsVodsEnabled ? ' on' : ' off') +
        '"></span></div>' +
        '<div class="tns-p-sep"></div>' +
        '<div class="tns-p-row" data-diag="1" data-on="' +
        tnsDiagEnabled +
        '" title="Capture les playlists VOD, marqueurs pub et UI pub (rapport : tnsDiag.copy())"><span>🩺 Diagnostic VOD</span><span class="tns-p-pill' +
        (tnsDiagEnabled ? ' on' : ' off') +
        '"></span></div>';
    panel.addEventListener('click', function (e) {
        const row = e.target.closest ? e.target.closest('.tns-p-row') : null;
        if (!row) {
            return;
        }
        const flag = row.getAttribute('data-flag');
        const next = row.getAttribute('data-on') !== 'true';
        if (row.getAttribute('data-diag') === '1') {
            setDiagMode(next);
        } else {
            localStorage.setItem(flag, next ? 'true' : 'false');
            applyFeatureFlag(flag, next);
        }
        row.setAttribute('data-on', next);
        const pill = row.querySelector('.tns-p-pill');
        if (pill) {
            pill.className = 'tns-p-pill' + (next ? ' on' : ' off');
        }
    });
    document.body.appendChild(panel);
    const r = statsBtn.getBoundingClientRect();
    panel.style.top = r.bottom + 6 + 'px';
    panel.style.left = r.left + 'px';
}

/**
 * Trouve le conteneur de la barre d'actions de la chaîne
 * (viewers / durée / partage / ⋮).
 *
 * Stratégie d'ancrage :
 * - `share-button` ([data-a-target="share-button"]) est unique à la barre de la chaîne.
 * - `channel-actions` ([data-a-target="channel-actions"]) existe aussi dans la nav
 *   du haut → on prend le DERNIER match.
 * - On remonte depuis `share-button` jusqu'au conteneur commun qui contient aussi `⋮`.
 * - Fallbacks : parent de `share-button`, parent de `⋮`, parent du bouton cadeau.
 *
 * @returns {HTMLElement|null} Le conteneur DOM, ou null s'il n'est pas trouvé
 */
function findContainer() {
    try {
        const shareBtn = document.querySelector('[data-a-target="share-button"]');
        const dotsList = document.querySelectorAll('[data-a-target="channel-actions"]');
        const dots = dotsList.length ? dotsList[dotsList.length - 1] : null;
        /** @type {HTMLElement|null} */
        let container = null;
        if (shareBtn && dots) {
            let p = shareBtn.parentElement;
            while (p && p !== document.body && !p.contains(dots)) {
                p = p.parentElement;
            }
            if (p && p !== document.body) {
                container = p;
            }
        }
        if (!container && shareBtn) {
            container = shareBtn.parentElement;
        }
        if (!container && dots) {
            container = dots.parentElement;
        }
        if (!container) {
            const giftBtn = document.querySelector('[data-a-target="gift-button"]');
            if (giftBtn) {
                container = giftBtn.parentElement;
            }
        }
        if (container) {
            console.log('[TwVodNoAdsJCed] Conteneur header trouvé');
        }
        return container;
    } catch (err) {
        console.log('[TwVodNoAdsJCed] Erreur findContainer: ' + err);
        return null;
    }
}

/**
 * Injecte les boutons 📊 Stats et ⏻ ON/OFF dans le header de la chaîne.
 *
 * Utilise un setInterval (2s) comme l'original pour garantir l'injection
 * dès que le header Twitch est rendu (le DOM n'est pas prêt à document-start).
 * S'arrête dès que les boutons sont injectés.
 *
 * @param {boolean} disabledOnly - si true, injecte uniquement le bouton ON/OFF
 * @returns {void}
 */
function injectHeaderButtons(disabledOnly) {
    /**
     * Tente l'injection une fois. Retourne true si déjà injecté ou injection réussie.
     * @returns {boolean}
     */
    const tryInject = function () {
        injectStyles();
        if (document.getElementById('tns-hstats') || document.getElementById('tns-htoggle')) {
            return true;
        }
        const container = findContainer();
        if (!container) {
            return false;
        }
        const toggleBtn = document.createElement('button');
        toggleBtn.id = 'tns-htoggle';
        toggleBtn.className = 'tns-hbtn' + (isEnabled ? '' : ' off');
        toggleBtn.textContent = isEnabled ? '⏻ ON' : '⏻ OFF';
        toggleBtn.title = 'Activer / désactiver le script';
        toggleBtn.onclick = toggleEnabled;
        if (disabledOnly) {
            container.prepend(toggleBtn);
        } else {
            const statsBtn = document.createElement('button');
            statsBtn.id = 'tns-hstats';
            statsBtn.className = 'tns-hbtn';
            statsBtn.textContent = '📊 Stats';
            statsBtn.title = 'Afficher les stats';
            statsBtn.onclick = toggleStatsPanel;
            container.prepend(toggleBtn);
            container.prepend(statsBtn);
        }
        console.log('%c🔘 Boutons TwVodNoAdsJCed injectés', 'color:#9146FF');
        return true;
    };

    // Tentative immédiate
    tryInject();

    // Re-tente toutes les 2s jusqu'à succès (comme l'original qui fonctionnait)
    let attempts = 0;
    const pollInterval = setInterval(function () {
        attempts++;
        if (tryInject()) {
            clearInterval(pollInterval);
            console.log('[TwVodNoAdsJCed] Injection terminée après ' + attempts + ' tentative(s)');
        } else if (attempts > 150) {
            // 5 min max
            clearInterval(pollInterval);
            console.log('[TwVodNoAdsJCed] Échec injection après 150 tentatives — conteneur introuvable');
        }
    }, 2000);
}


// === fin ui.js ===


// === main.js ===

/* globals window, document, console, localStorage, location, stats, seenVodIds,
         saveStats, logStats, tnsAdsEnabled, tnsVodsEnabled, isEnabled,
         declareOptions, hookWindowWorker, hookFetch, hookVodAdsXHR, hookVodAdsDOM, removeRestrictions, watchDOM,
         monitorPlayerBuffering, onContentLoaded, injectHeaderButtons, toggleEnabled,
         applyFeatureFlag, toggleStatsPanel, PlayerBufferingFix, ourTwitchAdSolutionsVersion */

/**
 * Version affichée du userscript, injectée par build.js depuis le fichier
 * VERSION (source unique). Sert aux logs de démarrage / diagnostic.
 * @type {string}
 */
const ourScriptVersion = '1.1.14';

/**
 * Détection de conflit avec une autre version du script.
 *
 * Si un autre userscript avec une version >= notre version est déjà actif,
 * on s'arrête pour éviter les conflits de hook de Worker.
 *
 * @type {number}
 */
const ourTwitchAdSolutionsVersion = 1;
if (
    typeof window.twitchAdSolutionsVersion !== 'undefined' &&
    window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion
) {
    console.log(
        "skipping vaft as there's another script active. ourVersion:" +
            ourTwitchAdSolutionsVersion +
            ' activeVersion:' +
            window.twitchAdSolutionsVersion
    );
    window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;
    return;
}
window.twitchAdSolutionsVersion = ourTwitchAdSolutionsVersion;

/**
 * Sélecteurs de restrictions (TwitchNoSub) à nettoyer dans le DOM.
 * @type {ReadonlyArray<string>}
 */
const RESTRICTION_SELECTORS = [
    '.video-preview-card-restriction',
    '.video-preview-card__banner--sub-only',
    '.pulse-card__card--restricted',
    '[data-a-target="sub-only-badge"]',
    '.video-player__mandatory-login'
];

/**
 * Supprime les overlays de restriction du DOM.
 *
 * @param {Element|Document} [root=document] - Racine de recherche (défaut: document)
 * @returns {void}
 */
function removeRestrictions(root) {
    RESTRICTION_SELECTORS.forEach(function (sel) {
        var els = (root || document).querySelectorAll(sel);
        for (var i = 0; i < els.length; i++) {
            els[i].remove();
        }
    });
}

/**
 * Observe le DOM pour supprimer les restrictions dès qu'elles apparaissent.
 *
 * Utilise un MutationObserver avec requestAnimationFrame pour éviter
 * de surcharger le thread principal lors de changements DOM fréquents.
 *
 * @returns {void}
 */
function watchDOM() {
    var db = null;
    new MutationObserver(function (muts) {
        if (db) cancelAnimationFrame(db);
        db = requestAnimationFrame(function () {
            for (var i = 0; i < muts.length; i++) {
                var ns = muts[i].addedNodes;
                for (var j = 0; j < ns.length; j++) {
                    if (ns[j].nodeType === 1) {
                        removeRestrictions(ns[j]);
                    }
                }
            }
        });
    }).observe(document.documentElement || document, { childList: true, subtree: true });
}

/**
 * Empêche Twitch de mettre le player en pause quand l'onglet est inactif.
 * Préserve aussi la lecture vidéo quand on revient sur l'onglet.
 *
 * @returns {void}
 */
function onContentLoaded() {
    try {
        Object.defineProperty(document, 'visibilityState', {
            get() {
                return 'visible';
            }
        });
    } catch {}
    let hidden = document.__lookupGetter__('hidden');
    let webkitHidden = document.__lookupGetter__('webkitHidden');
    try {
        Object.defineProperty(document, 'hidden', {
            get() {
                return false;
            }
        });
    } catch {}
    const block = (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
    };
    let wasVideoPlaying = true;
    const visibilityChange = (e) => {
        const isChrome = typeof chrome !== 'undefined';
        const videos = document.getElementsByTagName('video');
        if (videos.length > 0) {
            if (hidden.apply(document) === true || (webkitHidden && webkitHidden.apply(document) === true)) {
                wasVideoPlaying = !videos[0].paused && !videos[0].ended;
            } else {
                if (!playerBufferState.hasStreamStarted) {
                    playerBufferState.hasStreamStarted = true;
                }
                if (isChrome && wasVideoPlaying && !videos[0].ended && videos[0].paused && videos[0].muted) {
                    videos[0].play();
                }
            }
        }
        block(e);
    };
    document.addEventListener('visibilitychange', visibilityChange, true);
    document.addEventListener('webkitvisibilitychange', visibilityChange, true);
    document.addEventListener('mozvisibilitychange', visibilityChange, true);
    document.addEventListener('hasFocus', block, true);
    try {
        if (/Firefox/.test(navigator.userAgent)) {
            Object.defineProperty(document, 'mozHidden', {
                get() {
                    return false;
                }
            });
        } else {
            Object.defineProperty(document, 'webkitHidden', {
                get() {
                    return false;
                }
            });
        }
    } catch {}
    // Hooks pour préserver volume / résolution lors d'un reload du player
    try {
        const keysToCache = ['video-quality', 'video-muted', 'volume', 'lowLatencyModeEnabled', 'persistenceEnabled'];
        const cachedValues = new Map();
        for (let i = 0; i < keysToCache.length; i++) {
            cachedValues.set(keysToCache[i], localStorage.getItem(keysToCache[i]));
        }
        const realSetItem = localStorage.setItem;
        localStorage.setItem = function (key, value) {
            if (cachedValues.has(key)) {
                cachedValues.set(key, value);
            }
            realSetItem.apply(this, arguments);
        };
        const realGetItem = localStorage.getItem;
        localStorage.getItem = function (key) {
            if (cachedValues.has(key)) {
                return cachedValues.get(key);
            }
            return realGetItem.apply(this, arguments);
        };
        if (!localStorage.getItem.toString().includes(Object.keys({ cachedValues })[0])) {
            localStorageHookFailed = true;
        }
    } catch (err) {
        console.log('localStorageHooks failed ' + err);
        localStorageHookFailed = true;
    }
}

// =====================================================================
// Assemblage final (équivalent du corps du userscript monolithique)
// =====================================================================

console.log('[TwVodNoAdsJCed] Démarrage du script (v' + ourScriptVersion + ')');

declareOptions(window);
console.log('[TwVodNoAdsJCed] declareOptions OK');
hookWindowWorker();
console.log('[TwVodNoAdsJCed] hookWindowWorker OK');
hookFetch();
console.log('[TwVodNoAdsJCed] hookFetch OK');
hookVodAdsXHR();
console.log('[TwVodNoAdsJCed] hookVodAdsXHR OK');
hookVodAdsDOM();
console.log('[TwVodNoAdsJCed] hookVodAdsDOM OK');
removeRestrictions();
console.log('[TwVodNoAdsJCed] removeRestrictions OK');
watchDOM();
console.log('[TwVodNoAdsJCed] watchDOM OK');

if (!isEnabled) {
    console.log('TwitchNoSub+Ads disabled');
    injectHeaderButtons(true);
    return;
}
logStats();
console.log('[TwVodNoAdsJCed] isEnabled=true, injection des boutons header');
injectHeaderButtons(false);
console.log('[TwVodNoAdsJCed] injectHeaderButtons appelé');

if (PlayerBufferingFix && tnsAdsEnabled) {
    monitorPlayerBuffering();
}

if (document.readyState === 'complete' || document.readyState === 'loaded' || document.readyState === 'interactive') {
    onContentLoaded();
} else {
    window.addEventListener('DOMContentLoaded', function () {
        onContentLoaded();
    });
}

/**
 * Simule des pubs pour tester le blocage (console uniquement).
 *
 * @param {number} depth - 0 = aucune pub simulée, 1+ = utilise le backup player pour cette profondeur
 * @returns {void}
 */
window.simulateAds = (depth) => {
    if (depth === undefined || depth < 0) {
        console.log('Ad depth paramter required (0 = no simulated ad, 1+ = use backup player for given depth)');
        return;
    }
    postTwitchWorkerMessage('SimulateAds', depth);
};

/**
 * Marque tous les segments comme segments publicitaires (console uniquement).
 *
 * @returns {void}
 */
window.allSegmentsAreAdSegments = () => {
    postTwitchWorkerMessage('AllSegmentsAreAdSegments');
};


// === fin main.js ===


})();
