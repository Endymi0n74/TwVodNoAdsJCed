# 📋 MEMORY — TwVodNoAdsJCed (version modulaire)

**Règle immuable :** MEMORY.md MUST be updated after every code change — no exceptions.

## État actuel

- **Répertoire de travail :** `D:\codex\TwVodNoAdsJCed`
- **Version :** 1.1.11 (source unique : fichier `VERSION` ; commitée `87f42ef`, poussée, tag `v1.1.11` + release GitHub Latest publiée ; asset `twitch-combined.user.js` 150 018 o, sha256 `747816930a4f8e0529bdfa658702a1638ad8c51b78a406a9d1dee565940556d1`)
- **Statut :** build modulaire opérationnel, tous les tests OK

## Structure (modulaire)

```
D:\codex\TwVodNoAdsJCed/
├── .gitignore
├── .eslintrc.json
├── .prettierrc
├── VERSION                     # Source unique de la version userscript (X.Y.Z)
├── package.json                # Sans champ version (pas de duplication)
├── build.js                    # Concatène src/ → combined/twitch-combined.user.js (lit VERSION, injecte @version + ourScriptVersion)
├── scripts/
│   ├── extract-release-notes.js      # Extrait la section CHANGELOG d'une version
│   ├── extract-release-notes.test.js # Tests extraction notes de release (12 assertions)
│   └── version.test.js               # Tests source unique de version (10 assertions, build en dossier temporaire)
├── combined/
│   ├── twitch-combined.user.js # Généré par build.js (à installer dans Tampermonkey)
│   ├── test-buildVodPlaylist.js # Harness de test Node (133 assertions)
│   └── test-unit.js             # Tests unitaires (stripAdSegments, parseAttributes, hookFetch, shouldBlockVodAdRequest + hooks VOD)
├── src/
│   ├── core/
│   │   ├── globals.js          # TOUTES les variables globales partagées (déclarées en premier, TDZ-safe)
│   │   ├── declareOptions.js   # Options par défaut (scope page + worker)
├── .github/
│   └── workflows/
│       ├── ci.yml               # CI sur push/PR master : lint, format, check, tests
│       └── release.yml          # Release auto sur tag v* : vérifie version, build, tests, notes depuis CHANGELOG.md, release GH
├── src/
│   ├── core/
│   │   ├── declareOptions.js    # Options par défaut (scope page + worker)
│   │   ├── server-time.js       # getServerTimeFromM3u8 / replaceServerTimeInM3u8
│   │   ├── attributes.js        # parseAttributes (m3u8)
│   │   ├── vod.js               # buildVodPlaylist, isValidQuality, createServingID
│   │   ├── gql.js               # gqlRequest, gqlRequestWithRetry (retry 1s/2s/4s)
│   │   ├── access-token.js      # getAccessToken (PlaybackAccessToken)
│   │   ├── fetch-worker.js      # hookWorkerFetch (hook fetch dans le worker)
│   │   ├── worker-utils.js      # hookWindowWorker (injection Worker blob)
│   │   ├── ads.js               # stripAdSegments, processM3U8, getStreamUrlForResolution
│   │   ├── player.js            # getPlayerAndState, doTwitchPlayerTask, monitorPlayerBuffering
│   │   ├── fetch-hook.js        # hookFetch (contexte page), shouldBlockVodAdRequest + hookVodAdsXHR (garde anti-remplacement) + hookVodAdsDOM (pubs VOD : Amazon/Tungsten/r/ts), handleWorkerFetchRequest
│   │   └── storage.js           # stats (adsBlocked, vodAdsBlocked, vodsUnlocked), saveStats, logStats, kill-switches, applyFeatureFlag
│   ├── ui.js                    # Boutons header, panneau stats (+ refreshStatsPanel), CSS (MutationObserver)
│   └── main.js                  # Orchestration, onContentLoaded, assemble final
└── MEMORY.md
```

## Commandes

