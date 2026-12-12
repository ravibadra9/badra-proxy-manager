import {
  buildProxyKey,
  computeSummary
} from "../shared/storage.js";
import {
  formatBytes,
  formatPercent,
  formatSpeedSummary,
  maskApiKey
} from "../shared/format.js";

function sendMsg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => resolve(res || {}));
  });
}

let currentState = null;

// Tabs
document.querySelectorAll(".tab").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    tabBtn.classList.add("active");
    document.getElementById(`panel-${tabBtn.dataset.tab}`).classList.add("active");
  });
});

function renderCountryAndCitySelectors(state) {
  const { accounts, settings } = state;
  const countries = new Set(["US", "GB", "DE", "CA", "FR", "NL", "SG", "AU", "ANY"]);
  for (const acc of accounts) {
    for (const p of acc.proxies || []) {
      if (p.countryCode) countries.add(p.countryCode);
    }
  }

  const selCountry = document.getElementById("sel-country");
  selCountry.innerHTML = "";
  for (const code of countries) {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = code === "ANY" ? "Any Country" : code === "US" ? "US (USA - Default)" : code;
    if (code === settings.preferredCountry) opt.selected = true;
    selCountry.appendChild(opt);
  }

  const cities = new Set();
  for (const acc of accounts) {
    for (const p of acc.proxies || []) {
      if (
        settings.preferredCountry === "ANY" ||
        p.countryCode === settings.preferredCountry
      ) {
        if (p.cityName) cities.add(p.cityName);
      }
    }
  }

  const selCity = document.getElementById("sel-city");
  selCity.innerHTML = `<option value="">Auto-Pin First Working City</option>`;
  for (const city of Array.from(cities).sort()) {
    const opt = document.createElement("option");
    opt.value = city;
    opt.textContent = city;
    if (city === settings.preferredCity) opt.selected = true;
    selCity.appendChild(opt);
  }
}

