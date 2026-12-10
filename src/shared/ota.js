/**
 * GitHub OTA Release version checker for Badra Proxy Manager.
 */

function parseVersion(v) {
  return String(v || "0.0.0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
}

export function isNewerVersion(remoteVersion, currentVersion) {
  const r = parseVersion(remoteVersion);
  const c = parseVersion(currentVersion);
  const len = Math.max(r.length, c.length);
  for (let i = 0; i < len; i += 1) {
    const rv = r[i] || 0;
    const cv = c[i] || 0;
    if (rv > cv) return true;
    if (rv < cv) return false;
  }
  return false;
}

export async function checkGithubOtaRelease(githubRepo, currentVersion) {
  const cleanRepo = String(githubRepo || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "");
  if (!cleanRepo || !cleanRepo.includes("/")) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      downloadUrl: null,
      releaseNotes: null,
      lastCheckedAt: Date.now(),
      error: "Invalid GitHub repo (expected owner/repo)"
    };
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${cleanRepo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
      cache: "no-store"
    });

    if (res.status === 404) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: `https://github.com/${cleanRepo}/releases`,
        downloadUrl: null,
        releaseNotes: null,
        lastCheckedAt: Date.now(),
        error: "No GitHub releases published yet"
      };
    }

    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status}`);
    }

    const release = await res.json();
    const latestVersion = String(release.tag_name || "").replace(/^v/i, "");
    const zipAsset = (release.assets || []).find((a) =>
      String(a.name || "").toLowerCase().endsWith(".zip")
    );

    return {
      currentVersion,
      latestVersion,
      updateAvailable: Boolean(latestVersion && isNewerVersion(latestVersion, currentVersion)),
      releaseUrl: release.html_url || `https://github.com/${cleanRepo}/releases`,
      downloadUrl: (zipAsset && zipAsset.browser_download_url) || release.zipball_url || null,
      releaseNotes: (release.body || "").slice(0, 500),
      lastCheckedAt: Date.now(),
      error: null
    };
  } catch (err) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: `https://github.com/${cleanRepo}/releases`,
      downloadUrl: null,
      releaseNotes: null,
      lastCheckedAt: Date.now(),
      error: err.message || "Update check failed"
    };
  }
}
