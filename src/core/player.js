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
