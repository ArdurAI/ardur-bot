import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertComputerHomeWritable, assertOpenedDirectoryBeneathRoot } from "./home-ownership.js";

const roots: string[] = [];
const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("computer home ownership", () => {
  it("rejects a missing home instead of creating it as root", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-missing-"));
    roots.push(parent);

    await expect(
      assertComputerHomeWritable(path.join(parent, "missing"), 1000, 1000),
    ).rejects.toThrow(/does not exist/);
  });

  it("rejects a symlink as the home root", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-root-link-"));
    roots.push(parent);
    const outside = path.join(parent, "outside");
    const home = path.join(parent, "home");
    await mkdir(outside);
    await symlink(outside, home);

    await expect(assertComputerHomeWritable(home, 1000, 1000)).rejects.toThrow(/symbolic link/);
  });

  it("rejects a writable regular file as the home root", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-file-root-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    await writeFile(home, "{}");
    await chmod(home, 0o600);

    const stat = await lstat(home);
    await expect(assertComputerHomeWritable(home, stat.uid, stat.gid)).rejects.toThrow(
      /must be a directory/,
    );
  });

  it("rejects an existing entry that the host-run computer cannot write", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-writable-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const file = path.join(home, "profile.json");
    await mkdir(home);
    await chmod(home, 0o777);
    await writeFile(file, "{}");
    await chmod(file, 0o400);

    const stat = await lstat(home);
    await expect(assertComputerHomeWritable(home, stat.uid + 1, stat.gid + 1)).rejects.toThrow(
      /chown -R/,
    );
  });

  async function unwritableHome() {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-shared-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    await mkdir(home);
    await chmod(home, 0o755);
    const stat = await lstat(home);
    return { home, uid: stat.uid + 1, gid: stat.gid + 1 };
  }

  it("accepts a home whose metadata misleads a root supervisor when the user can write it", async () => {
    const { home, uid, gid } = await unwritableHome();
    const asked: Array<[string, number, number]> = [];
    await assertComputerHomeWritable(
      home,
      uid,
      gid,
      async (...args) => {
        asked.push(args);
        return true;
      },
      0,
    );
    expect(asked).toEqual([[home, uid, gid]]);
  });

  it("still rejects when the user cannot write the home", async () => {
    const { home, uid, gid } = await unwritableHome();
    await expect(assertComputerHomeWritable(home, uid, gid, async () => false, 0)).rejects.toThrow(
      /chown -R/,
    );
  });

  it("does not ask as the user when the supervisor is not root", async () => {
    const { home, uid, gid } = await unwritableHome();
    let asked = false;
    await expect(
      assertComputerHomeWritable(
        home,
        uid,
        gid,
        async () => {
          asked = true;
          return true;
        },
        1000,
      ),
    ).rejects.toThrow(/chown -R/);
    expect(asked).toBe(false);
  });

  it("does not ask as the user for a symlinked or missing home", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-shared-"));
    roots.push(parent);
    let asked = false;
    await expect(
      assertComputerHomeWritable(
        path.join(parent, "missing"),
        1000,
        1000,
        async () => {
          asked = true;
          return true;
        },
        0,
      ),
    ).rejects.toThrow(/does not exist/);
    expect(asked).toBe(false);
  });

  it("accepts the user's own read-only file, as git leaves its objects", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-owner-mode-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const objects = path.join(home, "project", ".git", "objects", "ab");
    const file = path.join(objects, "cdef");
    await mkdir(objects, { recursive: true });
    await writeFile(file, "object");
    await chmod(file, 0o444);

    const stat = await lstat(file);
    await expect(assertComputerHomeWritable(home, stat.uid, stat.gid)).resolves.toBeUndefined();
  });

  it("rejects a read-only file that belongs to someone else", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-owner-mode-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const file = path.join(home, "profile.json");
    await mkdir(home);
    await chmod(home, 0o777);
    await writeFile(file, "{}");
    await chmod(file, 0o444);

    const stat = await lstat(file);
    await expect(
      assertComputerHomeWritable(home, stat.uid + 1, stat.gid + 1, async () => false, 0),
    ).rejects.toThrow(/chown -R/);
  });

  async function homeWithFolder(mode: number) {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-owner-mode-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const folder = path.join(home, "cache", "module");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "file"), "x");
    await chmod(folder, mode);
    const stat = await lstat(folder);
    return { home, folder, uid: stat.uid, gid: stat.gid };
  }

  it("accepts the user's own read-only folder below the home, as a module cache leaves them", async () => {
    const { home, folder, uid, gid } = await homeWithFolder(0o555);
    try {
      await expect(assertComputerHomeWritable(home, uid, gid)).resolves.toBeUndefined();
    } finally {
      await chmod(folder, 0o700);
    }
  });

  it("rejects the user's own folder that cannot be entered", async () => {
    const { home, folder, uid, gid } = await homeWithFolder(0o600);
    try {
      await expect(assertComputerHomeWritable(home, uid, gid)).rejects.toThrow(/chown -R/);
    } finally {
      await chmod(folder, 0o700);
    }
  });

  it("rejects a read-only home itself", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-owner-mode-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    await mkdir(home);
    await chmod(home, 0o555);
    const stat = await lstat(home);
    try {
      await expect(assertComputerHomeWritable(home, stat.uid, stat.gid)).rejects.toThrow(
        /chown -R/,
      );
    } finally {
      await chmod(home, 0o700);
    }
  });

  it("rejects someone else's read-only folder below the home", async () => {
    const { home, folder, uid, gid } = await homeWithFolder(0o555);
    try {
      await expect(
        assertComputerHomeWritable(home, uid + 1, gid + 1, async () => false, 0),
      ).rejects.toThrow(/chown -R/);
    } finally {
      await chmod(folder, 0o700);
    }
  });

  it("does not follow symlinks while checking host-run compatibility", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-writable-link-"));
    roots.push(parent);
    const home = path.join(parent, "home");
    const outside = path.join(parent, "outside");
    await mkdir(home);
    await writeFile(outside, "outside");
    await chmod(outside, 0o400);
    await symlink(outside, path.join(home, "link"));

    const stat = await lstat(home);
    await expect(assertComputerHomeWritable(home, stat.uid, stat.gid)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform !== "linux")(
    "rejects an opened directory that was moved outside the home",
    async () => {
      const parent = await mkdtemp(path.join(tmpdir(), "ardurbot-home-moved-"));
      roots.push(parent);
      const home = path.join(parent, "home");
      const outside = path.join(parent, "outside");
      const child = path.join(home, "nested");
      await mkdir(child, { recursive: true });
      await mkdir(outside, { recursive: true });
      const handle = await open(child, DIRECTORY_OPEN_FLAGS);
      try {
        await rename(child, path.join(outside, "nested"));
        await expect(assertOpenedDirectoryBeneathRoot(handle, home)).rejects.toThrow(
          /escaped validated root/,
        );
      } finally {
        await handle.close();
      }
    },
  );
});
