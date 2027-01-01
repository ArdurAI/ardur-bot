import { expect, it } from "vitest";
import { isDesktopComposeStack, reachesHostComputer, sandboxKindForBot } from "./computer-host.js";

it("starts new computers on the host only on a desktop deployment or once the owner chose it", () => {
  expect(sandboxKindForBot("desktop", null)).toBe("desktop");
  expect(sandboxKindForBot("docker", null)).toBe("docker");
  expect(sandboxKindForBot("docker", "this-mac")).toBe("desktop");
  expect(sandboxKindForBot("docker", "docker")).toBe("docker");
  expect(sandboxKindForBot("e2b", "this-mac")).toBe("e2b");
  expect(sandboxKindForBot("fake", "this-mac")).toBe("fake");
});

it("never takes a container for the owner's own computer", () => {
  const container = { ARDURBOT_CONTAINER: "1" };
  expect(reachesHostComputer(container)).toBe(false);
  expect(sandboxKindForBot("docker", "this-mac", container)).toBe("docker");
  // The published images reach it through the paired desktop app.
  const bridged = { ...container, ARDURBOT_HOST_BRIDGE: "api" };
  expect(reachesHostComputer(bridged)).toBe(true);
  expect(sandboxKindForBot("docker", "this-mac", bridged)).toBe("desktop");
  expect(reachesHostComputer({})).toBe(true);
});

it("recognises the desktop app's own Compose stack only with its host bridge", () => {
  expect(isDesktopComposeStack({ ARDURBOT_HOST_BRIDGE: "api", ARDURBOT_DESKTOP_STACK: "1" })).toBe(
    true,
  );
  expect(isDesktopComposeStack({ ARDURBOT_HOST_BRIDGE: "api" })).toBe(false);
  expect(isDesktopComposeStack({ ARDURBOT_DESKTOP_STACK: "1" })).toBe(false);
});
