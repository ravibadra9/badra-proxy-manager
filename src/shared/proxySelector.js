/**
 * Sticky proxy selection & Chrome PAC script generator.
 */

import { buildProxyKey, isAccountExhausted } from "./storage.js";

const SYSTEM_BYPASS_HOSTS = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  "proxy.webshare.io",
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com"
];

function isCountryMatch(proxyCountry, preferredCountry) {
  if (!preferredCountry || preferredCountry === "ANY") return true;
  return (proxyCountry || "").toUpperCase() === preferredCountry.toUpperCase();
}

function isCityMatch(proxyCity, preferredCity) {
  if (!preferredCity) return true;
  return (proxyCity || "").toLowerCase() === preferredCity.toLowerCase();
}

function toSelectedProxy(account, proxy) {
  return {
    key: buildProxyKey(account.id, proxy.host, proxy.port),
    host: proxy.host,
    port: Number(proxy.port),
    username: proxy.username,
    password: proxy.password,
    countryCode: proxy.countryCode || "US",
    cityName: proxy.cityName || "Unknown",
    accountId: account.id,
    accountLabel: account.label,
    isManual: Boolean(proxy.isManual)
  };
}

function findProxyInAccount(account, preferredCountry, preferredCity, failedProxyKeys) {
  const candidates = (account.proxies || []).filter((p) => {
    if (p.valid === false) return false;
    const key = buildProxyKey(account.id, p.host, p.port);
    if (failedProxyKeys.has(key)) return false;
    return isCountryMatch(p.countryCode, preferredCountry);
  });

  if (candidates.length === 0) return null;

  if (preferredCity) {
    const cityHit = candidates.find((p) => isCityMatch(p.cityName, preferredCity));
    if (cityHit) return toSelectedProxy(account, cityHit);
  }
  return toSelectedProxy(account, candidates[0]);
}

/**
 * Pick the best available proxy honoring sticky pin -> same location -> next account.
 */
export function selectBestProxy({
  accounts,
  manualProxies = [],
  settings,
  activeAccountId = null,
  failedProxyKeys = new Set()
}) {
  const threshold = Number(settings.switchThresholdPct) || 98;
  const country = settings.preferredCountry || "US";
  const city = settings.preferredCity || "";
  const pinnedKey = settings.pinnedProxyKey || "";

  const eligibleAccounts = accounts.filter(
    (acc) => acc.status !== "error" && !isAccountExhausted(acc, threshold)
  );

  // 1. Keep exact pinned proxy if its account still has bandwidth & proxy is healthy.
  if (pinnedKey) {
    for (const acc of eligibleAccounts) {
      for (const p of acc.proxies || []) {
        if (p.valid === false) continue;
        const key = buildProxyKey(acc.id, p.host, p.port);
        if (
          key === pinnedKey &&
          !failedProxyKeys.has(key) &&
          isCountryMatch(p.countryCode, country) &&
          isCityMatch(p.cityName, city)
        ) {
          return { proxy: toSelectedProxy(acc, p), reason: "sticky-pinned" };
        }
      }
    }
  }

  // 2. Stay on the active account if it still has bandwidth and another healthy proxy in same country/city.
  if (activeAccountId) {
    const currentAcc = eligibleAccounts.find((a) => a.id === activeAccountId);
    if (currentAcc) {
      const hit = findProxyInAccount(currentAcc, country, city, failedProxyKeys);
      if (hit) {
        return { proxy: hit, reason: "same-account-fallback" };
      }
    }
  }

  // 3. Switch to the next eligible account (preferring same city first, then country).
  for (const acc of eligibleAccounts) {
    const hit = findProxyInAccount(acc, country, city, failedProxyKeys);
    if (hit) {
      return { proxy: hit, reason: "account-switch" };
    }
  }

  // 4. Fallback to manual proxies if no Webshare API account proxy is eligible.
  for (const mp of manualProxies) {
    const key = buildProxyKey("manual", mp.host, mp.port);
    if (!failedProxyKeys.has(key)) {
      return {
        proxy: toSelectedProxy({ id: "manual", label: "Manual Proxy" }, mp),
        reason: "manual-fallback"
      };
    }
  }

  return { proxy: null, reason: "none-available" };
}

/**
 * Build a Chrome PAC script that routes either all traffic or only targetDomains through proxy.
 */
export function buildPacScript({ proxy, settings, includeVerificationHosts = false }) {
  if (!settings.enabled || !proxy || !proxy.host || !proxy.port) {
    return `function FindProxyForURL(url, host) { return "DIRECT"; }`;
  }

  const proxyDirective = `PROXY ${proxy.host}:${proxy.port}`;
  const bypassChecks = SYSTEM_BYPASS_HOSTS.map(
    (h) => `host === "${h}" || dnsDomainIs(host, ".${h}")`
  ).join(" || ");

  const domains = (settings.targetDomains || [])
    .map((d) => String(d || "").trim().toLowerCase())
    .filter(Boolean);

  if (includeVerificationHosts) {
    domains.push("api.ipify.org");
  }

  const domainMatcherBody = domains
    .map((d) => {
      if (d.includes("*")) {
        return `if (shExpMatch(host, ${JSON.stringify(d)})) return true;`;
      }
      return `if (host === ${JSON.stringify(d)} || dnsDomainIs(host, ${JSON.stringify("." + d)})) return true;`;
    })
    .join("\n    ");

  const isWebsiteOnly = settings.scopeMode === "websites";

  return `
function FindProxyForURL(url, host) {
  host = (host || "").toLowerCase();
  if (isPlainHostName(host) || ${bypassChecks}) {
    return "DIRECT";
  }
  ${
    isWebsiteOnly
      ? `
  function matchesTarget(host) {
    ${domainMatcherBody || "return false;"}
    return false;
  }
  if (matchesTarget(host)) {
    return "${proxyDirective}";
  }
  return "DIRECT";`
      : `return "${proxyDirective}";`
  }
}
`.trim();
}
