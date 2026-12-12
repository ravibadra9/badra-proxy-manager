# Badra Proxy Manager — Technical Handoff & Architecture Guide

> **Version:** `1.0.10` (Chrome Manifest V3)  
> **Repository:** `ravibadra9/badra-proxy-manager`  
> **Purpose:** Multi-account Webshare proxy manager with sticky location pinning, automatic bandwidth/error failover, fail-closed global proxy guard, live latency + Mbps speed testing, translucent floating HUD, startup verification gate, and GitHub OTA release checks.

---

## 1. File Structure

```text
manifest.json                 # MV3 manifest (permissions: proxy, webRequest, webRequestAuthProvider, storage, alarms, tabs)
HANDOFF.md                    # This architecture & handoff document
README.md                     # User installation & release instructions
.github/workflows/release.yml # Auto-builds badra-proxy-manager-vX.Y.Z.zip on tag push v*
icons/                        # icon16.png, icon48.png, icon128.png
src/
  background.js               # MV3 service worker (proxy PAC, auth, health check, failover, speed test, alarms, message bus)
  content/
    hud.js                    # Self-contained classic content script rendering translucent Shadow DOM HUD on <all_urls>
  popup/
    popup.html                # Extension popup UI (Power ON/OFF, status card, 3 tabs: APIs & Proxies, Location & Settings, HUD & OTA)
    popup.css                 # Dark-glass styling for popup
    popup.js                  # Popup controller communicating with background.js via chrome.runtime.sendMessage
  startup/
    startup.html / startup.js # Browser-launch Green Signal verification page (chrome.runtime.onStartup)
    guard.html / guard.js     # Fail-closed guard screen shown when enabled=true and signal !== "green"
  shared/
    storage.js                # chrome.storage.local defaults, getters/setters, exhaustion & summary helpers
    webshare.js               # Webshare API v2 client (/subscription/, /subscription/plan/, /stats/aggregate/, /proxy/list/)
    proxySelector.js          # Sticky proxy selection algorithm + fail-closed PAC script generator
    format.js                 # Decimal GB/MB formatting, speed rating helpers, manual proxy parser
    ota.js                    # GitHub Releases API semver checker
```

---

## 2. Core Mechanisms (How Everything Works)

### A. Webshare API Integration (`src/shared/webshare.js`)
Each user-pasted API token queries Webshare API v2 (`https://proxy.webshare.io/api/v2`) with `Authorization: Token <apiKey>`:
1. `GET /subscription/` -> retrieves `plan`, `throttled`, `paused`.
2. `GET /subscription/plan/<planId>/` -> retrieves `bandwidth_limit` (expressed in **decimal GB**, i.e., `1 GB = 1,000,000,000 bytes`).
3. `GET /stats/aggregate/?plan_id=<planId>` -> retrieves `bandwidth_total` (bytes), `requests_total`.
4. `GET /proxy/list/?mode=direct&page=<n>&page_size=100` (paginated) -> retrieves `proxy_address`, `port`, `username`, `password`, `country_code`, `city_name`, `valid`.

**Important Webshare Behavioral Discovery:**
Webshare's `/stats/aggregate/` and `/subscription/` (`throttled` flag) can lag behind real-time enforcement. An account whose bandwidth is actually exhausted can still report e.g. `64 MB / 1.00 GB` and `throttled: false` in the REST API while the proxy servers themselves immediately reject traffic with:
- `HTTP/1.1 402 Payment Required`
- `X-Webshare-Error: 402`
- `X-Webshare-Reason: bandwidthlimit`

On HTTPS `CONNECT` tunnels, Chromium collapses `402` into `net::ERR_TUNNEL_CONNECTION_FAILED` without exposing headers. Therefore, `testProxyTunnel()` in `src/background.js` falls back to a plain `http://api.ipify.org/?format=json` probe when HTTPS fails — Chromium exposes the `402` status and `X-Webshare-Reason` header over plain HTTP, allowing `background.js` to immediately mark that entire account `status = "exhausted"` in storage and switch to the next account.

### B. Sticky Proxy Selection & Multi-Account Failover (`src/shared/proxySelector.js`)
`selectBestProxy()` follows a strict priority order:
1. **Sticky Pin (`settings.pinnedProxyKey`):** Keeps the exact same `accountId:host:port` across restarts/reloads as long as the account is not exhausted (`switchThresholdPct`, default `98%`), proxy is `valid`, matches `preferredCountry` (`"US"` default) & `preferredCity`, and is not in `failedProxyTimestamps`.
2. **Same-Account Fallback:** If the pinned IP errors out while the account still has bandwidth, picks another healthy IP in the same city/country on that account.
3. **Cross-Account Failover:** If the active account hits `>= switchThresholdPct`, `throttled`, `paused`, or returns `402 / bandwidthlimit`, switches to the next non-exhausted account (preferring the same city if available, otherwise first healthy IP in `preferredCountry`).
4. **Manual Proxy Fallback:** Falls back to `manualProxies` (`IP:PORT:USER:PASS`) if no API account proxy is available.