function renderAccounts(state) {
  const container = document.getElementById("accounts-list");
  container.innerHTML = "";
  const { accounts, settings, runtimeState } = state;

  if (accounts.length === 0) {
    container.innerHTML = `<div class="hint" style="text-align:center; padding:8px;">No Webshare API keys added yet. Paste API keys above to auto-load US proxies & bandwidth.</div>`;
    return;
  }

  for (const acc of accounts) {
    const isActive = acc.id === runtimeState.activeAccountId;
    const pct = formatPercent(acc.bandwidthUsedBytes, acc.bandwidthLimitBytes);
    const card = document.createElement("div");
    card.className = `account-card ${isActive ? "is-active" : ""}`;

    const matchingProxies = (acc.proxies || []).filter(
      (p) => settings.preferredCountry === "ANY" || p.countryCode === settings.preferredCountry
    );

    const errBox = acc.lastError ? document.createElement("div") : null;
    if (errBox) {
      errBox.style.color = "#f87171";
      errBox.style.fontSize = "10.5px";
      errBox.textContent = `Error: ${acc.lastError}`;
    }

    card.innerHTML = `
      <div class="row-between">
        <div>
          <strong class="acc-label"></strong>
          <span class="mono acc-key" style="color:#94a3b8; margin-left:4px;"></span>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <span class="badge acc-badge"></span>
          ${acc.status === "exhausted" ? '<button class="btn sm" data-retry-acc title="Clear the exhausted mark and test this account again">↻ Retry</button>' : ""}
          <button class="btn danger">Remove</button>
        </div>
      </div>
      <div class="row-between" style="font-size:11px; color:#cbd5e1;">
        <span class="acc-usage"></span>
        <span class="acc-count"></span>
      </div>
      <div class="bar-bg"><div class="bar-fill ${pct >= 85 ? "warn" : ""}" style="width:${pct}%"></div></div>
      <div class="proxy-pills"></div>
    `;

    card.querySelector(".acc-label").textContent = acc.label;
    card.querySelector(".acc-key").textContent = maskApiKey(acc.apiKey);
    const badge = card.querySelector(".acc-badge");
    badge.className = `badge ${acc.syncing ? "connecting" : acc.status}`;
    badge.textContent = acc.syncing ? "syncing…" : acc.status;
    card.querySelector(".acc-usage").textContent = `Used: ${formatBytes(acc.bandwidthUsedBytes)} / ${acc.bandwidthLimitBytes > 0 ? formatBytes(acc.bandwidthLimitBytes) : "∞"} (${pct.toFixed(1)}%)`;
    card.querySelector(".acc-count").textContent = `${matchingProxies.length} ${settings.preferredCountry} / ${(acc.proxies || []).length} total`;
    card.querySelector(".btn.danger").dataset.removeAcc = acc.id;
    if (errBox) {
      card.insertBefore(errBox, card.querySelector(".proxy-pills"));
    }

    const pillsWrap = card.querySelector(".proxy-pills");
    for (const p of matchingProxies.slice(0, 12)) {
      const pKey = buildProxyKey(acc.id, p.host, p.port);
      const pill = document.createElement("button");
      pill.className = `proxy-pill ${settings.pinnedProxyKey === pKey ? "pinned" : ""}`;
      pill.textContent = `${p.cityName} (${p.host})`;
      pill.title = `Pin ${p.host}:${p.port} (${p.countryCode} - ${p.cityName})`;
      pill.addEventListener("click", async () => {
        const res = await sendMsg({
          type: "PIN_PROXY",
          accountId: acc.id,
          host: p.host,
          port: p.port,
          countryCode: p.countryCode,
          cityName: p.cityName
        });
        if (res.state) render(res.state);
      });
      pillsWrap.appendChild(pill);
    }

    const retryBtn = card.querySelector("[data-retry-acc]");
    if (retryBtn) {
      retryBtn.addEventListener("click", async () => {
        retryBtn.disabled = true;
        retryBtn.textContent = "Testing…";
        const res = await sendMsg({ type: "RETRY_ACCOUNT", accountId: acc.id });
        if (res.state) render(res.state);
      });
    }

    card.querySelector("[data-remove-acc]").addEventListener("click", async () => {
      const res = await sendMsg({ type: "REMOVE_ACCOUNT", accountId: acc.id });
      if (res.state) render(res.state);
    });

    container.appendChild(card);
  }
}

function renderManualProxies(state) {
  const wrap = document.getElementById("manual-list");
  wrap.innerHTML = "";
  for (const mp of state.manualProxies || []) {
    const row = document.createElement("div");
    row.className = "row-between";
    row.innerHTML = `
      <span class="mono">${mp.host}:${mp.port}</span>
      <button class="btn danger">×</button>
    `;
    row.querySelector("button").addEventListener("click", async () => {
      const res = await sendMsg({ type: "REMOVE_MANUAL_PROXY", proxyId: mp.id });
      if (res.state) render(res.state);
    });
    wrap.appendChild(row);
  }
}