| Commande | Rôle |
|----------|------|
| `node build.js` | Regénère `combined/twitch-combined.user.js` depuis `src/` (version lue dans `VERSION`) |
| `node scripts/version.test.js` | Vérifie la source unique de version (VERSION, package.json/lock sans version, placeholder, build, badges dynamiques) |
| `node scripts/extract-release-notes.test.js` | Vérifie l'extraction des notes de release depuis `CHANGELOG.md` |
| `node --check combined/twitch-combined.user.js` | Vérification syntaxe JS |
| `node combined/test-buildVodPlaylist.js` | Tests du bypass VOD + portes pubs/VODs + blocage CSAI worker (133 assertions) |
| `node combined/test-unit.js` | Tests unitaires (stripAdSegments, parseAttributes, hookFetch, shouldBlockVodAdRequest VOD + live + hooks + garde XHR + hookVodAdsDOM complet + worker, panneau stats, removeAdSlotMarkers, hideTwitchAdOverlays — 205 assertions) |
| `npm run lint` | ESLint sur `src/` et `build.js` |
| `npm run format` | Prettier sur `src/` et `build.js` |

## Améliorations 1→5 déjà appliquées

1. **XMLHttpRequest synchrone** (`worker-utils.js`) : `getWasmWorkerJs` garde la lecture synchrone (nécessaire dans le constructeur `new Worker()` synchrone de Twitch) mais avec gestion d'erreur propre (try/catch, vérification HTTP status, console.error). Ajout de `getWasmWorkerJsAsync` (fetch) pour usages futurs.
2. **setInterval → MutationObserver** (`ui.js`) : `injectHeaderButtons` utilise maintenant un `MutationObserver` sur `document.documentElement` qui se déconnecte après la première injection réussie, avec timeout de sécurité 10s. Plus de polling toutes les 2s.
3. **Tests unitaires** (`combined/test-unit.js`) : couverture de `stripAdSegments` (cache, compteur, PREFETCH, AllSegmentsAreAdSegments), `parseAttributes` (CODECS, RESOLUTION, BANDWIDTH, FRAME-RATE), `hookFetch` (picture-by-picture, UpdateDeviceId, passthrough non-GQL).
4. **CI GitHub Actions** : `.github/workflows/ci.yml` (lint + format + check + 2 harness + tests scripts sur push/PR) et `.github/workflows/release.yml` (vérifie `VERSION` == tag, build, vérifie `@version` construit == tag, tests, extrait les notes de `CHANGELOG.md` via `scripts/extract-release-notes.js` avec lien `Full Changelog` vers le tag précédent, release GH avec pièce jointe — plus de `gh release edit` manuel).
5. **JSDoc** : toutes les fonctions publiques des 14 modules `src/` ont des JSDoc complets (@param, @returns, @example, @type).

## Points d'attention (régressions à éviter)

1. **Ordre de concaténation dans build.js** : les fonctions déclarées avec `function` sont hissées, mais l'ordre doit rester logique.
2. **Blob Worker** : `hookWorkerFetch` et `hookWindowWorker` construisent un blob qui fait `${maFonction.toString()}`. Toute fonction appelée depuis le blob doit être déclarée dans un module concaténé.
3. **Variables globales du worker** : `GQLDeviceID`, `AuthorizationHeader`, `ClientVersion`, `ClientSession`, `ClientIntegrityHeader`, `tnsAdsEnabled`, `tnsVodsEnabled` sont injectées dans le blob à sa construction.
4. **`isActivelyStrippingAds`** : variable partagée entre le handler de message du worker et `monitorPlayerBuffering`.
5. **Pas de `try/catch {}` vide** : ajouter au moins un `console.warn` dans les blocs catch (règle ESLint `no-empty` avec `allowEmptyCatch: false`).
6. **Taille du .user.js** : les JSDoc sont inclus dans le fichier généré (95.4 Ko). Acceptable pour Tampermonkey.

## Correctifs récents

- **Version unifiée dans `VERSION` (source unique)** — commit `fe12a9b`, poussé sur `origin/master`, CI verte (étape `Test version single source`) : `VERSION` (X.Y.Z) est désormais la seule source de la version userscript. `build.js` lit `VERSION`, l'injecte dans `@version` de l'en-tête et remplace le placeholder `__SCRIPT_VERSION__` de `src/main.js` (`ourScriptVersion`), puis vérifie que les deux sont présents dans le fichier généré. `package.json` et `package-lock.json` n'ont plus de champ `version` (npm ci fonctionne sans). Les badges README (FR/EN) utilisent le badge dynamique shields.io `github/v/release` (plus de version en dur). `scripts/extract-release-notes.test.js` lit `VERSION` pour vérifier la section CHANGELOG courante. Nouveau test `scripts/version.test.js` (10 assertions : format VERSION, absence de version dans package.json/package-lock, placeholder dans src/main.js, build réel en dossier temporaire avec injection `@version` + `ourScriptVersion`, échec si VERSION invalide/absent ou placeholder absent, version dans le build courant, badges dynamiques) exécuté par la CI et le workflow Release. Workflow Release : vérifie `VERSION` == tag avant build, puis `@version` construit == tag après build. Pour une release : modifier `VERSION` + ajouter la section `CHANGELOG.md`, puis taguer `vX.Y.Z`.

