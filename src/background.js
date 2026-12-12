/**
 * Badra Proxy Manager - Background Service Worker (Manifest V3)
 */

import {
  buildProxyKey,
  computeSummary,
  getState,
  mergeSyncedAccounts,
  queueWrite,
  saveAccounts,
  updateAccounts,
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
import { checkGithubOtaRelease, isNewerVersion } from "./shared/ota.js";
import { backupNow, restoreBackupIfEmpty } from "./shared/backup.js";
import {
  PROBE_PARAM,
  SAMPLES_PER_PROXY,
  chooseBoostTarget,
  listProbeCandidates,
  median,
  rankProbeResults
} from "./shared/boost.js";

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

// Which account's login Chrome is holding for each proxy host:port.
// Chrome reuses the first login it used for a proxy IP and never asks again, so
// when several Webshare accounts share the same IPs, switching account does not
// change who is charged. We record who authenticated where (and clear it when the
// browser restarts, which is when Chrome forgets). "?" = a login we did not see.
let authBinding = {};
let authBindingLoaded = null;
let bindingSaveTimer = null;
const probeAuthSeen = new Set();

function loadAuthBinding() {
  if (!authBindingLoaded) {
    authBindingLoaded = chrome.storage.local
      .get("authBinding")
      .then((r) => {
        authBinding = { ...((r && r.authBinding) || {}), ...authBinding };
      })
      .catch(() => {});
  }
  return authBindingLoaded;
}

function bindAuth(host, port, owner) {
  const key = `${host}:${port}`;
  if (authBinding[key] === owner) return;
  authBinding[key] = owner;
  clearTimeout(bindingSaveTimer);
  bindingSaveTimer = setTimeout(() => {
    chrome.storage.local.set({ authBinding }).catch(() => {});
  }, 300);
}

function ownerOf(proxy) {
  return proxy ? authBinding[`${proxy.host}:${proxy.port}`] : undefined;
}

function resetAuthBinding() {
  authBinding = {};
  authBindingLoaded = Promise.resolve();
  chrome.storage.local.remove("authBinding").catch(() => {});
}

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
  { includeVerificationHosts = false, allowTargetTraffic = false, probes = null } = {}
) {
  const blocked = Boolean(settings.enabled && !(allowTargetTraffic && proxy));
  isFailClosedActive = blocked;
  let probeProxies = [];
  if (allowTargetTraffic && proxy && settings.enabled) {
    if (probes) {
      probeProxies = probes;
    } else {
      await loadAuthBinding();
      const st = await getState();
      probeProxies = listProbeCandidates({
        accounts: st.accounts,
        manualProxies: st.manualProxies,
        settings,
        authBinding
      });
    }
  }
  const pacScript = buildPacScript({
    proxy,
    settings,
    includeVerificationHosts,
    allowTargetTraffic,
    probeProxies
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
  const timer = setTimeout(() => controller.abort(), 6000);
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
  // HTTPS and plain-HTTP probes run side by side and the first success wins,
  // instead of waiting for the HTTPS attempt to time out before trying HTTP.
  // The plain-HTTP probe also exposes Webshare's 402 / X-Webshare-Reason headers
  // that an HTTPS CONNECT tunnel hides.
  const attempts = [
    fetchIpWithTimeout(
      `https://api.ipify.org?format=json&t=${Date.now()}`,
      async (r) => (await r.json())?.ip
    ),
    fetchIpWithTimeout(
      `http://api.ipify.org/?format=json&t=${Date.now()}`,
      async (r) => (await r.json())?.ip
    )
  ];
  try {
    return await Promise.any(attempts);
  } catch (agg) {
    const errors = agg.errors || [];
    const exhausted = errors.find((e) => e && e.isAccountBandwidthExhausted);
    if (exhausted) throw exhausted;
    try {
      return await fetchIpWithTimeout(
        `https://ipv4.icanhazip.com/?t=${Date.now()}`,
        async (r) => (await r.text()).trim()
      );
    } catch {
      throw errors[0] || agg;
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
      await loadAuthBinding();
      const latest = await getState();
      let failedSet = getActiveFailedSet();
      let { proxy, reason, lockedByLogin } = selectBestProxy({
        accounts: latest.accounts,
        manualProxies: latest.manualProxies,
        settings: latest.settings,
        activeAccountId: latest.runtimeState.activeAccountId,
        failedProxyKeys: failedSet,
        authBinding
      });

      // If all proxies were previously marked failed in cooldown, reset cooldown once and retry
      if (!proxy && !triedAny && failedSet.size > 0) {
        clearFailedProxies();
        failedSet = new Set();
        ({ proxy, reason, lockedByLogin } = selectBestProxy({
          accounts: latest.accounts,
          manualProxies: latest.manualProxies,
          settings: latest.settings,
          activeAccountId: latest.runtimeState.activeAccountId,
          failedProxyKeys: failedSet,
          authBinding
        }));
      }

      if (!proxy) {
        cachedActiveProxy = null;
        await applyPacConfig(null, latest.settings, { allowTargetTraffic: false });
        const msg = lockedByLogin > 0
          ? "These proxy IPs are still tied to an earlier account login in this browser. Close and reopen the browser once, then they work again."
          : lastErrorMessage || `No healthy ${latest.settings.preferredCountry || ""} proxy available or all bandwidth exhausted`;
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
          // Charge the 402 to the account whose login Chrome actually used on this
          // IP. If we never saw that login (older session), do not blame any
          // account: just lock this IP until the browser restarts.
          const owner = ownerOf(proxy);
          if (owner && owner !== "?") {
            await markAccountExhaustedInStorage(owner, err.message);
          } else {
            bindAuth(proxy.host, proxy.port, "?");
          }
          markProxyFailed(proxy.key);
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

async function syncAllAccounts({ verifyAfter = false, clearFailed = false, light = false } = {}) {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const { accounts, settings, runtimeState } = await getState();
    if (accounts.length === 0) {
      return ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed });
    }

    // All accounts are refreshed in parallel (it used to be one after another),
    // and results are merged by id so keys added meanwhile are never lost.
    const results = await Promise.all(accounts.map((acc) => syncWebshareAccount(acc, { light })));
    await mergeSyncedAccounts(results);
    const updated = (await getState()).accounts;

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

// --- Boost Speed: time every candidate proxy, move to the fastest ---
let boostInFlight = null;
const BOOST_CONCURRENCY = 8;
const BOOST_TIMEOUT_MS = 5000;

async function timeProbe(index) {
  probeAuthSeen.delete(index);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BOOST_TIMEOUT_MS);
  const startedAt = performance.now();
  try {
    const res = await fetch(
      `http://api.ipify.org/?format=json&${PROBE_PARAM}=${index}&t=${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      { signal: controller.signal, cache: "no-store" }
    );
    // Any answer from the proxy (even 402) shows how fast it responds.
    if (res.status >= 500) return null;
    return Math.round(performance.now() - startedAt);
  } catch {
    // Not logged in on purpose: the proxy's "407 login required" reply is the
    // measurement. No reply at all (refused / timeout) means a dead proxy.
    return probeAuthSeen.has(index) ? Math.round(performance.now() - startedAt) : null;
  } finally {
    clearTimeout(timer);
  }
}

async function runBoostSpeed() {
  if (boostInFlight) return boostInFlight;
  boostInFlight = (async () => {
    let state = await getState();
    if (!state.settings.enabled) throw new Error("Turn the extension ON first");
    if (state.runtimeState.signal !== "green" || !state.runtimeState.activeProxy) {
      state = await ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed: true });
    }
    const active = state.runtimeState.activeProxy;
    if (state.runtimeState.signal !== "green" || !active) {
      throw new Error("Proxy is not connected");
    }

    await loadAuthBinding();
    const candidates = listProbeCandidates({
      accounts: state.accounts,
      manualProxies: state.manualProxies,
      settings: state.settings,
      authBinding
    });
    if (candidates.length < 2) {
      await saveRuntimeState({
        boost: {
          running: false,
          at: Date.now(),
          tested: candidates.length,
          switched: false,
          note: "Only one proxy is available in this location, so there is nothing faster to switch to."
        }
      });
      return getState();
    }

    // The PAC already carries this exact table in normal use, so this does not
    // restart connections; it only matters right after the proxy list changed.
    const changed = await applyPacConfig(active, state.settings, {
      allowTargetTraffic: true,
      probes: candidates
    });
    if (changed) await delay(PAC_SETTLE_MS);

    await saveRuntimeState({ boost: { running: true, done: 0, total: candidates.length } });
    const results = candidates.map((c) => ({ key: c.key, samples: [] }));
    let next = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const i = next;
        next += 1;
        if (i >= candidates.length) return;
        for (let n = 0; n < SAMPLES_PER_PROXY; n += 1) {
          const ms = await timeProbe(i);
          results[i].samples.push(ms);
          if (ms === null && n === 0) break; // dead proxy: skip the other samples
        }
        done += 1;
        if (done % 4 === 0) {
          await saveRuntimeState({ boost: { running: true, done, total: candidates.length } });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(BOOST_CONCURRENCY, candidates.length) }, worker));

    const ranked = rankProbeResults(results);
    const byKey = new Map(candidates.map((c) => [c.key, c]));
    const decision = chooseBoostTarget({
      ranked,
      candidates,
      currentKey: active.key,
      scope: state.settings.boostScope,
      currentCity: active.cityName
    });

    const top = ranked.slice(0, 5).map((r) => {
      const c = byKey.get(r.key);
      return { host: c.host, port: c.port, city: c.cityName, ms: r.ms, active: r.key === active.key };
    });
    const boost = {
      running: false,
      at: Date.now(),
      tested: candidates.length,
      answered: ranked.length,
      bestMs: decision.best ? decision.best.ms : null,
      currentMs: decision.current ? decision.current.ms : null,
      switched: Boolean(decision.switchTo),
      note: decision.note,
      top
    };

    if (decision.switchTo) {
      await saveSettings({
        pinnedProxyKey: decision.switchTo.key,
        preferredCity: decision.switchTo.cityName
      });
      await saveRuntimeState({ boost });
      return ensureBestProxyAndVerify({ verifyTunnel: true, reasonHint: "boost-speed" });
    }
    await saveRuntimeState({ boost });
    return getState();
  })();

  try {
    return await boostInFlight;
  } catch (err) {
    await saveRuntimeState({ boost: { running: false, at: Date.now(), error: err.message } });
    throw err;
  } finally {
    boostInFlight = null;
  }
}

async function runOtaCheck({ auto = true } = {}) {
  const { settings } = await getState();
  const currentVersion = chrome.runtime.getManifest().version;
  const ota = await checkGithubOtaRelease(settings.githubRepo, currentVersion);
  await saveRuntimeState({ ota });
  if (auto) await maybeAutoInstallUpdate(ota, settings).catch(() => {});
  return ota;
}

/**
 * Hands-free update: when a newer release exists and the user already allowed
 * access to the extension folder once, open the updater in a background tab.
 * It installs and restarts the extension by itself (no click). If Chrome has
 * since dropped the folder permission, that tab closes quietly and the
 * "Update Now" banner stays. Tried once per version.
 */
async function maybeAutoInstallUpdate(ota, settings) {
  if (!ota || !ota.updateAvailable || !ota.latestVersion) return;
  if (settings.autoInstallUpdates === false) return;
  const { updaterReady, autoUpdateTried } = await chrome.storage.local.get([
    "updaterReady",
    "autoUpdateTried"
  ]);
  if (!updaterReady || autoUpdateTried === ota.latestVersion) return;

  const base = chrome.runtime.getURL("src/update/update.html");
  const open = await chrome.tabs.query({ url: `${base}*` });
  if (open.length > 0) return;
  await chrome.storage.local.set({ autoUpdateTried: ota.latestVersion });
  await chrome.tabs.create({ url: `${base}?auto=1&bg=1`, active: false });
}

async function ensureAlarms() {
  const { settings } = await getState();
  await chrome.alarms.create(ALARM_POLL, {
    // Bandwidth changes slowly and a 402 from the proxy is caught instantly, so
    // polling every minute only wasted API calls (and risked Webshare rate limits).
    periodInMinutes: Math.max(5, Number(settings.pollIntervalMinutes) || 5)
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

// --- API keys: instant save, background sync ---
const API_KEY_RE = /\b[A-Za-z0-9]{32,64}\b/g;

/** Pull API-key-looking tokens out of pasted text (one per line, JSON, or mixed). */
function extractApiKeys(text) {
  const raw = String(text || "");
  const tokens = raw.match(API_KEY_RE) || [];
  if (tokens.length > 0) return [...new Set(tokens)];
  // Fallback for unusual key formats: split on whitespace/commas.
  return [
    ...new Set(
      raw
        .split(/[\r\n,;\s"']+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 16)
    )
  ];
}

async function addApiKeys(tokens) {
  const newIds = [];
  let duplicates = 0;
  await updateAccounts((accounts) => {
    const have = new Set(accounts.map((a) => a.apiKey));
    const next = [...accounts];
    for (const key of tokens) {
      if (have.has(key)) {
        duplicates += 1;
        continue;
      }
      have.add(key);
      const id = `acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      newIds.push(id);
      next.push({
        id,
        label: `Account ${next.length + 1}`,
        apiKey: key,
        status: "active",
        syncing: true,
        bandwidthLimitBytes: 0,
        bandwidthUsedBytes: 0,
        proxies: []
      });
    }
    return next;
  });
  return { added: newIds.length, duplicates, newIds };
}

async function syncNewAccountsInBackground(ids) {
  const { accounts } = await getState();
  const fresh = accounts.filter((a) => ids.includes(a.id));
  const results = await Promise.all(fresh.map((acc) => syncWebshareAccount(acc)));
  await mergeSyncedAccounts(results);
  await ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed: true });
}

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
let backupTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.accounts || changes.manualProxies || changes.settings) {
    // Small delay so a burst of saves becomes one backup write.
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => backupNow().catch(() => {}), 1500);
  }
});

