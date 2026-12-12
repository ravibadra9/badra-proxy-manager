import { isNewerVersion } from "../shared/ota.js";
import {
  downloadWithProgress,
  installFiles,
  prepareRelease,
  verifyExtensionFolder
} from "../shared/updater.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const manifest = chrome.runtime.getManifest();
const currentVersion = manifest.version;

const DB_NAME = "badra-updater";
const STORE = "handles";
const HANDLE_KEY = "extensionFolder";

let ota = null;
let busy = false;

// ---------- IndexedDB: remember the folder handle across sessions ----------
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}
const loadHandle = () => idb("readonly", (s) => s.get(HANDLE_KEY)).catch(() => null);
const saveHandle = (h) => idb("readwrite", (s) => s.put(h, HANDLE_KEY));

// ---------- UI helpers ----------
function setStatus(text, kind = "") {
  $("status").textContent = text;
  $("status").className = kind;
}
function setProgress(fraction) {
  $("bar").hidden = false;
  $("fill").style.width = `${Math.round(fraction * 100)}%`;
}
function sendMsg(payload) {
  return new Promise((resolve) => chrome.runtime.sendMessage(payload, (r) => resolve(r || {})));
}

// ---------- Folder permission ----------
async function hasPermission(handle) {
  if (!handle) return false;
  try {
    return (await handle.queryPermission({ mode: "readwrite" })) === "granted";
  } catch {
    return false;
  }
}

async function fetchOwnFile(path) {
  const res = await fetch(`${chrome.runtime.getURL(path)}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function pickFolder() {
  if (!window.showDirectoryPicker) {
    throw new Error("This browser does not support folder access. Use Chrome or Edge 110+.");
  }
  const handle = await window.showDirectoryPicker({
    id: "badra-extension-folder",
    mode: "readwrite",
    startIn: "documents"
  });
  await verifyExtensionFolder(handle, {
    expectedName: manifest.name,
    currentVersion,
    fetchOwnFile
  });
  await saveHandle(handle);
  return handle;
}

/** Must run inside a click handler (user gesture). */
async function getWritableFolder({ forcePick = false } = {}) {
  let handle = forcePick ? null : await loadHandle();
  if (handle && !(await hasPermission(handle))) {
    try {
      const state = await handle.requestPermission({ mode: "readwrite" });
      if (state !== "granted") handle = null;
    } catch {
      handle = null;
    }
  }
  if (!handle) {
    $("hint").hidden = false;
    setStatus("Select the extension folder (one-time)…");
    handle = await pickFolder();
  }
  // Remember that folder access works, so later updates can run hands-free.
  chrome.storage.local.set({ updaterReady: true });
  return handle;
}

function describeError(err) {
  const name = err?.name && err.name !== "Error" ? `${err.name}: ` : "";
  const msg = err?.message || String(err);
  if (err?.name === "SecurityError" || /system files|not allowed/i.test(msg)) {
    return `${name}${msg} — Chrome blocks Desktop, Documents and Downloads themselves. Move the extension into its own sub-folder (for example Documents\\badra-proxy-manager), load that folder in chrome://extensions, then try again.`;
  }
  return `${name}${msg}`;
}

// If one-click install is impossible, still give the user the quickest manual path.
function showManualFallback() {
  if (!ota?.downloadUrl) return;
  $("hint").hidden = false;
  $("hint").innerHTML = "";
  const a = document.createElement("a");
  a.href = ota.downloadUrl;
  a.textContent = `Download v${ota.latestVersion} ZIP`;
  a.style.color = "#4ade80";
  $("hint").append(
    "Manual fallback: ",
    a,
    " → extract it over your extension folder → click the ⟳ reload button on chrome://extensions. Your keys are kept."
  );
}