- **Notes de release automatisées (workflow Release + scripts/extract-release-notes.js)** — commit `dab8085`, poussé sur `origin/master`, CI verte (étape `Test release notes extraction`) : le workflow `.github/workflows/release.yml` extrait désormais la section `## v<version>` de `CHANGELOG.md` via `node scripts/extract-release-notes.js "$TAG" CHANGELOG.md "$PREV_TAG" "$GITHUB_REPOSITORY" > release-notes.md` et la passe à `softprops/action-gh-release@v2` via `body_path` (plus de `generate_release_notes` ni de `gh release edit` manuel). `actions/checkout@v4` utilise `fetch-depth: 0` pour récupérer les tags ; `PREV_TAG` est calculé avec `git describe --tags --abbrev=0 "${GITHUB_REF_NAME}^"` et ajoute la ligne `**Full Changelog**: https://github.com/<repo>/compare/<prev>...v<version>` (omise s'il n'y a pas de tag précédent). Le script échoue (exit 1) si la section est absente ou vide (titre seul rejeté), gère les fins de ligne CRLF et accepte la version avec ou sans préfixe `v`. `release-notes.md` est ajouté au `.gitignore`. Tests automatisés dans `scripts/extract-release-notes.test.js` (version courante de `package.json`, v1.1.11/v1.1.10, préfixe `v`, collision 1.1.1/1.1.10, CRLF, version absente/vide, section vide, lien Full Changelog, tag sans dépôt) exécutés par une étape CI (`Test release notes extraction`). Vérifié localement : extraction v1.1.11 et v1.1.10 identique au contenu publié (au format de ligne vide près), tag précédent `v1.1.10` détecté, version absente → exit 1.

