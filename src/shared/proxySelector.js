/**
 * Sticky proxy selection, global URL protection check, and fail-closed Chrome PAC script generator.
 */

import { buildProxyKey, isAccountExhausted } from "./storage.js";

const SYSTEM_BYPASS_HOSTS = [
  "localhost",
  "127.0.0.1",
  "[::1]",
  "proxy.webshare.io",
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
];

// Private / link-local IPv4 literals (router pages, LAN devices) never go through the proxy.
const PRIVATE_IPV4_RE =
  /^(10\.\d+\.\d+\.\d+|127\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;

function isCountryMatch(proxyCountry, preferredCountry) {
  if (!preferredCountry || preferredCountry === "ANY") return true;
  return (proxyCountry || "").toUpperCase() === preferredCountry.toUpperCase();
}

function isCityMatch(proxyCity, preferredCity) {
  if (!preferredCity) return true;
  return (proxyCity || "").toLowerCase() === preferredCity.toLowerCase();
}

export function toSelectedProxy(account, proxy) {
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

/**
 * Chrome keeps the proxy login it first used for a given host:port and silently
 * re-sends it, even after we "switch" to another Webshare account that has the
 * very same proxy IP. So for each host:port the account whose login Chrome holds
 * (the "binding") is the one that really pays for the traffic. This maps a
 * (account, proxy) pair to the pair that will really be used, or null when that
 * IP is locked to a login that cannot be used (exhausted account, or an unknown
 * older login marked "?").
 */
export function resolveBinding(account, proxy, ctx) {
  const bound = ctx.authBinding[`${proxy.host}:${proxy.port}`];
  if (!bound || bound === account.id) return { account, proxy };
  if (bound === "?") return null;
  const boundAcc = ctx.accountsById.get(bound);
  if (!boundAcc || boundAcc.status === "error" || isAccountExhausted(boundAcc, ctx.threshold)) {
    return null;
  }
  const boundProxy = (boundAcc.proxies || []).find(
    (x) => x.host === proxy.host && Number(x.port) === Number(proxy.port) && x.valid !== false
  );
  return boundProxy ? { account: boundAcc, proxy: boundProxy } : null;
}

function findProxyInAccount(account, preferredCountry, preferredCity, failedProxyKeys, ctx) {
  const candidates = [];
  for (const p of account.proxies || []) {
    if (p.valid === false) continue;
    if (!isCountryMatch(p.countryCode, preferredCountry)) continue;
    const key = buildProxyKey(account.id, p.host, p.port);
    if (failedProxyKeys.has(key)) continue;
    const resolved = resolveBinding(account, p, ctx);
    if (!resolved) {
      ctx.locked += 1;
      continue;
    }
    if (failedProxyKeys.has(buildProxyKey(resolved.account.id, p.host, p.port))) continue;
    candidates.push(resolved);
  }

  if (candidates.length === 0) return null;

  if (preferredCity) {
    const cityHit = candidates.find((c) => isCityMatch(c.proxy.cityName, preferredCity));
    if (cityHit) return toSelectedProxy(cityHit.account, cityHit.proxy);
  }
  return toSelectedProxy(candidates[0].account, candidates[0].proxy);
}

/**
 * Pick the best available proxy honoring sticky pin -> same location -> next account.
 */
export function selectBestProxy({
  accounts,
  manualProxies = [],
  settings,
  activeAccountId = null,
  failedProxyKeys = new Set(),
  authBinding = {}
}) {
  const threshold = Number(settings.switchThresholdPct) || 98;
  const ctx = {
    authBinding: authBinding || {},
    accountsById: new Map(accounts.map((a) => [a.id, a])),
    threshold,
    locked: 0
  };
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
          const resolved = resolveBinding(acc, p, ctx);
          if (!resolved) {
            ctx.locked += 1;
            continue;
          }
          return {
            proxy: toSelectedProxy(resolved.account, resolved.proxy),
            reason: "sticky-pinned"
          };
        }
      }
    }
  }

  // 1b. A pinned manual proxy (e.g. chosen by Boost Speed) stays pinned too.
  if (pinnedKey.startsWith("manual:")) {
    for (const mp of manualProxies) {
      const key = buildProxyKey("manual", mp.host, mp.port);
      if (key === pinnedKey && !failedProxyKeys.has(key)) {
        return {
          proxy: toSelectedProxy({ id: "manual", label: "Manual Proxy" }, mp),
          reason: "sticky-pinned-manual"
        };
      }
    }
  }

  // 2. Stay on the active account if it still has bandwidth and another healthy proxy in same country/city.
  if (activeAccountId) {
    const currentAcc = eligibleAccounts.find((a) => a.id === activeAccountId);
    if (currentAcc) {
      const hit = findProxyInAccount(currentAcc, country, city, failedProxyKeys, ctx);
      if (hit) {
        return { proxy: hit, reason: "same-account-fallback" };
      }
    }
  }

  // 3. Switch to the next eligible account (preferring same city first, then country).
  for (const acc of eligibleAccounts) {
    const hit = findProxyInAccount(acc, country, city, failedProxyKeys, ctx);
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

  return { proxy: null, reason: "none-available", lockedByLogin: ctx.locked };
}