function render(state) {
  currentState = state;
  const { accounts, settings, runtimeState } = state;
  const summary = computeSummary(accounts, settings.switchThresholdPct);

  const isEnabled = settings.enabled !== false;
  document.getElementById("toggle-enabled").checked = isEnabled;
  const powerPill = document.getElementById("power-state-pill");
  powerPill.textContent = isEnabled ? "ON" : "OFF";
  powerPill.className = `badge ${isEnabled ? "active" : "exhausted"}`;
  const sig = !isEnabled ? "off" : runtimeState.signal || "connecting";
  document.getElementById("signal-dot").className = `signal-dot ${sig}`;
  document.getElementById("signal-text").textContent =
    settings.enabled === false ? "Proxy Disabled" : runtimeState.signalMessage || sig;

  const p = runtimeState.activeProxy;
  document.getElementById("active-proxy").textContent = p ? `${p.host}:${p.port}` : "None";
  document.getElementById("active-loc").textContent = p
    ? `${p.countryCode} • ${p.cityName}${runtimeState.verifiedIp ? ` (${runtimeState.verifiedIp})` : ""}`
    : settings.preferredCountry;

  const activeAcc = accounts.find((a) => a.id === runtimeState.activeAccountId);
  if (activeAcc) {
    const pct = formatPercent(activeAcc.bandwidthUsedBytes, activeAcc.bandwidthLimitBytes);
    document.getElementById("active-bw").textContent =
      activeAcc.bandwidthLimitBytes > 0
        ? `${formatBytes(activeAcc.bandwidthUsedBytes)} / ${formatBytes(activeAcc.bandwidthLimitBytes)}`
        : formatBytes(activeAcc.bandwidthUsedBytes);
    const bar = document.getElementById("active-bw-bar");
    bar.style.width = `${pct}%`;
    bar.classList.toggle("warn", pct >= 85);
  } else {
    document.getElementById("active-bw").textContent = p?.isManual ? "Manual" : "—";
    document.getElementById("active-bw-bar").style.width = "0%";
  }

  document.getElementById("all-apis").textContent = `${summary.activeApis}/${summary.totalAccounts} Active (${formatBytes(summary.totalRemainingBytes)} left)`;
  document.getElementById("active-speed").textContent = isEnabled
    ? formatSpeedSummary(runtimeState.latencyMs, runtimeState.speedMbps)
    : "Direct (OFF)";
  document.getElementById("btn-hud-toggle").textContent = settings.hudVisible ? "👁 Hide" : "👁 Show";

  // OTA banner
  const ota = runtimeState.ota || {};
  const otaAlert = document.getElementById("ota-alert");
  if (ota.updateAvailable && ota.latestVersion) {
    otaAlert.style.display = "flex";
    document.getElementById("ota-alert-msg").textContent = `New version v${ota.latestVersion} available!`;
  } else {
    otaAlert.style.display = "none";
  }
  document.getElementById("btn-open-updater").style.display =
    ota.updateAvailable && ota.latestVersion ? "block" : "none";
  renderUpdateDone();

  document.getElementById("inp-threshold").value = settings.switchThresholdPct ?? 98;
  document.getElementById("chk-startup-gate").checked = settings.startupGateEnabled !== false;
  document.getElementById("chk-hud-visible").checked = settings.hudVisible !== false;
  document.getElementById("rng-hud-opacity").value = settings.hudOpacity ?? 0.78;
  document.getElementById("sel-hud-corner").value =
    (settings.hudPosition && settings.hudPosition.corner) || "bottom-right";
  document.getElementById("inp-github-repo").value = settings.githubRepo || "";
  document.getElementById("current-version").textContent = `v${chrome.runtime.getManifest().version}`;

  const otaStatus = document.getElementById("ota-status-box");
  otaStatus.textContent = "";
  if (ota.error) {
    otaStatus.textContent = `OTA status: ${ota.error}`;
  } else if (ota.updateAvailable) {
    const strong = document.createElement("strong");
    strong.textContent = `v${ota.latestVersion}`;
    otaStatus.append("New release ", strong, " is ready — click Update Now.");
  } else if (ota.latestVersion) {
    otaStatus.textContent = `Up to date (Latest GitHub release: v${ota.latestVersion})`;
  } else {
    otaStatus.textContent = "Not checked yet.";
  }

  renderNavErrors(runtimeState.navErrors);
  renderBoost(runtimeState.boost);
  document.getElementById("sel-boost-scope").value = settings.boostScope || "country";
  document.getElementById("chk-auto-update").checked = settings.autoInstallUpdates !== false;

  renderCountryAndCitySelectors(state);
  renderAccounts(state);
  renderManualProxies(state);
}

