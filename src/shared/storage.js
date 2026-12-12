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
  pollIntervalMinutes: 5,
  boostScope: "country", // "country" | "city" — where Boost Speed may look for a faster proxy
  autoInstallUpdates: true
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
    currentVersion: "1.0.10",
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

// Tiny per-account summary for the HUD, so every open tab does not have to load
// (and re-parse) the full account list with all proxies and passwords.
export function buildAccountBrief(accounts) {
  return accounts.map((a) => ({
    id: a.id,
    label: a.label,
    status: a.status,
    throttled: Boolean(a.throttled),
    paused: Boolean(a.paused),
    bandwidthLimitBytes: Number(a.bandwidthLimitBytes) || 0,
    bandwidthUsedBytes: Number(a.bandwidthUsedBytes) || 0
  }));
}

export async function saveAccounts(accounts) {
  await chrome.storage.local.set({ accounts, accountBrief: buildAccountBrief(accounts) });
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

/** Queued read-modify-write of the accounts list (never loses concurrent changes). */
export function updateAccounts(mutator) {
  return queueWrite(async () => {
    const { accounts } = await getState();
    const next = await mutator(accounts);
    await saveAccounts(next);
    return next;
  });
}

const SYNC_FIELDS = [
  "planId",
  "proxyType",
  "status",
  "throttled",
  "paused",
  "bandwidthLimitBytes",
  "bandwidthUsedBytes",
  "requestsTotal",
  "proxies",
  "lastError",
  "lastSyncAt",
  "lastFullSyncAt",
  "syncWarning",
  "syncing"
];

/**
 * Write sync results back by account id. Only the fields a sync produces are
 * replaced, accounts removed or added meanwhile are left alone, and a live
 * "402 exhausted" cool-down set meanwhile still wins.
 */
export function mergeSyncedAccounts(results) {
  const byId = new Map(results.map((r) => [r.id, r]));
  return updateAccounts((current) =>
    current.map((acc) => {
      const synced = byId.get(acc.id);
      if (!synced) return acc;
      const merged = { ...acc };
      for (const f of SYNC_FIELDS) {
        if (f in synced) merged[f] = synced[f];
      }
      if (Number(acc.exhaustedUntil) > Date.now() && merged.status !== "error") {
        merged.status = "exhausted";
        merged.throttled = true;
      }
      return merged;
    })
  );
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
