const params = new URLSearchParams(window.location.search);
const rawTarget = params.get("target") || "";

const badgeEl = document.getElementById("guard-badge");
const titleEl = document.getElementById("guard-title");
const msgEl = document.getElementById("guard-msg");
const targetEl = document.getElementById("target-url");

let safeTarget = "";
try {
  const u = new URL(rawTarget);
  if (u.protocol === "http:" || u.protocol === "https:") {
    safeTarget = u.toString();
  }
} catch {
  // invalid target url
}

targetEl.textContent = safeTarget || "Protected Website";
let navigating = false;

function evaluate(state) {
  const settings = (state && state.settings) || {};
  const runtime = (state && state.runtimeState) || {};
  const sig = runtime.signal || "connecting";

  if (settings.enabled === false) {
    if (safeTarget && !navigating) {
      navigating = true;
      window.location.replace(safeTarget);
    }
    return;
  }

  if (sig === "green" && runtime.activeProxy) {
    badgeEl.className = "badge green";
    badgeEl.textContent = `GREEN SIGNAL • ${runtime.activeProxy.countryCode}`;
    titleEl.textContent = "Proxy Working — Opening Website...";
    msgEl.textContent = `Verified IP: ${runtime.verifiedIp || "Ready"}`;
    if (safeTarget && !navigating) {
      navigating = true;
      window.location.replace(safeTarget);
    }
    return;
  }

  if (sig === "red" || sig === "yellow") {
    badgeEl.className = "badge red";
    badgeEl.textContent = "PROXY NOT WORKING";
    titleEl.textContent = "Blocked: No Working Proxy Available";
    msgEl.textContent =
      runtime.signalMessage ||
      "Proxy verification failed. This protected website is blocked from opening on your real IP.";
  } else {
    badgeEl.className = "badge";
    badgeEl.textContent = "VERIFYING PROXY...";
    titleEl.textContent = "Checking Proxy Before Opening Site";
    msgEl.textContent =
      runtime.signalMessage ||
      "Verifying proxy connection. This site will open automatically after Green Signal.";
  }
}

document.getElementById("btn-retry").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "VERIFY_ACTIVE_PROXY", clearFailed: true });
});

document.getElementById("btn-disable").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "UPDATE_SETTINGS", settings: { enabled: false } });
});

chrome.runtime.sendMessage({ type: "GET_FULL_STATE" }, (res) => {
  if (res && res.state) evaluate(res.state);
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area !== "local") return;
  chrome.storage.local.get(["settings", "runtimeState"], (res) => {
    evaluate(res || {});
  });
});
