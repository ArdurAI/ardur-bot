// @vitest-environment jsdom
import type { Bot } from "@ardurbot/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotCreatePicker } from "./bot-picker";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const onOpenBot = vi.fn();
const onCreateSpace = vi.fn();
let finePointer = true;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const bots = ["Ada", "Bob"].map(
  (name) => ({ id: name, name, title: "", color: "#111111", status: "idle" }) as unknown as Bot,
);

async function show() {
  await act(async () =>
    root.render(
      <BotCreatePicker
        bots={bots}
        onCreateBot={vi.fn()}
        onOpenBot={onOpenBot}
        onCreateGroup={vi.fn()}
        onCreateSpace={onCreateSpace}
        onShowGroupInfo={vi.fn()}
        onShowSpaceInfo={vi.fn()}
      />,
    ),
  );
  return container.querySelector("input")!;
}

async function press(input: HTMLElement, key: string) {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  finePointer = true;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: finePointer,
    addEventListener() {},
    removeEventListener() {},
  }));
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("starts in the search field, where the arrow keys and Enter choose an entry", async () => {
  const input = await show();
  expect(document.activeElement).toBe(input);
  await press(input, "ArrowDown");
  await press(input, "ArrowDown");
  // A screen reader follows the active entry through this link.
  const active = document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
  expect(active?.textContent).toContain("Bob");
  await press(input, "Enter");
  expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("Bob");
  await press(input, "End");
  await press(input, "Enter");
  expect(onCreateSpace).toHaveBeenCalledOnce();
});

it("opens the bot that was searched for, and says when there is none", async () => {
  const input = await show();
  await type(input, "bob");
  await press(input, "Enter");
  expect(onOpenBot).toHaveBeenLastCalledWith("Bob");
  expect(container.textContent).not.toContain("No bots match");
  await type(input, "a");
  await press(input, "Enter");
  expect(onOpenBot).toHaveBeenLastCalledWith("Ada");
  await type(input, "zzz");
  expect(container.querySelector('[role="status"]')?.textContent).toBe("No bots match");
});

it("leaves the keyboard of a touch screen closed", async () => {
  finePointer = false;
  const input = await show();
  expect(document.activeElement).not.toBe(input);
});
