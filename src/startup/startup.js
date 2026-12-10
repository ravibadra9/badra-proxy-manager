import { formatBytes } from "../shared/format.js";

const ringEl = document.getElementById("signal-ring");
const titleEl = document.getElementById("title");
const subEl = document.getElementById("subtitle");
const statusEl = document.getElementById("st-status");
const locEl = document.getElementById("st-loc");
const proxyEl = document.getElementById("st-proxy");
const ipEl = document.getElementById("st-ip");
const bwEl = document.getElementById("st-bw");
const btnContinue = document.getElementById("btn-continue");
const btnRetry = document.getElementById("btn-retry");
const hintEl = document.getElementById("countdown-hint");

let redirectTimer = null;

function openBrowserReadyTab() {
  chrome.tabs.update({ url: "chrome://newtab" });
}

function render(state) {
  const runtime = state.runtimeState || {};
  const accounts = state.accounts || [];
  const proxy = runtime.activeProxy;
  const sig = runtime.signal || "connecting";

  ringEl.className = `signal-ring ${sig}`;
  if (sig === "green") {
    ringEl.textContent = "✓";
    titleEl.textContent = "Green Signal — Proxy Connected!";
    subEl.textContent = "Your proxy tunnel is active and verified.";
    btnContinue.disabled = false;
    btnContinue.textContent = "Continue to Browser";

    if (!redirectTimer) {
      let secs = 2;
      hintEl.textContent = `Opening browser in ${secs}s...`;
      redirectTimer = setInterval(() => {
        secs -= 1;
        if (secs <= 0) {
          clearInterval(redirectTimer);
          openBrowserReadyTab();
        } else {
          hintEl.textContent = `Opening browser in ${secs}s...`;
        }
      }, 1000);
    }
  } else if (sig === "red") {
    ringEl.textContent = "!";
    titleEl.textContent = "Proxy Connection Failed";
    subEl.textContent = runtime.signalMessage || "No working proxy available.";
    btnContinue.disabled = false;
    btnContinue.textContent = "Continue Anyway";
    if (redirectTimer) {
      clearInterval(redirectTimer);
      redirectTimer = null;
      hintEl.textContent = "";
    }
  } else {
    ringEl.textContent = "•••";
    titleEl.textContent = "Connecting Proxy...";
    subEl.textContent = runtime.signalMessage || "Verifying proxy tunnel...";
    btnContinue.disabled = true;
    btnContinue.textContent = "Waiting for Green Signal...";
  }

  statusEl.textContent = runtime.signalMessage || sig;
  locEl.textContent = proxy ? `${proxy.countryCode} • ${proxy.cityName}` : "—";
  proxyEl.textContent = proxy ? `${proxy.host}:${proxy.port}` : "—";
  ipEl.textContent = runtime.verifiedIp || "Verifying...";

  const acc = accounts.find((a) => a.id === runtime.activeAccountId);
  if (acc) {
    bwEl.textContent =
      acc.bandwidthLimitBytes > 0
        ? `${formatBytes(acc.bandwidthUsedBytes)} / ${formatBytes(acc.bandwidthLimitBytes)}`
        : formatBytes(acc.bandwidthUsedBytes);
  } else {
    bwEl.textContent = "—";
  }
}

btnContinue.addEventListener("click", () => {
  if (redirectTimer) clearInterval(redirectTimer);
  openBrowserReadyTab();
});

btnRetry.addEventListener("click", () => {
  if (redirectTimer) {
    clearInterval(redirectTimer);
    redirectTimer = null;
    hintEl.textContent = "";
  }
  chrome.runtime.sendMessage({ type: "SWITCH_NEXT_PROXY" });
});

chrome.runtime.sendMessage({ type: "GET_FULL_STATE" }, (res) => {
  if (res && res.state) render(res.state);
});

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area !== "local") return;
  chrome.storage.local.get(["accounts", "settings", "runtimeState"], (res) => {
    render(res || {});
  });
});
