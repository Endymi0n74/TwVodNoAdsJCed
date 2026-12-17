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
