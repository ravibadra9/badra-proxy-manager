/**
 * Badra Proxy Manager - Background Service Worker (Manifest V3)
 */

import {
  buildProxyKey,
  computeSummary,
  getState,
  queueWrite,
  saveAccounts,
  saveManualProxies,
  saveRuntimeState,
  saveSettings
} from "./shared/storage.js";
import { formatSpeedSummary, parseManualProxiesText } from "./shared/format.js";
import { syncWebshareAccount } from "./shared/webshare.js";
import {
  buildPacScript,
  isUrlProtectedBySettings,
  selectBestProxy
} from "./shared/proxySelector.js";
import { checkGithubOtaRelease } from "./shared/ota.js";
import { backupToSync, restoreFromSyncIfEmpty } from "./shared/backup.js";

const ALARM_POLL = "badra-poll-webshare";
const ALARM_OTA = "badra-check-ota";
const FAILED_TTL_MS = 2 * 60 * 1000;
const EXHAUSTED_COOLDOWN_MS = 30 * 60 * 1000;
const PAC_SETTLE_MS = 400;

let cachedActiveProxy = null;
let isFailClosedActive = false;
let verifyInFlight = null;
let syncInFlight = null;
let lastProxyErrorCheckAt = 0;
let lastAppliedPac = null;

const failedProxyTimestamps = new Map();
const authAttemptTracker = new Map();
const passiveTimingStarts = new Map();
let lastPassiveLatencySaveAt = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getActiveFailedSet() {
  const now = Date.now();
  for (const [key, ts] of failedProxyTimestamps.entries()) {
    if (now - ts > FAILED_TTL_MS) {
      failedProxyTimestamps.delete(key);
    }
  }
  return new Set(failedProxyTimestamps.keys());
}

function markProxyFailed(proxyKey) {
  if (proxyKey) {
    failedProxyTimestamps.set(proxyKey, Date.now());
  }
}

function clearFailedProxies() {
  failedProxyTimestamps.clear();
}

async function applyPacConfig(
  proxy,
  settings,
  { includeVerificationHosts = false, allowTargetTraffic = false } = {}
) {
  const blocked = Boolean(settings.enabled && !(allowTargetTraffic && proxy));
  isFailClosedActive = blocked;
  const pacScript = buildPacScript({
    proxy,
    settings,
    includeVerificationHosts,
    allowTargetTraffic
  });

  // Re-applying the same proxy config makes Chrome drop every open connection
  // (ERR_NETWORK_CHANGED). Only call settings.set when the PAC really changes.
  if (lastAppliedPac === null) {
    try {
      const current = await chrome.proxy.settings.get({ incognito: false });
      lastAppliedPac = current?.value?.pacScript?.data ?? "";
    } catch {
      lastAppliedPac = "";
    }
  }
  if (lastAppliedPac === pacScript) {
    return false;
  }
  lastAppliedPac = pacScript;
  await chrome.proxy.settings.set({
    value: {
      mode: "pac_script",
      pacScript: { data: pacScript }
    },
    scope: "regular"
  });
  // Persist so the tab guard still knows the real state after the service worker sleeps.
  await saveRuntimeState({ trafficBlocked: blocked });
  return true;
}

async function updateBadge(signal, settings) {
  if (!settings.enabled || signal === "off") {
    await chrome.action.setBadgeText({ text: "OFF" });
    await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
    return;
  }
  if (signal === "green") {
    const code = (settings.preferredCountry || "ON").slice(0, 3);
    await chrome.action.setBadgeText({ text: code });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } else if (signal === "connecting" || signal === "yellow") {
    await chrome.action.setBadgeText({ text: "..." });
    await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
  } else {
    await chrome.action.setBadgeText({ text: "ERR" });
    await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  }
}

async function markAccountExhaustedInStorage(accountId, reasonText) {
  if (!accountId || accountId === "manual") return;
  await queueWrite(async () => {
    const { accounts } = await getState();
    const next = accounts.map((acc) =>
      acc.id === accountId
        ? {
            ...acc,
            status: "exhausted",
            throttled: true,
            exhaustedUntil: Date.now() + EXHAUSTED_COOLDOWN_MS,
            lastError: reasonText || "Bandwidth limit reached (402)"
          }
        : acc
    );
    await saveAccounts(next);
  });
}