// Event bindings
document.getElementById("toggle-enabled").addEventListener("change", async (e) => {
  const res = await sendMsg({ type: "UPDATE_SETTINGS", settings: { enabled: e.target.checked } });
  if (res.state) render(res.state);
});

document.getElementById("btn-sync").addEventListener("click", async (e) => {
  e.target.disabled = true;
  const res = await sendMsg({ type: "SYNC_ALL_ACCOUNTS", verifyAfter: true });
  e.target.disabled = false;
  if (res.state) render(res.state);
});

document.getElementById("btn-verify").addEventListener("click", async (e) => {
  e.target.disabled = true;
  const res = await sendMsg({ type: "VERIFY_ACTIVE_PROXY", clearFailed: true });
  e.target.disabled = false;
  if (res.state) render(res.state);
});

document.getElementById("btn-speed").addEventListener("click", async (e) => {
  e.target.disabled = true;
  const prev = e.target.textContent;
  e.target.textContent = "...";
  const res = await sendMsg({ type: "RUN_SPEED_TEST" });
  e.target.disabled = false;
  e.target.textContent = prev;
  if (res.state) {
    render(res.state);
  } else if (res.error) {
    document.getElementById("active-speed").textContent = `Error: ${res.error}`;
  }
});

document.getElementById("btn-switch").addEventListener("click", async (e) => {
  e.target.disabled = true;
  const res = await sendMsg({ type: "SWITCH_NEXT_PROXY" });
  e.target.disabled = false;
  if (res.state) render(res.state);
});

document.getElementById("btn-hud-toggle").addEventListener("click", async () => {
  await sendMsg({ type: "TOGGLE_HUD" });
  const res = await sendMsg({ type: "GET_FULL_STATE" });
  if (res.state) render(res.state);
});

document.getElementById("btn-add-apis").addEventListener("click", async (e) => {
  const input = document.getElementById("api-keys-input");
  const text = input.value.trim();
  if (!text) return;
  e.target.disabled = true;
  e.target.textContent = "Syncing API keys...";
  const res = await sendMsg({ type: "ADD_API_KEYS", text });
  e.target.disabled = false;
  e.target.textContent = "+ Add & Sync API Keys";
  input.value = "";
  if (res.state) render(res.state);
});

document.getElementById("btn-add-manual").addEventListener("click", async () => {
  const input = document.getElementById("manual-proxies-input");
  const text = input.value.trim();
  if (!text) return;
  const res = await sendMsg({ type: "ADD_MANUAL_PROXIES", text });
  input.value = "";
  if (res.state) render(res.state);
});

document.getElementById("sel-country").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { preferredCountry: e.target.value }
  });
  if (res.state) render(res.state);
});

document.getElementById("sel-city").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { preferredCity: e.target.value, pinnedProxyKey: "" }
  });
  if (res.state) render(res.state);
});

document.getElementById("inp-threshold").addEventListener("change", async (e) => {
  const val = Math.max(50, Math.min(100, Number(e.target.value) || 98));
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { switchThresholdPct: val }
  });
  if (res.state) render(res.state);
});

document.getElementById("chk-startup-gate").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { startupGateEnabled: e.target.checked }
  });
  if (res.state) render(res.state);
});

document.getElementById("chk-hud-visible").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { hudVisible: e.target.checked }
  });
  if (res.state) render(res.state);
});

document.getElementById("rng-hud-opacity").addEventListener("input", async (e) => {
  await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { hudOpacity: Number(e.target.value) }
  });
});

document.getElementById("sel-hud-corner").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { hudPosition: { corner: e.target.value, x: null, y: null } }
  });
  if (res.state) render(res.state);
});

document.getElementById("inp-github-repo").addEventListener("change", async (e) => {
  const res = await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { githubRepo: e.target.value.trim() }
  });
  if (res.state) render(res.state);
});