// ---------- Install flow ----------
async function install(handle) {
  if (busy) return;
  busy = true;
  $("btn-install").hidden = true;
  $("btn-folder").hidden = true;
  try {
    if (!ota?.downloadUrl) throw new Error("No download link in the latest release.");

    setStatus(`Downloading v${ota.latestVersion}…`);
    const zip = await downloadWithProgress(ota.downloadUrl, (p) => setProgress(p * 0.7));

    setStatus("Verifying download…");
    const { files, manifest: next } = await prepareRelease(zip, {
      expectedName: manifest.name,
      currentVersion,
      isNewer: isNewerVersion
    });

    setStatus(`Installing v${next.version}…`);
    await installFiles(handle, files, (p) => setProgress(0.7 + p * 0.3));

    await chrome.storage.local.set({
      pendingUpdate: { from: currentVersion, to: next.version, at: Date.now() }
    });
    setProgress(1);
    setStatus(`Installed v${next.version}. Restarting extension…`, "ok");
    setTimeout(() => chrome.runtime.reload(), 900);
  } catch (err) {
    busy = false;
    setStatus(describeError(err), "err");
    showManualFallback();
    $("btn-install").hidden = false;
    $("btn-install").textContent = "Try again";
    $("btn-folder").hidden = false;
  }
}

async function onInstallClick({ forcePick = false } = {}) {
  try {
    const handle = await getWritableFolder({ forcePick });
    await install(handle);
  } catch (err) {
    if (err?.name === "AbortError") {
      setStatus("Folder selection cancelled. Click Install again and pick the extension folder.", "err");
    } else {
      setStatus(describeError(err), "err");
      showManualFallback();
    }
    $("btn-install").hidden = false;
    $("btn-folder").hidden = false;
  }
}

// ---------- "Updated!" screen (shown after the reload) ----------
async function showDoneScreen() {
  const { lastUpdate } = await chrome.storage.local.get("lastUpdate");
  $("done-icon").hidden = false;
  $("title").textContent = "New version installed";
  $("subtitle").textContent = "Your API keys, proxies and settings were kept.";
  $("v-current").textContent = `v${lastUpdate?.from || "—"}`;
  $("v-latest").textContent = `v${currentVersion}`;
  setStatus(`Badra Proxy Manager is now v${currentVersion}`, "ok");
  $("btn-close").hidden = false;
  await sendMsg({ type: "DISMISS_UPDATE_NOTICE" });
}

// ---------- Boot ----------
async function boot() {
  $("v-current").textContent = `v${currentVersion}`;
  $("btn-install").addEventListener("click", () => onInstallClick());
  $("btn-folder").addEventListener("click", () => onInstallClick({ forcePick: true }));
  $("btn-close").addEventListener("click", () => window.close());

  if (params.get("done") === "1") {
    await showDoneScreen();
    return;
  }

  const res = await sendMsg({ type: "CHECK_OTA", manual: true });
  ota = res.ota || null;
  if (!ota || ota.error) {
    $("subtitle").textContent = "Could not check for updates.";
    setStatus(ota?.error || "Update check failed", "err");
    $("btn-close").hidden = false;
    return;
  }

  $("v-latest").textContent = `v${ota.latestVersion}`;
  if (!ota.updateAvailable) {
    $("title").textContent = "You're up to date";
    $("subtitle").textContent = `v${currentVersion} is the latest release.`;
    $("v-arrow").hidden = true;
    $("v-latest").hidden = true;
    $("btn-close").hidden = false;
    return;
  }

  $("title").textContent = `Update to v${ota.latestVersion}`;
  $("subtitle").textContent = "Downloads, installs and restarts the extension automatically.";
  $("btn-install").textContent = `Install v${ota.latestVersion}`;

  // Folder already allowed → start right away; otherwise one click is needed
  // because Chrome only shows the permission prompt after a user click.
  const handle = await loadHandle();
  const permitted = await hasPermission(handle);
  if (params.get("bg") === "1" && !permitted) {
    // Hands-free attempt but Chrome wants a fresh click: stay out of the way.
    window.close();
    return;
  }
  if (params.get("auto") === "1" && permitted) {
    await install(handle);
  } else {
    $("btn-install").hidden = false;
    if (!handle) $("hint").hidden = false;
    setStatus(handle ? "Click Install to allow folder access and update." : "");
  }
}

boot();