async function fetchIpWithTimeout(url, parser) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const startedAt = performance.now();
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache: "no-store"
    });
    const wsReason = (
      res.headers.get("x-webshare-reason") ||
      res.headers.get("x-webshare-error-reason") ||
      ""
    ).toLowerCase();
    if (res.status === 402 || wsReason.includes("bandwidth")) {
      const err = new Error(
        `Webshare 402: Bandwidth limit reached${wsReason ? ` (${wsReason})` : ""}`
      );
      err.isAccountBandwidthExhausted = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(`Tunnel HTTP ${res.status}`);
    }
    const ip = await parser(res);
    if (!ip) {
      throw new Error("Empty IP response");
    }
    return { ip, latencyMs: Math.round(performance.now() - startedAt) };
  } finally {
    clearTimeout(timer);
  }
}

async function testProxyTunnel(proxy, settings) {
  // Route ALL traffic through the candidate proxy while testing. This never leaks
  // the real IP (it is still a proxy, not DIRECT), but unlike the old
  // "PROXY 127.0.0.1:1" block it does not break pages that are already loading.
  const changed = await applyPacConfig(proxy, settings, {
    includeVerificationHosts: true,
    allowTargetTraffic: true
  });
  if (changed) {
    // Give Chromium's network service time to pick up the new PAC.
    await delay(PAC_SETTLE_MS);
  }

  try {
    return await probeProxyOnce();
  } catch (firstErr) {
    if (firstErr.isAccountBandwidthExhausted) throw firstErr;
    // One retry: a single slow/failed probe is usually a transient blip,
    // not a dead proxy. Failing over on it is what caused random switches.
    await delay(1000);
    return await probeProxyOnce();
  }
}

async function probeProxyOnce() {
  try {
    return await fetchIpWithTimeout(
      `https://api.ipify.org?format=json&t=${Date.now()}`,
      async (r) => (await r.json())?.ip
    );
  } catch (httpsErr) {
    // Plain HTTP probe exposes proxy 402 / X-Webshare-Reason headers that HTTPS CONNECT hides
    try {
      return await fetchIpWithTimeout(
        `http://api.ipify.org/?format=json&t=${Date.now()}`,
        async (r) => (await r.json())?.ip
      );
    } catch (httpErr) {
      if (httpErr.isAccountBandwidthExhausted) {
        throw httpErr;
      }
      return await fetchIpWithTimeout(
        `https://ipv4.icanhazip.com/?t=${Date.now()}`,
        async (r) => (await r.text()).trim()
      ).catch(() => {
        throw httpsErr;
      });
    }
  }
}

/**
 * Guard any open protected tabs whenever enabled && signal !== "green".
 */
async function guardOpenProtectedTabs(settings, runtimeState) {
  if (!settings.enabled || runtimeState.signal === "green" || !isFailClosedActive) return;
  try {
    const tabs = await chrome.tabs.query({});
    const guardPrefix = chrome.runtime.getURL("src/startup/guard.html");
    for (const tab of tabs) {
      if (!tab.id || !tab.url || tab.url.startsWith(guardPrefix)) continue;
      if (isUrlProtectedBySettings(tab.url, settings)) {
        const target = `${guardPrefix}?target=${encodeURIComponent(tab.url)}`;
        await chrome.tabs.update(tab.id, { url: target });
      }
    }
  } catch {
    // ignore tab query errors
  }
}

/**
 * Single-flight proxy selection & Green Signal verification.
 */
