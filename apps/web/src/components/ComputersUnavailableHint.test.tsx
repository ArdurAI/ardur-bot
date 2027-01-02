// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { botHasNoComputer, ComputersUnavailableHint } from "./ComputersUnavailableHint";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));

it("is for a bot without a computer, on a server that gives it none", () => {
  const kept = { computerId: "computer", kind: "docker" } as const;
  expect(botHasNoComputer("none", { ...kept, kind: "none" })).toBe(true);
  expect(botHasNoComputer("none", { kind: "fake" })).toBe(true);
  expect(botHasNoComputer("none", kept)).toBe(false);
  expect(botHasNoComputer("none", { ...kept, kind: "ssh" })).toBe(false);
  expect(botHasNoComputer("none", { ...kept, kind: "none", connectionId: "added" })).toBe(false);
  expect(botHasNoComputer("none", null)).toBe(false);
  expect(botHasNoComputer("docker", { kind: "fake" })).toBe(false);
});

it("links to a part of the guide that is there", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<ComputersUnavailableHint />));
  expect(container.textContent).toBe(
    "Computers are switched off on this server. How to switch them on",
  );
  const [, anchor] = container.querySelector("a")!.href.split("/docs/self-host.md#");
  const guide = path.join(import.meta.dirname, "../../../../docs/self-host.md");
  expect(readFileSync(guide, "utf8").toLowerCase().replaceAll(" ", "-")).toContain(
    `\n##-${anchor}\n`,
  );
  await act(async () => root.unmount());
});
