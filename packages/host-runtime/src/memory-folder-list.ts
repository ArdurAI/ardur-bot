import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { holdsMemory, MEMORY_FOLDER_LIST, readMemoryFolderList } from "./host-guardrails.js";

let last: Promise<void> = Promise.resolve();

/**
 * Puts a memory folder on the list that keeps bots' commands out of it. Call it before the folder
 * is read or written. The API and the worker share the list; should both write it at the same
 * moment, the entry that was lost is back at that folder's next use.
 */
export function listMemoryFolder(dataDir: string, folder: string): Promise<void> {
  const added = last.then(() => add(path.join(path.resolve(dataDir), MEMORY_FOLDER_LIST), folder));
  last = added.catch(() => undefined);
  return added;
}

async function add(file: string, folder: string): Promise<void> {
  let listed: string[];
  try {
    listed = readMemoryFolderList(file);
  } catch {
    // A damaged list stops every command, so it is written anew. Other folders come back with use.
    listed = [];
  }
  if (listed.includes(folder)) return;
  const folders = [...listed.filter(holdsMemory), folder];
  const temporary = `${file}.${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(folders.map((hostPath) => ({ hostPath }))), {
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, file);
}