- **Pubs live : marqueurs pub retirés du m3u8 + UI/vidéos pubs masquées + XHR/importScripts worker (v1.1.11, ads.js + fetch-worker.js + worker-utils.js + player.js + main.js)** : `removeAdSlotMarkers(textStr, includeStitched)` retire les lignes `#EXT-X-DATERANGE` `CLASS="twitch-maf-ad"` (slot pub CSAI live) des playlists média servies au player ; `CLASS="twitch-stitched-ad"` et `CLASS="twitch-ad-quartile"` ne sont retirés que si `includeStitched` est true (segments pub réellement bloqués, `HasBlockedAdSegments`), pour ne pas masquer l'UI d'une pub qui fuit (master et playlists propres inchangées, `twitch-trigger` conservé). Appelée dans `hookWorkerFetch` après `processM3U8` quand `tnsAdsEnabled` (fonction injectée dans le blob par `worker-utils.js`). Le player Twitch ne voit plus le slot pub CSAI : plus d'UI « Publicité (0:XX) » ni de réduction du stream pour ce slot ; la détection worker continue de lire le m3u8 brut. `hideTwitchAdOverlays()` (player.js) masque `[data-test-selector="sda-wrapper"]`, `[data-a-target="video-ad-label"]`, `[data-a-target="video-ad-countdown"]`, `[data-test-selector="ad-banner-default-id"]` et `[data-a-target="ax-overlay"]` quand son texte annonce une pause pub (ou si `isActivelyStrippingAds`, mis à jour avant l'appel dans `updateAdblockBanner`), et masque/mute/pause les `<video>` pubs autonomes (`media-amazon.com` ou aria-label pub avec src non vide, jamais les vidéos `blob:` du player principal, restauration des vidéos recyclées) ; appelée à chaque tick de `monitorPlayerBuffering` (600 ms) et dans `updateAdblockBanner`. `hookWorkerFetch` bloque aussi les XHR pubs du worker (redirection `blocked-vod-ad.invalid`, garde accesseur sur `XMLHttpRequest.prototype.open` qui ré-emballe un `open` remplacé par Twitch) et filtre les scripts pubs via `importScripts` (mêmes hôtes, toggle pubs OFF respecté). `hookVodAdsDOM` (fetch-hook.js) ferme la fuite des scripts `/r/ts/` et iframes `amazon-adsystem.com` / `edge.ads.twitch.tv` / Tungsten insérés dans le DOM : hooks sur `appendChild`, `insertBefore`, `replaceChild`, `append`, `prepend`, `before`, `after`, `replaceWith`, `replaceChildren`, `insertAdjacentElement`, `CharacterData.before/after/replaceWith` (neutralisation du nœud et de son sous-arbre avant insertion), `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `Range.createContextualFragment`, `document.write`/`writeln` (réécriture des balises `<script>`/`<iframe>` pubs avant parsing, sans toucher au contenu inline des `<script>`), `setAttributeNS`, `setAttributeNode`, `setAttributeNodeNS`, plus un `MutationObserver` en filet de sécurité ; URLs pubs remplacées par `blocked-vod-ad.invalid` avant chargement. Les valeurs non-string (TrustedHTML) passent inchangées, les nœuds feuilles ne sont pas scannés par `querySelectorAll`, et `shouldBlockVodAdRequest(url, transport, false)` permet de classifier sans incrémenter le compteur (HTML détaché/inerte). `main.js` loggue la version affichée `ourScriptVersion = '1.1.11'` (au lieu de la version interne vaft `1`). Tests : 205 assertions unitaires + 133 assertions harness (dont `removeAdSlotMarkers` includeStitched false/true, `hideTwitchAdOverlays`, `hookVodAdsDOM` complet, XHR + réinstallation/importScripts worker, marqueurs retirés du m3u8 servi, fuite → stitched conservés). Test navigateur headless Edge (build local v1.1.11) : bytell2 289 s et jynxzi 121 s sans pub ni UI pub ; caseoh_ : pré-roll `Pub CSAI bloquée (xhr) #1 — edge.ads.twitch.tv` à 4 s, aucune UI pub, lecture continue 146 s ; aucun midroll `twitch-maf-ad` observé pendant la fenêtre de test. Test DOM réel (caseoh_, v1.1.11) : 0 requête `/r/ts/`, seule image Twitch `TWILIGHT_BLOCKER_PROBE` amazon-adsystem en 200 (pas script/iframe) ; script `/r/ts` + iframes Amazon créés en page via `appendChild`/`innerHTML`/`setAttribute` → tous réécrits en `blocked-vod-ad.invalid`, 4 requêtes `.invalid` en échec (status null), aucune requête pub 200. Audits effectués (un par demande), corrections appliquées (gating stitched/quartile, ordre `isActivelyStrippingAds`, vidéo sans src, garde XHR worker, TrustedHTML, texte inline `<script>`, nœuds feuilles, HTML détaché sans compteur, docs).

- **Pubs CSAI bloquées aussi sur les lives (v1.1.10, fetch-hook.js + fetch-worker.js + worker-utils.js + main.js + ui.js)** : Twitch sert des pubs CSAI aussi sur les lives (`twitch-maf-ad`, requêtes `edge.ads.twitch.tv/ads?bp=preroll|midroll`). `shouldBlockVodAdRequest()` ne limite plus le blocage aux pages VOD : le circuit pub (`ads.twitch.tv` dont `edge.ads.twitch.tv`, `amazon-adsystem.com`, Tungsten, `/r/ts/`) est bloqué sur toutes les pages (live, VOD, embeds, accueil) quand `tnsAdsEnabled` est true. `fetch` rejette, XHR/DOM redirigent vers `blocked-vod-ad.invalid`. Sur les pages VOD, `stats.vodAdsBlocked` est incrémenté comme avant ; sur les autres pages (live), la requête bloquée est seulement journalisée `Pub CSAI bloquée (transport) #N — hôte` pour ne pas gonfler le compteur VOD. Le `fetch` du Worker Twitch (`hookWorkerFetch`) bloque aussi ces hôtes (`isVodAdHost`/`isTwitchAdProxyUrl` injectés dans le blob par `worker-utils.js`) pour une chaîne, un objet `URL` ou un objet `Request`. Robustesse `document-start` : `watchDOM()` observe `document` si `document.documentElement` est absent, `injectStyles()` attend `document.head` (appelé à chaque tentative de `injectHeaderButtons`). Tests navigateur réels (Edge headless, build local) : (1) live Jynxzi — `fetch('https://edge.ads.twitch.tv/...')` rejeté `TypeError: Failed to fetch`, XHR redirigé vers `blocked-vod-ad.invalid` (NetworkError), log `Pub CSAI bloquée (fetch) #1 — edge.ads.twitch.tv`, stream live lu normalement (68 s) ; (2) VOD Jynxzi 2959698980 — `fetch` edge.ads rejeté, log `Pub VOD bloquée (fetch) #1 — edge.ads.twitch.tv — total VOD : 1`, 3 requêtes pubs bloquées (`vodAdsBlocked: 3`), VOD lue normalement (17,8 s, 1280 px). Tests : 138 assertions unitaires + 119 assertions harness.