### C. Fail-Closed Global PAC & Guard (`proxySelector.js`, `background.js`, `guard.js`)
- `chrome.proxy.settings.set({ value: { mode: "pac_script", pacScript: { data } }, scope: "regular" })` controls browser routing.
- **System Bypass Hosts (`DIRECT` always):** `localhost`, `127.0.0.1`, `[::1]`, `proxy.webshare.io`, `api.github.com`, `github.com`, `objects.githubusercontent.com` — ensures Webshare sync and GitHub OTA checks never break even when proxy is down.
- **Fail-Closed Verification State (`allowTargetTraffic: false`):**
  - When `settings.enabled === true` and `signal !== "green"`, PAC routes `api.ipify.org` / `ipv4.icanhazip.com` through `PROXY host:port` for verification while returning `PROXY 127.0.0.1:1` (no `; DIRECT` fallback) for normal websites so real IP never leaks.
  - `isFailClosedActive` tracks this state so `chrome.proxy.onProxyError` ignores expected `127.0.0.1:1` rejections during verification instead of falsely blacklisting healthy proxies.
  - `chrome.tabs.onUpdated` redirects protected tabs to `src/startup/guard.html?target=...`, which automatically calls `window.location.replace(target)` as soon as `signal === "green"` and live PAC is applied.
- **Live Connected State (`allowTargetTraffic: true`):** Routes all non-system `http`/`https` traffic through `PROXY host:port`.
- **Single-Flight Mutex (`verifyInFlight`):** Prevents concurrent verification races between `onInstalled`, `onStartup`, `onProxyError`, `onHeadersReceived`, and user clicks.

### D. Proxy Authentication (`background.js`)
- Uses MV3 permissions `"webRequest"` and `"webRequestAuthProvider"` (NOT `webRequestBlocking`).
- `chrome.webRequest.onAuthRequired` with `["asyncBlocking"]` supplies `authCredentials: { username, password }` from `cachedActiveProxy` (hydrating from `chrome.storage.local` if the service worker woke up from idle).
- `authAttemptTracker` cancels after 3 attempts on the same `requestId` to avoid browser credential popup loops.

### E. Speed & Latency Tracking (`background.js`, `format.js`, `hud.js`, `popup.js`)
1. **Zero-Cost Latency (`latencyMs`):** Measured on every `testProxyTunnel()` check and passively during browsing via `onBeforeRequest` -> `onResponseStarted` (throttled to max 1 storage write per 5s). Rated `Fast` (`<=600ms`), `Good` (`<=1500ms`), `Slow` (`>1500ms`).
2. **On-Demand Throughput (`speedMbps`):** Triggered via `RUN_SPEED_TEST` (`⚡ Speed` button in popup). Downloads `250 KB` from `https://speed.cloudflare.com/__down?bytes=250000` through the active proxy and computes Mbps.

### F. Translucent Floating HUD (`src/content/hud.js`)
- Classic script injected at `document_idle` on `<all_urls>` (cannot run on `chrome://*` internal pages).
- Uses an isolated **Shadow DOM** (`#badra-proxy-hud-root`) so host page styles cannot break it.
- Draggable header, **`ON`/`OFF`** power toggle, Collapse (`−`/`+`), Hide (`×`, also `Alt+Shift+H`), opacity slider, and reactive updates via `chrome.storage.onChanged`.

### G. GitHub OTA Release Checker (`src/shared/ota.js`, `.github/workflows/release.yml`)
- Checks `https://api.github.com/repos/<owner>/<repo>/releases/latest` every 6 hours (`chrome.alarms`) and on demand.
- Compares `tag_name` semver against `chrome.runtime.getManifest().version`.
- When a tag `vX.Y.Z` is pushed to GitHub, `.github/workflows/release.yml` automatically packages `manifest.json`, `icons/`, `src/`, `README.md`, and `HANDOFF.md` into `badra-proxy-manager-vX.Y.Z.zip` and attaches it to the GitHub Release.
- **One-click install (v1.0.7+):** `src/update/update.html` + `src/shared/updater.js` + `src/shared/zip.js`. "Update Now" (popup/HUD -> `OPEN_UPDATER`) opens the updater tab, which downloads the release zip, verifies CRC + manifest name + newer version, and writes the files into the extension folder via the File System Access API (folder handle saved in IndexedDB `badra-updater`; picked once, validated by writing `badra-folder-check.txt` and reading it back through `chrome-extension://`). `manifest.json` is written last; any write error rolls every file back. It then stores `pendingUpdate` and calls `chrome.runtime.reload()`; `finishPendingUpdate()` in `background.js` turns that into `lastUpdate`, which the popup shows as "New version installed".
- **Key backup:** `src/shared/backup.js` mirrors API keys, manual proxies and main settings to `chrome.storage.sync` (`badraBackupV1`) and restores them on a fresh install when local storage is empty.
- *Platform note:* the release zip must keep `manifest.json` at the zip root (current workflow does). Normal updates never touch `chrome.storage.local`.

