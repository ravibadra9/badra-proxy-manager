/**
 * Webshare API v2 client for Badra Proxy Manager.
 */

import { BYTES_PER_GB } from "./format.js";

const WEBSHARE_BASE = "https://proxy.webshare.io/api/v2";

const API_TIMEOUT_MS = 15000;

async function fetchWebshare(path, apiKey) {
  const url = path.startsWith("http") ? path : `${WEBSHARE_BASE}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Token ${apiKey}`,
        Accept: "application/json"
      },
      cache: "no-store",
      signal: controller.signal
    });
  } catch (netErr) {
    const err = new Error(
      netErr?.name === "AbortError" ? "Webshare API timeout" : `Webshare API unreachable: ${netErr?.message || netErr}`
    );
    err.isTransient = true;
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errJson = await res.json();
      detail = errJson.detail || JSON.stringify(errJson);
    } catch {
      // ignore non-json error body
    }
    const err = new Error(detail);
    err.status = res.status;
    // Only 401/403 mean the key itself is bad; 429/5xx/etc. are temporary.
    err.isTransient = res.status !== 401 && res.status !== 403;
    throw err;
  }
  return res.json();
}

async function fetchAllProxies(apiKey) {
  const direct = await fetchProxyList(apiKey, "direct");
  if (direct.length > 0) return direct;
  // Residential / rotating plans have no direct list; fall back to backbone mode.
  try {
    return await fetchProxyList(apiKey, "backbone");
  } catch {
    return direct;
  }
}

async function fetchProxyList(apiKey, mode) {
  const proxies = [];
  const PAGE_SIZE = 100;
  const first = await fetchWebshare(`/proxy/list/?mode=${mode}&page=1&page_size=${PAGE_SIZE}`, apiKey);
  const pages = [first];
  if (first.next && Number(first.count) > PAGE_SIZE) {
    // Fetch the remaining pages in parallel instead of one after another.
    const totalPages = Math.min(10, Math.ceil(Number(first.count) / PAGE_SIZE));
    const rest = [];
    for (let page = 2; page <= totalPages; page += 1) {
      rest.push(fetchWebshare(`/proxy/list/?mode=${mode}&page=${page}&page_size=${PAGE_SIZE}`, apiKey));
    }
    pages.push(...(await Promise.all(rest)));
  }

  for (const data of pages) {
    const items = Array.isArray(data.results) ? data.results : [];
    for (const item of items) {
      const host = item.proxy_address || (mode === "backbone" ? "p.webshare.io" : "");
      if (!host || !item.port) continue;
      proxies.push({
        id: item.id,
        host,
        port: Number(item.port),
        username: item.username,
        password: item.password,
        countryCode: (item.country_code || "ZZ").toUpperCase(),
        cityName: item.city_name || "Unknown",
        valid: item.valid !== false,
        isManual: false
      });
    }
  }

  return proxies;
}

/**
 * Sync subscription, plan limit, bandwidth usage, and direct proxy list for one account.
 */
const FULL_SYNC_EVERY_MS = 30 * 60 * 1000;

/**
 * @param {object} account
 * @param {{light?: boolean}} opts light = only refresh bandwidth/status (2 parallel
 *   API calls). The proxy list and plan limit are re-downloaded at most every 30
 *   minutes, on a plan change, or on a full sync (adding a key / pressing Sync).
 */
export async function syncWebshareAccount(account, { light = false } = {}) {
  const apiKey = String(account.apiKey || "").trim();
  if (!apiKey) {
    return {
      ...account,
      status: "error",
      lastError: "Missing API key",
      lastSyncAt: Date.now()
    };
  }

  try {
    const now = Date.now();
    let subscription;
    let plan;
    let stats;
    let proxies;
    let fullSync = true;

    const canLight =
      light &&
      account.planId &&
      Array.isArray(account.proxies) &&
      account.proxies.length > 0 &&
      now - (Number(account.lastFullSyncAt) || 0) < FULL_SYNC_EVERY_MS;

    if (canLight) {
      const [sub, st] = await Promise.all([
        fetchWebshare("/subscription/", apiKey),
        fetchWebshare(`/stats/aggregate/?plan_id=${account.planId}`, apiKey)
      ]);
      if (sub.plan === account.planId) {
        subscription = sub;
        stats = st;
        plan = {
          bandwidth_limit: (Number(account.bandwidthLimitBytes) || 0) / BYTES_PER_GB,
          proxy_type: account.proxyType
        };
        proxies = account.proxies;
        fullSync = false;
      }
    }

    if (fullSync) {
      subscription = await fetchWebshare("/subscription/", apiKey);
      const pid = subscription.plan;
      [plan, stats, proxies] = await Promise.all([
        pid
          ? fetchWebshare(`/subscription/plan/${pid}/`, apiKey)
          : fetchWebshare("/subscription/plan/", apiKey),
        fetchWebshare(pid ? `/stats/aggregate/?plan_id=${pid}` : "/stats/aggregate/", apiKey),
        fetchAllProxies(apiKey)
      ]);
    }
    const planId = subscription.plan;

    const bandwidthLimitGb = Number(plan.bandwidth_limit) || 0;
    const bandwidthLimitBytes = bandwidthLimitGb * BYTES_PER_GB;
    const bandwidthUsedBytes = Number(stats.bandwidth_total) || 0;
    const throttled = Boolean(subscription.throttled);
    const paused = Boolean(subscription.paused);

    // A live 402 from the proxy server is more reliable than the lagging REST stats:
    // keep the account marked exhausted for a cool-down instead of flipping back to it.
    const liveExhausted = Number(account.exhaustedUntil) > Date.now();

    let status = "active";
    if (
      liveExhausted ||
      throttled ||
      paused ||
      (bandwidthLimitBytes > 0 && bandwidthUsedBytes >= bandwidthLimitBytes)
    ) {
      status = "exhausted";
    } else if (plan.status && plan.status !== "active") {
      status = plan.status;
    }

    return {
      ...account,
      exhaustedUntil: liveExhausted ? account.exhaustedUntil : 0,
      syncWarning: null,
      planId,
      proxyType: plan.proxy_type || "unknown",
      status,
      throttled: throttled || liveExhausted,
      paused,
      bandwidthLimitBytes,
      bandwidthUsedBytes,
      requestsTotal: Number(stats.requests_total) || 0,
      proxies,
      lastError: null,
      syncing: false,
      lastSyncAt: now,
      lastFullSyncAt: fullSync ? now : account.lastFullSyncAt
    };
  } catch (err) {
    // Temporary API problem (timeout, 429, 5xx, offline) on an account that already
    // has proxies: keep its last known status and proxy list so a working proxy
    // is NOT dropped just because the Webshare dashboard API hiccuped.
    if (err.isTransient && Array.isArray(account.proxies) && account.proxies.length > 0) {
      return {
        ...account,
        syncWarning: err.message || "Sync failed (temporary)",
        lastSyncAt: Date.now()
      };
    }
    return {
      ...account,
      status: "error",
      lastError: err.message || "Sync failed",
      lastSyncAt: Date.now()
    };
  }
}
