import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalAgentHomeStore } from "./home.js";

const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "workspace",
  userId: "user",
  signal: new AbortController().signal,
};
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "ardurbot-home-"));
  dirs.push(root);
  const store = new LocalAgentHomeStore(root);
  const home = store.pathFor("bot-1");
  await mkdir(home, { recursive: true });
  return { root, store, home };
}

describe("LocalAgentHomeStore export cancellation", () => {
  it("survives a download cancelled while a file was being opened", async () => {
    // The API process died this way on 2026-09-29: the cancel arrived after the loop's
    // check and before the file's stream was created. A stream created under a signal
    // that is already aborted destroys itself with an error nobody listens to, and Node
    // takes the whole process down. The exclude callback runs exactly in that window.
    const { store, home } = await fixture();
    await writeFile(path.join(home, "a.txt"), "first");
    await writeFile(path.join(home, "b.txt"), "second");
    const controller = new AbortController();
    const files = store
      .streamHome("bot-1", { ...context, signal: controller.signal }, (file) => {
        if (file === "b.txt") controller.abort();
        return false;
      })
      [Symbol.asyncIterator]();
    const first = await files.next();
    expect(first.done).toBe(false);
    const chunks: Buffer[] = [];
    for await (const chunk of first.value!.content) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe("first");
    await expect(files.next()).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe("LocalAgentHomeStore path containment", () => {
  it.skipIf(process.platform === "win32")(
    "streams regular files beside a listening Unix socket",
    async () => {
      const { store, home } = await fixture();
      await writeFile(path.join(home, "regular.txt"), "exported");
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path.join(home, "worker.sock"), resolve);
      });
      try {
        const files = [];
        for await (const file of store.streamHome("bot-1", context, () => false)) {
          const chunks: Uint8Array[] = [];
          for await (const chunk of file.content) chunks.push(chunk);
          files.push({ path: file.path, content: Buffer.concat(chunks).toString() });
        }
        expect(files).toEqual([{ path: "regular.txt", content: "exported" }]);
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
  it("keeps revision metadata external without reserving a workspace file name", async () => {
    const { root, store } = await fixture();
    const source = path.join(root, "checkpoint-source");
    await mkdir(source);
    await writeFile(path.join(source, "result.txt"), "durable");
    await writeFile(path.join(source, ".revision"), "belongs to the user");

    const revision = await store.commit("bot-1", source, context);
    const exported = [];
    for await (const file of store.exportHome("bot-1", context)) exported.push(file.path);

    expect(revision).toMatch(/^rev-/);
    expect(store.describe().capabilities.revisions).toBe(false);
    expect(exported.sort()).toEqual([".revision", "result.txt"]);
  });

  it("rejects lexical traversal and sibling-prefix paths", async () => {
    const { store } = await fixture();
    await expect(store.readFile("bot-1", "../../homes-other/secret", context)).rejects.toThrow(
      /escapes|invalid/i,
    );
  });

  it("rejects oversized reads before loading their contents", async () => {
    const { store, home } = await fixture();
    await writeFile(path.join(home, "large.txt"), "12345");

    await expect(store.readFile("bot-1", "large.txt", context, { maxBytes: 4 })).rejects.toThrow(
      /exceeds 4 bytes/,
    );
  });

  it("allows symlinks whose resolved target stays inside the bot home", async () => {
    const { store, home } = await fixture();
    await writeFile(path.join(home, "target.txt"), "before");
    await symlink("target.txt", path.join(home, "link.txt"));

    expect(await store.readFile("bot-1", "link.txt", context)).toBe("before");
    await store.writeFile("bot-1", "link.txt", "after", context);
    expect(await readFile(path.join(home, "target.txt"), "utf8")).toBe("after");
  });

  it("allows directory symlinks that remain inside the bot home", async () => {
    const { store, home } = await fixture();
    await mkdir(path.join(home, "target-dir"));
    await symlink(path.join(home, "target-dir"), path.join(home, "linked-dir"), "junction");

    await store.writeFile("bot-1", "linked-dir/result.txt", "safe", context);
    expect(await readFile(path.join(home, "target-dir", "result.txt"), "utf8")).toBe("safe");
    expect(await store.list("bot-1", "linked-dir", context)).toEqual([
      { path: "linked-dir/result.txt", kind: "file", size: 4 },
    ]);
  });

  it("rejects reads and writes through symlinks outside the bot home", async () => {
    const { root, store, home } = await fixture();
    const outside = path.join(root, "outside.txt");
    await writeFile(outside, "secret");
    await symlink(outside, path.join(home, "escape.txt"));

    await expect(store.readFile("bot-1", "escape.txt", context)).rejects.toThrow(/escapes/i);
    await expect(store.writeFile("bot-1", "escape.txt", "changed", context)).rejects.toThrow(
      /escapes/i,
    );
    expect(await readFile(outside, "utf8")).toBe("secret");
  });

  it("does not create directories through an external symlink", async () => {
    const { root, store, home } = await fixture();
    const outside = path.join(root, "outside-dir");
    await mkdir(outside);
    await symlink(outside, path.join(home, "escape-dir"), "junction");

    await expect(
      store.writeFile("bot-1", "escape-dir/new/result.txt", "changed", context),
    ).rejects.toThrow(/escapes/i);
    await expect(readFile(path.join(outside, "new", "result.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("hides external symlinks from listings and exports", async () => {
    const { root, store, home } = await fixture();
    await writeFile(path.join(home, "safe.txt"), "safe");
    await symlink(path.join(root, "outside"), path.join(home, "external"));
    await writeFile(path.join(root, "outside"), "secret");

    expect(await store.list("bot-1", "", context)).toEqual([
      { path: "safe.txt", kind: "file", size: 4 },
    ]);
    const exported = [];
    for await (const file of store.exportHome("bot-1", context)) exported.push(file.path);
    expect(exported).toEqual(["safe.txt"]);
    const streamed = [];
    for await (const file of store.streamHome("bot-1", context, () => false)) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of file.content) chunks.push(chunk);
      streamed.push({ path: file.path, content: Buffer.concat(chunks).toString() });
    }
    expect(streamed).toEqual([{ path: "safe.txt", content: "safe" }]);
  });

  it("reads no other file when only some are wanted", async () => {
    const { store, home } = await fixture();
    await mkdir(path.join(home, "notes"));
    await writeFile(path.join(home, "notes/tea.txt"), "five minutes");
    await writeFile(path.join(home, "large.bin"), "large");
    // Reading this one would fail the export.
    await chmod(path.join(home, "large.bin"), 0o000);

    const files = [];
    for await (const file of store.exportHome("bot-1", context, new Set(["notes/tea.txt"])))
      files.push({ path: file.path, content: Buffer.from(file.content).toString() });
    expect(files).toEqual([{ path: "notes/tea.txt", content: "five minutes" }]);
  });

  it("does not export excluded cache contents through an in-home symlink", async () => {
    const { store, home } = await fixture();
    await mkdir(path.join(home, ".cache"));
    await writeFile(path.join(home, ".cache/data"), "cache");
    await symlink(".cache/data", path.join(home, "alias"));
    const paths = [];
    for await (const file of store.streamHome(
      "bot-1",
      context,
      (path) => path === ".cache" || path.startsWith(".cache/"),
    ))
      paths.push(file.path);
    expect(paths).toEqual([]);
  });

  it("exports and copies internal links, bytes, empty directories, and file modes", async () => {
    const { root, store, home } = await fixture();
    const bytes = Buffer.from([0, 255, 127, 10]);
    await mkdir(path.join(home, "nested/empty"), { recursive: true });
    await writeFile(path.join(home, "nested/run"), bytes);
    await chmod(path.join(home, "nested/run"), 0o750);
    await symlink("nested/run", path.join(home, "linked"));
    await symlink(home, path.join(home, "nested/loop"), "junction");

    const files = [];
    for await (const file of store.exportHome("bot-1", context)) files.push(file);
    expect(files.map((file) => file.path).sort()).toEqual(["linked", "nested/run"]);
    for (const file of files) {
      expect(Buffer.from(file.content)).toEqual(bytes);
      if (process.platform !== "win32") expect(file.executable).toBe(true);
    }
    const dest = path.join(root, "checkout");
    await store.checkout("bot-1", dest, context);
    expect(await readFile(path.join(dest, "linked"))).toEqual(bytes);
    expect((await stat(path.join(dest, "nested/empty"))).isDirectory()).toBe(true);
    if (process.platform !== "win32") {
      expect((await stat(path.join(dest, "nested/run"))).mode & 0o777).toBe(0o750);
    }
    await store.commit("bot-2", dest, context);
    expect(await readFile(path.join(store.pathFor("bot-2"), "nested/run"))).toEqual(bytes);
  });
});

it("previews a stopped computer home with bounded UTF-8 reads and explicit binary detection", async () => {
  const { store, home } = await fixture();
  await writeFile(path.join(home, "large.txt"), "abcdef");
  expect(await store.readFile("bot-1", "large.txt", context, { maxBytes: 4, preview: true })).toBe(
    "abcd",
  );
  await writeFile(path.join(home, "binary.bin"), Buffer.from([255, 254, 1]));
  await expect(
    store.readFile("bot-1", "binary.bin", context, { maxBytes: 4, preview: true }),
  ).rejects.toThrow("Binary file");
});