---

## 3. Storage Schema (`chrome.storage.local`)

- `accounts[]`: `{ id, label, apiKey, planId, proxyType, status, throttled, paused, bandwidthLimitBytes, bandwidthUsedBytes, requestsTotal, proxies[], lastError, lastSyncAt }`
- `manualProxies[]`: `{ id, host, port, username, password, countryCode, cityName, valid, isManual }`
- `settings`: `{ enabled, preferredCountry, preferredCity, pinnedProxyKey, switchThresholdPct, hudVisible, hudCollapsed, hudOpacity, hudPosition, startupGateEnabled, githubRepo, pollIntervalMinutes }`
- `runtimeState`: `{ signal, signalMessage, activeAccountId, activeProxy, verifiedIp, latencyMs, speedMbps, speedTestedAt, isVerifying, lastCheckAt, lastSwitchReason, ota }`

---

## 4. Known Constraints & Edge Cases for Future Changes
1. **Do NOT add `; DIRECT` fallback in `buildPacScript()`** unless intentionally allowing real-IP fallback — doing so silently leaks the user's real IP on proxy failure.
2. **Do NOT remove `isFailClosedActive` guard in `onProxyError`:** Without it, intentional `PROXY 127.0.0.1:1` blocks during verification trigger `onProxyError` and blacklist healthy proxies.
3. **`hud.js` must remain a classic non-module script** (no `import`/`export` syntax), because MV3 `content_scripts` entries do not load as ES modules by default.
4. **Testing:** Run `node --check` on all `.js` files and test with a live Chromium instance over CDP (`--load-extension`) or `chrome://extensions` Developer Mode.
10. **Shared proxy IPs / auth binding (v1.0.10):** Chrome caches the first proxy login per host:port and re-sends it forever (verified: `onAuthRequired` never fires again; `handlerBehaviorChanged`, cache clear and re-applying the PAC do not help). Webshare free accounts can share identical IP lists, so a 2nd account on the same IP still authenticated as the 1st and got 402. `authBinding` (host:port -> accountId, `?` = unknown login) is recorded in `onAuthRequired`, persisted in `storage.local`, cleared in `onStartup`; `selectBestProxy`/`listProbeCandidates` resolve every IP through it (`resolveBinding`); a 402 is charged to the BOUND account, and an unbound/unknown IP is locked ("?") instead of exhausting anyone. Boost probes never log in (they time the 407 reply). Never call `browsingData` `passwords`/`cookies` to "reset" auth: it deletes the user\'s saved passwords/cookies.
7. **Boost Speed (v1.0.9):** `shared/boost.js` + `runBoostSpeed()`. The PAC carries a probe table (`?__badra_probe=N` on plain-HTTP `api.ipify.org` -> candidate N); candidates are USA-only (`ANY` still means US), stable-ordered, max 30. `onAuthRequired` picks credentials by `details.challenger`. `onProxyError` ignores errors while `boostInFlight`.
8. **Key persistence:** `shared/backup.js` writes keys to `chrome.storage.sync` and cookies `bpm_N` on `https://badra-proxy-manager.invalid/` (needs the `cookies` permission). `vaultMarker` stops deleted keys from being restored; removing all keys clears the backups.
9. **Performance rules:** webRequest listeners must stay filtered to `main_frame` (except `onAuthRequired`); the HUD reads `accountBrief` (no proxies/passwords); accounts are written via `updateAccounts`/`mergeSyncedAccounts` (queued, merged by id); poll alarm is >= 5 min and uses light sync.
5. **Do NOT call `chrome.proxy.settings.set` with an unchanged PAC:** every call makes Chromium drop open connections (`ERR_NETWORK_CHANGED`). `applyPacConfig()` de-duplicates via `lastAppliedPac`; keep the test PAC byte-identical to the live PAC (v1.0.6).
6. **Only Webshare-tagged 402s count as bandwidth exhaustion:** `onHeadersReceived` requires an `X-Webshare-*` header; transient Webshare API errors (timeout/429/5xx) keep the account's last known proxies instead of marking it `error` (v1.0.6).
