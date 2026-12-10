/**
 * Webshare API v2 client for Badra Proxy Manager.
 */

import { BYTES_PER_GB } from "./format.js";

const WEBSHARE_BASE = "https://proxy.webshare.io/api/v2";

async function fetchWebshare(path, apiKey) {
  const url = path.startsWith("http") ? path : `${WEBSHARE_BASE}${path}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Token ${apiKey}`,
      Accept: "application/json"
    },
    cache: "no-store"
  });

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
    throw err;
  }
  return res.json();
}

async function fetchAllDirectProxies(apiKey) {
  const proxies = [];
  let nextUrl = "/proxy/list/?mode=direct&page=1&page_size=100";
  let safetyCounter = 0;

  while (nextUrl && safetyCounter < 10) {
    safetyCounter += 1;
    const data = await fetchWebshare(nextUrl, apiKey);
    const items = Array.isArray(data.results) ? data.results : [];
    for (const item of items) {
      proxies.push({
        id: item.id,
        host: item.proxy_address,
        port: Number(item.port),
        username: item.username,
        password: item.password,
        countryCode: (item.country_code || "ZZ").toUpperCase(),
        cityName: item.city_name || "Unknown",
        valid: item.valid !== false,
        isManual: false
      });
    }
    nextUrl = data.next || null;
  }

  return proxies;
}

/**
 * Sync subscription, plan limit, bandwidth usage, and direct proxy list for one account.
 */
export async function syncWebshareAccount(account) {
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
    const subscription = await fetchWebshare("/subscription/", apiKey);
    const planId = subscription.plan;

    const [plan, stats, proxies] = await Promise.all([
      planId
        ? fetchWebshare(`/subscription/plan/${planId}/`, apiKey)
        : fetchWebshare("/subscription/plan/", apiKey),
      fetchWebshare(
        planId ? `/stats/aggregate/?plan_id=${planId}` : "/stats/aggregate/",
        apiKey
      ),
      fetchAllDirectProxies(apiKey)
    ]);

    const bandwidthLimitGb = Number(plan.bandwidth_limit) || 0;
    const bandwidthLimitBytes = bandwidthLimitGb * BYTES_PER_GB;
    const bandwidthUsedBytes = Number(stats.bandwidth_total) || 0;
    const throttled = Boolean(subscription.throttled);
    const paused = Boolean(subscription.paused);

    let status = "active";
    if (throttled || paused || (bandwidthLimitBytes > 0 && bandwidthUsedBytes >= bandwidthLimitBytes)) {
      status = "exhausted";
    } else if (plan.status && plan.status !== "active") {
      status = plan.status;
    }

    return {
      ...account,
      planId,
      proxyType: plan.proxy_type || "unknown",
      status,
      throttled,
      paused,
      bandwidthLimitBytes,
      bandwidthUsedBytes,
      requestsTotal: Number(stats.requests_total) || 0,
      proxies,
      lastError: null,
      lastSyncAt: Date.now()
    };
  } catch (err) {
    return {
      ...account,
      status: "error",
      lastError: err.message || "Sync failed",
      lastSyncAt: Date.now()
    };
  }
}