// On every worker start: make sure the HUD summary exists, and if this profile
// has no keys at all but a backup exists (sync storage or cookie), bring them back.
async function initVault() {
  const state = await getState();
  const { accountBrief } = await chrome.storage.local.get("accountBrief");
  if (!accountBrief && state.accounts.length > 0) {
    await saveAccounts(state.accounts);
  }
  const restored = await restoreBackupIfEmpty().catch(() => false);
  if (restored) {
    await syncAllAccounts({ verifyAfter: true, clearFailed: true });
  }
}
initVault().catch(() => {});

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details?.reason === "install") {
    await restoreBackupIfEmpty().catch(() => false);
  }
  if (
    details?.reason === "update" &&
    details.previousVersion &&
    isNewerVersion("1.0.10", details.previousVersion)
  ) {
    // Older versions could wrongly mark healthy accounts "exhausted" when several
    // accounts shared proxy IPs (Chrome kept re-sending the first account's login).
    // Forget those marks; the sync that follows restores each account's true state
    // from Webshare's own numbers.
    await updateAccounts((accs) =>
      accs.map((a) => ({ ...a, exhaustedUntil: 0, lastError: a.status === "error" ? a.lastError : null }))
    );
  }
  await ensureAlarms();
  await syncAllAccounts({ verifyAfter: true, clearFailed: true });
  await runOtaCheck();
});