- **Compteur « Pub bloquée » fiable (v1.1.9, ads.js + worker-utils.js + fetch-worker.js)** : le compteur `stats.adsBlocked` et le log `📺 Pub bloquée — total : N` ne s'incrémentent plus à la simple détection d'une pub (`hasAds && !isStrippingAdSegments`, qui comptait aussi les pubs qui passaient). `processM3U8` calcule `adBlocked` : vrai uniquement si une playlist de secours propre sans `AdSignifier` est servie, ou si `stripAdSegments` a réellement bloqué au moins un segment pub (nouveau flag `streamInfo.HasBlockedAdSegments`, distinct du simple marqueur `stitched`). `handleAdBlockBannerMessage(data, state)` ne compte/loggue que si `hasAds && adBlocked`, une seule fois par épisode publicitaire (reset quand `hasAds` devient false). Les pubs VOD restent comptées par `vodAdsBlocked`. Tests : `HasBlockedAdSegments` (marqueur seul ≠ blocage), `processM3U8` (leak → `adBlocked:false`, strippé → `adBlocked:true`, backup propre → `adBlocked:true`, backup contenant encore `stitched` + stripping OFF → `adBlocked:false`), `handleAdBlockBannerMessage` (détection/leak non comptés, anti-doublon, reset, total 2), branchement réel `hookWindowWorker` → listener `UpdateAdBlockBanner` (faux Worker : non bloquée non comptée, bloquée comptée une fois, reset). 127 assertions à l'époque (138 au total en v1.1.10).

