/* globals window, URL, Request, XMLHttpRequest, console, GQLDeviceID, ClientID,
         AuthorizationHeader, ClientIntegrityHeader, ClientVersion, ClientSession,
         tnsAdsEnabled, ForceAccessTokenPlayerType, postTwitchWorkerMessage, realFetch,
         twitchWorkers */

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
 * Indique si une requête doit être bloquée sur une page VOD (replay) Twitch.
 *
 * Les pubs des VODs ne sont pas dans le m3u8 (le hook worker ne les voit pas) :
 * le player les demande à part à `edge.ads.twitch.tv` et `amazon-adsystem.com`.
 * Ces requêtes sont bloquées uniquement sur les pages VOD (`/videos/<id>`,
 * `/<chaîne>/v/<id>` et le player embarqué `player.twitch.tv/?video=v<id>`)
 * et seulement si le blocage des pubs est activé (tnsAdsEnabled).
 *
 * @param {string|URL|Request} url - URL de la requête
 * @param {string} transport - 'fetch' ou 'xhr' (pour les logs)
 * @returns {boolean} true si la requête est une pub VOD à bloquer
 */
function shouldBlockVodAdRequest(url, transport) {
    if (!tnsAdsEnabled) return false;
    const loc = window.location;
    const isVodPage =
        /^\/(videos\/\d+|[^/]+\/v\/\d+)/.test(loc.pathname) ||
        (loc.hostname === 'player.twitch.tv' && /[?&]video=v?\d+/.test(loc.search));
    if (!isVodPage) return false;
    let raw = '';
    if (typeof url === 'string') raw = url;
    else if (typeof URL !== 'undefined' && url instanceof URL) raw = url.href;
    else if (typeof Request !== 'undefined' && url instanceof Request) raw = url.url;
    if (!raw) return false;
    let host = '';
    try {
        host = new URL(raw, loc.href).hostname.toLowerCase();
    } catch (err) {
        return false;
    }
    if (!/(^|\.)edge\.ads\.twitch\.tv$/.test(host) && !/(^|\.)amazon-adsystem\.com$/.test(host)) {
        return false;
    }
    const n = ++vodAdBlockCount;
    if (n === 1 || n % 10 === 0) {
        console.log('[TwVodNoAdsJCed] Pub VOD bloquée (' + transport + ') #' + n + ' — ' + host);
    }
    return true;
}

/**
 * Hook XMLHttpRequest sur le contexte page pour bloquer les pubs VOD.
 *
 * Twitch demande ses pubs VOD en XHR. On redirige la requête vers un hôte
 * `.invalid` (jamais résolu) : le player reçoit une erreur réseau ordinaire
 * et joue la VOD sans pub.
 *
 * @returns {void}
 */
function hookVodAdsXHR() {
    if (XMLHttpRequest.prototype.open.__twVodAdsHooked) return;
    const realOpen = XMLHttpRequest.prototype.open;
    const wrappedOpen = function (method, url) {
        if (shouldBlockVodAdRequest(url, 'xhr')) {
            arguments[1] = 'https://blocked-vod-ad.invalid/';
        }
        return realOpen.apply(this, arguments);
    };
    wrappedOpen.__twVodAdsHooked = true;
    XMLHttpRequest.prototype.open = wrappedOpen;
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
        // Pubs VOD (replays) : requêtes CSAI vers edge.ads.twitch.tv / amazon-adsystem.com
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
