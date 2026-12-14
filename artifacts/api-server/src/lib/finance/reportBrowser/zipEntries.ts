import { inflateRawSync } from "node:zlib";

/**
 * Minimal, bounded reader for the ZIP archive Browserbase returns for a
 * session's downloads. Reads the central directory only; supports "stored" and
 * "deflate" entries; refuses encrypted entries, more than 20 entries, or any
 * entry that expands past 10 MB. Names are reduced to their basename.
 */
export interface ZipEntry { name: string; data: Buffer }
const MAX_ENTRIES = 20;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;

export function readZipEntries(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) return [];
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("The downloaded files archive could not be read");
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error("The downloaded files archive has too many files");
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error("The downloaded files archive is damaged");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const rawName = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (rawName.endsWith("/")) continue;
    if (flags & 1) throw new Error("The downloaded files archive is encrypted");
    if (size > MAX_ENTRY_BYTES) throw new Error("A downloaded file is larger than 10 MB");
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error("The downloaded files archive is damaged");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compressed);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
    else throw new Error("The downloaded files archive uses an unsupported format");
    if (data.length !== size) throw new Error("A downloaded file did not unpack to its stated size");
    const name = rawName.split(/[/\\]/).pop()!.replace(/[\u0000-\u001f]/g, "").slice(0, 200);
    out.push({ name, data });
  }
  return out;
}
