import type { PortableFile } from "@ardurbot/adapter-kit";

export const MAX_FLEET_ARCHIVE = 64 * 1024 * 1024;
/** A tar header holds a name of 100 bytes. A longer one goes into a GNU entry of its own before the file. */
const HEADER_NAME_BYTES = 100;
const LONG_NAME = "././@LongLink";
/** The longest path Linux accepts, with its closing zero byte. */
const MAX_LONG_NAME = 4096;
export function fleetPath(value: string) {
  if (value === "." || value === "") return "";
  if (
    value.startsWith("/") ||
    /[\0\r\n\\]/.test(value) ||
    value.split("/").some((part) => ["", ".", "..", ".ardurbot-runtime"].includes(part))
  )
    throw new Error("Path escapes computer.");
  return value;
}
export function* readFleetArchive(bytes: Uint8Array): Iterable<PortableFile> {
  if (bytes.length > MAX_FLEET_ARCHIVE) throw new Error("Checkpoint exceeds limit.");
  const archive = Buffer.from(bytes);
  const seen = new Set<string>();
  let offset = 0;
  let longName: string | undefined;
  for (; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (longName !== undefined) break;
      return;
    }
    const text = (from: number, length: number) =>
      header
        .subarray(from, from + length)
        .toString()
        .replace(/\0.*$/s, "");
    const number = (from: number, length: number) => Number.parseInt(text(from, length).trim(), 8);
    const expected = number(148, 8);
    const actual = header.reduce(
      (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
      0,
    );
    const size = number(124, 12);
    if (text(156, 1) === "L") {
      if (
        actual !== expected ||
        longName !== undefined ||
        text(0, HEADER_NAME_BYTES) !== LONG_NAME ||
        !(size > 0 && size <= MAX_LONG_NAME) ||
        offset + 512 + size > archive.length
      )
        throw new Error("Invalid checkpoint.");
      longName = archive
        .subarray(offset + 512, offset + 512 + size)
        .toString()
        .replace(/\0.*$/s, "");
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    const name = fleetPath(
      longName ?? [text(345, 155), text(0, HEADER_NAME_BYTES)].filter(Boolean).join("/"),
    );
    longName = undefined;
    if (
      actual !== expected ||
      !name ||
      !["0", ""].includes(text(156, 1)) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 16 * 1024 * 1024 ||
      offset + 512 + size > archive.length ||
      seen.has(name)
    )
      throw new Error("Invalid checkpoint.");
    seen.add(name);
    yield {
      path: name,
      content: new Uint8Array(archive.subarray(offset + 512, offset + 512 + size)),
      executable: (number(100, 8) & 0o111) !== 0,
    };
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("Incomplete checkpoint.");
}
function entrySize(bytes: number) {
  return 512 + Math.ceil(bytes / 512) * 512;
}
/** Size one file adds to a fleet archive: header blocks plus content padded to 512 bytes. */
function archivedSize(file: PortableFile) {
  const name = Buffer.byteLength(file.path);
  return entrySize(file.content.length) + (name > HEADER_NAME_BYTES ? entrySize(name + 1) : 0);
}
function archiveEntry(name: Uint8Array, content: Uint8Array, type: "0" | "L", mode: number) {
  const header = Buffer.alloc(512);
  header.set(name.subarray(0, HEADER_NAME_BYTES), 0);
  const octal = (value: number, offset: number, width: number) =>
    header.write(`${value.toString(8).padStart(width - 1, "0")}\0`, offset, width);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(content.length, 124, 12);
  octal(0, 136, 12);
  header.fill(32, 148, 156);
  header.write(type, 156);
  header.write("ustar  \0", 257);
  octal(
    header.reduce((sum, byte) => sum + byte, 0),
    148,
    8,
  );
  return [header, Buffer.from(content), Buffer.alloc((512 - (content.length % 512)) % 512)];
}

/**
 * Splits a workspace into groups that each fit one fleet archive, so a saved workspace larger
 * than a single archive can still be restored. The restore script only adds files and never
 * clears the folder, so restoring the groups one after another gives the same result as one
 * archive. A path repeated across groups is still refused.
 */
export async function* fleetArchiveBatches(
  files: AsyncIterable<PortableFile>,
): AsyncIterable<PortableFile[]> {
  const seen = new Set<string>();
  let batch: PortableFile[] = [];
  let size = 1024;
  for await (const file of files) {
    const name = fleetPath(file.path);
    if (name && seen.has(name)) throw new Error("Invalid checkpoint file.");
    if (name) seen.add(name);
    const added = archivedSize(file);
    if (batch.length > 0 && (size + added > MAX_FLEET_ARCHIVE || batch.length >= 10000)) {
      yield batch;
      batch = [];
      size = 1024;
    }
    batch.push(file);
    size += added;
  }
  if (batch.length > 0) yield batch;
}

export async function writeFleetArchive(files: AsyncIterable<PortableFile>) {
  const chunks: Buffer[] = [];
  const seen = new Set<string>();
  let size = 1024;
  for await (const file of files) {
    const name = fleetPath(file.path);
    if (!name || seen.has(name) || file.content.length > 16 * 1024 * 1024)
      throw new Error("Invalid checkpoint file.");
    seen.add(name);
    size += archivedSize(file);
    if (size > MAX_FLEET_ARCHIVE || seen.size > 10000) throw new Error("Checkpoint exceeds limit.");
    const encoded = Buffer.from(name);
    if (encoded.length > HEADER_NAME_BYTES) {
      if (encoded.length >= MAX_LONG_NAME) throw new Error("Checkpoint path exceeds limit.");
      const zeroEnded = Buffer.concat([encoded, Buffer.alloc(1)]);
      chunks.push(...archiveEntry(Buffer.from(LONG_NAME), zeroEnded, "L", 0o644));
    }
    chunks.push(...archiveEntry(encoded, file.content, "0", file.executable ? 0o755 : 0o644));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
