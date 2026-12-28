/**
 * Pure zero-dependency Node PKZIP/DEFLATE codec (`node:zlib` + IEEE 802.3 CRC32)
 * with strict zip-slip, zip-bomb, entry-count, and CRC32 integrity verification.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;

export interface ZipArchiveEntry {
  name: string;
  data: Buffer;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function validateZipEntryName(rawName: string): string {
  const norm = rawName.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm.includes("\0") || norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) {
    throw new Error(`unsafe_zip_entry: "${rawName}"`);
  }
  if (norm.split("/").some((s) => s === ".." || s === "")) {
    throw new Error(`unsafe_zip_entry: "${rawName}"`);
  }
  return norm;
}

/** Encodes entries into a standard PKZIP archive using DEFLATE (method 8) or STORE (method 0). */
export function buildZipBuffer(entries: readonly ZipArchiveEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const seenNames = new Set<string>();
  let offset = 0;

  for (const entry of entries) {
    const safeName = validateZipEntryName(entry.name);
    const dedupKey = safeName.toLowerCase();
    if (seenNames.has(dedupKey)) {
      throw new Error(`duplicate_zip_entry: "${safeName}"`);
    }
    seenNames.add(dedupKey);
    const nameBuf = Buffer.from(safeName, "utf8");
    const raw = entry.data;
    const checksum = crc32(raw);
    const deflated = raw.length > 0 ? deflateRawSync(raw) : raw;
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** Parses and validates a PKZIP buffer with strict zip-slip, size-limit, and CRC32 checks. */
export function parseZipBuffer(zipBuf: Buffer): ZipArchiveEntry[] {
  if (zipBuf.length < 22) throw new Error("invalid_zip: archive too small");
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65_557);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocdOffset = i; break; }
  }
  if (eocdOffset < 0) throw new Error("invalid_zip: EOCD signature not found");

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error("zip_too_many_entries");
  if (cdOffset + cdSize > eocdOffset) throw new Error("invalid_zip: central directory out of bounds");

  const entries: ZipArchiveEntry[] = [];
  const seenNames = new Set<string>();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("invalid_zip: corrupt central directory header");
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const lfhOffset = zipBuf.readUInt32LE(pos + 42);
    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith("/")) {
      if (rawName.includes("..") || rawName.startsWith("/") || rawName.includes("\0")) {
        throw new Error(`unsafe_zip_entry: "${rawName}"`);
      }
      continue;
    }
    const safeName = validateZipEntryName(rawName);
    const dedupKey = safeName.toLowerCase();
    if (seenNames.has(dedupKey)) {
      throw new Error(`duplicate_zip_entry: "${safeName}"`);
    }
    seenNames.add(dedupKey);
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) throw new Error(`zip_entry_too_large: "${safeName}"`);
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) throw new Error("zip_total_size_exceeded");

    if (lfhOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      throw new Error(`invalid_zip: corrupt local header for "${safeName}"`);
    }
    const dataStart = lfhOffset + 30 + zipBuf.readUInt16LE(lfhOffset + 26) + zipBuf.readUInt16LE(lfhOffset + 28);
    if (dataStart + compSize > zipBuf.length) throw new Error(`invalid_zip: truncated data for "${safeName}"`);
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) data = Buffer.from(compSlice);
    else if (method === 8) data = inflateRawSync(compSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    else throw new Error(`unsupported_zip_method: ${method}`);

    if (data.length > MAX_ZIP_ENTRY_BYTES || data.length !== uncompSize) throw new Error(`zip_size_mismatch: "${safeName}"`);
    if (crc32(data) !== expectedCrc) throw new Error(`zip_crc_mismatch: "${safeName}"`);
    entries.push({ name: safeName, data });
  }
  return entries;
}
