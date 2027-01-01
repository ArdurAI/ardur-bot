// @vitest-environment jsdom
import { failureCategoryMessage } from "@ardurbot/contracts";
import { i18n } from "@lingui/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelDestinations } from "./ModelDestinations";

const api = vi.hoisted(() => ({ policy: vi.fn(), setPolicy: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { delegations: api } }));
vi.mock("../lib/use-can-run", () => ({ runSettingsMessage: (message: string) => message }));
const translate = vi.hoisted(() => (parts: TemplateStringsArray) => parts.join(""));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: React.ReactNode }) => children,
  useLingui: () => ({ t: translate }),
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  NativeSelect: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />,
  NativeSelectOption: (props: React.OptionHTMLAttributes<HTMLOptionElement>) => (
    <option {...props} />
  ),
}));
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.policy.mockReset().mockResolvedValue({ mode: "any" });
  api.setPolicy.mockReset();
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
});
async function chooseLocal() {
  await act(async () => {
    const select = node.querySelector("select")!;
    select.value = "local";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("a refused space policy shows the server reason and affected bots, and retains the saved policy", async () => {
  api.setPolicy.mockRejectedValue({
    code: "BAD_REQUEST",
    message: "This space's model policy blocks this model. Change it in Settings, under Models.",
    data: {
      blockedBots: [
        { id: "a", name: "Alpha" },
        { id: "b", name: "Beta" },
      ],
    },
  });
  await act(async () => root.render(<ModelDestinations />));
  await chooseLocal();
  expect(node.querySelector('[role="alert"]')!.textContent).toContain(
    "This space's model policy blocks this model.",
  );
  expect(node.textContent).toContain("Change these bots' models first: Alpha, Beta");
  expect(node.querySelector("select")!.value).toBe("any");
  api.setPolicy.mockResolvedValue({ ok: true });
  await chooseLocal();
  expect(node.querySelector("select")!.value).toBe("local");
  expect(node.querySelector('[role="alert"]')).toBeNull();
});

it("says that loading failed, not saving", async () => {
  api.policy.mockRejectedValueOnce(new Error("Failed to fetch"));
  await act(async () => root.render(<ModelDestinations />));
  expect(node.querySelector('[role="alert"]')!.textContent).toBe("Could not load destinations.");
  // "Any" would be a claim about a setting that nobody has read.
  expect(node.querySelector("select")!.value).toBe("");
  await act(async () => node.querySelector("button")!.click());
  expect(node.querySelector("select")!.value).toBe("any");
  expect(node.querySelector('[role="alert"]')).toBeNull();
  expect(node.querySelector("button")).toBeNull();
});

it("does not display private transport errors or untrusted diagnostic names", async () => {
  api.setPolicy.mockRejectedValue({
    code: "INTERNAL_SERVER_ERROR",
    message: "private details",
    data: { blockedBots: [{ name: "private name" }] },
  });
  await act(async () => root.render(<ModelDestinations botId="bot" />));
  await chooseLocal();
  expect(node.textContent).toContain("Could not save destinations; try again.");
  expect(node.textContent).not.toContain("private");
});

it("a bot policy refusal points to changing its model, not back to the open settings", async () => {
  api.setPolicy.mockRejectedValue({
    code: "BAD_REQUEST",
    message: failureCategoryMessage("destinations-bot", { bot: "this bot" }),
    data: { blockedBots: [{ id: "bot", name: "Self" }] },
  });
  await act(async () => root.render(<ModelDestinations botId="bot" />));
  await chooseLocal();
  expect(node.querySelector('[role="alert"]')!.textContent).toBe("Change this bot's model first.");
  expect(node.textContent).not.toContain("Change them in");
  expect(node.textContent).not.toContain("Self");
  expect(node.querySelector("select")!.value).toBe("any");
});
it("formats affected names for the active locale", async () => {
  i18n.load("zh-CN", {});
  i18n.activate("zh-CN");
  api.setPolicy.mockRejectedValue({
    code: "BAD_REQUEST",
    message: failureCategoryMessage("destinations-space"),
    data: { blockedBots: [{ name: "Alpha" }, { name: "Beta" }] },
  });
  await act(async () => root.render(<ModelDestinations />));
  await chooseLocal();
  expect(node.textContent).toContain(
    new Intl.ListFormat("zh-CN", { style: "short", type: "unit" }).format(["Alpha", "Beta"]),
  );
  expect(node.textContent).not.toContain("Alpha, Beta");
});

it("saves the host of a pasted address and refuses entries that name none", async () => {
  api.policy.mockResolvedValue({ mode: "hosts", hosts: ["old.example.test"] });
  api.setPolicy.mockResolvedValue({ ok: true });
  await act(async () => root.render(<ModelDestinations />));
  const input = node.querySelector("input")!;
  const saveAs = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => node.querySelector("button")!.click());
  };
  for (const value of ["", " , ", "localhost, bad host"]) {
    await saveAs(value);
    expect(node.querySelector('[role="alert"]')!.textContent).toBe(
      "Enter hosts such as localhost or models.example.com, separated by commas.",
    );
  }
  expect(api.setPolicy).not.toHaveBeenCalled();
  await saveAs("http://localhost:11434/v1, models.example.test, localhost");
  expect(api.setPolicy).toHaveBeenCalledWith({
    botId: undefined,
    policy: { mode: "hosts", hosts: ["localhost", "models.example.test"] },
  });
  expect(input.value).toBe("localhost, models.example.test");
  expect(node.querySelector('[role="alert"]')).toBeNull();
});