async function ensureBestProxyAndVerify({
  verifyTunnel = true,
  reasonHint = null,
  clearFailed = false
} = {}) {
  if (verifyInFlight) return verifyInFlight;

  verifyInFlight = (async () => {
    if (clearFailed) {
      clearFailedProxies();
    }

    const state = await getState();
    const { accounts, manualProxies, settings, runtimeState } = state;

    if (!settings.enabled) {
      cachedActiveProxy = null;
      await applyPacConfig(null, settings, { allowTargetTraffic: false });
      await saveRuntimeState({
        signal: "off",
        signalMessage: "Extension OFF (Direct Internet)",
        activeProxy: null,
        verifiedIp: null,
        isVerifying: false
      });
      await updateBadge("off", settings);
      return getState();
    }

    if (accounts.length === 0 && manualProxies.length === 0) {
      cachedActiveProxy = null;
      await applyPacConfig(null, settings, { allowTargetTraffic: false });
      const nextRt = await saveRuntimeState({
        signal: "yellow",
        signalMessage: "Add Webshare API key(s) — sites blocked until proxy active",
        activeProxy: null,
        verifiedIp: null,
        isVerifying: false
      });
      await updateBadge("yellow", settings);
      await guardOpenProtectedTabs(settings, nextRt);
      return getState();
    }

    const maxAttempts = 6;
    let triedAny = false;
    let lastErrorMessage = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const latest = await getState();
      let failedSet = getActiveFailedSet();
      let { proxy, reason } = selectBestProxy({
        accounts: latest.accounts,
        manualProxies: latest.manualProxies,
        settings: latest.settings,
        activeAccountId: latest.runtimeState.activeAccountId,
        failedProxyKeys: failedSet
      });

      // If all proxies were previously marked failed in cooldown, reset cooldown once and retry
      if (!proxy && !triedAny && failedSet.size > 0) {
        clearFailedProxies();
        failedSet = new Set();
        ({ proxy, reason } = selectBestProxy({
          accounts: latest.accounts,
          manualProxies: latest.manualProxies,
          settings: latest.settings,
          activeAccountId: latest.runtimeState.activeAccountId,
          failedProxyKeys: failedSet
        }));
      }

      if (!proxy) {
        cachedActiveProxy = null;
        await applyPacConfig(null, latest.settings, { allowTargetTraffic: false });
        const msg = lastErrorMessage || `No healthy ${latest.settings.preferredCountry || ""} proxy available or all bandwidth exhausted`;
        const nextRt = await saveRuntimeState({
          signal: "red",
          signalMessage: msg,
          activeProxy: null,
          verifiedIp: null,
          isVerifying: false,
          lastSwitchReason: reason
        });
        await updateBadge("red", latest.settings);
        await guardOpenProtectedTabs(latest.settings, nextRt);
        return getState();
      }

      triedAny = true;
      cachedActiveProxy = proxy;

      const nextSettings = await saveSettings({
        pinnedProxyKey: proxy.key,
        preferredCity: proxy.cityName
      });

      const connectingRt = await saveRuntimeState({
        signal: "connecting",
        signalMessage: `Checking ${proxy.countryCode} (${proxy.cityName})...`,
        activeAccountId: proxy.accountId,
        activeProxy: proxy,
        isVerifying: true,
        lastSwitchReason: reasonHint || reason
      });
      await updateBadge("connecting", nextSettings);
      await guardOpenProtectedTabs(nextSettings, connectingRt);

      if (
        !verifyTunnel &&
        latest.runtimeState.signal === "green" &&
        latest.runtimeState.activeProxy?.key === proxy.key
      ) {
        await applyPacConfig(proxy, nextSettings, { allowTargetTraffic: true });
        await saveRuntimeState({
          signal: "green",
          signalMessage: `Green Signal • ${proxy.countryCode} (${proxy.cityName})`,
          isVerifying: false,
          lastCheckAt: Date.now()
        });
        await updateBadge("green", nextSettings);
        return getState();
      }

      try {
        const { ip: verifiedIp, latencyMs } = await testProxyTunnel(proxy, nextSettings);
        await applyPacConfig(proxy, nextSettings, {
          includeVerificationHosts: false,
          allowTargetTraffic: true
        });
        await delay(100);
        await saveRuntimeState({
          signal: "green",
          signalMessage: `Green Signal • ${proxy.countryCode} (${proxy.cityName}) • ${formatSpeedSummary(latencyMs, null)}`,
          verifiedIp,
          latencyMs,
          speedMbps: null,
          isVerifying: false,
          lastCheckAt: Date.now()
        });
        await updateBadge("green", nextSettings);
        return getState();
      } catch (err) {
        lastErrorMessage = err.message;
        if (err.isAccountBandwidthExhausted) {
          await markAccountExhaustedInStorage(proxy.accountId, err.message);
          reasonHint = err.message;
        } else {
          markProxyFailed(proxy.key);
          reasonHint = `Failover after error: ${err.message}`;
        }
      }
    }

    cachedActiveProxy = null;
    await applyPacConfig(null, settings, { allowTargetTraffic: false });
    const failRt = await saveRuntimeState({
      signal: "red",
      signalMessage: lastErrorMessage || "Proxy check failed — protected websites blocked",
      activeProxy: null,
      verifiedIp: null,
      isVerifying: false
    });
    await updateBadge("red", settings);
    await guardOpenProtectedTabs(settings, failRt);
    return getState();
  })();

  try {
    return await verifyInFlight;
  } finally {
    verifyInFlight = null;
  }
}

