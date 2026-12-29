import type { AdapterContext } from "@ardurbot/adapter-kit";
import { ComputerConnectionSettingsSchema } from "@ardurbot/contracts";
import { expect, it } from "vitest";
import { RemoteFleetSandbox } from "./remote-sandbox.js";

it("transports an allowlisted host engine failure as a typed test failure", async () => {
  const settings = ComputerConnectionSettingsSchema.parse({
    engine: "docker",
    endpoint: "unix:///fixture/docker.sock",
  });
  const client = {
    request: async function* () {
      yield {
        channel: "result",
        data: { error: "engine-probe-failed", reason: "permission-denied" },
      };
    },
  };
  const provider = new RemoteFleetSandbox("saved", settings, client as never);
  const context: AdapterContext = {
    userId: "owner",
    spaceId: "space",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  };
  await expect(provider.test(context)).rejects.toThrow("permission-denied");
});

it("reads the host's missing images, and lets an older host answer at creation", async () => {
  const settings = ComputerConnectionSettingsSchema.parse({
    engine: "docker",
    endpoint: "unix:///fixture/docker.sock",
  });
  let data: unknown = { version: "1", missingImages: { developer: "registry.example/dev:1" } };
  const actions: string[] = [];
  const client = {
    request: async function* (operation: { action: { type: string } }) {
      actions.push(operation.action.type);
      yield { channel: "result", data };
    },
  };
  const provider = new RemoteFleetSandbox("saved", settings, client as never);
  const context: AdapterContext = {
    userId: "owner",
    spaceId: "space",
    operationId: "test",
    traceId: "test",
    signal: new AbortController().signal,
  };
  await expect(provider.canProvision({}, context)).resolves.toBe(true);
  await expect(provider.canProvision({ imageProfile: "developer" }, context)).resolves.toBe(false);
  data = { version: "1" };
  await expect(provider.canProvision({ imageProfile: "developer" }, context)).resolves.toBe(true);
  data = { error: "engine-probe-failed", reason: "engine-not-running" };
  await expect(provider.canProvision({}, context)).rejects.toThrow("engine-not-running");
  expect(new Set(actions)).toEqual(new Set(["test"]));
});
