/**
 * Minimal ZIP reader for the OTA updater (no external libraries).
 * Supports "stored" (0) and "deflate" (8) entries, verifies CRC-32,
 * and rejects unsafe paths (zip-slip).
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export function normalizeZipPath(rawPath) {
  const path = String(rawPath || "").replace(/\\/g, "/");
  if (!path || path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((p) => p === ".." || p === ".")) return null;
  return parts.filter(Boolean).join("/") + (path.endsWith("/") ? "/" : "");
}

/**
 * @param {ArrayBuffer} buffer
 * @returns {Promise<Array<{ path: string, data: Uint8Array }>>} files only (no directories)
 */
export async function unzip(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Locate End Of Central Directory record (scan back over an optional comment).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid ZIP: end of central directory not found");

  const entryCount = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const files = [];

  for (let i = 0; i < entryCount; i += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error("Invalid ZIP: bad central directory entry");
    }
    const method = view.getUint16(ptr + 10, true);
    const expectedCrc = view.getUint32(ptr + 16, true);
    const compSize = view.getUint32(ptr + 20, true);
    const size = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const rawName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    const path = normalizeZipPath(rawName);
    if (path === null) throw new Error(`Unsafe path in ZIP: ${rawName}`);
    if (path.endsWith("/")) continue; // directory entry

    if (view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Invalid ZIP: bad local header for ${path}`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = compressed.slice();
    } else if (method === 8) {
      data = await inflateRaw(compressed);
    } else {
      throw new Error(`Unsupported ZIP compression (${method}) for ${path}`);
    }
    if (data.length !== size || crc32(data) !== expectedCrc) {
      throw new Error(`Corrupted download: checksum mismatch in ${path}`);
    }
    files.push({ path, data });
  }
  return files;
}
