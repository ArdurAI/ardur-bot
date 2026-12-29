import type { AdapterContext } from "@ardurbot/adapter-kit";
import { ComputerConnectionSettingsSchema } from "@ardurbot/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { assertCanProvision } from "../computer-connections.js";
import { HostKubernetesSandboxProvider } from "./remote-kubernetes.js";

const context: AdapterContext = {
  userId: "owner",
  spaceId: "space",
  operationId: "test",
  traceId: "test",
  signal: new AbortController().signal,
};
const settings = ComputerConnectionSettingsSchema.parse({
  engine: "kubernetes",
  context: "fixture",
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("explains a deployment image the owner's host will not start before asking it", async () => {
  vi.stubEnv("ARDURBOT_COMPUTER_IMAGE", "mirror.example/computer:2");
  const request = vi.fn();
  const provider = new HostKubernetesSandboxProvider("saved", settings, { request });
  await expect(provider.provision({ botId: "bot", homePath: "/unused" }, context)).rejects.toThrow(
    "Set this cluster's image under Advanced on its connection",
  );
  // Asked before a move, it refuses with the way out, so the bot keeps the computer it has.
  await expect(assertCanProvision(provider, {}, context)).rejects.toThrow(
    "Nothing was changed. Set it under Advanced on the cluster's connection",
  );
  expect(request).not.toHaveBeenCalled();
});

it("asks the cluster before a computer is moved to it", async () => {
  let down = false;
  const request = vi.fn(async function* () {
    if (down) throw new Error("private-detail");
    yield { channel: "result" as const, data: "v1.31.0" };
  });
  const provider = new HostKubernetesSandboxProvider("saved", settings, {
    request: request as never,
  });
  await expect(assertCanProvision(provider, {}, context)).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledWith(
    expect.objectContaining({ action: { type: "kube.version" } }),
    expect.anything(),
  );
  down = true;
  await expect(assertCanProvision(provider, {}, context)).rejects.toThrow(
    "The chosen computer did not answer. Nothing was changed.",
  );
});