chrome.runtime.onStartup.addListener(async () => {
  // A browser restart makes Chrome forget proxy logins, so forget our record too.
  resetAuthBinding();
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
  // Fast path: check the proxy we already know BEFORE talking to the Webshare
  // API, so the Green Signal comes in about a second instead of after every
  // account has been re-downloaded. Accounts are refreshed right afterwards.
  await ensureBestProxyAndVerify({ verifyTunnel: true, clearFailed: true, reasonHint: "startup" });
  await syncAllAccounts({ verifyAfter: false, clearFailed: false, light: true });
  await runOtaCheck();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_POLL) {
    await syncAllAccounts({ verifyAfter: false, light: true });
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

// These listeners only look at page navigations (main_frame). Listening to every
// image/script/XHR on every site woke the service worker for each request and
// made browsing noticeably slower.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    passiveTimingStarts.set(details.requestId, details.timeStamp || Date.now());
    if (passiveTimingStarts.size > 50) {
      const firstKey = passiveTimingStarts.keys().next().value;
      passiveTimingStarts.delete(firstKey);
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
);

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const startTs = passiveTimingStarts.get(details.requestId);
    if (startTs === undefined) return;
    passiveTimingStarts.delete(details.requestId);

    if (isFailClosedActive || verifyInFlight || !cachedActiveProxy) return;
    const now = Date.now();
    if (now - lastPassiveLatencySaveAt < 30000) return;
    const elapsed = Math.round((details.timeStamp || now) - startTs);
    if (elapsed > 10 && elapsed < 15000) {
      lastPassiveLatencySaveAt = now;
      saveRuntimeState({ latencyMs: elapsed });
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame"] }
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
  { urls: ["<all_urls>"], types: ["main_frame"] }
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

    const asking = details.challenger || null;
    const url = details.url || "";

    // Boost Speed probes only measure how fast the proxy answers. They must NOT
    // log in: a login would be remembered by Chrome for that IP and lock it to
    // one account. The 407 answer itself is enough to time the proxy.
    const probe = /__badra_probe=(\d+)/.exec(url);
    if (probe) {
      probeAuthSeen.add(Number(probe[1]));
      callback({ cancel: true });
      return;
    }

    const matches = (p) =>
      !asking || (p && p.host === asking.host && Number(p.port) === Number(asking.port));
    const give = (p, ownerId) => {
      if (asking) bindAuth(asking.host, asking.port, ownerId || "?");
      callback({
        authCredentials: { username: p.username, password: p.password || "" }
      });
    };

    // Fast path: the proxy we are using right now.
    if (cachedActiveProxy && cachedActiveProxy.username && matches(cachedActiveProxy)) {
      give(cachedActiveProxy, cachedActiveProxy.accountId);
      return;
    }

    loadAuthBinding()
      .then(() => getState())
      .then(({ accounts, manualProxies, runtimeState }) => {
        const active = runtimeState.activeProxy;
        if (active && active.username && matches(active)) {
          cachedActiveProxy = active;
          give(active, active.accountId);
          return;
        }
        if (asking) {
          const owner = authBinding[`${asking.host}:${asking.port}`];
          const byAccount = accounts.flatMap((a) =>
            (a.proxies || []).map((p) => ({ p, accountId: a.id }))
          );
          const pool = [
            ...byAccount,
            ...manualProxies.map((p) => ({ p, accountId: "manual" }))
          ].filter((x) => matches(x.p) && x.p.username);
          const hit = pool.find((x) => x.accountId === owner) || pool[0];
          if (hit) {
            give(hit.p, hit.accountId);
            return;
          }
        }
        if (active && active.username) {
          cachedActiveProxy = active;
          give(active, active.accountId);
        } else {
          callback({});
        }
      })
      .catch(() => callback({}));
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
          const owner = ownerOf(cachedActiveProxy);
          let marked = Promise.resolve();
          if (owner && owner !== "?") {
            marked = markAccountExhaustedInStorage(owner, "Webshare 402: Bandwidth limit reached");
          } else {
            bindAuth(cachedActiveProxy.host, cachedActiveProxy.port, "?");
            markProxyFailed(cachedActiveProxy.key);
          }
          marked.then(() => ensureBestProxyAndVerify({ verifyTunnel: true }));
        } else {
          markProxyFailed(cachedActiveProxy.key);
          syncAllAccounts({ verifyAfter: true });
        }
      }
    }
  },
  { urls: ["<all_urls>"], types: ["main_frame", "sub_frame"] },
  ["responseHeaders"]
);

