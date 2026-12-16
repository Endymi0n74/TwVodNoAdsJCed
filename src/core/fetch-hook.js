/* globals window, URL, Request, XMLHttpRequest, console, GQLDeviceID, ClientID,
         AuthorizationHeader, ClientIntegrityHeader, ClientVersion, ClientSession,
         tnsAdsEnabled, ForceAccessTokenPlayerType, postTwitchWorkerMessage, realFetch,
         twitchWorkers, stats, saveStats, refreshStatsPanel */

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
 * ads.twitch.tv, Amazon Ads, Tungsten).
 *
 * @param {string} host - Nom d'hôte en minuscules
 * @returns {boolean} true si l'hôte est un hôte publicitaire
 */
function isVodAdHost(host) {
    return /(^|\.)ads\.twitch\.tv$/.test(host) || /(^|\.)amazon-adsystem\.com$/.test(host) || host.includes('tungsten');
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
 * @returns {boolean} true si la requête est une pub CSAI à bloquer
 */
function shouldBlockVodAdRequest(url, transport) {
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
 * Twitch injecte ces éléments dynamiquement : on remplace leur URL par un hôte
 * `.invalid` (même méthode que le hook XHR) via les setters `src` et `setAttribute`.
 *
 * @returns {void}
 */
function hookVodAdsDOM() {
    if (window.__twVodAdsDOMHooked) return;
    window.__twVodAdsDOMHooked = true;

    /**
     * Retourne l'URL à charger (origine ou `.invalid` si c'est une pub VOD).
     *
     * @param {string} url - URL demandée
     * @param {string} transport - Type d'élément ('script' | 'iframe')
     * @returns {string} URL d'origine ou URL bloquée
     */
    function filterUrl(url, transport) {
        return shouldBlockVodAdRequest(url, transport) ? VOD_AD_BLOCKED_URL : url;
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

    try {
        if (window.HTMLScriptElement) {
            wrapSrcProperty(window.HTMLScriptElement.prototype, 'script');
        }
        if (window.HTMLIFrameElement) {
            wrapSrcProperty(window.HTMLIFrameElement.prototype, 'iframe');
        }
        if (window.Element && window.Element.prototype && window.Element.prototype.setAttribute) {
            const realSetAttribute = window.Element.prototype.setAttribute;
            window.Element.prototype.setAttribute = function (name, value) {
                if (typeof name === 'string' && name.toLowerCase() === 'src') {
                    const tag = this && this.tagName ? String(this.tagName).toLowerCase() : '';
                    if (tag === 'script' || tag === 'iframe') {
                        return realSetAttribute.call(this, name, filterUrl(String(value), tag));
                    }
                }
                return realSetAttribute.apply(this, arguments);
            };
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
