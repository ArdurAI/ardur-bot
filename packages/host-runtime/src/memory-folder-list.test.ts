import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  guardrailConfigFromEnv,
  isGuardedPath,
  resolveGuardrailPaths,
  resolveGuardrailPathsSync,
} from "./host-guardrails.js";
import { listMemoryFolder } from "./memory-folder-list.js";

let root: string;
let data: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "memory-folders-")));
  data = path.join(root, "data");
  await mkdir(data);
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function folder(name: string, memory = true) {
  const created = path.join(root, name);
  await mkdir(created);
  if (memory) await writeFile(path.join(created, ".ardur-memory.json"), "{}");
  return created;
}
const guard = () => guardrailConfigFromEnv({ DATA_DIR: data, HOME: root }).paths;

it("keeps commands out of a chosen memory folder, also one chosen later", async () => {
  const paths = guard();
  const vault = await folder("vault");
  const note = path.join(vault, "memories", "MEMORY.md");
  expect(isGuardedPath(await resolveGuardrailPaths(paths), note)).toBe(false);
  await listMemoryFolder(data, vault);
  expect(isGuardedPath(await resolveGuardrailPaths(paths), note)).toBe(true);
  expect(isGuardedPath(resolveGuardrailPathsSync(paths), note)).toBe(true);
  // The list, Git memory and notes set aside are protected as well.
  for (const child of ["memory-folders/c.json", "memory-git/a.md", "memory-quarantine/b.txt"])
    expect(isGuardedPath(resolveGuardrailPathsSync(paths), path.join(data, child))).toBe(true);
  // The rest of the vault stays the owner's to share.
  expect(isGuardedPath(resolveGuardrailPathsSync(paths), path.join(root, "other.md"))).toBe(false);
});

it("leaves a folder alone that was only looked at, and keeps every folder in use", async () => {
  const [first, second, looked] = [
    await folder("first"),
    await folder("second"),
    await folder("looked", false),
  ];
  await Promise.all([first, looked, second, first].map((each) => listMemoryFolder(data, each)));
  const resolved = resolveGuardrailPathsSync(guard());
  expect(resolved).toEqual(expect.arrayContaining([first, second]));
  expect(resolved).not.toContain(looked);
  // Nothing but one complete list for each folder is left behind.
  const lists = await readdir(path.join(data, "memory-folders"));
  expect(lists.filter((name) => /^[0-9a-f]{64}\.json$/.test(name))).toHaveLength(3);
  expect(lists).toHaveLength(3);
});

it("refuses commands while a list is damaged, and keeps the other folders", async () => {
  const [vault, other] = [await folder("vault"), await folder("other")];
  await listMemoryFolder(data, vault);
  const [file] = await readdir(path.join(data, "memory-folders"));
  await listMemoryFolder(data, other);
  for (const damaged of ["{", "{}", '[{"hostPath":"relative"}]', "[null]"]) {
    await writeFile(path.join(data, "memory-folders", file!), damaged);
    // The use of another folder does not hide the damage.
    await listMemoryFolder(data, other);
    await expect(resolveGuardrailPaths(guard())).rejects.toThrow();
    expect(() => resolveGuardrailPathsSync(guard())).toThrow();
  }
  await listMemoryFolder(data, vault);
  expect(resolveGuardrailPathsSync(guard())).toEqual(expect.arrayContaining([vault, other]));
});

it("respects the desktop app's list for its containers", async () => {
  const vault = await folder("vault");
  const list = path.join(root, "memory-folders.json");
  expect(resolveGuardrailPathsSync([list])).toEqual([list]);
  await writeFile(list, JSON.stringify([{ spaceId: "a", hostPath: vault, internalPath: "/b" }]));
  expect(resolveGuardrailPathsSync([list])).toEqual([list, vault]);
});
