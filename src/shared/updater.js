/**
 * Core of the one-click OTA updater. Pure logic over the File System Access
 * API handles, so it can be unit-tested with an in-memory folder.
 *
 * Why this exists: an unpacked Chrome extension cannot overwrite its own files
 * by itself. With the user's one-time permission to its folder (File System
 * Access API), the updater writes the new release files into that folder and
 * then calls chrome.runtime.reload(). chrome.storage.local survives the reload,
 * so saved API keys and settings stay exactly as they were.
 */

import { unzip } from "./zip.js";

export const FOLDER_CHECK_FILE = "badra-folder-check.txt";

/** Strip a single wrapping folder (e.g. GitHub zipball "owner-repo-sha/"). */
export function rootFiles(files) {
  if (files.some((f) => f.path === "manifest.json")) return files;
  const manifest = files.find((f) => /^[^/]+\/manifest\.json$/.test(f.path));
  if (!manifest) throw new Error("Release ZIP has no manifest.json");
  const prefix = manifest.path.slice(0, manifest.path.indexOf("/") + 1);
  return files
    .filter((f) => f.path.startsWith(prefix))
    .map((f) => ({ path: f.path.slice(prefix.length), data: f.data }));
}

export function readManifest(files) {
  const entry = files.find((f) => f.path === "manifest.json");
  if (!entry) throw new Error("Release ZIP has no manifest.json");
  try {
    return JSON.parse(new TextDecoder().decode(entry.data));
  } catch {
    throw new Error("Release manifest.json is not valid JSON");
  }
}

/** Download a URL into an ArrayBuffer, reporting progress (0..1). */
export async function downloadWithProgress(url, onProgress = () => {}) {
  const res = await fetch(url, { cache: "no-store", redirect: "follow" });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !total) {
    const buf = await res.arrayBuffer();
    onProgress(1);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(Math.min(1, received / total));
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out.buffer;
}

/** Unzip + validate a release against the running extension. */
export async function prepareRelease(zipBuffer, { expectedName, currentVersion, isNewer }) {
  const files = rootFiles(await unzip(zipBuffer));
  const manifest = readManifest(files);
  if (manifest.name !== expectedName) {
    throw new Error(`Release is for "${manifest.name}", not "${expectedName}"`);
  }
  if (!manifest.version || !isNewer(manifest.version, currentVersion)) {
    throw new Error(`Release v${manifest.version} is not newer than v${currentVersion}`);
  }
  return { files, manifest };
}

async function getDir(root, parts, create) {
  let dir = root;
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir;
}

async function readFileIfExists(root, path) {
  const parts = path.split("/");
  const name = parts.pop();
  try {
    const dir = await getDir(root, parts, false);
    const fh = await dir.getFileHandle(name, { create: false });
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function writeFile(root, path, data) {
  const parts = path.split("/");
  const name = parts.pop();
  const dir = await getDir(root, parts, true);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

async function removeFile(root, path) {
  const parts = path.split("/");
  const name = parts.pop();
  try {
    const dir = await getDir(root, parts, false);
    await dir.removeEntry(name);
  } catch {
    // already gone
  }
}

/**
 * Write release files into the extension folder. manifest.json is written last
 * so a half-finished update never announces the new version. On any failure,
 * every touched file is restored to its previous content.
 */
export async function installFiles(root, files, onProgress = () => {}) {
  const ordered = [
    ...files.filter((f) => f.path !== "manifest.json"),
    ...files.filter((f) => f.path === "manifest.json")
  ];

  const backups = new Map();
  for (const f of ordered) {
    backups.set(f.path, await readFileIfExists(root, f.path));
  }

  const written = [];
  try {
    for (let i = 0; i < ordered.length; i += 1) {
      await writeFile(root, ordered[i].path, ordered[i].data);
      written.push(ordered[i].path);
      onProgress((i + 1) / ordered.length);
    }
  } catch (err) {
    for (const path of written.reverse()) {
      const old = backups.get(path);
      try {
        if (old) await writeFile(root, path, old);
        else await removeFile(root, path);
      } catch {
        // best effort rollback
      }
    }
    throw new Error(`Could not write update files (${err.message || err}). Nothing was changed.`);
  }
}

/**
 * Make sure the picked folder is the one Chrome actually loaded this extension
 * from: write a random token there and read it back through chrome-extension://.
 */
export async function verifyExtensionFolder(root, { expectedName, currentVersion, fetchOwnFile }) {
  const manifestBytes = await readFileIfExists(root, "manifest.json");
  if (!manifestBytes) {
    throw new Error("This folder has no manifest.json. Pick the folder you loaded in chrome://extensions.");
  }
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error("manifest.json in this folder is not valid.");
  }
  if (manifest.name !== expectedName) {
    throw new Error(`This folder is "${manifest.name}", not ${expectedName}.`);
  }

  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await writeFile(root, FOLDER_CHECK_FILE, new TextEncoder().encode(token));
  let seen = null;
  try {
    seen = await fetchOwnFile(FOLDER_CHECK_FILE);
  } catch {
    seen = null;
  } finally {
    await removeFile(root, FOLDER_CHECK_FILE);
  }
  if (seen !== null && seen.trim() !== token) {
    throw new Error(
      "This is a copy of the extension, not the folder Chrome is running. Pick the folder shown under the extension in chrome://extensions."
    );
  }
  // If Chrome could not serve the token file, fall back to an exact version match.
  if (seen === null && manifest.version !== currentVersion) {
    throw new Error(
      `This folder has v${manifest.version}, but the running extension is v${currentVersion}. Pick the folder shown in chrome://extensions.`
    );
  }
  return { confirmed: seen !== null, manifest };
}
