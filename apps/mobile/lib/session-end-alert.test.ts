// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { expect, it, vi } from "vitest";
import { useSessionEndAlert } from "./session-end-alert";

const calls = vi.hoisted(() => ({ order: [] as string[], ended: () => {}, stop: vi.fn() }));
const router = {
  canDismiss: () => true,
  dismissAll: () => calls.order.push("dismissAll"),
  replace: (path: string) => calls.order.push(path),
};
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("expo-router", () => ({ useRouter: () => router }));
vi.mock("./i18n", () => {
  const t = (text: string) => text;
  return { useI18n: () => ({ t }) };
});
vi.mock("./session", () => ({ clearSessionToken: async () => calls.order.push("cleared") }));
vi.mock("./api", () => ({
  watchSessionEnd: (listener: () => void) => {
    calls.ended = listener;
    return calls.stop;
  },
}));

it("leads to the sign-in page only when the person agrees", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const Screen = () => {
    useSessionEndAlert();
    return null;
  };
  await act(async () => root.render(createElement(Screen)));
  calls.ended();
  const [title, message, buttons] = vi.mocked(Alert.alert).mock.calls[0]!;
  expect([title, message]).toEqual(["You are signed out", "Sign in again to go on."]);
  expect(buttons!.map((button) => button.text)).toEqual(["Not now", "Sign in"]);
  expect(calls.order).toEqual([]);
  buttons![1]!.onPress!();
  await vi.waitFor(() => expect(calls.order).toEqual(["cleared", "dismissAll", "/sign-in"]));
  await act(async () => root.unmount());
  expect(calls.stop).toHaveBeenCalledOnce();
  vi.unstubAllGlobals();
});