async function syncAllAccounts({ verifyAfter = false, clearFailed = false } = {}) {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const { accounts, settings, runtimeState } = await getState();
    if (accounts.length === 0) {
      return ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed });
    }

    const updated = [];
    for (const acc of accounts) {
      updated.push(await syncWebshareAccount(acc));
    }
    await saveAccounts(updated);

    const activeAcc = updated.find((a) => a.id === runtimeState.activeAccountId);
    const needSwitch =
      !runtimeState.activeProxy ||
      !activeAcc ||
      activeAcc.status === "exhausted" ||
      activeAcc.status === "error" ||
      (activeAcc.bandwidthLimitBytes > 0 &&
        (activeAcc.bandwidthUsedBytes / activeAcc.bandwidthLimitBytes) * 100 >=
          settings.switchThresholdPct);

    if (needSwitch || verifyAfter || runtimeState.signal !== "green") {
      return ensureBestProxyAndVerify({
        verifyTunnel: true,
        clearFailed,
        reasonHint: needSwitch ? "bandwidth-or-account-sync" : "startup-or-manual-verify"
      });
    }

    await saveRuntimeState({ lastCheckAt: Date.now() });
    return getState();
  })();

  try {
    return await syncInFlight;
  } finally {
    syncInFlight = null;
  }
}

async function runDownloadSpeedTest() {
  let state = await getState();
  if (!state.settings.enabled) {
    throw new Error("Turn extension ON first");
  }
  if (state.runtimeState.signal !== "green" || !state.runtimeState.activeProxy) {
    state = await ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed: true });
  }
  if (state.runtimeState.signal !== "green") {
    throw new Error("Proxy is not connected");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const startedAt = performance.now();
  try {
    const res = await fetch(`https://speed.cloudflare.com/__down?bytes=250000&t=${Date.now()}`, {
      signal: controller.signal,
      cache: "no-store"
    });
    if (!res.ok) {
      throw new Error(`Speed test HTTP ${res.status}`);
    }
    const buf = await res.arrayBuffer();
    const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
    const speedMbps = Number(((buf.byteLength * 8) / (elapsedSec * 1_000_000)).toFixed(2));
    await saveRuntimeState({
      speedMbps,
      speedTestedAt: Date.now()
    });
    return getState();
  } finally {
    clearTimeout(timer);
  }
}

async function runOtaCheck() {
  const { settings } = await getState();
  const currentVersion = chrome.runtime.getManifest().version;
  const ota = await checkGithubOtaRelease(settings.githubRepo, currentVersion);
  await saveRuntimeState({ ota });
  return ota;
}

async function ensureAlarms() {
  const { settings } = await getState();
  await chrome.alarms.create(ALARM_POLL, {
    periodInMinutes: Math.max(1, Number(settings.pollIntervalMinutes) || 1)
  });
  await chrome.alarms.create(ALARM_OTA, {
    periodInMinutes: 360
  });
}

async function openStartupGateIfEnabled() {
  const { settings, accounts, manualProxies } = await getState();
  if (!settings.enabled || !settings.startupGateEnabled) return;
  if (accounts.length === 0 && manualProxies.length === 0) return;

  const gateUrl = chrome.runtime.getURL("src/startup/startup.html");
  await chrome.tabs.create({ url: gateUrl, active: true });
}

