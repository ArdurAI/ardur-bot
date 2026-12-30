import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PrismaClient } from "@ardurbot/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownerFolders } from "./owner-folders.js";

let folder: string;
let env: NodeJS.ProcessEnv;
beforeEach(async () => {
  vi.stubEnv("ARDURBOT_HOST_BRIDGE", "");
  folder = await mkdtemp(path.join(tmpdir(), "owner-folders-"));
  env = { ARDURBOT_HOST_ROOTS_FILE: path.join(folder, "folders.json") };
  await writeFile(env.ARDURBOT_HOST_ROOTS_FILE!, JSON.stringify(["/fixture/tea"]));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});
function database(options: { paired?: string; users?: string[] } = {}) {
  return {
    hostRegistration: {
      findUnique: vi.fn(async () =>
        options.paired ? { userId: options.paired, hostRoots: ["/fixture/paired"] } : null,
      ),
    },
    user: { findMany: vi.fn(async () => (options.users ?? ["owner"]).map((id) => ({ id }))) },
  } as unknown as PrismaClient;
}

it("reads the app's own list, and sees a folder added later", async () => {
  const prisma = database();
  expect(await ownerFolders(prisma, "owner", env)).toEqual(["/fixture/tea"]);
  await writeFile(env.ARDURBOT_HOST_ROOTS_FILE!, JSON.stringify(["/fixture/tea", "/fixture/cups"]));
  expect(await ownerFolders(prisma, "owner", env)).toEqual(["/fixture/tea", "/fixture/cups"]);
});

it("uses a paired computer's folders, for its owner only", async () => {
  expect(await ownerFolders(database({ paired: "owner" }), "owner", env)).toEqual([
    "/fixture/paired",
  ]);
  expect(await ownerFolders(database({ paired: "someone" }), "owner", env)).toEqual([]);
});

it("gives no folders to another person, or to a server without a list", async () => {
  expect(await ownerFolders(database({ users: ["owner", "guest"] }), "guest", env)).toEqual([]);
  expect(await ownerFolders(database(), "guest", env)).toEqual([]);
  expect(await ownerFolders(database(), "owner", {})).toEqual([]);
});
