import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, opendir, readlink } from "node:fs/promises";
import path from "node:path";

const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function hasPermissions(stat: Stats, uid: number, gid: number, required: number): boolean {
  const shift = stat.uid === uid ? 6 : stat.gid === gid ? 3 : 0;
  return ((stat.mode >> shift) & required) === required;
}

/**
 * A file passes when the user owns it, whatever its mode. Tools make their own files
 * read-only on purpose (git stores every object as 0444), and the owner can change the
 * mode again, so such a file is no sign that the home belongs to someone else.
 */
function fileUsableBy(stat: Stats, uid: number, gid: number): boolean {
  return stat.uid === uid || hasPermissions(stat, uid, gid, 0b010);
}

/**
 * The home itself must be fully writable. A folder below it also passes when the user
 * owns it and can list and enter it: tools lock their own folders too (a module cache,
 * for example), and the check has to be able to walk into them.
 */
function directoryUsableBy(stat: Stats, uid: number, gid: number, isRoot: boolean): boolean {
  if (hasPermissions(stat, uid, gid, 0b111)) return true;
  return !isRoot && stat.uid === uid && hasPermissions(stat, uid, gid, 0b101);
}

function isMissingOrNotDirectory(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR";
}

function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

async function resolveFdPath(fd: number): Promise<string> {
  return readlink(`/proc/self/fd/${fd}`);
}

async function assertFdBeneathRoot(handle: FileHandle, rootPath: string): Promise<void> {
  const currentPath = await resolveFdPath(handle.fd);
  if (!isPathInside(rootPath, currentPath)) {
    throw new Error(`computer home check escaped validated root ${rootPath}; saw ${currentPath}`);
  }
}

/** File metadata says the computer's user cannot write an entry of the home. */
class HomeNotWritableError extends Error {}

function writabilityError(target: string, root: string, uid: number, gid: number): Error {
  return new HomeNotWritableError(
    `computer home entry ${target} is not writable by uid ${uid}; run sudo chown -R ${uid}:${gid} ${JSON.stringify(root)} or use Compose data-init`,
  );
}

/** Pathname walk for non-Linux hosts without /proc/self/fd containment. */
async function assertWritableEntry(
  target: string,
  root: string,
  uid: number,
  gid: number,
  isRoot = false,
): Promise<void> {
  let stat: Stats;
  try {
    stat = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !isRoot) return;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`computer home ${root} does not exist`);
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    if (isRoot) throw new Error(`computer home ${root} must not be a symbolic link`);
    return;
  }
  if (isRoot && !stat.isDirectory()) {
    throw new Error(`computer home ${root} must be a directory`);
  }

  const usable = stat.isDirectory()
    ? directoryUsableBy(stat, uid, gid, isRoot)
    : fileUsableBy(stat, uid, gid);
  if (!usable) {
    throw writabilityError(target, root, uid, gid);
  }
  if (!stat.isDirectory()) return;

  const directory = await opendir(target);
  for await (const entry of directory) {
    await assertWritableEntry(path.join(target, entry.name), root, uid, gid);
  }
}