// --- Top-level Chrome MV3 Event Listeners ---

// --- One-click OTA: finish an update after chrome.runtime.reload() ---
async function finishPendingUpdate() {
  const { pendingUpdate } = await chrome.storage.local.get("pendingUpdate");
  if (!pendingUpdate) return;
  await chrome.storage.local.remove("pendingUpdate");
  const running = chrome.runtime.getManifest().version;
  if (running !== pendingUpdate.to) {
    await chrome.storage.local.set({
      lastUpdate: {
        from: pendingUpdate.from,
        to: running,
        at: Date.now(),
        seen: false,
        error: `Update files were written, but Chrome is still running v${running}. Re-select the extension folder in the updater.`
      }
    });
    return;
  }
  await chrome.storage.local.set({
    lastUpdate: { from: pendingUpdate.from, to: running, at: Date.now(), seen: false, error: null }
  });
  // Show "New version installed" right away: the popup if Chrome allows it,
  // otherwise the updater's "done" page in a tab.
  try {
    await chrome.action.openPopup();
  } catch {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL("src/update/update.html?done=1") });
    } catch {
      // popup banner will still show it
    }
  }
}

async function openUpdaterTab() {
  const base = chrome.runtime.getURL("src/update/update.html");
  const existing = await chrome.tabs.query({ url: `${base}*` });
  if (existing.length > 0 && existing[0].id) {
    await chrome.tabs.update(existing[0].id, { active: true, url: `${base}?auto=1` });
    return;
  }
  await chrome.tabs.create({ url: `${base}?auto=1`, active: true });
}

finishPendingUpdate().catch(() => {});

// Keep an off-device backup of API keys / manual proxies / settings so they come
// back automatically even if the extension is removed and loaded again.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.accounts || changes.manualProxies || changes.settings) {
    backupToSync().catch(() => {});
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details?.reason === "install") {
    await restoreFromSyncIfEmpty().catch(() => false);
  }
  await ensureAlarms();
  await syncAllAccounts({ verifyAfter: true, clearFailed: true });
  await runOtaCheck();
});

chrome.runtime.onStartup.addListener(async () => {
  clearFailedProxies();
  await ensureAlarms();
  const { settings } = await getState();
  if (settings.enabled) {
    await applyPacConfig(null, settings, { allowTargetTraffic: false });
  }
  await saveRuntimeState({
    signal: settings.enabled ? "connecting" : "off",
    signalMessage: settings.enabled ? "Browser started — verifying proxy..." : "Extension OFF",
    isVerifying: settings.enabled
  });
  await openStartupGateIfEnabled();
  await syncAllAccounts({ verifyAfter: true, clearFailed: true });
  await runOtaCheck();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_POLL) {
    await syncAllAccounts({ verifyAfter: false });
  } else if (alarm.name === ALARM_OTA) {
    await runOtaCheck();
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle-hud") {
    const { settings } = await getState();
    await saveSettings({ hudVisible: !settings.hudVisible });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const targetUrl = changeInfo.url || (changeInfo.status === "loading" ? tab.url : null);
  if (!targetUrl) return;
  const guardPrefix = chrome.runtime.getURL("src/startup/guard.html");
  if (targetUrl.startsWith(guardPrefix)) return;

  const { settings, runtimeState } = await getState();
  if (!settings.enabled || runtimeState.signal === "green") return;
  // Only send tabs to the guard page when traffic is actually blocked. While a
  // proxy is being (re)checked, pages still load through that proxy.
  if (!isFailClosedActive && runtimeState.trafficBlocked === false) return;

  if (isUrlProtectedBySettings(targetUrl, settings)) {
    await chrome.tabs.update(tabId, {
      url: `${guardPrefix}?target=${encodeURIComponent(targetUrl)}`
    });
  }
});

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type === "main_frame" || details.type === "xmlhttprequest") {
      passiveTimingStarts.set(details.requestId, details.timeStamp || Date.now());
      if (passiveTimingStarts.size > 200) {
        const firstKey = passiveTimingStarts.keys().next().value;
        passiveTimingStarts.delete(firstKey);
      }
    }
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const startTs = passiveTimingStarts.get(details.requestId);
    if (startTs === undefined) return;
    passiveTimingStarts.delete(details.requestId);

    if (isFailClosedActive || verifyInFlight || !cachedActiveProxy) return;
    const now = Date.now();
    if (now - lastPassiveLatencySaveAt < 5000) return;
    const elapsed = Math.round((details.timeStamp || now) - startTs);
    if (elapsed > 10 && elapsed < 15000) {
      lastPassiveLatencySaveAt = now;
      saveRuntimeState({ latencyMs: elapsed });
    }
  },
  { urls: ["<all_urls>"] }
);

