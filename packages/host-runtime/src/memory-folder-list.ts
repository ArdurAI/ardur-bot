import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { MEMORY_FOLDER_LISTS } from "./host-guardrails.js";

/**
 * Puts a memory folder on the list that keeps bots' commands out of it. Call it before the folder
 * is read or written. Each folder has its own file, which is written anew at every call: nothing
 * that another process adds is lost, and a damaged file mends itself at the folder's next use.
 */
export async function listMemoryFolder(dataDir: string, folder: string): Promise<void> {
  const lists = path.join(path.resolve(dataDir), MEMORY_FOLDER_LISTS);
  await mkdir(lists, { recursive: true, mode: 0o700 });
  const file = path.join(lists, `${createHash("sha256").update(folder).digest("hex")}.json`);
  // Commands read the lists at any moment, so a file appears only when it is complete.
  const temporary = `${file}.${randomUUID()}`;
  await writeFile(temporary, JSON.stringify([{ hostPath: folder }]), { flag: "wx", mode: 0o600 });
  await rename(temporary, file);
}
