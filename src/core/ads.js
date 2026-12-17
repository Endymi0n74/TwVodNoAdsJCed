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
 * @param {string} encodingsM3u8 - Contenu du playlist d'encodages m3u8
 * @param {Object} resolutionInfo - { Resolution, FrameRate, Codecs, Url }
 * @returns {string|null} URL du stream correspondant, ou null
 */
function getStreamUrlForResolution(encodingsM3u8, resolutionInfo) {
    const encodingsLines = encodingsM3u8.replaceAll('\r', '').split('\n');
    const [targetWidth, targetHeight] = resolutionInfo.Resolution.split('x').map(Number);
    let matchedResolutionUrl = null;
    let matchedFrameRate = false;
    let closestResolutionUrl = null;
    let closestResolutionDifference = Infinity;
    for (let i = 0; i < encodingsLines.length - 1; i++) {
        if (encodingsLines[i].startsWith('#EXT-X-STREAM-INF') && encodingsLines[i + 1].includes('.m3u8')) {
            const attributes = parseAttributes(encodingsLines[i]);
            const resolution = attributes['RESOLUTION'];
            const frameRate = attributes['FRAME-RATE'];
            if (resolution) {
                if (
                    resolution == resolutionInfo.Resolution &&
                    (!matchedResolutionUrl || (!matchedFrameRate && frameRate == resolutionInfo.FrameRate))
                ) {
                    matchedResolutionUrl = encodingsLines[i + 1];
                    matchedFrameRate = frameRate == resolutionInfo.FrameRate;
                    if (matchedFrameRate) {
                        return matchedResolutionUrl;
                    }
                }
                const [width, height] = resolution.split('x').map(Number);
                const difference = Math.abs(width * height - targetWidth * targetHeight);
                if (difference < closestResolutionDifference) {
                    closestResolutionUrl = encodingsLines[i + 1];
                    closestResolutionDifference = difference;
                }
            }
        }
    }
    return closestResolutionUrl;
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
            EncodingsM3U8: null,
            ModifiedM3U8: null,
            IsUsingModifiedM3U8: false,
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
        let isHevc = false;
        if (currentResolution) {
            isHevc = currentResolution.Codecs.startsWith('hev') || currentResolution.Codecs.startsWith('hvc');
            if (
                ((isHevc && !SkipPlayerReloadOnHevc) || AlwaysReloadPlayerOnAd) &&
                streamInfo.ModifiedM3U8 &&
                !streamInfo.IsUsingModifiedM3U8
            ) {
                streamInfo.IsUsingModifiedM3U8 = true;
                streamInfo.LastPlayerReload = Date.now();
                postMessage({
                    key: 'ReloadPlayer'
                });
            }
            let backupPlayerType = null;
            let backupM3u8 = null;
            let fallbackM3u8 = null;
            let startIndex = 0;
            let isDoingMinimalRequests = false;
            if (streamInfo.LastPlayerReload > Date.now() - PlayerReloadMinimalRequestsTime) {
                startIndex = PlayerReloadMinimalRequestsPlayerIndex;
                isDoingMinimalRequests = true;
            }
            for (
                let playerTypeIndex = startIndex;
                !backupM3u8 && playerTypeIndex < BackupPlayerTypes.length;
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
                            const streamM3u8Response = await realFetch(streamM3u8Url);
                            if (streamM3u8Response.status == 200) {
                                const m3u8Text = await streamM3u8Response.text();
                                if (m3u8Text) {
                                    if (playerType == FallbackPlayerType) {
                                        fallbackM3u8 = m3u8Text;
                                    }
                                    if (
                                        (!m3u8Text.includes(AdSignifier) &&
                                            (SimulatedAdsDepth == 0 || playerTypeIndex >= SimulatedAdsDepth - 1)) ||
                                        (!fallbackM3u8 && playerTypeIndex >= BackupPlayerTypes.length - 1)
                                    ) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
                                        break;
                                    }
                                    if (isFullyCachedPlayerType) {
                                        break;
                                    }
                                    if (isDoingMinimalRequests) {
                                        backupPlayerType = playerType;
                                        backupM3u8 = m3u8Text;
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
            }
            if (backupM3u8) {
                textStr = backupM3u8;
                adBlocked = !backupM3u8.includes(AdSignifier);
                if (streamInfo.ActiveBackupPlayerType != backupPlayerType) {
                    streamInfo.ActiveBackupPlayerType = backupPlayerType;
                    console.log(`Blocking${streamInfo.IsMidroll ? ' midroll ' : ' '}ads (${backupPlayerType})`);
                }
            }
        } else {
            console.log('Ads may leak due to missing resolution info for ' + url);
        }
        const stripHevc = isHevc && streamInfo.ModifiedM3U8;
        if (IsAdStrippingEnabled || stripHevc) {
            textStr = stripAdSegments(textStr, stripHevc, streamInfo);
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
                key: 'ReloadPlayer'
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
