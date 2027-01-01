import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BundleFile } from "@ardurbot/contracts/bundles/files";
import { writeBundleFiles } from "@ardurbot/contracts/bundles/files";
import { memoryServiceFixture } from "@ardurbot/testkit/memory-fakes";
import { afterEach, beforeEach, expect, it } from "vitest";
import { filesOfSkill, listSkillFiles, readSkillFile, skillFilesFolder } from "./skill-files.js";
import { skillReadFromTool } from "./skill-tools.js";

const owner = { spaceId: "ws-1", userId: "user-1" };
const file = (name: string, text: string | Uint8Array = name) => ({
  path: name,
  bytes: Buffer.from(text),
});
const recipe = (name: string) => `---\nname: ${name}\ndescription: How to\n---\n\nSee more.md.\n`;
const BUNDLE = [
  file("tea/SKILL.md", recipe("tea")),
  file("tea/more.md", "Seventy degrees."),
  file("tea/scripts/brew.sh"),
  file("tea/.env", "WORD=oolong"),
  file("tea/.cache/kept.txt"),
  file("tea/server.PEM"),
  file("tea/cups/SKILL.md", recipe("cups")),
  file("tea/cups/sizes.md"),
  file("readme.md"),
];

let dataDir: string;
const store = async (id: string, files: BundleFile[]) => {
  const folder = skillFilesFolder(dataDir, owner, id);
  await mkdir(path.dirname(folder), { recursive: true });
  await writeBundleFiles(folder, files);
};
beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ardurbot-skill-files-"));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

it("keeps the files of one skill, without hidden ones, keys and those of a skill inside", () => {
  const names = (document: string) => filesOfSkill(BUNDLE, document).map((entry) => entry.path);
  expect(names("tea/SKILL.md")).toEqual(["SKILL.md", "more.md", "scripts/brew.sh"]);
  expect(names("tea/cups/SKILL.md")).toEqual(["SKILL.md", "sizes.md"]);
  expect(filesOfSkill([file("SKILL.md"), file("./more.md")], "SKILL.md")).toHaveLength(2);
  expect(filesOfSkill([file("./SKILL.md"), file("more.md")], "./SKILL.md")).toHaveLength(2);
  const below = [file(".tools/tea/SKILL.md"), file(".tools/tea/more.md")];
  expect(filesOfSkill(below, ".tools/tea/SKILL.md")).toHaveLength(2);
});

it("lists and reads only what came with the skill", async () => {
  const picture = file("tea/cup.png", new Uint8Array([255, 0]));
  const accent = file("tea/wa\u0308rme.md", "Warm.");
  await store("one", filesOfSkill([...BUNDLE, picture, accent], "tea/SKILL.md"));
  const tea = { name: "renamed tea", bundleId: "one" };
  expect(await listSkillFiles(dataDir, owner, tea)).toEqual({
    files: ["cup.png", "more.md", "scripts/brew.sh", "wa\u0308rme.md"],
  });
  const read = (name: string) => readSkillFile(dataDir, owner, tea, name);
  expect(await read("./more.md")).toEqual({ content: "Seventy degrees." });
  expect(await read("w\u00e4rme.md")).toEqual({ content: "Warm." });
  expect(await read("cup.png")).toEqual({ error: "This file is too large or not a text file." });
  const refused = ["SKILL.md", ".env", "scripts", "scripts/../more.md", "../one/more.md"];
  for (const name of [...refused, path.join(dataDir, "more.md")])
    expect(await read(name)).toEqual({ error: "This skill has no such file." });
  expect(await listSkillFiles(dataDir, { ...owner, userId: "user-2" }, tea)).toEqual({});
  expect(await listSkillFiles(dataDir, owner, { name: "tea" })).toEqual({});
});

it("tells the skills of an older import apart by their names", async () => {
  await store("old", BUNDLE);
  const list = (name: string) => listSkillFiles(dataDir, owner, { name, bundleId: "old" });
  expect(await list("tea")).toEqual({ files: ["more.md", "scripts/brew.sh"] });
  expect(await list("cups")).toEqual({ files: ["sizes.md"] });
  expect(await list("renamed")).toEqual({});
});

it("says how many names did not fit", async () => {
  const many = Array.from({ length: 1000 }, (_, cup) => file(`${cup}.md`));
  await store("one", [file("SKILL.md"), ...many]);
  const list = await listSkillFiles(dataDir, owner, { name: "tea", bundleId: "one" });
  expect(JSON.stringify(list.files).length).toBeLessThanOrEqual(4_001);
  expect(list.files!.length + list.moreFiles!).toBe(1000);
});

it("names the files with the recipe, and reads long texts in parts", async () => {
  const long = Array.from({ length: 3000 }, (_, line) => `Cup ${line}`).join("\n");
  const text = `${recipe("tea")}${long}`;
  await store("one", [file("SKILL.md", text), file("more.md", long)]);
  const row = {
    id: "skill-1",
    ...owner,
    name: "tea",
    description: "How to",
    content: text,
    source: "user",
    origin: "user",
    bundleId: "one",
  };
  const prisma = {
    agentSkill: { findMany: async () => [row], updateMany: async () => ({ count: 1 }) },
  } as never;
  const { service } = memoryServiceFixture(owner);
  const ask = (input: { file?: string; offset?: number }) =>
    skillReadFromTool(prisma, owner, { name: "tea", ...input }, service, dataDir);
  expect(await ask({})).toMatchObject({ files: ["more.md"], truncated: true });

  const readAll = async (input: { file?: string }) => {
    let all = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const part = await ask({ ...input, offset });
      expect(JSON.stringify(part).length).toBeLessThanOrEqual(12_000);
      expect(String(part.content).length).toBeLessThan(long.length);
      all += part.content;
      offset = part.nextOffset as number | undefined;
    }
    return all;
  };
  expect(await readAll({ file: "more.md" })).toBe(long);
  expect((await readAll({})).trim()).toBe(text.trim());
});
