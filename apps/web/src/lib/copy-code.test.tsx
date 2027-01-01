// @vitest-environment jsdom
import { ChatMarkdown } from "@ardurbot/chat-ui/web";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("copies a code block on a page opened over plain http", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  let copied = "";
  document.execCommand = vi.fn(() => {
    copied = (document.activeElement as HTMLTextAreaElement).value;
    return true;
  }) as typeof document.execCommand;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ChatMarkdown>{"```\nboil water\n```"}</ChatMarkdown>));
  await act(async () => host.querySelector("button")!.click());
  expect(copied).toBe("boil water\n");
  expect(host.querySelector("button")!.getAttribute("aria-label")).toBe("Copied");
  await act(async () => root.unmount());
});
