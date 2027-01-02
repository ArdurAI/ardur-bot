import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { spawnNative, stopNative } from "./runtimes/native-process.js";

afterEach(() => vi.resetModules());

it.skipIf(process.platform === "win32")(
  "ends what a tool started, also in a process with a channel",
  async () => {
    // The services of the desktop app have a channel, and so has this test process.
    expect(process.send).toBeTypeOf("function");
    const tool = spawnNative("/bin/sh", ["-c", "/bin/sleep 300 & echo $!; wait"]);
    const [line] = (await once(tool.stdout, "data")) as [Buffer];
    const started = Number(line.toString());
    expect(process.kill(started, 0)).toBe(true);
    await stopNative(tool);
    await vi.waitFor(() => expect(() => process.kill(started, 0)).toThrow());
  },
);

it("keeps the tools of the host service in its own group", async () => {
  const { keepToolsInThisGroup, toolLeadsGroup } = await import("./tool-group.js");
  expect(toolLeadsGroup()).toBe(process.platform !== "win32");
  keepToolsInThisGroup();
  expect(toolLeadsGroup()).toBe(false);
});
