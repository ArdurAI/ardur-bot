// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const capabilities = vi.hoisted(() => vi.fn());
vi.mock("../../lib/rpc", () => ({ rpc: { runtimes: { capabilities } } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));

import { RuntimeCapabilityChecks } from "./RuntimeCapabilityChecks";

it("does not say that nothing was tested when the answer is missing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let refuse!: (error: Error) => void;
  const answer = new Promise((_resolve, reject) => {
    refuse = reject;
  });
  capabilities.mockReturnValue(answer);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  await act(async () => root.render(<RuntimeCapabilityChecks kind="pi" />));
  const details = node.querySelector("details")!;
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(node.querySelector("[role=status]")?.textContent).toBe("Loading…");
  await act(async () => refuse(new TypeError("Failed to fetch")));
  expect(node.querySelector("[role=status]")?.textContent).toBe("Could not load data");
  expect(node.textContent).not.toContain("Not tested");
  await act(async () => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});
