// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const changePassword = vi.hoisted(() => vi.fn());
vi.mock("./api", () => ({ changePassword }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("./native", () => ({
  native: {},
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ canGoBack: () => true, back: vi.fn(), replace: vi.fn() }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("react-native", () => {
  const box = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    KeyboardAvoidingView: box,
    Platform: { OS: "ios" },
    ScrollView: box,
    StyleSheet: { create: (styles: unknown) => styles },
    Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) =>
      createElement("span", { role: accessibilityRole }, children),
    Pressable: ({
      children,
      onPress,
      disabled,
    }: {
      children: ReactNode;
      onPress: () => void;
      disabled?: boolean;
    }) => createElement("button", { type: "button", onClick: onPress, disabled }, children),
    TextInput: ({
      value,
      onChangeText,
    }: {
      value: string;
      onChangeText: (value: string) => void;
    }) =>
      createElement("input", {
        value,
        onInput: (event: { currentTarget: HTMLInputElement }) =>
          onChangeText(event.currentTarget.value),
        onChange: () => undefined,
      }),
  };
});

import ChangePassword from "../app/change-password";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("says how long a password must be instead of leaving the button off", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(ChangePassword)));
  const type = async (index: number, text: string) =>
    act(async () => {
      const input = host.querySelectorAll("input")[index]!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const button = host.querySelector("button")!;
  await type(0, "original-fixture-password");
  await type(1, "tea");
  expect(button.disabled).toBe(true);
  await type(2, "tea");
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "The password needs 8 to 128 characters.",
  );
  expect(changePassword).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