chrome.proxy.settings.onChange.addListener((details) => {
  // Keep the de-duplication cache honest if proxy settings change from elsewhere.
  lastAppliedPac = details?.value?.pacScript?.data ?? "";
});

chrome.proxy.onProxyError.addListener(async (details) => {
  // Ignore expected errors caused by fail-closed 127.0.0.1:1 or while verification is already running
  if (!details || !details.fatal || isFailClosedActive || verifyInFlight || boostInFlight) return;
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
        // 1) Save the keys immediately, 2) answer the popup right away,
        // 3) sync and verify in the background (in parallel).
        const tokens = extractApiKeys(message.text);
        const result = await addApiKeys(tokens);
        const state = await getState();
        sendResponse({
          ok: true,
          added: result.added,
          duplicates: result.duplicates,
          state,
          summary: computeSummary(state.accounts, state.settings.switchThresholdPct)
        });
        if (result.newIds.length > 0) {
          syncNewAccountsInBackground(result.newIds).catch(() => {});
        }
        return;
      }

      case "REMOVE_ACCOUNT": {
        await updateAccounts((accs) => accs.filter((a) => a.id !== message.accountId));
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
        // The popup / updater page that asks is already handling the update,
        // so skip the hands-free background install for these manual checks.
        const ota = await runOtaCheck({ auto: !message.manual });
        sendResponse({ ok: true, ota });
        break;
      }

      case "RETRY_ACCOUNT": {
        // Clear a (possibly wrong) "exhausted" flag and try the account again.
        await updateAccounts((accs) =>
          accs.map((a) =>
            a.id === message.accountId
              ? { ...a, exhaustedUntil: 0, status: "active", throttled: false, lastError: null }
              : a
          )
        );
        clearFailedProxies();
        const updatedState = await syncAllAccounts({ verifyAfter: true, clearFailed: true });
        sendResponse({ ok: true, state: updatedState });
        break;
      }

      case "BOOST_SPEED": {
        const updatedState = await runBoostSpeed();
        sendResponse({ ok: true, state: updatedState });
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