document.getElementById("btn-check-ota").addEventListener("click", async (e) => {
  e.target.disabled = true;
  e.target.textContent = "Checking GitHub...";
  await sendMsg({
    type: "UPDATE_SETTINGS",
    settings: { githubRepo: document.getElementById("inp-github-repo").value.trim() }
  });
  const check = await sendMsg({ type: "CHECK_OTA", manual: true });
  const res = await sendMsg({ type: "GET_FULL_STATE" });
  e.target.disabled = false;
  e.target.textContent = "Check & Update Now";
  if (res.state) render(res.state);
  // A newer version exists: go straight to the one-click update.
  if (check.ota && check.ota.updateAvailable) openUpdater();
});

function renderNavErrors(list) {
  const box = document.getElementById("nav-errors");
  box.textContent = "";
  const items = Array.isArray(list) ? list.slice().reverse() : [];
  if (items.length === 0) {
    box.textContent = "None so far.";
    return;
  }
  for (const e of items) {
    const row = document.createElement("div");
    const time = new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    row.textContent = `${time} • ${e.host} • ${e.code}${e.retried ? ` → auto-retry #${e.retried}` : ""}`;
    box.appendChild(row);
  }
}

// One-click OTA updater
async function renderUpdateDone() {
  const { lastUpdate } = await chrome.storage.local.get("lastUpdate");
  const box = document.getElementById("update-done");
  if (!lastUpdate || lastUpdate.seen) {
    box.style.display = "none";
    return;
  }
  box.style.display = "flex";
  box.classList.toggle("err", Boolean(lastUpdate.error));
  document.getElementById("update-done-msg").textContent = lastUpdate.error
    ? `⚠ ${lastUpdate.error}`
    : `🎉 New version installed: v${lastUpdate.to} (was v${lastUpdate.from})`;
}

function openUpdater() {
  sendMsg({ type: "OPEN_UPDATER" }).then(() => window.close());
}
document.getElementById("ota-alert-btn").addEventListener("click", openUpdater);
document.getElementById("btn-open-updater").addEventListener("click", openUpdater);
document.getElementById("update-done-close").addEventListener("click", async () => {
  await sendMsg({ type: "DISMISS_UPDATE_NOTICE" });
  renderUpdateDone();
});

// ---------- API key auto-save ----------
const KEY_TOKEN_RE = /\b[A-Za-z0-9]{40}\b/g;
const keysInput = document.getElementById("api-keys-input");
const autosaveStatus = document.getElementById("autosave-status");
let autosaveTimer = null;
let autosaveBusy = false;

async function autosaveKeys() {
  if (autosaveBusy) return;
  const text = keysInput.value;
  const tokens = text.match(KEY_TOKEN_RE) || [];
  if (tokens.length === 0) return;
  autosaveBusy = true;
  const res = await sendMsg({ type: "ADD_API_KEYS", text: tokens.join("\n") });
  autosaveBusy = false;
  if (res.ok) {
    // Remove only what was saved; keep anything the user is still typing.
    keysInput.value = tokens.reduce((t, k) => t.replace(k, ""), keysInput.value).replace(/^\s+|\s+$/g, "");
    const n = res.added || 0;
    const dup = res.duplicates || 0;
    autosaveStatus.textContent = n > 0
      ? `✅ ${n} key${n > 1 ? "s" : ""} saved — syncing proxies in the background.`
      : `ℹ️ Already saved (${dup} duplicate${dup === 1 ? "" : "s"}).`;
    if (res.state) render(res.state);
  } else {
    autosaveStatus.textContent = `⚠ Could not save: ${res.error || "unknown error"}`;
  }
}

// A real Webshare key is exactly 40 letters/digits. Saving only complete keys
// (after a short pause or on paste) means half-typed text is never saved.
keysInput.addEventListener("input", () => {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveKeys, 500);
});
keysInput.addEventListener("paste", () => {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosaveKeys, 60);
});