async function assertWritableDirectory(
  handle: FileHandle,
  rootPath: string,
  root: string,
  uid: number,
  gid: number,
  isRoot = false,
): Promise<void> {
  await assertFdBeneathRoot(handle, rootPath);
  const stat = await handle.stat();
  const displayPath = await resolveFdPath(handle.fd);
  if (!directoryUsableBy(stat, uid, gid, isRoot)) {
    throw writabilityError(displayPath, root, uid, gid);
  }

  const descriptorPath = `/proc/self/fd/${handle.fd}`;
  const directory = await opendir(descriptorPath);
  for await (const entry of directory) {
    const childPath = path.join(descriptorPath, entry.name);
    let childDir: FileHandle | undefined;
    try {
      childDir = await open(childPath, DIRECTORY_OPEN_FLAGS);
    } catch (error) {
      if (!isMissingOrNotDirectory(error)) throw error;
    }
    if (childDir) {
      try {
        await assertFdBeneathRoot(childDir, rootPath);
        await assertWritableDirectory(childDir, rootPath, root, uid, gid);
      } finally {
        await childDir.close();
      }
      continue;
    }

    let childStat: Stats;
    try {
      childStat = await lstat(childPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (childStat.isSymbolicLink()) continue;
    if (childStat.isDirectory()) {
      throw new Error(`computer home ${root} changed during validation; retry the request`);
    }
    if (!fileUsableBy(childStat, uid, gid)) {
      throw writabilityError(path.join(displayPath, entry.name), root, uid, gid);
    }
  }

  await assertFdBeneathRoot(handle, rootPath);
}

async function assertWritableLinux(root: string, uid: number, gid: number): Promise<void> {
  let rootStat: Stats;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`computer home ${root} does not exist`);
    }
    throw error;
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`computer home ${root} must not be a symbolic link`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`computer home ${root} must be a directory`);
  }

  let handle: FileHandle;
  try {
    handle = await open(root, DIRECTORY_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`computer home ${root} does not exist`);
    if (code === "ELOOP") throw new Error(`computer home ${root} must not be a symbolic link`);
    if (code === "ENOTDIR") throw new Error(`computer home ${root} must be a directory`);
    throw error;
  }
  try {
    const rootPath = await resolveFdPath(handle.fd);
    await assertWritableDirectory(handle, rootPath, root, uid, gid, true);
  } finally {
    await handle.close();
  }
}

/**
 * Walks the home as the computer's own user and asks the kernel what that user may
 * use. Symbolic links are skipped and nothing is created or changed. Exits 0 when every
 * entry passes the same rules as the metadata walk.
 *
 * On a folder shared from macOS or Windows this user appears as the owner of every
 * entry, so the ownership rules pass everything there and only access itself decides.
 */
const PROBE_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
const check = (target, isRoot) => {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) {
    // The user's own read-only file is fine; see fileUsableBy.
    if (stat.uid === process.getuid()) return;
    return fs.accessSync(target, fs.constants.W_OK);
  }
  // The user's own folder below the home only has to be listable; see directoryUsableBy.
  const own = !isRoot && stat.uid === process.getuid();
  fs.accessSync(target, fs.constants.R_OK | fs.constants.X_OK | (own ? 0 : fs.constants.W_OK));
  for (const name of fs.readdirSync(target)) walk(path.join(target, name));
};
// A running computer may delete an entry between the listing and the check.
const walk = (target) => {
  try {
    check(target);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};
try {
  const root = process.argv[1];
  if (!fs.lstatSync(root).isDirectory()) process.exit(1);
  check(root, true);
} catch {
  process.exit(1);
}
`;

/** Whether `uid:gid` can really write everything under `root`. Needs a root caller. */
export type HomeWriteProbe = (root: string, uid: number, gid: number) => Promise<boolean>;

const probeAsComputerUser: HomeWriteProbe = (root, uid, gid) =>
  new Promise((resolve) => {
    try {
      // Without the capability to change user, spawn throws here; the home stays refused.
      const child = spawn(process.execPath, ["-e", PROBE_SOURCE, root], {
        uid,
        gid,
        env: {},
        stdio: "ignore",
      });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });

/**
 * Validate without privileged mutation before a computer receives the home bind mount.
 *
 * Ownership is read from file metadata first. Folders shared from a macOS or Windows
 * host report the reading process as the owner of everything, so a root supervisor sees
 * root-owned files that the computer's user can in fact write. When the metadata check
 * fails and the supervisor is root, the same question is asked as that user. A home the
 * user truly cannot write still fails.
 */
export async function assertComputerHomeWritable(
  root: string,
  uid: number,
  gid: number,
  probe: HomeWriteProbe = probeAsComputerUser,
  supervisorUid: number | undefined = process.getuid?.(),
): Promise<void> {
  try {
    if (process.platform === "linux") {
      await assertWritableLinux(root, uid, gid);
      return;
    }
    await assertWritableEntry(root, root, uid, gid, true);
  } catch (error) {
    if (!(error instanceof HomeNotWritableError) || supervisorUid !== 0 || uid === 0) throw error;
    if (!(await probe(root, uid, gid))) throw error;
  }
}

/** Exported for regression coverage of the moved-directory escape check. */
export async function assertOpenedDirectoryBeneathRoot(
  handle: FileHandle,
  rootPath: string,
): Promise<void> {
  await assertFdBeneathRoot(handle, rootPath);
}
