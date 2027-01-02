// @vitest-environment jsdom
import {
  COMPUTER_BOOT_FAILED_MESSAGE,
  COMPUTER_NOT_CONNECTED_MESSAGE,
  COMPUTER_STATES,
  COMPUTER_UNREACHABLE_MESSAGE,
  DISK_FULL_MESSAGE,
  MODEL_CONNECTION_LOST_MESSAGE,
  MODEL_UNREACHABLE_MESSAGE,
  RUN_STALLED_MESSAGE,
} from "@ardurbot/contracts";
import { composerDrafts } from "@ardurbot/core";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import ThreadRoute from "../app/thread";
import { activateUiLocale, resetI18nForTests, t } from "./i18n";

const router = vi.hoisted(() => ({ push: vi.fn(), setOptions: vi.fn() }));
let error: string;
let providerErrorKind: string | undefined;

// Keep the subscription open until unmount and drive the banner from the initial snapshot.
vi.mock("./api", () => ({
  rpc: async (path: string) =>
    path === "threads/get"
      ? {
          threadId: "thread",
          messages: [],
          olderCursor: null,
          run: { id: "run", botId: "failed", status: "failed", error, providerErrorKind },
        }
      : [],
  mergeMobileSnapshot: (_prev: unknown, next: unknown) => next,
  shouldApplyMobileThreadRefresh: () => true,
  subscribeThread: (_target: unknown, _cursor: number, _onEvent: unknown, signal: AbortSignal) =>
    new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
}));
vi.mock("expo-router", () => ({
  useRouter: () => router,
  useNavigation: () => router,
  useLocalSearchParams: () => ({ groupId: "group" }),
  useFocusEffect: vi.fn(),
}));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 0 }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({ children }: { children: ReactNode }) => children,
  useKeyboardState: () => false,
}));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
function control({ children, onPress }: { children: ReactNode; onPress?: () => void }) {
  return createElement(onPress ? "button" : "span", { onClick: onPress }, children);
}
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => children,
  Text: control,
  Pressable: control,
  TextInput: ({ value }: { value: string }) => createElement("input", { value, readOnly: true }),
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
  FlatList: () => null,
  Modal: () => null,
  StyleSheet: { create: (styles: unknown) => styles },
  Platform: { OS: "ios" },
}));
vi.mock("@ardurbot/chat-ui/native", () => ({}));
vi.mock("expo-clipboard", () => ({}));
vi.mock("./native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  native: {},
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./live-notifications", () => ({}));
vi.mock("./artifact-open", () => ({}));
vi.mock("./last-bot", () => ({}));
vi.mock("./pick-attachments", () => ({}));
vi.mock("./voice", () => ({ stopSpeaking: vi.fn() }));
vi.mock("../components/ChoiceCard", () => ({}));
vi.mock("../components/DispatchStatus", () => ({ DispatchStatus: () => null }));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/compact-work-record", () => ({}));
vi.mock("../components/coordination-line", () => ({}));
vi.mock("../components/run-evidence", () => ({}));
vi.mock("../components/bot-avatar", () => ({}));

it.each([
  [COMPUTER_BOOT_FAILED_MESSAGE, "zh-CN", "电脑启动失败", true],
  [COMPUTER_UNREACHABLE_MESSAGE, "ru", "Не удалось связаться с компьютером этого бота.", true],
  [COMPUTER_NOT_CONNECTED_MESSAGE, "zh-CN", "无法连接到此机器人的电脑。", true],
  [DISK_FULL_MESSAGE, "zh-CN", "运行 Ardur 的电脑磁盘已满。", false],
  [COMPUTER_STATES.error, "ru", "Не удалось запустить", false],
  [RUN_STALLED_MESSAGE, "zh-CN", "机器人停止响应。请重试此次运行。", false],
  [MODEL_UNREACHABLE_MESSAGE, "ru", "Не удалось связаться с моделью.", false],
  [MODEL_CONNECTION_LOST_MESSAGE, "zh-CN", "与模型的连接在回答完成前中断。", false],
] as const)("translates %s and offers recovery", async (message, locale, translated, boot) => {
  error = message;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  activateUiLocale(locale);
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(ThreadRoute)));
    const button = (text: string) =>
      Array.from(element.querySelectorAll("button")).find((b) => b.textContent === text);
    expect.soft(element.textContent).toContain(translated);
    const settings = button(t("Open bot settings"));
    expect.soft(Boolean(settings)).toBe(boot);
    if (settings) {
      await act(async () => settings.click());
      expect(router.push).toHaveBeenCalledWith({
        pathname: "/bot-settings",
        params: { botId: "failed" },
      });
    }
    const retry = button(t("Retry"));
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(element.querySelector("input")?.value).toBe(
      t(
        "Continue the interrupted run from its saved results. Check any uncertain action before repeating it.",
      ),
    );
    expect(element.textContent).not.toContain(translated);
  } finally {
    await act(async () => root.unmount());
    composerDrafts.clear();
    router.push.mockClear();
    resetI18nForTests();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["auth", "Ardur's model provider rejected the connection key", ["Open Settings", "Retry"]],
  ["other", "Incorrect API key provided", ["Retry"]],
  ["model-unavailable", "Incorrect API key provided", ["Change model"]],
] as const)("says what to do after a failed answer of kind %s", async (kind, sentence, actions) => {
  error = '401: {"message":"Incorrect API key provided","code":"invalid_api_key"}';
  providerErrorKind = kind;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const element = document.createElement("div");
  const root = createRoot(element);
  try {
    await act(async () => root.render(createElement(ThreadRoute)));
    expect(element.textContent).toContain(sentence);
    expect(element.textContent).not.toContain("invalid_api_key");
    const offered = Array.from(element.querySelectorAll("button"));
    const named = (label: string) => offered.find((button) => button.textContent === label);
    expect(["Open Settings", "Change model", "Retry"].filter(named)).toEqual(actions);
    await act(async () => named("Open Settings")?.click());
    await act(async () => named("Change model")?.click());
    expect(router.push.mock.calls).toEqual(
      kind === "auth"
        ? [["/models"]]
        : kind === "model-unavailable"
          ? [[{ pathname: "/bot-settings", params: { botId: "failed", focus: "model" } }]]
          : [],
    );
  } finally {
    await act(async () => root.unmount());
    providerErrorKind = undefined;
    composerDrafts.clear();
    router.push.mockClear();
    vi.unstubAllGlobals();
  }
});
