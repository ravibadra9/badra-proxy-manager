(() => {
  if (window.__badraProxyHudLoaded) return;
  window.__badraProxyHudLoaded = true;

  const BYTES_PER_GB = 1_000_000_000;
  const BYTES_PER_MB = 1_000_000;

  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n >= BYTES_PER_GB) return `${(n / BYTES_PER_GB).toFixed(2)} GB`;
    if (n >= BYTES_PER_MB) return `${(n / BYTES_PER_MB).toFixed(1)} MB`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)} KB`;
    return `${Math.round(n)} B`;
  }

  function fmtSpeed(latencyMs, speedMbps) {
    const parts = [];
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) {
      const rating = latencyMs <= 600 ? "Fast" : latencyMs <= 1500 ? "Good" : "Slow";
      parts.push(`${Math.round(latencyMs)}ms (${rating})`);
    }
    if (typeof speedMbps === "number" && Number.isFinite(speedMbps)) {
      parts.push(`${speedMbps.toFixed(1)} Mbps`);
    }
    return parts.length > 0 ? parts.join(" • ") : "—";
  }

  function isExhausted(acc, thresholdPct) {
    if (!acc) return true;
    if (acc.throttled || acc.paused || acc.status === "exhausted") return true;
    const limit = Number(acc.bandwidthLimitBytes) || 0;
    if (limit <= 0) return false;
    const used = Number(acc.bandwidthUsedBytes) || 0;
    return (used / limit) * 100 >= thresholdPct;
  }

  const hostEl = document.createElement("div");
  hostEl.id = "badra-proxy-hud-root";
  hostEl.style.all = "initial";
  hostEl.style.position = "fixed";
  hostEl.style.zIndex = "2147483647";
  hostEl.style.bottom = "14px";
  hostEl.style.right = "14px";
  hostEl.style.pointerEvents = "none";

  const shadow = hostEl.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = `
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .hud-wrap {
      pointer-events: auto;
      width: 272px;
      color: #e2e8f0;
      background: rgba(15, 23, 42, 0.76);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border: 1px solid rgba(148, 163, 184, 0.25);
      border-radius: 12px;
      padding: 10px 12px;
      box-shadow: 0 8px 28px rgba(2, 6, 23, 0.38);
      font-size: 11.5px;
      line-height: 1.4;
      transition: opacity 0.2s ease, transform 0.2s ease;
      user-select: none;
    }
    .hud-wrap:hover {
      opacity: 0.98 !important;
      border-color: rgba(148, 163, 184, 0.48);
    }
    .hud-wrap.collapsed {
      width: auto;
      min-width: 175px;
      padding: 7px 10px;
    }
    .hud-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: grab;
    }
    .hud-header:active { cursor: grabbing; }
    .hud-title {
      display: flex;
      align-items: center;
      gap: 7px;
      font-weight: 600;
      font-size: 12px;
      color: #f8fafc;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .dot.green { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
    .dot.connecting, .dot.yellow { background: #f59e0b; box-shadow: 0 0 8px #f59e0b; }
    .dot.red { background: #ef4444; box-shadow: 0 0 8px #ef4444; }
    .dot.off { background: #64748b; }
    .hud-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .btn-icon {
      border: none;
      background: rgba(255, 255, 255, 0.08);
      color: #cbd5e1;
      width: 20px;
      height: 20px;
      border-radius: 6px;
      font-size: 12px;
      line-height: 1;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
    }
    .btn-icon:hover { background: rgba(255, 255, 255, 0.2); color: #fff; }
    .btn-power {
      border: 1px solid rgba(34, 197, 94, 0.45);
      background: rgba(34, 197, 94, 0.2);
      color: #86efac;
      height: 20px;
      padding: 0 6px;
      border-radius: 6px;
      font-size: 10px;
      font-weight: 700;
      cursor: pointer;
    }
    .btn-power.off {
      border-color: rgba(148, 163, 184, 0.35);
      background: rgba(148, 163, 184, 0.14);
      color: #cbd5e1;
    }
    .hud-body {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .hud-wrap.collapsed .hud-body { display: none; }
    .row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    .label { color: #94a3b8; font-size: 10.5px; }
    .val { color: #f1f5f9; font-weight: 500; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 170px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; }
    .bar-bg {
      width: 100%;
      height: 5px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.22);
      overflow: hidden;
      margin-top: 2px;
    }
    .bar-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #22c55e, #38bdf8);
      transition: width 0.3s ease;
    }
    .bar-fill.warn { background: linear-gradient(90deg, #f59e0b, #ef4444); }
    .divider {
      height: 1px;
      background: rgba(148, 163, 184, 0.16);
      margin: 2px 0;
    }
    .pill {
      display: inline-block;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      background: rgba(56, 189, 248, 0.18);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.3);
    }
    .ota-banner {
      margin-top: 4px;
      padding: 4px 8px;
      border-radius: 7px;
      background: rgba(34, 197, 94, 0.16);
      border: 1px solid rgba(34, 197, 94, 0.4);
      color: #86efac;
      font-size: 10.5px;
      text-decoration: none;
      display: flex;
      justify-content: space-between;
      align-items: center;
      cursor: pointer;
    }
    .ota-banner:hover { background: rgba(34, 197, 94, 0.28); }
  `;

  const wrap = document.createElement("div");
  wrap.className = "hud-wrap";
  wrap.innerHTML = `
    <div class="hud-header" title="Drag to move • Alt+Shift+H to toggle">
      <div class="hud-title">
        <span class="dot connecting" id="hud-dot"></span>
        <span id="hud-brand">Badra Proxy</span>
      </div>
      <div class="hud-actions">
        <button class="btn-power" id="hud-power" title="Turn Extension ON / OFF">ON</button>
        <button class="btn-icon" id="hud-collapse" title="Collapse/Expand">−</button>
        <button class="btn-icon" id="hud-hide" title="Hide HUD (Alt+Shift+H to restore)">×</button>
      </div>
    </div>
    <div class="hud-body" id="hud-body">
      <div class="row">
        <span class="label">Location</span>
        <span class="val" id="hud-location">—</span>
      </div>
      <div class="row">
        <span class="label">Proxy</span>
        <span class="val mono" id="hud-proxy">—</span>
      </div>
      <div class="row">
        <span class="label">Speed</span>
        <span class="val" id="hud-speed">—</span>
      </div>
      <div class="row">
        <span class="label">Account BW</span>
        <span class="val" id="hud-acc-bw">—</span>
      </div>
      <div class="bar-bg"><div class="bar-fill" id="hud-bar" style="width: 0%"></div></div>
      <div class="divider"></div>
      <div class="row">
        <span class="label">APIs Used</span>
        <span class="val" id="hud-apis">0/0 Active</span>
      </div>
      <div class="row">
        <span class="label">Total BW</span>
        <span class="val" id="hud-total-bw">—</span>
      </div>
      <div class="row">
        <span class="label">Mode</span>
        <span class="pill" id="hud-scope">Global</span>
      </div>
      <a class="ota-banner" id="hud-ota" href="#" style="display:none;">
        <span id="hud-ota-text">Update Available</span>
        <span>Update Now ⟳</span>
      </a>
    </div>
  `;

  shadow.appendChild(style);
  shadow.appendChild(wrap);

  function mountHost() {
    if (!document.documentElement) return;
    if (!document.getElementById("badra-proxy-hud-root")) {
      document.documentElement.appendChild(hostEl);
    }
  }

  function applyCorner(settings) {
    const pos = (settings && settings.hudPosition) || {};
    if (typeof pos.x === "number" && typeof pos.y === "number") {
      hostEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 285, pos.x))}px`;
      hostEl.style.top = `${Math.max(8, Math.min(window.innerHeight - 60, pos.y))}px`;
      hostEl.style.right = "auto";
      hostEl.style.bottom = "auto";
      return;
    }
    const corner = pos.corner || "bottom-right";
    hostEl.style.top = corner.startsWith("top") ? "14px" : "auto";
    hostEl.style.bottom = corner.startsWith("bottom") ? "14px" : "auto";
    hostEl.style.left = corner.endsWith("left") ? "14px" : "auto";
    hostEl.style.right = corner.endsWith("right") ? "14px" : "auto";
  }

  function render(data) {
    const settings = data.settings || {};
    const runtime = data.runtimeState || {};
    // accountBrief is a tiny per-account summary written by the extension, so
    // every tab no longer loads the full proxy list (with passwords) on each change.
    const accounts = Array.isArray(data.accountBrief)
      ? data.accountBrief
      : Array.isArray(data.accounts)
        ? data.accounts
        : [];

    if (settings.hudVisible === false) {
      hostEl.style.display = "none";
      return;
    }
    mountHost();
    hostEl.style.display = "block";
    applyCorner(settings);

    const opacity = typeof settings.hudOpacity === "number" ? settings.hudOpacity : 0.78;
    wrap.style.opacity = String(opacity);
    wrap.classList.toggle("collapsed", Boolean(settings.hudCollapsed));
    shadow.getElementById("hud-collapse").textContent = settings.hudCollapsed ? "+" : "−";

    const dot = shadow.getElementById("hud-dot");
    const sig = settings.enabled === false ? "off" : runtime.signal || "connecting";
    dot.className = `dot ${sig}`;

    const proxy = runtime.activeProxy;
    const brandEl = shadow.getElementById("hud-brand");
    const locEl = shadow.getElementById("hud-location");
    const proxyEl = shadow.getElementById("hud-proxy");
    const speedEl = shadow.getElementById("hud-speed");
    const accBwEl = shadow.getElementById("hud-acc-bw");
    const barEl = shadow.getElementById("hud-bar");
    const apisEl = shadow.getElementById("hud-apis");
    const totalBwEl = shadow.getElementById("hud-total-bw");
    const scopeEl = shadow.getElementById("hud-scope");
    const otaEl = shadow.getElementById("hud-ota");
    const otaTextEl = shadow.getElementById("hud-ota-text");

    if (settings.enabled === false) {
      brandEl.textContent = "Badra Proxy (OFF)";
    } else if (proxy) {
      brandEl.textContent = `Badra • ${proxy.countryCode || "US"}`;
    } else {
      brandEl.textContent = "Badra Proxy";
    }

    const powerBtn = shadow.getElementById("hud-power");
    if (settings.enabled === false) {
      powerBtn.textContent = "OFF";
      powerBtn.classList.add("off");
    } else {
      powerBtn.textContent = "ON";
      powerBtn.classList.remove("off");
    }

    if (proxy) {
      locEl.textContent = `${proxy.countryCode} • ${proxy.cityName || "Unknown"}`;
      proxyEl.textContent = `${proxy.host}:${proxy.port}`;
      speedEl.textContent = fmtSpeed(runtime.latencyMs, runtime.speedMbps);
    } else {
      locEl.textContent = settings.preferredCountry || "US";
      proxyEl.textContent = runtime.signalMessage || "No active proxy";
      speedEl.textContent = settings.enabled === false ? "Direct (OFF)" : "—";
    }

    const activeAcc = accounts.find((a) => a.id === runtime.activeAccountId);
    if (activeAcc) {
      const used = Number(activeAcc.bandwidthUsedBytes) || 0;
      const limit = Number(activeAcc.bandwidthLimitBytes) || 0;
      const pct = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;
      accBwEl.textContent = limit > 0
        ? `${fmtBytes(used)} / ${fmtBytes(limit)} (${pct.toFixed(0)}%)`
        : `${fmtBytes(used)} / ∞`;
      barEl.style.width = `${pct}%`;
      barEl.classList.toggle("warn", pct >= 85);
    } else {
      accBwEl.textContent = proxy?.isManual ? "Manual Proxy" : "—";
      barEl.style.width = "0%";
      barEl.classList.remove("warn");
    }

    const threshold = Number(settings.switchThresholdPct) || 98;
    let activeCount = 0;
    let exhaustedCount = 0;
    let totalUsed = 0;
    let totalLimit = 0;
    for (const a of accounts) {
      totalUsed += Number(a.bandwidthUsedBytes) || 0;
      totalLimit += Number(a.bandwidthLimitBytes) || 0;
      if (a.status !== "error" && !isExhausted(a, threshold)) {
        activeCount += 1;
      } else if (isExhausted(a, threshold)) {
        exhaustedCount += 1;
      }
    }

    apisEl.textContent = `${activeCount}/${accounts.length} Active (${exhaustedCount} Full)`;
    totalBwEl.textContent = totalLimit > 0
      ? `${fmtBytes(totalUsed)} / ${fmtBytes(totalLimit)}`
      : `${fmtBytes(totalUsed)}`;

    scopeEl.textContent = settings.enabled === false ? "Direct (OFF)" : "Global (All Sites)";

    if (runtime.ota && runtime.ota.updateAvailable && runtime.ota.latestVersion) {
      otaEl.style.display = "flex";
      otaTextEl.textContent = `New version v${runtime.ota.latestVersion}`;
    } else {
      otaEl.style.display = "none";
    }
  }

  // Controls
  shadow.getElementById("hud-ota").addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      chrome.runtime.sendMessage({ type: "OPEN_UPDATER" });
    } catch {
      // extension was just reloaded; this old HUD copy is orphaned
    }
  });

  shadow.getElementById("hud-power").addEventListener("click", async (e) => {
    e.stopPropagation();
    const res = await chrome.storage.local.get("settings");
    const curr = (res && res.settings) || {};
    chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { enabled: curr.enabled === false }
    });
  });

  shadow.getElementById("hud-hide").addEventListener("click", (e) => {
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: "TOGGLE_HUD", visible: false });
  });

  shadow.getElementById("hud-collapse").addEventListener("click", async (e) => {
    e.stopPropagation();
    const res = await chrome.storage.local.get("settings");
    const curr = (res && res.settings) || {};
    chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { hudCollapsed: !curr.hudCollapsed }
    });
  });

  // Dragging support
  const header = wrap.querySelector(".hud-header");
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;

  header.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    dragging = true;
    const rect = hostEl.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const x = Math.max(8, Math.min(window.innerWidth - 285, e.clientX - offsetX));
    const y = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - offsetY));
    hostEl.style.left = `${x}px`;
    hostEl.style.top = `${y}px`;
    hostEl.style.right = "auto";
    hostEl.style.bottom = "auto";
  });

  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    const rect = hostEl.getBoundingClientRect();
    chrome.runtime.sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { hudPosition: { corner: "custom", x: rect.left, y: rect.top } }
    });
  });

  // Initial load + reactive storage updates
  const HUD_KEYS = ["accountBrief", "settings", "runtimeState"];
  chrome.storage.local.get(HUD_KEYS, (res) => {
    if (res && !res.accountBrief) {
      // First run after an update: the extension writes the summary shortly.
      chrome.storage.local.get(["accounts"], (more) => render({ ...res, ...more }));
      return;
    }
    render(res || {});
  });

  let hudTimer = null;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (!(changes.accountBrief || changes.settings || changes.runtimeState)) return;
    // Coalesce bursts of changes into one redraw.
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => {
      chrome.storage.local.get(HUD_KEYS, (res) => render(res || {}));
    }, 120);
  });
})();