/**
 * Check if a hostname is a system bypass host (Webshare API, GitHub OTA, localhost).
 */
export function isSystemBypassHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (!host || !host.includes(".")) return true;
  if (PRIVATE_IPV4_RE.test(host)) return true;
  return SYSTEM_BYPASS_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * Check if a URL is subject to proxy protection (all http/https traffic except system bypass hosts).
 */
export function isUrlProtectedBySettings(url, settings) {
  if (!settings || settings.enabled === false) return false;
  let host = "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    host = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }

  return !isSystemBypassHost(host);
}

/**
 * Build a Chrome PAC script that routes all non-system traffic through the active proxy.
 * When allowTargetTraffic is false while enabled=true, traffic fails closed (127.0.0.1:1)
 * so real IP never leaks before proxy verification passes.
 */
export function buildPacScript({
  proxy,
  settings,
  includeVerificationHosts = false,
  allowTargetTraffic = true,
  probeProxies = []
}) {
  if (!settings.enabled) {
    return `function FindProxyForURL(url, host) { return "DIRECT"; }`;
  }

  const activeDirective =
    allowTargetTraffic && proxy && proxy.host && proxy.port
      ? `PROXY ${proxy.host}:${proxy.port}`
      : "PROXY 127.0.0.1:1";

  // When all traffic already goes through this proxy, the extra verification-host
  // rule is redundant; leaving it out keeps the test PAC byte-identical to the live
  // PAC so Chrome does not reset connections when the check turns green.
  const allTrafficViaProxy = activeDirective !== "PROXY 127.0.0.1:1";
  const verifyDirective =
    includeVerificationHosts && !allTrafficViaProxy && proxy && proxy.host && proxy.port
      ? `PROXY ${proxy.host}:${proxy.port}`
      : null;

  // Boost Speed: plain-HTTP requests to the probe hosts that carry
  // "?__badra_probe=<n>" are sent through candidate proxy n, so several proxies
  // can be timed side by side without touching how normal pages are routed.
  const probeTable =
    allowTargetTraffic && proxy && probeProxies.length > 0
      ? probeProxies
          .map((p, i) => `"${i}": "PROXY ${p.host}:${p.port}"`)
          .join(", ")
      : "";
  const probeRule = probeTable
    ? `
  if (url.indexOf("__badra_probe=") !== -1 && (host === "api.ipify.org")) {
    var PROBES = { ${probeTable} };
    var pm = /__badra_probe=(\\d+)/.exec(url);
    if (pm && PROBES[pm[1]]) { return PROBES[pm[1]]; }
  }`
    : "";

  const bypassChecks = SYSTEM_BYPASS_HOSTS.map(
    (h) => `host === "${h}" || dnsDomainIs(host, ".${h}")`
  ).join(" || ");

  return `
function FindProxyForURL(url, host) {
  host = (host || "").toLowerCase();
  if (isPlainHostName(host) || host === "::1" || ${bypassChecks}) {
    return "DIRECT";
  }
  if (${PRIVATE_IPV4_RE.toString()}.test(host)) {
    return "DIRECT";
  }
  ${probeRule}
  ${
    verifyDirective
      ? `if (host === "api.ipify.org" || host === "ipv4.icanhazip.com" || host === "speed.cloudflare.com") { return "${verifyDirective}"; }`
      : ""
  }
  return "${activeDirective}";
}
`.trim();
}
