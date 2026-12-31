import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FLEET_ARCHIVE, readFleetArchive, writeFleetArchive } from "./archive.js";
import { LINUX_ARCHIVE_SCRIPT, LINUX_RESTORE_SCRIPT } from "./linux-scripts.js";

const python = spawnSync("python3", ["--version"]).status === 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace() {
  // The script refuses symlinked path parts; resolve the temporary folder first.
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fleet-archive-")));
  roots.push(root);
  return root;
}
function batch(root: string, exported?: number) {
  const args = ["-c", LINUX_ARCHIVE_SCRIPT, root];
  if (exported !== undefined) args.push(String(exported));
  return execFileSync("python3", args, { maxBuffer: MAX_FLEET_ARCHIVE + 1024 });
}
function exportAll(root: string) {
  const batches: string[][] = [];
  for (let exported = 0; ; ) {
    const archive = batch(root, exported);
    expect(archive.length).toBeLessThanOrEqual(MAX_FLEET_ARCHIVE);
    const paths = [...readFleetArchive(archive)].map((file) => file.path);
    if (paths.length === 0) return batches;
    batches.push(paths);
    exported += paths.length;
  }
}

// 2026-10-01: moving a Team computer off Docker failed at "Saving your workspace" because a
// 433 MB workspace could not be exported in one 64 MiB archive.
describe.skipIf(!python)("exporting a workspace larger than one archive", () => {
  it("exports by size in several batches, each within the archive limit, every file once", () => {
    const root = workspace();
    mkdirSync(path.join(root, "tasks/a"), { recursive: true });
    const expected: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      writeFileSync(path.join(root, `tasks/a/big-${i}.bin`), Buffer.alloc(15 * 1024 * 1024, i));
      expected.push(`tasks/a/big-${i}.bin`);
    }
    writeFileSync(path.join(root, "notes.md"), "kept");
    expected.push("notes.md");
    const batches = exportAll(root);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().sort()).toEqual(expected.sort());
  });

  it("exports by file count in several batches", () => {
    const root = workspace();
    mkdirSync(path.join(root, "many"));
    for (let i = 0; i < 9_100; i += 1) writeFileSync(path.join(root, `many/f${i}.txt`), "");
    const batches = exportAll(root);
    expect(batches.map((paths) => paths.length)).toEqual([9_000, 100]);
    expect(new Set(batches.flat()).size).toBe(9_100);
  });

  it("leaves out the browser parts that Chromium downloads again, and counts right without them", () => {
    const root = workspace();
    const profile = ".browser-profiles/chromium";
    for (const folder of [`${profile}/WasmTtsEngine/1`, `${profile}/Default/Cache`, "a/Cache"])
      mkdirSync(path.join(root, folder), { recursive: true });
    writeFileSync(path.join(root, `${profile}/WasmTtsEngine/1/main.wasm`), Buffer.alloc(24 << 20));
    writeFileSync(path.join(root, `${profile}/Default/Cache/data`), "x");
    writeFileSync(path.join(root, `${profile}/SingletonLock`), "x");
    const kept = [`${profile}/Default/Cookies`, "a/Cache/notes.txt", "a/lock"];
    for (const file of kept) writeFileSync(path.join(root, file), "x");
    for (let i = 0; i < 4; i += 1) {
      writeFileSync(path.join(root, `big-${i}`), Buffer.alloc(15 * 1024 * 1024, i));
      kept.push(`big-${i}`);
    }
    const batches = exportAll(root);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().sort()).toEqual(kept.sort());
  });

  it("returns an empty archive for an empty workspace and keeps the one-call form", () => {
    const root = workspace();
    expect(exportAll(root)).toEqual([]);
    writeFileSync(path.join(root, "only.txt"), "x");
    expect([...readFleetArchive(batch(root))].map((file) => file.path)).toEqual(["only.txt"]);
  });
});

describe.skipIf(!python)("files with long names", () => {
  it("leave one computer and arrive on the next", async () => {
    const root = workspace();
    const names = [
      `${"Протокол встречи ".repeat(7)}.txt`,
      `${"a folder with a long name/".repeat(12)}notes.txt`,
      "short.txt",
    ];
    for (const name of names) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), name);
    }
    const files = [...readFleetArchive(batch(root, 0))];
    expect(files.map((file) => file.path).sort()).toEqual([...names].sort());
    const archive = await writeFleetArchive(
      (async function* () {
        yield* files;
      })(),
    );
    const target = workspace();
    execFileSync("python3", ["-c", LINUX_RESTORE_SCRIPT, target], { input: archive });
    for (const name of names) expect(readFileSync(path.join(target, name), "utf8")).toBe(name);
  });
});
