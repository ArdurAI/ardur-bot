// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChoiceCard } from "../components/ChoiceCard";
import type { ChoiceBlock } from "./choice";

const phone = vi.hoisted(() => ({ rpc: vi.fn(), paired: vi.fn() }));
vi.mock("./api", () => ({ rpc: phone.rpc }));
vi.mock("./dispatch", () => ({ hasPairedDevice: phone.paired }));
vi.mock("./native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("./i18n", () => ({
  t: (text: string) => text,
  useI18n: () => ({ t: (text: string) => text }),
}));
vi.mock("react-native", () => {
  const box = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    View: box,
    Text: box,
    Pressable: (props: { children?: ReactNode; onPress?: () => void; disabled?: boolean }) =>
      createElement(
        "button",
        { type: "button", onClick: props.onPress, disabled: props.disabled },
        props.children,
      ),
  };
});

const question: ChoiceBlock = {
  kind: "choice",
  question: "What do you want me on first?",
  options: [
    { id: "work", letter: "A", label: "Day-to-day work" },
    { id: "mail", letter: "B", label: "Inbox & email" },
  ],
};
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  phone.rpc.mockReset();
  phone.paired.mockReset().mockResolvedValue(false);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const draw = (block: ChoiceBlock) =>
  act(async () => root.render(createElement(ChoiceCard, { botId: "bot", block })));

it("shows a failed answer, but not once the answer turns out to be saved", async () => {
  phone.rpc.mockRejectedValue(new Error("late"));
  await draw(question);
  const before = host.textContent;
  await act(async () => host.querySelector("button")!.click());
  expect(phone.rpc).toHaveBeenCalledWith("onboarding/choose", { botId: "bot", optionId: "work" });
  const failed = host.textContent!;
  expect(failed.startsWith(before!)).toBe(true);
  expect(failed.length).toBeGreaterThan(before!.length);

  await draw({ ...question, answerId: "work" });
  expect(host.textContent).toBe("What do you want me on first?Day-to-day work✓");
});

it("sends a directly paired phone to the computer instead of offering answers it may not give", async () => {
  phone.paired.mockResolvedValue(true);
  await draw(question);
  expect(host.querySelector("button")).toBeNull();
  expect(host.textContent).toContain("You can answer this in the chat on your computer.");

  await draw({ ...question, answerId: "mail" });
  expect(host.textContent).toBe("What do you want me on first?Inbox & email✓");
});
