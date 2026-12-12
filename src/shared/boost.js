/**
 * Boost Speed: find the proxy with the lowest real latency and pin it.
 * Pure logic (candidate list, ranking, switch decision) so it is unit-testable;
 * the actual timing requests live in background.js.
 */

import { buildProxyKey, isAccountExhausted } from "./storage.js";
import { resolveBinding, toSelectedProxy } from "./proxySelector.js";

export const PROBE_PARAM = "__badra_probe";
export const MAX_PROBE_CANDIDATES = 30;
export const SAMPLES_PER_PROXY = 3;

function countryOk(code, preferred) {
  if (!preferred || preferred === "ANY") return true;
  return (code || "").toUpperCase() === preferred.toUpperCase();
}

/**
 * Proxies that Boost may time: healthy proxies of accounts that still have
 * bandwidth, in the chosen country (manual proxies only when no account proxy
 * qualifies). The order is stable so the PAC probe table does not change on
 * every call.
 */
export function listProbeCandidates({
  accounts,
  manualProxies = [],
  settings,
  authBinding = {},
  limit = MAX_PROBE_CANDIDATES
}) {
  const threshold = Number(settings.switchThresholdPct) || 98;
  // Boost only compares proxies of ONE country: the selected one (default USA).
  // With "ANY" selected it still stays on USA, never a random country.
  const country =
    !settings.preferredCountry || settings.preferredCountry === "ANY"
      ? "US"
      : settings.preferredCountry;
  const city = (settings.preferredCity || "").toLowerCase();

  // Accounts can share the very same proxy IPs. Each IP is listed once, and an
  // IP whose browser login belongs to another account is credited to that account.
  const ctx = {
    authBinding: authBinding || {},
    accountsById: new Map(accounts.map((a) => [a.id, a])),
    threshold
  };
  const seen = new Set();
  const fromAccounts = [];
  for (const acc of accounts) {
    if (acc.status === "error" || isAccountExhausted(acc, threshold)) continue;
    for (const p of acc.proxies || []) {
      if (p.valid === false || !countryOk(p.countryCode, country)) continue;
      const hostPort = `${p.host}:${p.port}`;
      if (seen.has(hostPort)) continue;
      const resolved = resolveBinding(acc, p, ctx);
      if (!resolved) continue;
      seen.add(hostPort);
      fromAccounts.push(toSelectedProxy(resolved.account, resolved.proxy));
    }
  }
  let pool = fromAccounts;
  if (pool.length === 0) {
    pool = manualProxies.map((mp) => toSelectedProxy({ id: "manual", label: "Manual Proxy" }, mp));
  }

  pool.sort((a, b) => {
    const ac = a.cityName.toLowerCase() === city ? 0 : 1;
    const bc = b.cityName.toLowerCase() === city ? 0 : 1;
    if (ac !== bc) return ac - bc;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return pool.slice(0, limit);
}

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

/** results: [{ key, samples: [ms|null, ...] }] -> fastest first, dead proxies dropped. */
export function rankProbeResults(results) {
  return results
    .map((r) => ({ ...r, ms: median(r.samples) }))
    .filter((r) => r.ms !== null)
    .sort((a, b) => a.ms - b.ms);
}

/**
 * Decide whether to move to the fastest proxy. Staying put is better unless the
 * gain is real (>= 10% and >= 40 ms): a switch changes the IP address.
 */
export function chooseBoostTarget({ ranked, candidates, currentKey, scope, currentCity }) {
  const byKey = new Map(candidates.map((c) => [c.key, c]));
  const allowed = ranked.filter((r) => {
    const c = byKey.get(r.key);
    if (!c) return false;
    if (scope === "city" && currentCity) {
      return c.cityName.toLowerCase() === currentCity.toLowerCase() || r.key === currentKey;
    }
    return true;
  });
  if (allowed.length === 0) {
    return { switchTo: null, best: null, current: null, note: "No proxy answered the speed test." };
  }
  const best = allowed[0];
  const current = allowed.find((r) => r.key === currentKey) || null;

  if (current && best.key === current.key) {
    return { switchTo: null, best, current, note: "You are already on the fastest proxy." };
  }
  if (current && !(best.ms <= current.ms * 0.9 && current.ms - best.ms >= 40)) {
    return {
      switchTo: null,
      best,
      current,
      note: `Current proxy (${current.ms} ms) is already close to the best (${best.ms} ms), so the IP was not changed.`
    };
  }
  return {
    switchTo: byKey.get(best.key),
    best,
    current,
    note: current
      ? `Switched to a faster proxy: ${best.ms} ms (was ${current.ms} ms).`
      : `Switched to the fastest proxy: ${best.ms} ms.`
  };
}

export { buildProxyKey };
