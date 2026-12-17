# Changelog

## v1.1.12 (2026-12-17)
- **Pubs VOD : playlists IVS `/v1/vod/...` enfin filtrées** : les VOD récentes ne passent plus par un `.m3u8` classique mais par des playlists média IVS (`https://euwXX.playlist.ttvnw.net/v1/vod/<opaque>`, sans extension), que `hookWorkerFetch` ignorait (`url.endsWith('m3u8')`). Les marqueurs pub du playlist atteignaient donc directement le player IVS (UI pub + coupure CSAI/SSAI), même avec les requêtes `edge.ads.twitch.tv` / `amazon-adsystem.com` bloquées. Nouvelle branche VOD dédiée dans `hookWorkerFetch` (`isVodMediaPlaylistUrl` : `/v1/vod/...`, ancien `index-dvr.m3u8`, chemins `/vod/...m3u8` hors usher ; `isM3u8Url` : détection `.m3u8` par `pathname`, query string tolérée) : dé-mute cloudfront conservé, puis `filterVodPlaylist()` si blocage pubs ON, jamais `processM3U8()` (pas de reload/backup/prefetch live). Toggle pubs OFF : playlist brut conservé
- **`filterVodPlaylist(textStr, playlistUrl)`** : retire les lignes `#EXT-X-DATERANGE` pub (`twitch-stitched-ad`, `twitch-stitched*`, `twitch-ad-quartile`, `twitch-maf-ad`, `X-TV-TWITCH-AD-*`) et `#EXT-X-CUE-OUT`/`CUE-IN`, neutralise les attributs `X-TV-TWITCH-AD-*-URL` / `-CLICK-TRACKING-URL` ; repère les segments pub (titres `Amazon|…`, `DCM|…`, `FT|…`, numériques, URLs `/adsquared/`, `/_404/`, `/processing`, ou titre non `live` quand un marqueur pub est présent) et les ajoute à `AdSegmentCache` (le worker renvoie un MP4 vide à leur place, sans requête réseau), vide les lignes `#EXT-X-TWITCH-PREFETCH` ; les playlists propres et les masters restent strictement inchangées, `twitch-trigger` est conservé, les segments de contenu à titre vide des anciens DVR ne sont pas pris pour des pubs. Log unique par lot de nouveaux segments : `Pub VOD (m3u8) bloquée — N segment(s) pub neutralisé(s)`. Nettoyage 120 s du cache non appliqué côté VOD (pause/recherche arrière sans risque de cache miss)
- **VOD demandée via `Request` / `URL` et blocage du CDN pub `media-amazon.com`** : la branche VOD de `hookWorkerFetch` s'applique aussi à un objet `Request` ou `URL` (pas seulement une chaîne) ; `isVodAdHost` bloque en plus `media-amazon.com` (fetch/XHR/DOM/worker), CDN des créatifs vidéo Amazon, sur VOD et live
- **Faux positifs évités** : le critère « titre non `live` = segment pub » n'est appliqué que si un marqueur `twitch-stitched` / `EXT-X-CUE-OUT` est présent ; un `twitch-maf-ad` seul (présent sur des playlists propres) retire le marqueur sans classer les segments de contenu (ex. ancien DVR à titres personnalisés)
- **Player m3u8 live avec query string** : `isM3u8Url()` remplace `url.endsWith('m3u8')`, les URLs `.m3u8?...` sont désormais traitées par `processM3U8`
- **UI pub** : `.stream-display-ad__wrapper` ajouté aux sélecteurs masqués par `hideTwitchAdOverlays()`
- **Tests** : `filterVodPlaylist` / `isVodMediaPlaylistUrl` / `isM3u8Url` (playlist propre inchangée, SSAI Amazon/DCM/FT/numérique/adsquared, CSAI marquée-live, ancien DVR, URL relative, master, non-string, log unique) et portes du worker (`/v1/vod/` SSAI/CSAI/propre, `index-dvr.m3u8`, `.m3u8?query`, `processM3U8` non appelé sur VOD, segment pub → MP4 vide sans requête réseau, toggle OFF, VOD via `Request`/`URL`, `media-amazon.com`, faux positif `twitch-maf-ad` seul) — 235 assertions unitaires + 152 assertions harness

