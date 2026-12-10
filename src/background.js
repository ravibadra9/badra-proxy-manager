/**
 * Badra Proxy Manager - Background Service Worker (Manifest V3)
 */

import {
  buildProxyKey,
  computeSummary,
  getState,
  saveAccounts,
  saveManualProxies,
  saveRuntimeState,
  saveSettings
} from "./shared/storage.js";
import { parseManualProxiesText } from "./shared/format.js";
import { syncWebshareAccount } from "./shared/webshare.js";
import {
  buildPacScript,
  isUrlProtectedBySettings,
  selectBestProxy
} from "./shared/proxySelector.js";
import { checkGithubOtaRelease } from "./shared/ota.js";

const ALARM_POLL = "badra-poll-webshare";
const ALARM_OTA = "badra-check-ota";
const FAILED_TTL_MS = 5 * 60 * 1000;

let cachedActiveProxy = null;
const failedProxyTimestamps = new Map();
const authAttemptTracker = new Map();
let syncInFlight = null;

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

async function applyPacConfig(
  proxy,
  settings,
  { includeVerificationHosts = false, allowTargetTraffic = false } = {}
) {
  const pacScript = buildPacScript({
    proxy,
    settings,
    includeVerificationHosts,
    allowTargetTraffic
  });
  await chrome.proxy.settings.set({
    value: {
      mode: "pac_script",
      pacScript: { data: pacScript }
    },
    scope: "regular"
  });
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

async function testProxyTunnel(proxy, settings) {
  // Keep target domains blocked (fail-closed) while verifying proxy tunnel on api.ipify.org
  await applyPacConfig(proxy, settings, {
    includeVerificationHosts: true,
    allowTargetTraffic: false
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch("https://api.ipify.org?format=json", {
      signal: controller.signal,
      cache: "no-store"
    });
    if (!res.ok) {
      throw new Error(`Tunnel HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || !data.ip) {
      throw new Error("Empty IP response");
    }
    return data.ip;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Guard any open protected tabs whenever enabled && signal !== "green".
 */
async function guardOpenProtectedTabs(settings, runtimeState) {
  if (!settings.enabled || runtimeState.signal === "green") return;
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
 * Select best proxy, verify working tunnel (Green Signal), and only then allow target websites.
 */
async function ensureBestProxyAndVerify({ verifyTunnel = true, reasonHint = null } = {}) {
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
      signalMessage: "Add Webshare API key(s) — protected sites blocked",
      activeProxy: null,
      verifiedIp: null,
      isVerifying: false
    });
    await updateBadge("yellow", settings);
    await guardOpenProtectedTabs(settings, nextRt);
    return getState();
  }

  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const failedSet = getActiveFailedSet();
    const { proxy, reason } = selectBestProxy({
      accounts,
      manualProxies,
      settings,
      activeAccountId: runtimeState.activeAccountId,
      failedProxyKeys: failedSet
    });

    if (!proxy) {
      cachedActiveProxy = null;
      await applyPacConfig(null, settings, { allowTargetTraffic: false });
      const nextRt = await saveRuntimeState({
        signal: "red",
        signalMessage: `No healthy ${settings.preferredCountry || ""} proxy available or all bandwidth exhausted`,
        activeProxy: null,
        verifiedIp: null,
        isVerifying: false,
        lastSwitchReason: reason
      });
      await updateBadge("red", settings);
      await guardOpenProtectedTabs(settings, nextRt);
      return getState();
    }

    cachedActiveProxy = proxy;

    const nextSettings = await saveSettings({
      pinnedProxyKey: proxy.key,
      preferredCity: settings.preferredCity || proxy.cityName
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

    if (!verifyTunnel && runtimeState.signal === "green" && runtimeState.activeProxy?.key === proxy.key) {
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
      const verifiedIp = await testProxyTunnel(proxy, nextSettings);
      await applyPacConfig(proxy, nextSettings, {
        includeVerificationHosts: false,
        allowTargetTraffic: true
      });
      await saveRuntimeState({
        signal: "green",
        signalMessage: `Green Signal • ${proxy.countryCode} (${proxy.cityName})`,
        verifiedIp,
        isVerifying: false,
        lastCheckAt: Date.now()
      });
      await updateBadge("green", nextSettings);
      return getState();
    } catch (err) {
      markProxyFailed(proxy.key);
      reasonHint = `Failover after error: ${err.message}`;
    }
  }

  cachedActiveProxy = null;
  await applyPacConfig(null, settings, { allowTargetTraffic: false });
  const failRt = await saveRuntimeState({
    signal: "red",
    signalMessage: "Proxy check failed — protected websites blocked",
    activeProxy: null,
    verifiedIp: null,
    isVerifying: false
  });
  await updateBadge("red", settings);
  await guardOpenProtectedTabs(settings, failRt);
  return getState();
}

async function syncAllAccounts({ verifyAfter = false } = {}) {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const { accounts, settings, runtimeState } = await getState();
    if (accounts.length === 0) {
      return ensureBestProxyAndVerify({ verifyTunnel: true });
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

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarms();
  await syncAllAccounts({ verifyAfter: true });
  await runOtaCheck();
});

chrome.runtime.onStartup.addListener(async () => {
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
  await syncAllAccounts({ verifyAfter: true });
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

  if (isUrlProtectedBySettings(targetUrl, settings)) {
    await chrome.tabs.update(tabId, {
      url: `${guardPrefix}?target=${encodeURIComponent(targetUrl)}`
    });
  }
});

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

    if (attempts > 2) {
      if (cachedActiveProxy) {
        markProxyFailed(cachedActiveProxy.key);
        syncAllAccounts({ verifyAfter: true });
      }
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
    const errHeader = details.responseHeaders.find(
      (h) => h.name && h.name.toLowerCase() === "x-webshare-error-reason"
    );
    if (errHeader && errHeader.value) {
      const reason = errHeader.value.toLowerCase();
      if (reason.includes("bandwidth") || reason.includes("invalid") || details.statusCode === 407) {
        if (cachedActiveProxy) {
          markProxyFailed(cachedActiveProxy.key);
          syncAllAccounts({ verifyAfter: true });
        }
      }
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.proxy.onProxyError.addListener(async (details) => {
  if (details && details.fatal && cachedActiveProxy) {
    markProxyFailed(cachedActiveProxy.key);
    await ensureBestProxyAndVerify({
      verifyTunnel: true,
      reasonHint: `proxy-error: ${details.error || "fatal"}`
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
        const updatedState = await ensureBestProxyAndVerify({ verifyTunnel: true });
        const summary = computeSummary(updatedState.accounts, updatedState.settings.switchThresholdPct);
        sendResponse({ ok: true, added, state: updatedState, summary });
        break;
      }

      case "REMOVE_ACCOUNT": {
        const state = await getState();
        const nextAccounts = state.accounts.filter((a) => a.id !== message.accountId);
        await saveAccounts(nextAccounts);
        const updatedState = await ensureBestProxyAndVerify({ verifyTunnel: true });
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
        const updatedState = await ensureBestProxyAndVerify({ verifyTunnel: true });
        sendResponse({ ok: true, added: parsed.length, state: updatedState });
        break;
      }

      case "REMOVE_MANUAL_PROXY": {
        const state = await getState();
        const nextManual = state.manualProxies.filter((p) => p.id !== message.proxyId);
        await saveManualProxies(nextManual);
        const updatedState = await ensureBestProxyAndVerify({ verifyTunnel: true });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "SYNC_ALL_ACCOUNTS": {
        const updatedState = await syncAllAccounts({ verifyAfter: Boolean(message.verifyAfter) });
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
          patch.scopeMode !== undefined ||
          patch.targetDomains !== undefined ||
          patch.switchThresholdPct !== undefined;

        const updatedState = needsProxyRefresh
          ? await ensureBestProxyAndVerify({
              verifyTunnel: Boolean(patch.enabled ?? prev.settings.enabled),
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
        const updatedState = await ensureBestProxyAndVerify({ verifyTunnel: true });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "CHECK_OTA": {
        const ota = await runOtaCheck();
        sendResponse({ ok: true, ota });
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
