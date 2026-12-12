/**
 * Keeps API keys, manual proxies and main settings safe in the browser, in
 * three independent places so they survive restarts, extension reloads and
 * (where the browser keeps profile data) extension re-installs:
 *
 *   1. chrome.storage.local   (primary, written the moment a key is added)
 *   2. chrome.storage.sync    (the user's Chrome profile sync)
 *   3. a browser cookie       (host-only cookie on a private, non-existent
 *                              domain: never sent to any website; it simply
 *                              rides along with the browser profile's cookies)
 *
 * On a fresh/empty start the backup is restored automatically and the Webshare
 * accounts are re-synced.
 */

import { getState, queueWrite, saveAccounts, saveManualProxies, saveSettings } from "./storage.js";

const BACKUP_KEY = "badraBackupV1";
const COOKIE_URL = "https://badra-proxy-manager.invalid/";
const COOKIE_PREFIX = "bpm_";
const COOKIE_CHUNK = 3000; // stay under the ~4 KB per-cookie limit
const COOKIE_LIFETIME_SEC = 399 * 24 * 60 * 60; // browsers cap cookie life at 400 days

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
  "pollIntervalMinutes",
  "boostScope",
  "autoInstallUpdates"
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

// ---------- cookie (de)serialisation ----------
function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64) {
  const padded = b64.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function splitForCookies(json) {
  const encoded = toBase64Url(json);
  const parts = [];
  for (let i = 0; i < encoded.length; i += COOKIE_CHUNK) {
    parts.push(encoded.slice(i, i + COOKIE_CHUNK));
  }
  return parts;
}

export function joinFromCookies(parts) {
  return JSON.parse(fromBase64Url(parts.join("")));
}

async function writeCookieBackup(json) {
  if (!chrome.cookies) return;
  const parts = splitForCookies(json);
  const expirationDate = Math.floor(Date.now() / 1000) + COOKIE_LIFETIME_SEC;
  for (let i = 0; i < parts.length; i += 1) {
    await chrome.cookies.set({
      url: COOKIE_URL,
      name: `${COOKIE_PREFIX}${i}`,
      value: parts[i],
      expirationDate,
      httpOnly: true,
      secure: true,
      sameSite: "lax"
    });
  }
  // Drop leftover chunks from an older, longer backup.
  const all = await chrome.cookies.getAll({ url: COOKIE_URL });
  for (const c of all) {
    if (!c.name.startsWith(COOKIE_PREFIX)) continue;
    const idx = Number(c.name.slice(COOKIE_PREFIX.length));
    if (Number.isFinite(idx) && idx >= parts.length) {
      await chrome.cookies.remove({ url: COOKIE_URL, name: c.name });
    }
  }
}

async function readCookieBackup() {
  if (!chrome.cookies) return null;
  const all = await chrome.cookies.getAll({ url: COOKIE_URL });
  const chunks = all
    .filter((c) => c.name.startsWith(COOKIE_PREFIX))
    .map((c) => ({ idx: Number(c.name.slice(COOKIE_PREFIX.length)), value: c.value }))
    .filter((c) => Number.isFinite(c.idx))
    .sort((a, b) => a.idx - b.idx);
  if (chunks.length === 0) return null;
  try {
    return joinFromCookies(chunks.map((c) => c.value));
  } catch {
    return null;
  }
}

async function clearBackups() {
  try {
    if (chrome.storage.sync) await chrome.storage.sync.remove(BACKUP_KEY);
  } catch {
    // ignore
  }
  try {
    if (chrome.cookies) {
      const all = await chrome.cookies.getAll({ url: COOKIE_URL });
      for (const c of all) {
        if (c.name.startsWith(COOKIE_PREFIX)) await chrome.cookies.remove({ url: COOKIE_URL, name: c.name });
      }
    }
  } catch {
    // ignore
  }
}

// ---------- public API ----------
/** Write the current keys/proxies/settings to sync storage and the cookie. */
export async function backupNow() {
  const state = await getState();
  const backup = buildBackup(state);
  const json = JSON.stringify(backup);
  // Only write when something that matters changed (account usage stats change
  // every few minutes but are not part of the backup; sync has write quotas).
  if (json === lastBackupJson) return false;
  lastBackupJson = json;

  if (backup.apiKeys.length === 0 && backup.manualProxies.length === 0) {
    // The user removed everything on purpose: forget the backups too, so removed
    // keys do not come back by themselves.
    await clearBackups();
    return false;
  }
  await chrome.storage.local.set({ vaultMarker: true });
  try {
    if (chrome.storage.sync) await chrome.storage.sync.set({ [BACKUP_KEY]: backup });
  } catch {
    // quota exceeded or sync disabled: the other copies still exist
  }
  try {
    await writeCookieBackup(json);
  } catch {
    // cookies blocked for this profile: local + sync copies still exist
  }
  return true;
}

// Kept for older call sites.
export const backupToSync = backupNow;

async function applyBackup(backup) {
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
  await chrome.storage.local.set({ vaultMarker: true });
  return true;
}

/** If local storage is empty, bring keys back from sync storage or the cookie. */
export async function restoreBackupIfEmpty() {
  const state = await getState();
  if (state.accounts.length > 0 || state.manualProxies.length > 0) return false;
  // vaultMarker exists once keys were ever saved here: an empty list then means
  // the user deleted them, so nothing is restored. A wiped profile has no marker.
  const { vaultMarker } = await chrome.storage.local.get("vaultMarker");
  if (vaultMarker) return false;

  let backup = null;
  try {
    if (chrome.storage.sync) {
      const data = await chrome.storage.sync.get(BACKUP_KEY);
      backup = data && data[BACKUP_KEY];
    }
  } catch {
    backup = null;
  }
  if (!backup || backup.v !== 1) {
    backup = await readCookieBackup().catch(() => null);
  }
  if (!backup || backup.v !== 1) return false;
  return applyBackup(backup);
}

// Kept for older call sites.
export const restoreFromSyncIfEmpty = restoreBackupIfEmpty;
