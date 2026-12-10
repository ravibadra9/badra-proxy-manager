/**
 * Keeps a small backup of the user's API keys, manual proxies and main settings
 * in chrome.storage.sync (the user's own Chrome profile sync).
 *
 * - Normal updates (one-click OTA or reloading the same folder) keep
 *   chrome.storage.local, so nothing needs restoring.
 * - If the extension is removed and loaded again, local storage is wiped;
 *   on that fresh install the backup is restored automatically and the
 *   Webshare accounts are re-synced.
 */

import { getState, queueWrite, saveAccounts, saveManualProxies, saveSettings } from "./storage.js";

const BACKUP_KEY = "badraBackupV1";
const KEPT_SETTINGS = [
  "enabled",
  "preferredCountry",
  "preferredCity",
  "switchThresholdPct",
  "hudVisible",
  "hudCollapsed",
  "hudOpacity",
  "hudPosition",
  "startupGateEnabled",
  "githubRepo",
  "pollIntervalMinutes"
];

let lastBackupJson = null;

export function buildBackup({ accounts, manualProxies, settings }) {
  const keptSettings = {};
  for (const k of KEPT_SETTINGS) {
    if (settings[k] !== undefined) keptSettings[k] = settings[k];
  }
  return {
    v: 1,
    apiKeys: accounts
      .filter((a) => a.apiKey)
      .map((a) => ({ key: a.apiKey, label: a.label || "" })),
    manualProxies: manualProxies.map((p) => [p.host, p.port, p.username || "", p.password || ""]),
    settings: keptSettings
  };
}

export async function backupToSync() {
  if (!chrome.storage.sync) return;
  const state = await getState();
  const backup = buildBackup(state);
  const json = JSON.stringify(backup);
  // Only write when something that matters changed (sync has write quotas;
  // account usage stats change every minute but are not part of the backup).
  if (json === lastBackupJson) return;
  try {
    await chrome.storage.sync.set({ [BACKUP_KEY]: backup });
    lastBackupJson = json;
  } catch {
    // quota exceeded or sync disabled: local data is still intact
  }
}

export async function restoreFromSyncIfEmpty() {
  if (!chrome.storage.sync) return false;
  const state = await getState();
  if (state.accounts.length > 0 || state.manualProxies.length > 0) return false;

  const data = await chrome.storage.sync.get(BACKUP_KEY);
  const backup = data && data[BACKUP_KEY];
  if (!backup || backup.v !== 1) return false;

  const accounts = (backup.apiKeys || []).map((a, i) => ({
    id: `acc-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
    label: a.label || `Account ${i + 1}`,
    apiKey: a.key,
    status: "active",
    bandwidthLimitBytes: 0,
    bandwidthUsedBytes: 0,
    proxies: []
  }));
  const manualProxies = (backup.manualProxies || []).map(([host, port, username, password]) => ({
    id: `manual-${host}-${port}`,
    host,
    port: Number(port),
    username,
    password,
    countryCode: "MANUAL",
    cityName: "Custom",
    valid: true,
    isManual: true
  }));

  if (accounts.length === 0 && manualProxies.length === 0) return false;
  await queueWrite(async () => {
    await saveAccounts(accounts);
    await saveManualProxies(manualProxies);
  });
  await saveSettings({ ...(backup.settings || {}), pinnedProxyKey: "" });
  return true;
}
