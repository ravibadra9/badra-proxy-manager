/**
 * Shared storage defaults, helpers, and schema for Badra Proxy Manager.
 */

export const DEFAULT_SETTINGS = {
  enabled: true,
  preferredCountry: "US",
  preferredCity: "",
  pinnedProxyKey: "",
  switchThresholdPct: 98,
  hudVisible: true,
  hudCollapsed: false,
  hudOpacity: 0.78,
  hudPosition: { corner: "bottom-right", x: null, y: null },
  startupGateEnabled: true,
  githubRepo: "ravibadra9/badra-proxy-manager",
  pollIntervalMinutes: 1
};

export const DEFAULT_RUNTIME_STATE = {
  signal: "connecting", // "connecting" | "green" | "yellow" | "red" | "off"
  signalMessage: "Initializing proxy...",
  activeAccountId: null,
  activeProxy: null, // { key, host, port, username, password, countryCode, cityName, accountId, accountLabel, isManual }
  verifiedIp: null,
  latencyMs: null,
  speedMbps: null,
  speedTestedAt: null,
  isVerifying: false,
  lastCheckAt: null,
  lastSwitchReason: null,
  ota: {
    currentVersion: "1.0.6",
    latestVersion: null,
    releaseUrl: null,
    downloadUrl: null,
    releaseNotes: null,
    updateAvailable: false,
    lastCheckedAt: null,
    error: null
  }
};

export async function getState() {
  const data = await chrome.storage.local.get([
    "accounts",
    "manualProxies",
    "settings",
    "runtimeState"
  ]);
  return {
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    manualProxies: Array.isArray(data.manualProxies) ? data.manualProxies : [],
    settings: { ...DEFAULT_SETTINGS, ...(data.settings || {}) },
    runtimeState: {
      ...DEFAULT_RUNTIME_STATE,
      ...(data.runtimeState || {}),
      ota: {
        ...DEFAULT_RUNTIME_STATE.ota,
        ...((data.runtimeState && data.runtimeState.ota) || {})
      }
    }
  };
}

export async function saveAccounts(accounts) {
  await chrome.storage.local.set({ accounts });
}

export async function saveManualProxies(manualProxies) {
  await chrome.storage.local.set({ manualProxies });
}

// Serialize read-modify-write updates so concurrent saves (e.g. passive latency
// vs. verification) can never overwrite each other's fields.
let writeChain = Promise.resolve();
export function queueWrite(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

export function saveSettings(partial) {
  return queueWrite(async () => {
    const { settings } = await getState();
    const next = { ...settings, ...partial };
    await chrome.storage.local.set({ settings: next });
    return next;
  });
}

export function saveRuntimeState(partial) {
  return queueWrite(() => saveRuntimeStateNow(partial));
}

async function saveRuntimeStateNow(partial) {
  const { runtimeState } = await getState();
  const next = {
    ...runtimeState,
    ...partial,
    ota: {
      ...runtimeState.ota,
      ...(partial.ota || {})
    }
  };
  await chrome.storage.local.set({ runtimeState: next });
  return next;
}

/**
 * Compute aggregate bandwidth summary across all stored API accounts.
 */
export function computeSummary(accounts, switchThresholdPct = 98) {
  let totalLimitBytes = 0;
  let totalUsedBytes = 0;
  let activeApis = 0;
  let exhaustedApis = 0;
  let errorApis = 0;

  for (const acc of accounts) {
    const limit = Number(acc.bandwidthLimitBytes) || 0;
    const used = Number(acc.bandwidthUsedBytes) || 0;
    totalLimitBytes += limit;
    totalUsedBytes += used;

    if (acc.status === "error") {
      errorApis += 1;
    } else if (isAccountExhausted(acc, switchThresholdPct)) {
      exhaustedApis += 1;
    } else {
      activeApis += 1;
    }
  }

  return {
    totalAccounts: accounts.length,
    activeApis,
    exhaustedApis,
    errorApis,
    totalLimitBytes,
    totalUsedBytes,
    totalRemainingBytes: Math.max(0, totalLimitBytes - totalUsedBytes)
  };
}

/**
 * Determine whether an account has reached its bandwidth limit or been throttled/paused.
 */
export function isAccountExhausted(account, switchThresholdPct = 98) {
  if (!account) return true;
  if (account.throttled || account.paused || account.status === "exhausted") {
    return true;
  }
  const limit = Number(account.bandwidthLimitBytes) || 0;
  if (limit <= 0) return false; // 0 means unlimited in Webshare
  const used = Number(account.bandwidthUsedBytes) || 0;
  const pct = (used / limit) * 100;
  return pct >= switchThresholdPct;
}

export function buildProxyKey(accountId, host, port) {
  return `${accountId}:${host}:${port}`;
}