// --- First-attempt failures: retry the page once through the same proxy ---
// A brand-new tunnel through the proxy sometimes fails on the very first try
// (proxy login handshake / cold connection) and works on reload. Instead of
// leaving the user on Chrome's error page, reload it once automatically.
// The retry uses the same PAC, so it can never leak the real IP.
const RETRYABLE_NET_ERRORS = new Set([
  "ERR_TUNNEL_CONNECTION_FAILED",
  "ERR_PROXY_CONNECTION_FAILED",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_ABORTED",
  "ERR_EMPTY_RESPONSE",
  "ERR_TIMED_OUT",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_NETWORK_CHANGED",
  "ERR_SOCKET_NOT_CONNECTED",
  "ERR_HTTP2_PROTOCOL_ERROR",
  "ERR_SSL_PROTOCOL_ERROR"
]);
// Back-off between automatic retries; a page that still fails after these is
// shown normally (so a site the proxy really blocks is not retried forever).
const NAV_RETRY_DELAYS_MS = [600, 1500, 3000];
const NAV_RETRY_WINDOW_MS = 60 * 1000;
const navRetryTracker = new Map();

async function recordNavError(url, code, retried) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    host = String(url).slice(0, 80);
  }
  const { runtimeState } = await getState();
  const list = Array.isArray(runtimeState.navErrors) ? runtimeState.navErrors : [];
  await saveRuntimeState({
    navErrors: [...list, { host, code, retried, at: Date.now() }].slice(-8)
  });
}

