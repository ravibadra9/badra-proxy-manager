/**
 * Formatting and domain normalization helpers.
 * Webshare measures GB in decimal (1 GB = 1,000,000,000 bytes).
 */

export const BYTES_PER_GB = 1_000_000_000;
export const BYTES_PER_MB = 1_000_000;

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= BYTES_PER_GB) {
    return `${(n / BYTES_PER_GB).toFixed(2)} GB`;
  }
  if (n >= BYTES_PER_MB) {
    return `${(n / BYTES_PER_MB).toFixed(1)} MB`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)} KB`;
  }
  return `${Math.round(n)} B`;
}

export function formatPercent(used, limit) {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.max(0, (used / limit) * 100));
}

export function maskApiKey(key) {
  if (!key || key.length < 10) return "****";
  return `${key.slice(0, 5)}...${key.slice(-4)}`;
}

export function getSpeedRating(latencyMs) {
  if (latencyMs === null || latencyMs === undefined) return "—";
  const ms = Number(latencyMs);
  if (ms <= 600) return "Fast";
  if (ms <= 1500) return "Good";
  return "Slow";
}

export function formatSpeedSummary(latencyMs, speedMbps) {
  const parts = [];
  if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) {
    parts.push(`${Math.round(latencyMs)} ms (${getSpeedRating(latencyMs)})`);
  }
  if (typeof speedMbps === "number" && Number.isFinite(speedMbps)) {
    parts.push(`${speedMbps.toFixed(2)} Mbps`);
  }
  return parts.length > 0 ? parts.join(" • ") : "—";
}

/**
 * Normalize user-entered URL or hostname into a clean domain pattern.
 */
export function normalizeDomainInput(raw) {
  let s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^https?:\/\//, "");
  s = s.split("/")[0].split("?")[0].split("#")[0];
  s = s.split(":")[0];
  return s.trim();
}

/**
 * Parse lines of `host:port:username:password` or `host:port` into proxy objects.
 */
export function parseManualProxiesText(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed = [];
  for (const line of lines) {
    const parts = line.split(":");
    if (parts.length < 2) continue;
    const host = parts[0].trim();
    const port = parseInt(parts[1].trim(), 10);
    if (!host || !Number.isFinite(port) || port <= 0) continue;
    const username = parts[2] ? parts[2].trim() : "";
    const password = parts.slice(3).join(":").trim();
    parsed.push({
      id: `manual-${host}-${port}`,
      host,
      port,
      username,
      password,
      countryCode: "MANUAL",
      cityName: "Custom",
      valid: true,
      isManual: true
    });
  }
  return parsed;
}