async function allSavedKeys() {
  const res = await sendMsg({ type: "GET_FULL_STATE" });
  return (res.state?.accounts || []).map((a) => a.apiKey).filter(Boolean);
}

document.getElementById("btn-copy-keys").addEventListener("click", async (e) => {
  const keys = await allSavedKeys();
  if (keys.length === 0) {
    autosaveStatus.textContent = "No saved keys yet.";
    return;
  }
  try {
    await navigator.clipboard.writeText(keys.join("\n"));
    autosaveStatus.textContent = `📋 Copied ${keys.length} key${keys.length > 1 ? "s" : ""}. Paste them anywhere to restore.`;
  } catch {
    autosaveStatus.textContent = "Copy was blocked by the browser; use “Save keys file” instead.";
  }
});

document.getElementById("btn-export-keys").addEventListener("click", async () => {
  const keys = await allSavedKeys();
  if (keys.length === 0) {
    autosaveStatus.textContent = "No saved keys yet.";
    return;
  }
  const blob = new Blob([keys.join("\n") + "\n"], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "badra-api-keys.txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  autosaveStatus.textContent = "⬇ Saved badra-api-keys.txt — keep it private, it contains your keys.";
});

// ---------- Boost Speed ----------
function renderBoost(boost) {
  const box = document.getElementById("boost-result");
  const btn = document.getElementById("btn-boost");
  if (!boost) {
    box.style.display = "none";
    return;
  }
  box.style.display = "block";
  box.textContent = "";
  if (boost.running) {
    btn.disabled = true;
    btn.textContent = `🚀 ${boost.done || 0}/${boost.total || "…"}`;
    box.textContent = "Testing your USA proxies…";
    return;
  }
  btn.disabled = false;
  btn.textContent = "🚀 Boost";
  if (boost.error) {
    box.textContent = `Boost failed: ${boost.error}`;
    return;
  }
  const head = document.createElement("div");
  head.textContent = `${boost.switched ? "🚀" : "✓"} ${boost.note || ""}`;
  box.appendChild(head);
  if (Array.isArray(boost.top) && boost.top.length > 0) {
    const top = document.createElement("div");
    top.className = "top";
    top.textContent = `Tested ${boost.tested}, answered ${boost.answered}. Fastest: ` +
      boost.top.map((t) => `${t.city} ${t.ms}ms${t.active ? "*" : ""}`).join(" · ");
    box.appendChild(top);
  }
}

document.getElementById("btn-boost").addEventListener("click", async (e) => {
  e.target.disabled = true;
  e.target.textContent = "🚀 Testing…";
  const res = await sendMsg({ type: "BOOST_SPEED" });
  if (!res.ok) {
    const box = document.getElementById("boost-result");
    box.style.display = "block";
    box.textContent = `Boost failed: ${res.error || "unknown error"}`;
  }
  e.target.disabled = false;
  e.target.textContent = "🚀 Boost";
  const full = await sendMsg({ type: "GET_FULL_STATE" });
  if (full.state) render(full.state);
});

document.getElementById("sel-boost-scope").addEventListener("change", (e) => {
  sendMsg({ type: "UPDATE_SETTINGS", settings: { boostScope: e.target.value } });
});
document.getElementById("chk-auto-update").addEventListener("change", (e) => {
  sendMsg({ type: "UPDATE_SETTINGS", settings: { autoInstallUpdates: e.target.checked } });
});

// Initial load & live storage subscription
sendMsg({ type: "GET_FULL_STATE" }).then((res) => {
  if (res.state) render(res.state);
});

// Re-render at most ~6 times a second even if storage changes in bursts.
let refreshTimer = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!(changes.accounts || changes.settings || changes.runtimeState || changes.manualProxies || changes.lastUpdate)) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    sendMsg({ type: "GET_FULL_STATE" }).then((res) => {
      if (res.state) render(res.state);
    });
  }, 150);
});
