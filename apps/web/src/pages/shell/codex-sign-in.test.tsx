// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  availability: vi.fn(),
  connectCodex: vi.fn(),
  connectStatus: vi.fn(),
  cancelConnect: vi.fn(),
}));
vi.mock("../../lib/rpc", () => ({ rpc: { runtimes: api } }));
vi.mock("../../lib/server-owner", () => ({ useServerOwner: () => true }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + String(values[index] ?? ""), "");
  return {
    useLingui: () => ({ t }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" {...props} />
  ),
  NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
  NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
  Switch: () => null,
}));
vi.mock("../settings/RuntimeCapabilityChecks", () => ({ RuntimeCapabilityChecks: () => null }));

import { RuntimeSettings } from "./runtime-settings";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.availability.mockResolvedValue({
    runtimeKind: "codex-app-server",
    available: true,
    signedIn: false,
    models: [],
  });
  api.connectCodex.mockResolvedValue({
    mode: "auth-url",
    loginId: "login",
    provider: "codex-app-server",
    verificationUri: "https://auth.openai.com/test",
    expiresInSeconds: 300,
  });
  api.cancelConnect.mockResolvedValue({ ok: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
const second = () => act(async () => vi.advanceTimersByTimeAsync(1000));

async function startSignIn() {
  await act(async () => {
    root.render(
      <RuntimeSettings
        kind="codex-app-server"
        onKind={vi.fn()}
        modelKey=""
        onModel={vi.fn()}
        effort=""
        onEffort={vi.fn()}
        experimental
        onExperimental={vi.fn()}
      />,
    );
  });
  const connect = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Connect",
  )!;
  await act(async () => connect.click());
}

it("keeps the sign-in when a check is lost, and ends it when the server refuses", async () => {
  await startSignIn();
  api.connectStatus.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await second();
  expect(api.connectStatus).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("Continue with ChatGPT");
  expect(container.textContent).not.toContain("Sign-in expired");
  expect(api.cancelConnect).not.toHaveBeenCalled();
  const expired = Object.assign(new Error("Sign-in expired."), { code: "NOT_FOUND" });
  api.connectStatus.mockRejectedValueOnce(expired);
  await second();
  expect(container.textContent).toContain("Sign-in expired. Connect Codex again.");
  expect(container.textContent).not.toContain("Continue with ChatGPT");
});

it("waits for the answer of one check before it asks again", async () => {
  await startSignIn();
  let answer!: (value: { status: "pending" }) => void;
  api.connectStatus.mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  await second();
  await second();
  await second();
  expect(api.connectStatus).toHaveBeenCalledTimes(1);
  await act(async () => answer({ status: "pending" }));
  api.connectStatus.mockResolvedValue({ status: "pending" });
  await second();
  expect(api.connectStatus).toHaveBeenCalledTimes(2);
});