## v1.1.11 (2026-12-16)
- **Pubs live : marqueurs pub retirés du m3u8 servi** : `removeAdSlotMarkers(textStr, includeStitched)` retire les lignes `#EXT-X-DATERANGE` `CLASS="twitch-maf-ad"` (slot pub CSAI live) des playlists média servies au player ; `CLASS="twitch-stitched-ad"` et `CLASS="twitch-ad-quartile"` ne sont retirés que si `includeStitched` est true (segments pub réellement bloqués, `HasBlockedAdSegments`), pour ne pas masquer l'UI d'une pub qui fuit. Les playlists master et les playlists propres sont inchangées, `twitch-trigger` est conservé. Le player Twitch ne voit plus le slot pub CSAI : plus d'UI « Publicité (0:XX) » ni de réduction du stream pour ce slot. La détection des pubs dans le worker continue de lire le m3u8 brut de Twitch
- **UI pub Twitch masquée pendant le blocage** : `hideTwitchAdOverlays()` masque `[data-test-selector="sda-wrapper"]`, `[data-a-target="video-ad-label"]`, `[data-a-target="video-ad-countdown"]`, `[data-test-selector="ad-banner-default-id"]` et la carte `[data-a-target="ax-overlay"]` quand elle annonce une pause publicitaire (ou pendant un stripping actif). Appelée à chaque tick de `monitorPlayerBuffering` (600 ms) et à chaque `UpdateAdBlockBanner`
- **Vidéos pubs autonomes masquées** : les `<video>` séparés servis par le CDN pub Amazon (`media-amazon.com`) ou portant un `aria-label` pub (« Video advertisement », « This advertisement… », « Publicité ») sont masqués, mis en mute et mis en pause ; les vidéos `blob:` du player principal ne sont jamais touchées et les vidéos recyclées par Twitch sont restaurées (style + mute d'origine)
- **Fuite DOM des pubs fermée** : `hookVodAdsDOM` neutralise les scripts `/r/ts/` et les iframes `amazon-adsystem.com` / `edge.ads.twitch.tv` / Tungsten insérés par `appendChild`, `insertBefore`, `replaceChild`, `append`, `prepend`, `before`, `after`, `replaceWith`, `replaceChildren`, `insertAdjacentElement`, `CharacterData.before/after/replaceWith`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `Range.createContextualFragment`, `document.write`/`writeln`, `setAttributeNS`, `setAttributeNode` et `setAttributeNodeNS`, avec un `MutationObserver` en filet de sécurité. Les URLs pubs sont réécrites vers `blocked-vod-ad.invalid` avant chargement : plus de requête 200 sur `/r/ts/` ni sur les iframes Amazon. Les valeurs non-string (TrustedHTML) passent inchangées, le contenu inline des `<script>` n'est pas réécrit, les nœuds feuilles ne sont pas scannés par `querySelectorAll`, et les chaînes HTML détachées ne gonflent pas le compteur
- **Worker : XHR et `importScripts` bloqués aussi** : `hookWorkerFetch` redirige les XHR pubs du worker vers `blocked-vod-ad.invalid` (garde accesseur sur `XMLHttpRequest.prototype.open` : si Twitch le remplace, le nouveau `open` est ré-emballé) et filtre les scripts pubs chargés via `importScripts` (mêmes hôtes que `fetch` : `ads.twitch.tv`, `amazon-adsystem.com`, Tungsten, `/r/ts/`), avec respect du toggle pubs OFF
- **Log de démarrage** : affiche la version du userscript (`v1.1.11`) au lieu de la version interne vaft (`v1`)
- **Tests** : `removeAdSlotMarkers` (média, includeStitched false/true, CRLF, master, playlist propre, entrée non-string), `hideTwitchAdOverlays` (UI, ax-overlay pub/non pub, vidéos Amazon/aria-label, vidéo principale blob:, vidéo sans src, restauration, toggle OFF, stripping), `hookVodAdsDOM` (src, setAttribute, setAttributeNS, setAttributeNode/NS, appendChild/append/insertBefore/replaceChild/prepend/before/after/replaceWith/replaceChildren, CharacterData.before, innerHTML/outerHTML/insertAdjacentHTML, Range, document.write/writeln, insertAdjacentElement, MutationObserver, TrustedHTML, texte inline `<script>`, nœud feuille, HTML détaché/connecté, toggle OFF), worker (marqueurs retirés du m3u8 servi, fuite → stitched conservés, XHR + réinstallation, `importScripts`, toggle OFF) — 205 assertions unitaires + 133 assertions harness

## v1.1.10 (2026-12-16)
- **Pubs CSAI bloquées aussi sur les lives** : Twitch sert maintenant des pubs côté client (CSAI) aussi sur les chaînes live (marqueur `twitch-maf-ad`, requêtes `edge.ads.twitch.tv/ads?bp=preroll|midroll`). Le blocage du circuit pub (`ads.twitch.tv` dont `edge.ads.twitch.tv`, `amazon-adsystem.com`, hôtes Tungsten, scripts `/r/ts/`) ne s'applique plus seulement aux pages VOD : il est actif sur toutes les pages Twitch (live, VOD, player embarqué) quand « Blocage pubs » est ON. `fetch` rejette (`TypeError: Failed to fetch`), XHR et DOM redirigent vers `blocked-vod-ad.invalid`
- **Worker** : le `fetch` du Worker Twitch bloque aussi ces requêtes publicitaires (`isVodAdHost` / `isTwitchAdProxyUrl` injectés dans le blob) pour une chaîne, un objet `URL` ou un objet `Request` — couvre les pubs CSAI demandées depuis le worker
- **Compteurs** : `vodAdsBlocked` reste réservé aux pages VOD ; sur les lives, les requêtes CSAI bloquées sont journalisées (`Pub CSAI bloquée (...) #N — hôte`) sans gonfler le compteur VOD
- **Démarrage `document-start`** : `watchDOM()` observe `document` si `document.documentElement` n'existe pas encore, et les styles du header sont injectés dès que `document.head` existe (plus de crash au démarrage très précoce)
- **Tests** : blocage CSAI sur page live, hôte `ads.twitch.tv`, embed live, DOM live, compteur VOD inchangé sur live, entrées `URL` / `Request`, blocage dans le worker (fetch + toggle pubs OFF) — 138 assertions unitaires + 119 assertions harness

## v1.1.9 (2026-12-16)
- **Compteur « Pub bloquée » fiable** : le log `📺 Pub bloquée — total : N` et `stats.adsBlocked` ne s'incrémentent plus à la simple détection d'une pub (`hasAds && !isStrippingAdSegments`). Le worker envoie désormais `adBlocked: true` uniquement quand une pub est réellement neutralisée (playlist de secours propre sans `AdSignifier`, ou segments pub effectivement bloqués via `HasBlockedAdSegments`). `handleAdBlockBannerMessage()` compte une seule fois par épisode publicitaire et ignore les pubs détectées qui fuitent ; une pub bloquée par le hook VOD reste comptée séparément dans `vodAdsBlocked`
- **Tests** : `HasBlockedAdSegments` (marqueur seul ≠ segments bloqués), `processM3U8` (pub qui fuit → `adBlocked: false` ; segments strippés → `adBlocked: true` ; backup propre → `adBlocked: true` ; backup encore publiable + stripping OFF → `adBlocked: false`), `handleAdBlockBannerMessage` (détection/leak non comptés, blocage compté une fois, reset en fin de pub), branchement réel `hookWindowWorker` → listener `UpdateAdBlockBanner` (faux Worker)

## v1.1.8 (2026-12-16)
- **Pubs VOD — nouveau circuit Amazon/Tungsten** : `shouldBlockVodAdRequest()` bloque aussi les hôtes Tungsten (labels contenant `tungsten`, ex. `www.btd-zaz.tq-tungsten.com`, `sq-tungsten-ts-eu.amazon-adsystem.com`, `adsqtungsten.a9.amazon.dev`) et les scripts proxy Twitch `/r/ts/` (`www.twitch.tv/r/ts/...`, `player.twitch.tv/r/ts/...`) sur les pages VOD uniquement
- **Hook DOM (`hookVodAdsDOM`)** : intercepte les setters `src` de `HTMLScriptElement` / `HTMLIFrameElement` et `Element.prototype.setAttribute` pour rediriger les scripts et iframes pubs VOD (iframe `aax-eu.amazon-adsystem.com/s/iu3`, scripts `www.twitch.tv/r/ts/...`, scripts Tungsten) vers `blocked-vod-ad.invalid` ; les éléments normaux et les pages live ne sont pas touchés
- **Hook XHR réinstallé** : `hookVodAdsXHR()` mémorise l'`open` natif et pose un garde accesseur sur `XMLHttpRequest.prototype.open` (toute réassignation par Twitch est ré-emballée automatiquement) + vérification périodique `ensureVodAdsXhrHook()` (1 s) si Twitch redéfinit `open` via `Object.defineProperty` ou remplace `open` par une non-fonction ; logs `hookVodAdsXHR réinstallé...`
- **Tests** : hôtes Tungsten, `/r/ts/` (VOD/embed/live), hook DOM (scripts/iframes, `setAttribute`, éléments normaux, compteur), garde XHR (assignation, `defineProperty`, timer, `open` supprimé/non-fonction)

## v1.1.7 (2026-12-16)
- **Compteur « Pubs VOD bloquées »** : nouveau champ `vodAdsBlocked` dans `stats` (persisté dans `twitchnosub-stats`, 0 par défaut pour les anciennes sauvegardes), incrémenté dans `shouldBlockVodAdRequest` à chaque requête pub VOD bloquée (`fetch` / `XMLHttpRequest`) avec `saveStats()`
- **Panneau Stats** : nouvelle ligne « Pubs VOD bloquées » ; `refreshStatsPanel()` met à jour les compteurs en direct si le panneau est ouvert (pubs live, pubs VOD, VODs débloquées)
- **Console** : le résumé au chargement affiche aussi `📺 Pubs VOD bloquées` ; le log de blocage VOD indique le total VOD
- **Restauration robuste** : `loadStats()` / `readStat()` normalisent les valeurs de `twitchnosub-stats` (champs absents ou invalides → 0, y compris les anciennes sauvegardes sans `vodAdsBlocked`)
- **Tests** : assertions ajoutées sur l'incrément de `vodAdsBlocked`, les appels `saveStats()` / `refreshStatsPanel()`, le rendu du panneau, la migration d'ancienne sauvegarde et `logStats()`

## v1.1.6 (2026-12-16)
- **Blocage des pubs sur les VODs (replays)** : les pubs VOD sont des pubs côté client (CSAI), absentes du m3u8, donc invisibles du hook worker. Le script bloque désormais, sur les pages VOD uniquement (`/videos/<id>`, `/<chaîne>/v/<id>`, player embarqué `player.twitch.tv/?video=v<id>`), les requêtes vers `edge.ads.twitch.tv` et `amazon-adsystem.com` : `fetch` rejette avec `TypeError('Failed to fetch')` et `XMLHttpRequest.open` redirige vers un hôte `.invalid` (erreur réseau pour le player, qui joue la VOD sans pub)
- **Respect du toggle pubs** : si « 📺 Blocage pubs » est OFF (`tnsAdsEnabled = false`), les pubs VOD ne sont pas bloquées ; les pages live ne sont pas touchées (chemin vaft inchangé)
- Tests unitaires ajoutés pour `shouldBlockVodAdRequest` (page VOD, page chaîne `/v/<id>`, player embarqué, page live, toggle OFF, hôte usurpé)

## v1.1.5 (2026-11-12)
- **Fix blocage des midroll ads** : `processM3U8` ne renvoie plus le playlist brut quand les infos de résolution sont absentes. Le stripping (`stripAdSegments`) s'applique désormais même sans `currentResolution`, et un `streamInfo` temporaire (persisté, `IsTemporary`) est créé pour les playlists midroll jamais vues via `/channel/hls/` → les midrolls sont de nouveau bloqués
- **Fix `updateAdblockBanner` manquante** : fonction perdue lors du refactor modulaire (appelée par `worker-utils.js` et `player.js`) → `ReferenceError` à chaque pub. Réimplémentée d'après vaft (overlay « Blocking ads »)
- **Fix `TypeError: Cannot read properties of undefined (reading 'match')`** : coquille de casse dans `fetch-worker.js` (`EncodingsM3U8` testé, `.match` appelé sur `EncodingsM3u8`) qui faisait crasher `processAfter` à chaque requête `/channel/hls/`
- **Fix compteur « Pub bloquée » qui s'emballait** : l'état du `streamInfo` temporaire est persisté entre les refreshs du playlist, plus d'incrément à chaque seconde
- **Robustesse** : `getServerTimeFromM3u8` retourne `null` si le playlist est absent ; match nul géré dans la vérification du cache d'encodages

## v1.1.4 (2026-11-10)
- **Refactor modulaire** : le script monolithique (~1 500 lignes) est découpé en 14 modules dans `src/` (déclarations d'options, GQL, tokens d'accès, fetch worker, worker utils, stripping pubs, player, fetch hook, stockage, UI, orchestration) + `build.js` pour concaténation → `combined/twitch-combined.user.js`
- **Variables globales centralisées** dans `src/core/globals.js` (évite les erreurs de référence temporelle TDZ liées à l'ordre de concaténation)
- **Injection des boutons header robuste** : `MutationObserver` + `setInterval` de secours (2s) avec timeout 30s, logs de diagnostic `[TwVodNoAdsJCed]` en console
- **Tests unitaires** (`combined/test-unit.js`) : couverture de `stripAdSegments`, `parseAttributes`, `hookFetch` — 18 assertions
- **CI GitHub Actions** : `.github/workflows/ci.yml` (lint + format + vérification syntaxe + 2 harness sur push/PR) et `.github/workflows/release.yml` (vérifie `@version` == tag, build, tests, release GH sur tag `v*`)
- **JSDoc** sur toutes les fonctions publiques des 14 modules `src/`
- **`getWasmWorkerJsAsync`** (fetch asynchrone) ajouté en complément du XHR synchrone (nécessaire dans le constructeur `new Worker()` de Twitch)

## v1.1.3 (2026-08-25)
- **Toggles infaillibles** : si le reload du player échoue (player introuvable/en pause), la page se recharge automatiquement pour garantir l'application — plus aucun cas où le toggle semble ne rien faire
- **Diagnostic** : le worker confirme l'application des flags (`FeatureFlagsAck` → log `✅ Flags appliqués dans le worker`), logs clairs à chaque étape du toggle

## v1.1.2 (2026-08-25)
- **Toggles appliqués immédiatement** : basculer pubs/VODs recharge maintenant le player (au lieu d'attendre le prochain fetch) → couper « VODs sub-only » affiche le paywall tout de suite, couper « Blocage pubs » fait repasser les pubs immédiatement
- Harness étendu : portes pubs/VODs de `hookWorkerFetch` testées (bypass, stripping, dé-mute) — 110 assertions au total

## v1.1.1 (2026-08-25)
- **Fix double comptage `vodsUnlocked`** : le worker envoie maintenant le `vodId` avec `VodBypassed`, le contexte page dédoublonne via un `Set` de session → les re-fetch du player (switch de qualité, retries) ne comptent plus la même VOD plusieurs fois
- **Retry GQL dans `buildVodPlaylist`** : la requête de métadonnées VOD passe par `gqlRequestWithRetry` (backoff 1s/2s/4s, 3 tentatives) au lieu d'un fetch brut à un seul essai
- **Fix boutons absents sur la page chaîne** : `share-button` devient l'ancrage principal (unique à la barre), le ⋮ prend le dernier match (la nav du haut en a un aussi), et l'injection est ré-essayée toutes les 2s → plus de boutons perdus au re-render du header
- **Panneau Stats** : le bouton 📊 ouvre un menu déroulant (stats + toggles), le toast est supprimé
- **Toggles indépendants pubs / VODs** : `twitchnosub-ads` / `twitchnosub-vods` (localStorage) → on peut garder le blocage des pubs tout en désactivant le bypass VOD (ou l'inverse), portes branchées dans le worker (usher/m3u8/channel-hls) et la page (token, bannière, buffering)
- **Application à chaud (sans reload)** : les toggles envoient `UpdateFeatureFlags` aux workers via postMessage, les flags page sont mutables, le pill se met à jour instantanément — seul le bouton maître ⏻ ON/OFF recharge encore la page

## v1.1.0 (2026-08-25)
- Renommage du projet en **TwVodNoAdsJCed** + publication GitHub
- Header userscript mis à jour : `@name` = TwVodNoAdsJCed, `@namespace` / `@updateURL` / `@downloadURL` → `Endymi0n74/TwVodNoAdsJCed`, `@version` 1.1.0
- Boutons **📊 Stats** et **⏻ ON/OFF** placés dans la barre du bas du header (à gauche, au niveau viewers/durée)
- Nettoyage : `combined/build.js` (cassé) et `strip/` (marqué BAD) supprimés

## v1.0.9 (2026-08-25)
- Stats en console au chargement + logs en direct (`📺 Pub bloquée`, `🎬 VOD sub-only débloquée`)
- Le compteur `vodsUnlocked` est enfin incrémenté : le worker envoie `VodBypassed` au contexte page après un bypass réussi

## v1.0.8 (2026-08-25)
- **Trick audio** : dé-mute des VODs — remplacement `-unmuted` → `-muted` dans les playlists cloudfront (méthode TwitchNoSub)

## v1.0.7 (2026-08-25)
- **Fix VODs sub-only (cause racine)** : Twitch renvoie un 403 serveur sur `usher.ttvnw.net/vod/` → le script construit un playlist CDN direct depuis les métadonnées GQL (`seekPreviewsURL`), qualité par qualité
- Panneau d'options supprimé (demande utilisateur) — le kill-switch `twitchnosub-enabled` est conservé

## v1.0.6 (2026-08-25)
- UI v2 : styles centralisés, toggles sans re-render, stats en cartes (abandonné en v1.0.7)

## v1.0.5 (2026-08-25)
- UI : panneau latéral coulissant (bouton flottant + toggles + stats + bouton disable)

## v1.0.4 (2026-08-25)
- Toasts corrigés — déclenchés sur tous les types de pub

## v1.0.3 (2026-08-25)
- Error 3000 : `gqlRequestWithRetry` ajouté au blob Worker (appelé par `getAccessToken` dans le worker)

## v1.0.2 (2026-08-25)
- Error 3000 : fetch filter agressif retiré (bloquait des URLs légitimes)

## v1.0.1 (2026-08-25)
- Freeze midroll : stats/toasts déplacés du contexte Worker vers le contexte page

## v1.0.0 (2026-08-25)
- Script combiné : `vaft` (ad blocking) + RestrictionRemover (VODs sub-only)
- GQL retry (3 tentatives, backoff exponentiel), whitelist, stats, settings, toasts
- Métadonnées corrigées (@namespace/@updateURL → ce fork)
