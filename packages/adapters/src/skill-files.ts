import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import type { BundleFile } from "@ardurbot/contracts/bundles/files";
import { DOCUMENT_MAX_BYTES } from "@ardurbot/contracts/bundles/files";
import { parseSkillMd } from "@ardurbot/core";
import { getLogger } from "@ardurbot/logging";

type Owner = { spaceId: string; userId: string };
type Skill = { name: string; bundleId?: string | null };

/** The names go into the model's context together with the skill. */
const NAMES_MAX_CHARS = 4000;
const DOCUMENT = "SKILL.md";

/** Where the server keeps the files of a skill from an import or from a plugin. */
export function skillFilesFolder(dataDir: string, owner: Owner, bundleId: string) {
  const person = createHash("sha256").update(`${owner.spaceId}:${owner.userId}`).digest("hex");
  return path.join(dataDir, "skill-bundles", person, bundleId);
}

/**
 * The names below the folder of this SKILL.md, seen from there. Another skill inside keeps its own
 * files. Hidden ones, such as .env, belong to nobody.
 */
function namesOfSkill(names: string[], document: string) {
  const folder = document.slice(0, -DOCUMENT.length);
  const inside = names
    .filter((name) => name.startsWith(folder))
    .map((name) => name.slice(folder.length));
  const others = inside
    .filter((name) => name.endsWith(`/${DOCUMENT}`))
    .map((name) => name.slice(0, -DOCUMENT.length));
  return inside.filter(
    (name) =>
      !name.split("/").some((part) => part.startsWith(".")) &&
      !others.some((other) => name.startsWith(other)),
  );
}

/** The files of one skill of a bundle, with its SKILL.md at the top. */
export function filesOfSkill(files: BundleFile[], document: string): BundleFile[] {
  const folder = document.slice(0, -DOCUMENT.length);
  const names = new Set(
    namesOfSkill(
      files.map((file) => file.path),
      document,
    ),
  );
  return files
    .filter((file) => file.path.startsWith(folder) && names.has(file.path.slice(folder.length)))
    .map((file) => ({ ...file, path: file.path.slice(folder.length) }));
}

/** Undefined for a file that is too large or no text. */
async function readText(filename: string) {
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > DOCUMENT_MAX_BYTES) return undefined;
    const bytes = await handle.readFile();
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  } finally {
    await handle.close();
  }
}

async function storedFiles(dataDir: string, owner: Owner, skill: Skill) {
  if (!skill.bundleId) return undefined;
  const root = skillFilesFolder(dataDir, owner, skill.bundleId);
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .map((name) => name.split(path.sep).join("/"));
  const documents = files.filter((name) => name === DOCUMENT || name.endsWith(`/${DOCUMENT}`));
  let document = documents.length === 1 ? documents[0] : undefined;
  // Imports used to keep all their skills in one folder. Only the name tells them apart.
  for (const name of documents.length > 1 ? documents : []) {
    const parsed = parseSkillMd((await readText(path.join(root, name))) ?? "");
    if (!("error" in parsed) && parsed.name === skill.name) document = name;
  }
  if (!document) return undefined;
  const names = namesOfSkill(files, document).filter((name) => name !== DOCUMENT);
  return { folder: path.join(root, path.dirname(document)), names: names.sort() };
}

/** The files that came with a skill, without its SKILL.md, and how many did not fit. */
export async function listSkillFiles(
  dataDir: string,
  owner: Owner,
  skill: Skill,
): Promise<{ files?: string[]; moreFiles?: number }> {
  // The recipe is worth reading even when the disk does not give the names.
  const stored = await storedFiles(dataDir, owner, skill).catch((error: unknown) => {
    getLogger().error("skill files could not be listed", error);
    return undefined;
  });
  if (!stored?.names.length) return {};
  let size = 0;
  const files = stored.names.filter((name) => {
    size += JSON.stringify(name).length + 1;
    return size <= NAMES_MAX_CHARS;
  });
  const moreFiles = stored.names.length - files.length;
  return moreFiles ? { files, moreFiles } : { files };
}

/** The text of one of these files. Only a name that is stored with the skill opens a file. */
export async function readSkillFile(
  dataDir: string,
  owner: Owner,
  skill: Skill,
  file: string,
): Promise<{ content: string } | { error: string }> {
  const stored = await storedFiles(dataDir, owner, skill);
  const name = stored?.names.find((entry) => entry === file.replace(/^\.\//, ""));
  if (!stored || !name) return { error: "This skill has no such file." };
  const content = await readText(path.join(stored.folder, name));
  if (content === undefined) return { error: "This file is too large or not a text file." };
  return { content };
}
