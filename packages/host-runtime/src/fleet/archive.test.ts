import type { PortableFile } from "@ardurbot/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  fleetArchiveBatches,
  MAX_FLEET_ARCHIVE,
  readFleetArchive,
  writeFleetArchive,
} from "./archive.js";

async function* from(files: PortableFile[]) {
  yield* files;
}
async function collect(files: PortableFile[]) {
  const batches: PortableFile[][] = [];
  for await (const batch of fleetArchiveBatches(from(files))) batches.push(batch);
  return batches;
}
const file = (path: string, bytes: number): PortableFile => ({
  path,
  content: new Uint8Array(bytes),
  executable: false,
});

// 2026-09-30: a Team workspace of 433 MB in 26,844 files could no longer be restored because
// one archive is capped at 64 MiB and 10,000 files; the Team computer stayed down.
describe("restoring a workspace larger than one archive", () => {
  it("splits by size so every group writes as a valid archive, and keeps every file once", async () => {
    const files = Array.from({ length: 12 }, (_, i) =>
      file(`tasks/t${i}/data.bin`, 15 * 1024 * 1024),
    );
    const batches = await collect(files);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().map((f) => f.path)).toEqual(files.map((f) => f.path));
    for (const batch of batches) {
      const archive = await writeFleetArchive(from(batch));
      expect(archive.length).toBeLessThanOrEqual(MAX_FLEET_ARCHIVE);
      expect([...readFleetArchive(archive)].map((f) => f.path)).toEqual(batch.map((f) => f.path));
    }
  });

  it("splits by file count", async () => {
    const files = Array.from({ length: 25_000 }, (_, i) => file(`tasks/f${i}.txt`, 10));
    const batches = await collect(files);
    expect(batches.map((b) => b.length)).toEqual([10_000, 10_000, 5_000]);
    for (const batch of batches)
      await expect(writeFleetArchive(from(batch))).resolves.toBeDefined();
  });

  it("keeps a small workspace in one group, and still refuses a path repeated across groups", async () => {
    expect(await collect([file("a.txt", 1), file("b.txt", 1)])).toHaveLength(1);
    const repeated = [
      ...Array.from({ length: 10_000 }, (_, i) => file(`f${i}.txt`, 1)),
      file("f0.txt", 1),
    ];
    await expect(collect(repeated)).rejects.toThrow("Invalid checkpoint file.");
  });
});

describe("long file names", () => {
  const long = `shared/${"Протокол встречи ".repeat(7)}.txt`;
  const deep = `${"folder/".repeat(60)}notes.txt`;

  it("keeps them, next to short ones", async () => {
    const files = [file("a.txt", 3), file(long, 700), file(deep, 0), file(`${"b".repeat(100)}`, 1)];
    const archive = await writeFleetArchive(from(files));
    expect(archive.length % 512).toBe(0);
    expect([...readFleetArchive(archive)]).toEqual(files);
  });

  it("refuses a name that leaves the computer or has no file", async () => {
    const archive = await writeFleetArchive(from([file(long, 1)]));
    const orphan = Buffer.concat([archive.subarray(0, 1024), Buffer.alloc(1024)]);
    expect(() => [...readFleetArchive(orphan)]).toThrow("Incomplete checkpoint.");
    const escaping = Buffer.from(archive);
    escaping.write("../", 512);
    expect(() => [...readFleetArchive(escaping)]).toThrow("Path escapes computer.");
    const twice = Buffer.concat([archive.subarray(0, 1024), archive]);
    expect(() => [...readFleetArchive(twice)]).toThrow("Invalid checkpoint.");
  });

  it("counts them when it splits a workspace", async () => {
    const files = Array.from({ length: 9_000 }, (_, i) =>
      file(`${"d/".repeat(1_900)}${i}.txt`, 4_000),
    );
    const batches = await collect(files);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches)
      await expect(writeFleetArchive(from(batch))).resolves.toBeDefined();
  });
});
