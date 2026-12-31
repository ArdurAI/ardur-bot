import { unknownCapacity } from "@ardurbot/contracts/fleet";
import { expect, it, vi } from "vitest";
import {
  cachedCapacity,
  dockerCapacity,
  hostCapacity,
  parseLinuxCapacity,
  parseMacMemory,
} from "./capacity.js";

it("parses Linux measurements and leaves missing MemAvailable unknown", () => {
  const output =
    "8\n0.50 0.20 0.10 1/80 500\nMemTotal: 16777216 kB\nMemAvailable: 8388608 kB\nFilesystem 1024-blocks Used Available Capacity Mounted\n/dev/test 200000 100000 100000 50% /";
  expect(parseLinuxCapacity(output)).toMatchObject({
    cpuCount: 8,
    cpuLoad1m: 0.5,
    memoryTotal: 16 * 1024 ** 3,
    memoryFree: 8 * 1024 ** 3,
    diskFree: 102400000,
    source: "ssh",
  });
  expect(parseLinuxCapacity(output.replace("MemAvailable:", "MemFree:")).memoryFree).toBeNull();
  expect(dockerCapacity({ NCPU: 4, MemTotal: 1024 })).toMatchObject({
    cpuCount: 4,
    memoryTotal: 1024,
    memoryFree: null,
    source: "docker",
  });
});
it("counts the memory a Mac takes back when a program needs it", () => {
  const output = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    15150.
Pages active:                                 840296.
Pages inactive:                               846314.
Pages speculative:                               318.
Pages wired down:                             273152.
Pages purgeable:                               29053.
`;
  expect(parseMacMemory(output)).toBe((15150 + 846314 + 318) * 16384);
  expect(parseMacMemory(output.replace("Pages inactive", "Pages idle"))).toBeNull();
  expect(parseMacMemory("")).toBeNull();
});
it("coalesces probes for 30 seconds and bounds failures", async () => {
  let time = 0;
  const probe = vi.fn(async () => unknownCapacity());
  const read = cachedCapacity(probe, () => time);
  await Promise.all([read(), read(), read()]);
  expect(probe).toHaveBeenCalledOnce();
  time = 30000;
  await read();
  expect(probe).toHaveBeenCalledTimes(2);
  expect(
    (
      await cachedCapacity(async () => {
        throw new Error("offline");
      })()
    ).source,
  ).toBe("not-reported");
  const host = await hostCapacity();
  expect(host.cpuCount).toBeGreaterThan(0);
  expect(host.memoryTotal).toBeGreaterThan(0);
  expect(host.source).toBe("host");
});