async function handleMainFrameError(details) {
  const code = String(details.error || "").replace(/^net::/, "");
  if (!code || code === "ERR_ABORTED" || code === "ERR_BLOCKED_BY_CLIENT") return;

  const { settings, runtimeState } = await getState();
  const eligible =
    RETRYABLE_NET_ERRORS.has(code) &&
    details.method !== "POST" &&
    settings.enabled &&
    runtimeState.signal === "green" &&
    !isFailClosedActive &&
    isUrlProtectedBySettings(details.url, settings);

  const now = Date.now();
  for (const [k, v] of navRetryTracker.entries()) {
    if (now - v.ts > NAV_RETRY_WINDOW_MS) navRetryTracker.delete(k);
  }
  const key = `${details.tabId}|${details.url}`;
  const prev = navRetryTracker.get(key);
  const attempt = prev ? prev.count : 0;
  const willRetry = eligible && attempt < NAV_RETRY_DELAYS_MS.length;
  await recordNavError(details.url, code, willRetry ? attempt + 1 : 0);
  if (!willRetry) return;

  navRetryTracker.set(key, { count: attempt + 1, ts: now });
  await delay(NAV_RETRY_DELAYS_MS[attempt]);
  const tab = await chrome.tabs.get(details.tabId).catch(() => null);
  if (!tab) return;
  const current = tab.pendingUrl || tab.url || "";
  // Don't fight the user: skip if they already went somewhere else.
  if (current && current !== details.url && !current.startsWith("chrome-error://")) return;
  await chrome.tabs.update(details.tabId, { url: details.url });
}

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    passiveTimingStarts.delete(details.requestId);
    if (details.type === "main_frame" && details.tabId >= 0) {
      handleMainFrameError(details).catch(() => {});
    }
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    if (!details.isProxy) {
      callback({});
      return;
    }

    const attemptKey = `${details.requestId}`;
    const attempts = (authAttemptTracker.get(attemptKey) || 0) + 1;
    authAttemptTracker.set(attemptKey, attempts);
    setTimeout(() => authAttemptTracker.delete(attemptKey), 30000);

    if (attempts > 3) {
      callback({ cancel: true });
      return;
    }

    if (cachedActiveProxy && cachedActiveProxy.username) {
      callback({
        authCredentials: {
          username: cachedActiveProxy.username,
          password: cachedActiveProxy.password || ""
        }
      });
      return;
    }

    getState().then(({ runtimeState }) => {
      const p = runtimeState.activeProxy;
      if (p && p.username) {
        cachedActiveProxy = p;
        callback({
          authCredentials: {
            username: p.username,
            password: p.password || ""
          }
        });
      } else {
        callback({});
      }
    });
  },
  { urls: ["<all_urls>"] },
  ["asyncBlocking"]
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!details.responseHeaders) return;
    const errHeader = details.responseHeaders.find((h) => {
      const n = h.name ? h.name.toLowerCase() : "";
      return n === "x-webshare-reason" || n === "x-webshare-error-reason";
    });
    // Only react to errors that come from the Webshare proxy itself (it adds
    // X-Webshare-* headers). A normal website answering 402 Payment Required
    // (paywalls, APIs) must NOT be treated as "account out of bandwidth".
    if (!errHeader) return;
    const reason = errHeader.value ? errHeader.value.toLowerCase() : "";
    if (
      details.statusCode === 402 ||
      reason.includes("bandwidth") ||
      reason.includes("invalid")
    ) {
      if (cachedActiveProxy && !verifyInFlight) {
        if (details.statusCode === 402 || reason.includes("bandwidth")) {
          markAccountExhaustedInStorage(
            cachedActiveProxy.accountId,
            "Webshare 402: Bandwidth limit reached"
          ).then(() => ensureBestProxyAndVerify({ verifyTunnel: true }));
        } else {
          markProxyFailed(cachedActiveProxy.key);
          syncAllAccounts({ verifyAfter: true });
        }
      }
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.proxy.settings.onChange.addListener((details) => {
  // Keep the de-duplication cache honest if proxy settings change from elsewhere.
  lastAppliedPac = details?.value?.pacScript?.data ?? "";
});

chrome.proxy.onProxyError.addListener(async (details) => {
  // Ignore expected errors caused by fail-closed 127.0.0.1:1 or while verification is already running
  if (!details || !details.fatal || isFailClosedActive || verifyInFlight) return;
  const now = Date.now();
  if (now - lastProxyErrorCheckAt < 15000) return;
  lastProxyErrorCheckAt = now;

  const { settings, runtimeState } = await getState();
  if (!settings.enabled || runtimeState.signal !== "green" || !cachedActiveProxy) return;

  // Verify whether active proxy tunnel is genuinely broken before failing over
  try {
    await testProxyTunnel(cachedActiveProxy, settings);
    await applyPacConfig(cachedActiveProxy, settings, { allowTargetTraffic: true });
  } catch {
    markProxyFailed(cachedActiveProxy.key);
    await ensureBestProxyAndVerify({
      verifyTunnel: true,
      reasonHint: `proxy-error: ${details.error || "tunnel-down"}`
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case "GET_FULL_STATE": {
        const state = await getState();
        const summary = computeSummary(state.accounts, state.settings.switchThresholdPct);
        sendResponse({ ok: true, state, summary });
        break;
      }

      case "ADD_API_KEYS": {
        const rawLines = String(message.text || "")
          .split(/[\r\n,;\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const state = await getState();
        const existingKeys = new Set(state.accounts.map((a) => a.apiKey));
        const nextAccounts = [...state.accounts];
        let added = 0;

        for (const key of rawLines) {
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          const idx = nextAccounts.length + 1;
          const draft = {
            id: `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            label: `Account ${idx}`,
            apiKey: key,
            status: "active",
            bandwidthLimitBytes: 0,
            bandwidthUsedBytes: 0,
            proxies: []
          };
          const synced = await syncWebshareAccount(draft);
          nextAccounts.push(synced);
          added += 1;
        }

        await saveAccounts(nextAccounts);
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: true
        });
        const summary = computeSummary(updatedState.accounts, updatedState.settings.switchThresholdPct);
        sendResponse({ ok: true, added, state: updatedState, summary });
        break;
      }

      case "REMOVE_ACCOUNT": {
        const state = await getState();
        const nextAccounts = state.accounts.filter((a) => a.id !== message.accountId);
        await saveAccounts(nextAccounts);
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: true
        });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "ADD_MANUAL_PROXIES": {
        const parsed = parseManualProxiesText(message.text || "");
        const state = await getState();
        const merged = [...state.manualProxies];
        for (const p of parsed) {
          if (!merged.some((m) => m.host === p.host && m.port === p.port)) {
            merged.push(p);
          }
        }
        await saveManualProxies(merged);
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: true
        });
        sendResponse({ ok: true, added: parsed.length, state: updatedState });
        break;
      }

      case "REMOVE_MANUAL_PROXY": {
        const state = await getState();
        const nextManual = state.manualProxies.filter((p) => p.id !== message.proxyId);
        await saveManualProxies(nextManual);
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: true
        });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "SYNC_ALL_ACCOUNTS": {
        const updatedState = await syncAllAccounts({
          verifyAfter: Boolean(message.verifyAfter),
          clearFailed: true
        });
        const summary = computeSummary(updatedState.accounts, updatedState.settings.switchThresholdPct);
        sendResponse({ ok: true, state: updatedState, summary });
        break;
      }

      case "UPDATE_SETTINGS": {
        const prev = await getState();
        const patch = message.settings || {};
        if (
          patch.preferredCountry !== undefined &&
          patch.preferredCountry !== prev.settings.preferredCountry
        ) {
          patch.pinnedProxyKey = "";
          patch.preferredCity = "";
        }
        await saveSettings(patch);
        await ensureAlarms();

        const needsProxyRefresh =
          patch.enabled !== undefined ||
          patch.preferredCountry !== undefined ||
          patch.preferredCity !== undefined ||
          patch.pinnedProxyKey !== undefined ||
          patch.switchThresholdPct !== undefined;

        const updatedState = needsProxyRefresh
          ? await ensureBestProxyAndVerify({
              verifyTunnel: Boolean(patch.enabled ?? prev.settings.enabled),
              clearFailed: true,
              reasonHint: patch.enabled === true && !prev.settings.enabled ? "user-turned-on" : null
            })
          : await getState();
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "PIN_PROXY": {
        await saveSettings({
          pinnedProxyKey: buildProxyKey(message.accountId, message.host, message.port),
          preferredCountry: message.countryCode || "US",
          preferredCity: message.cityName || ""
        });
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: true,
          reasonHint: "user-pinned-proxy"
        });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "SWITCH_NEXT_PROXY": {
        const { runtimeState } = await getState();
        if (runtimeState.activeProxy) {
          markProxyFailed(runtimeState.activeProxy.key);
        }
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          reasonHint: "manual-switch"
        });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "VERIFY_ACTIVE_PROXY": {
        const updatedState = await ensureBestProxyAndVerify({
          verifyTunnel: true,
          clearFailed: Boolean(message.clearFailed)
        });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "RUN_SPEED_TEST": {
        const updatedState = await runDownloadSpeedTest();
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "CHECK_OTA": {
        const ota = await runOtaCheck();
        sendResponse({ ok: true, ota });
        break;
      }

      case "OPEN_UPDATER": {
        await openUpdaterTab();
        sendResponse({ ok: true });
        break;
      }

      case "DISMISS_UPDATE_NOTICE": {
        const { lastUpdate } = await chrome.storage.local.get("lastUpdate");
        if (lastUpdate) {
          await chrome.storage.local.set({ lastUpdate: { ...lastUpdate, seen: true } });
        }
        sendResponse({ ok: true });
        break;
      }

      case "TOGGLE_HUD": {
        const { settings } = await getState();
        const next = await saveSettings({
          hudVisible: message.visible !== undefined ? Boolean(message.visible) : !settings.hudVisible
        });
        sendResponse({ ok: true, settings: next });
        break;
      }

      default:
        sendResponse({ ok: false, error: "Unknown message type" });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });
  return true;
});