- **Pubs VOD : circuit Amazon/Tungsten + garde XHR (v1.1.8, fetch-hook.js + main.js)** : `shouldBlockVodAdRequest()` bloque aussi les hôtes Tungsten (tout label d'hôte contenant `tungsten`) et les scripts proxy Twitch `/r/ts/...` (`www.twitch.tv`, `player.twitch.tv`) sur les pages VOD uniquement. `hookVodAdsDOM()` remplace les setters `src` de `HTMLScriptElement`/`HTMLIFrameElement` et `Element.prototype.setAttribute` (script/iframe) pour rediriger pubs VOD (iframe `aax-eu.amazon-adsystem.com`, scripts `/r/ts`, Tungsten) vers `https://blocked-vod-ad.invalid/`. `hookVodAdsXHR()` mémorise l'`open` natif (`vodAdsXhrNativeOpen`) et pose un garde accesseur sur `XMLHttpRequest.prototype.open` (ré-emballe toute réassignation Twitch ; secours par assignation si `defineProperty` échoue) + `setInterval(ensureVodAdsXhrHook, 1000)` pour survivre à une redéfinition par `Object.defineProperty` ou à un `open` supprimé/non-fonction (marqueur `__twVodAdsHooked`, erreur du garde journalisée une seule fois via `vodAdsXhrGuardFailed`). Tests unitaires : 99 assertions à l'époque (hôtes Tungsten, `/r/ts` VOD/embed/live, garde XHR assignation + defineProperty + timer + open natif, hook DOM src/setAttribute/éléments normaux/page live).

- **Compteur des pubs VOD bloquées (v1.1.7, globals.js + storage.js + fetch-hook.js + ui.js + worker-utils.js)** : nouveau champ `stats.vodAdsBlocked` (persisté dans `twitchnosub-stats`, 0 par défaut pour les anciennes sauvegardes), incrémenté dans `shouldBlockVodAdRequest()` à chaque requête pub VOD bloquée (`fetch` / `XMLHttpRequest`) avec `saveStats()` et `refreshStatsPanel()`. Le panneau Stats affiche une ligne « Pubs VOD bloquées » en plus de « Pubs bloquées » et « VODs débloquées » ; `refreshStatsPanel()` met à jour les compteurs en direct quand le panneau est ouvert (appelé aussi depuis worker-utils.js pour `adsBlocked` et `vodsUnlocked`). Le résumé console au chargement affiche `📺 Pubs VOD bloquées` et le log de blocage VOD indique `— total VOD : N`. `loadStats()` normalise les valeurs restaurées (`readStat()` : champs absents/invalides → 0, donc une ancienne sauvegarde sans `vodAdsBlocked` démarre à 0). Tests unitaires : 61 assertions (incrément du compteur, `saveStats()`, `refreshStatsPanel()`, cas non pub / page live / toggle OFF, rendu du panneau et mise à jour en direct, migration d'ancienne sauvegarde + `logStats()`).

- **Pubs VOD (replays) de retour (v1.1.6, fetch-hook.js + main.js)** : les pubs des VODs sont côté client (CSAI), absentes du m3u8 → le hook worker ne les voit jamais. `shouldBlockVodAdRequest()` + `hookVodAdsXHR()` bloquent les requêtes vers `edge.ads.twitch.tv` et `amazon-adsystem.com` uniquement sur les pages VOD (`/videos/<id>`, `/<chaîne>/v/<id>`, player embarqué `player.twitch.tv/?video=v<id>`) et si `tnsAdsEnabled` est true. `fetch` rejette (`TypeError('Failed to fetch')`), `XMLHttpRequest.open` redirige vers `https://blocked-vod-ad.invalid/` (erreur réseau pour le player, qui joue la VOD sans pub). Repris de ryanbr/TwitchAdSolutions PR #265 (v68.5.20). Pages live : chemin inchangé. Tests ajoutés dans `combined/test-unit.js` (détection + intégration hookFetch/hookVodAdsXHR ; le harness async attend maintenant la fin des tests avant le résumé).

- **Blocage des midroll ads (processM3U8, src/core/ads.js)** : le `return textStr` précoce quand `streamInfo.Urls[url]` est absent (cas des midrolls, dont l'URL m3u8 n'est pas dans la map des résolutions du live) empêchait tout stripping/backup-player → le midroll fuyait. Le stripping (`stripAdSegments`, détection par `AdSignifier`) s'applique maintenant même sans `currentResolution` ; seul le backup player (qui nécessite `currentResolution`) reste conditionné. Les midrolls sont de nouveau bloqués.

- **Midrolls dont l'URL n'est pas enregistrée (processM3U8, src/core/ads.js)** : quand `StreamInfosByUrl[url]` est undefined (midroll jamais vu via `/channel/hls/`), la fonction retournait `textStr` brut sans aucun stripping. Elle crée maintenant un `streamInfo` minimal temporaire (`IsTemporary: true`), **persisté** dans `StreamInfosByUrl[url]` pour que `IsShowingAd` survive aux refreshs du playlist (évite le spam de « Pub bloquée »), et supprimé en fin de pub. Le cache `AdSegmentCache` partagé assure la déduplication.

- **`updateAdblockBanner` manquante (src/core/player.js)** : perdue lors du refactor modulaire (appelée par `worker-utils.js` et `player.js`, jamais définie) → `ReferenceError` à chaque `UpdateAdBlockBanner`. Réimplémentée d'après vaft : overlay `.adblock-overlay` dans `.video-player`, texte « Blocking [midroll] ads (stripping) », met à jour `isActivelyStrippingAds`.

- **Coquille `EncodingsM3u8` (src/core/fetch-worker.js)** : la condition testait `EncodingsM3U8` (majuscule) mais appelait `.match` sur `EncodingsM3u8` (minuscule, inexistant) → `TypeError: Cannot read properties of undefined (reading 'match')` à chaque requête `/channel/hls/`. Corrigé (bonne casse + match nul géré). `getServerTimeFromM3u8` retourne aussi `null` si le playlist est absent/falsy.

## Fichiers à ne jamais toucher sans raison

- `combined/test-buildVodPlaylist.js` — harness de test, doit rester synchronisé avec `src/`
- `combined/test-unit.js` — tests unitaires, doit rester synchronisé avec `src/`

## Backlog restant (après améliorations 1→5)

- [ ] Remplacer définitivement le XHR synchrone dans `getWasmWorkerJs` (nécessite restructuration du constructeur Worker)
- [ ] Ajouter des tests pour `getPlayerAndState`, `doTwitchPlayerTask`
- [ ] Mettre à jour le repo GitHub avec cette version modulaire
