import type { AdapterContext, ComputerRef } from "@ardurbot/adapter-kit";
import { expect, it, vi } from "vitest";
import { FakeSandboxProvider } from "./fake-sandbox.js";
import { fileToolProblem } from "./file-tool-problem.js";

const context: AdapterContext = {
  operationId: "files",
  traceId: "files",
  spaceId: "space",
  userId: "user",
  signal: new AbortController().signal,
};

async function computerWith(...files: string[]) {
  const sandbox = new FakeSandboxProvider();
  const computer: ComputerRef = await sandbox.provision({ botId: "bot", homePath: "" }, context);
  for (const path of files)
    await sandbox.writeFile(computer, { path, content: new Uint8Array(3) }, context);
  return { sandbox, computer };
}

it("keeps the original error when what was asked for is there", async () => {
  const { sandbox, computer } = await computerWith("tea/green.txt");
  expect(
    await fileToolProblem(sandbox, computer, "tea/green.txt", "green.txt", "file", context),
  ).toBeNull();
  expect(await fileToolProblem(sandbox, computer, "tea/", "tea/", "folder", context)).toBeNull();
});

it("finds a name that the disk keeps in its other Unicode form", async () => {
  const { sandbox, computer } = await computerWith("März".normalize("NFD"));
  expect(
    await fileToolProblem(sandbox, computer, "März".normalize("NFC"), "März", "file", context),
  ).toBeNull();
});

it("does not call a file missing when the computer cannot be asked", async () => {
  const { sandbox, computer } = await computerWith("tea/green.txt");
  const list = vi.spyOn(sandbox, "listFiles").mockRejectedValue(new Error("not reachable"));
  expect(
    await fileToolProblem(sandbox, computer, "a/b/c.txt", "c.txt", "file", context),
  ).toBeNull();
  // It looks at each folder above once, then gives up.
  expect(list.mock.calls.map((call) => call[1])).toEqual(["a/b", "a", ""]);
});

it("asks nothing more after a stop", async () => {
  const { sandbox, computer } = await computerWith();
  const list = vi.spyOn(sandbox, "listFiles");
  const stopped = { ...context, signal: AbortSignal.abort() };
  expect(await fileToolProblem(sandbox, computer, "a.txt", "a.txt", "file", stopped)).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it("knows that the bot's own folder is a folder", async () => {
  const { sandbox, computer } = await computerWith("tea/green.txt");
  expect(await fileToolProblem(sandbox, computer, "", ".", "file", context)).toEqual({
    found: true,
    message: ". is a folder, not a file.",
  });
  expect(await fileToolProblem(sandbox, computer, "", "", "folder", context)).toBeNull();
});

it("says nothing about a path outside the bot's folder", async () => {
  const { sandbox, computer } = await computerWith("tea/green.txt");
  const list = vi.spyOn(sandbox, "listFiles");
  for (const path of ["../../outside.txt", "..", "tea/../../outside.txt"])
    expect(await fileToolProblem(sandbox, computer, path, path, "file", context)).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it("does not guess what a backslash means", async () => {
  const { sandbox, computer } = await computerWith("tea/green.txt");
  expect(
    await fileToolProblem(sandbox, computer, "C:\\tea", "C:\\tea", "file", context),
  ).toBeNull();
  vi.spyOn(sandbox, "listFiles").mockResolvedValue([
    { path: "C:\\tea\\cups", kind: "dir", size: 0 },
  ]);
  expect(
    await fileToolProblem(sandbox, computer, "C:/tea/cups", "C:/tea/cups", "file", context),
  ).toBeNull();
});
