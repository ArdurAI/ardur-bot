import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IntegrationStateSchema, runtimeLabels } from "@ardurbot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./dispatch", () => ({ dispatchClient: {}, deviceRpc: vi.fn() }));
vi.mock("./ai-consent", () => ({ promptAiConsent: vi.fn() }));
vi.mock("./live-notifications", () => ({
  resumeLiveNotifications: vi.fn(),
  stopLiveNotifications: vi.fn(),
}));

vi.mock("expo-localization", () => ({
  getLocales: vi.fn(() => [{ languageTag: "en-US" }]),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

vi.mock("./ui-direction", () => ({
  applyMobileUiDirection: vi.fn(),
}));

/** Recursively collect source files used to validate mobile translation coverage. */
function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectSourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts")) files.push(path);
  }
  return files;
}

describe("mobile i18n", () => {
  it.each(["ru", "zh-CN"] as const)("translates signing-key confirmations (%s)", async (locale) => {
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests(locale);
    try {
      for (const message of [
        "Replace key?",
        "Runs already admitted keep their key; new runs sign with the new key.",
        "Revoke the signing key? Signing stops now. Earlier signatures verify, but those in the revocation second are untrusted.",
      ]) {
        expect(t(message).trim()).toBeTruthy();
        expect(t(message)).not.toBe(message);
      }
    } finally {
      resetI18nForTests("en");
    }
  });
  it.each(["ru", "zh-CN"] as const)(
    "translates freeze cancellation in chat and copy text (%s)",
    async (locale) => {
      const { resetI18nForTests, t } = await import("./i18n");
      const { blockText, copyableMobileMessageText } = await import("./api");
      resetI18nForTests(locale);
      const message = {
        id: "summary",
        threadId: "thread",
        role: "bot",
        blocks: [{ kind: "text", text: "Coordinator → Worker: cancelled.\ngoal.freeze-cancelled" }],
      } as Parameters<typeof blockText>[0];
      try {
        for (const rendered of [blockText(message), copyableMobileMessageText(message)]) {
          expect(rendered).toContain("Coordinator → Worker: cancelled.");
          expect(rendered).toContain(t("The goal reached owner review before this work started."));
          expect(rendered).not.toContain("goal.freeze-cancelled");
          expect(rendered).not.toContain("The goal reached owner review before this work started.");
        }
      } finally {
        resetI18nForTests("en");
      }
    },
  );

  it("translates restart progress and fresh-session notices", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    for (const locale of ["ru", "zh-CN"] as const) {
      resetI18nForTests(locale);
      for (const message of [
        "Updating — your bots will continue after the update",
        "This run continued in a new session after a restart.",
        "Update paused because a bot is still working. Try again.",
        "This action may already have happened. Check its outcome before trying again.",
        "Bot work is still paused after the update. Try again.",
      ]) {
        expect(t(message).trim()).toBeTruthy();
        expect(t(message)).not.toBe(message);
      }
    }
  });
  it("translates every workspace save failure in Russian and Chinese", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    for (const locale of ["ru", "zh-CN"] as const) {
      resetI18nForTests(locale);
      for (const message of [
        "Run commands inside this bot's folder or a registered folder.",
        "This command was not run because its request is invalid. Check the command and folder.",
        "The computer stopped before its workspace could be saved.",
        "The computer or its workspace could not be found.",
        "The computer's engine could not be reached to save its workspace.",
        "The workspace or one of its files is too large to copy. The computer was left as it is.",
        "The workspace could not be saved.",
        "The computer's engine could not be reached. When it is back, recover the last saved workspace.",
      ]) {
        expect(t(message).trim()).toBeTruthy();
        expect(t(message)).not.toBe(message);
      }
    }
  });
  it("covers Team presence, peer conversation, and every delivery state in Russian and Chinese", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    const { teamDeliveryText } = await import("@ardurbot/core");
    const keys = [
      "Updated 1m ago",
      "Latest message",
      "Conversation with {name}",
      "{count} active tasks",
      "{count} peer messages waiting",
      "Conversation",
      "Open peer thread",
      "This chat is view-only",
      "Could not load this chat.",
      "No messages yet.",
      "Status unavailable",
      "Idle",
      "Working on",
      "Waiting for approval",
      "The task needs attention",
      "Done — waiting for your OK",
      "active tasks",
      "Allow preparation",
      "Preparation allowed",
      "Request expired",
      "Pause team messages",
      "Resume team messages",
      "Pause group messages",
      "Resume group messages",
      "Team messages paused",
      "Resume at home",
      "Could not load team message controls",
      "Could not update team messages",
      "Connect Linear or grant a team member permission to read and write.",
      "Connect GitHub or grant a team member permission to read and write.",
    ];
    for (const locale of ["ru", "zh-CN"] as const) {
      resetI18nForTests(locale);
      for (const key of keys) expect(t(key), `${locale}: ${key}`).not.toBe(key);
      expect(t("Conversation with {name}", { name: "Worker" })).toContain("Worker");
      expect(t("{count} active tasks", { count: 2 })).toContain("2");
      for (const state of [
        "queued",
        "delivered",
        "read",
        "replied",
        "denied",
        "expired",
        "cancelled",
        "failed",
        "unknown",
      ])
        expect(teamDeliveryText(state, t), `${locale}: ${state}`).not.toBe(teamDeliveryText(state));
    }
  });
  it("translates every state of an integration card in both mobile catalogs", async () => {
    const { ZH_MESSAGES } = await import("./locales/zh");
    const { RU_MESSAGES } = await import("./locales/ru");
    const { integrationCardMessage } = await import("./integration-catalog");
    const texts = ["Open documentation", "Manage on web", "Connect on web"];
    for (const state of IntegrationStateSchema.options)
      texts.push(integrationCardMessage({ available: true } as never, { state } as never));
    for (const text of texts) {
      expect(RU_MESSAGES[text], text).toBeTruthy();
      expect(ZH_MESSAGES[text], text).toBeTruthy();
    }
  });
  it("translates every shared runtime label in both mobile catalogs", async () => {
    const { ZH_MESSAGES } = await import("./locales/zh");
    const { RU_MESSAGES } = await import("./locales/ru");
    for (const label of Object.values(runtimeLabels)) {
      expect(RU_MESSAGES[label]).toBeTruthy();
      expect(ZH_MESSAGES[label]).toBeTruthy();
    }
  });
  beforeEach(async () => {
    vi.resetModules();
    const { getItemAsync, setItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockReset();
    vi.mocked(setItemAsync).mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("translates the closing card in Russian and Chinese", async () => {
    const { ZH_MESSAGES } = await import("./locales/zh");
    const { RU_MESSAGES } = await import("./locales/ru");
    expect(RU_MESSAGES["Closing on the Board."]).toBe("Закрывается на доске.");
    expect(ZH_MESSAGES["Closing on the Board."]).toBe("正在看板上关闭。");
  });

  it("translates both peer delivery labels with the recipient's name", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    for (const [locale, to, from] of [
      ["ru", "Доставлено для Worker", "Получено от Worker"],
      ["zh-CN", "已发送给 Worker", "已收到 Worker 的消息"],
    ] as const) {
      resetI18nForTests(locale);
      expect(t("Delivered to {peer}", { peer: "Worker" })).toBe(to);
      expect(t("Delivered from {peer}", { peer: "Worker" })).toBe(from);
    }
  });

  it("falls back to the English source message when a translation is missing", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests("zh-CN");
    expect(t("Not a real string")).toBe("Not a real string");
  });
  it("translates customization provenance and preserves the actual author", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    for (const [locale, plugin, author] of [
      ["en", "From a plugin", "by Fixture publisher"],
      ["zh-CN", "来自插件", "由 Fixture publisher 创建"],
      ["ru", "Из плагина", "автор: Fixture publisher"],
    ] as const) {
      resetI18nForTests(locale);
      expect(t("From a plugin")).toBe(plugin);
      expect(t("by {author}", { author: "Fixture publisher" })).toBe(author);
    }
  });
  it("translates the requested effort suffix on every supported mobile locale", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    for (const [locale, expected] of [
      ["en", "requested"],
      ["zh-CN", "已请求"],
      ["ru", "запрошено"],
    ] as const) {
      resetI18nForTests(locale);
      expect(t("requested")).toBe(expected);
    }
  });

  it("translates structured group failure notices in each mobile catalog", async () => {
    const { resetI18nForTests } = await import("./i18n");
    const { groupModelNoticeText } = await import("./group-model-notice");
    for (const locale of ["zh-CN", "ru"] as const) {
      resetI18nForTests(locale);
      const notice = groupModelNoticeText({
        id: "group-model-credential-missing",
        botName: "Worker",
      });
      expect(notice).toContain("Worker");
      expect(notice).not.toContain("couldn't use the model");
      const locality = groupModelNoticeText({
        id: "group-model-locality-denied",
        botName: "Worker",
      });
      expect(locality).not.toContain("blocked by the bot or space settings");
    }
  });

  it("translates seeded Chinese chrome and keeps interpolations", async () => {
    const { resetI18nForTests, t } = await import("./i18n");
    resetI18nForTests("zh-CN");
    expect(t("Account")).toBe("账户");
    expect(t("Sign in to Ardur")).toBe("登录 Ardur");
    expect(t("New bot")).toBe("新建 Bot");
    expect(t("{runs} runs · {tokens} tokens", { runs: 3, tokens: 12 })).toBe(
      "3 次运行 · 12 个 token",
    );
    expect(t("Delete {name}?", { name: "Scout" })).toBe("要删除 Scout 吗？");

    resetI18nForTests("ru");
    expect(t("Account")).toBe("Аккаунт");
    expect(t("Sign in to Ardur")).toBe("Войти в Ardur");
    expect(t("New bot")).toBe("Новый бот");
    expect(t("{runs} runs · {tokens} tokens", { runs: 3, tokens: 12 })).toBe(
      "Запусков: 3 · токенов: 12",
    );
    expect(t("Delete {name}?", { name: "Scout" })).toBe("Удалить Scout?");
  });

  it("preserves interpolations in the Chinese and Russian catalogs", async () => {
    const { ZH_MESSAGES } = await import("./locales/zh");
    const { RU_MESSAGES } = await import("./locales/ru");
    for (const messages of [ZH_MESSAGES, RU_MESSAGES]) {
      const empty = Object.entries(messages).filter(([, value]) => !value.trim());
      const interpolationMismatches = Object.entries(messages).filter(([id, value]) => {
        const tokens = (message: string) =>
          [...message.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]).sort();
        return JSON.stringify(tokens(id)) !== JSON.stringify(tokens(value));
      });
      expect(empty).toEqual([]);
      expect(interpolationMismatches).toEqual([]);
    }
  });

  it("translates every mobile chrome t() id in both non-English catalogs", async () => {
    const { ZH_MESSAGES } = await import("./locales/zh");
    const { RU_MESSAGES } = await import("./locales/ru");
    const { EMPTY_PLUGIN_CATALOG_MESSAGE, SLASH_ACTIONS } = await import("@ardurbot/core");
    const { OPENAI_COMPATIBLE_BASE_URL_HINT, MEMORY_IMPORT_PROMPT } = await import(
      "@ardurbot/contracts"
    );
    const { LOCAL_IMPORT_PRIVACY, LOCAL_IMPORT_EXCLUSIONS } = await import(
      "@ardurbot/contracts/local-import"
    );
    const { COMPOSER_MENU_OPTIONS } = await import("./composer-menu");
    const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const ids = new Set<string>([
      EMPTY_PLUGIN_CATALOG_MESSAGE,
      OPENAI_COMPATIBLE_BASE_URL_HINT,
      MEMORY_IMPORT_PROMPT,
      LOCAL_IMPORT_PRIVACY,
      LOCAL_IMPORT_EXCLUSIONS,
      "Found on this Mac",
      "Found on this computer",
      ...SLASH_ACTIONS.map((action) => action.label),
      ...COMPOSER_MENU_OPTIONS,
      "Sign-in did not return a session",
      "Sign-up did not return a session",
      "{count} model",
      "{count} models",
    ]);
    for (const file of collectSourceFiles(mobileRoot)) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/\bt\(\s*"((?:\\.|[^"\\])*)"/g)) {
        ids.add(JSON.parse(`"${match[1]}"`) as string);
      }
    }
    for (const messages of [ZH_MESSAGES, RU_MESSAGES]) {
      const missing = [...ids].filter((id) => !messages[id]?.trim()).sort();
      expect(missing).toEqual([]);
    }
  });

  it("prefers the stored locale, then activates and persists a new choice", async () => {
    const { getItemAsync, setItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockResolvedValue("zh-CN");
    const { applyMobileUiDirection } = await import("./ui-direction");
    const { bootstrapI18n, getActiveUiLocale, setUiLocale, t } = await import("./i18n");

    await expect(bootstrapI18n()).resolves.toBe("zh-CN");
    expect(getActiveUiLocale()).toBe("zh-CN");
    expect(t("Language")).toBe("语言");
    expect(applyMobileUiDirection).toHaveBeenCalledWith("zh-CN");

    await setUiLocale("en");
    expect(getActiveUiLocale()).toBe("en");
    expect(t("Language")).toBe("Language");
    expect(setItemAsync).toHaveBeenCalledWith("ardurbot.uiLocale", "en");
    expect(applyMobileUiDirection).toHaveBeenCalledWith("en");
  });

  it("normalizes a regional Russian stored locale before activation", async () => {
    const { getItemAsync } = await import("expo-secure-store");
    vi.mocked(getItemAsync).mockResolvedValue("ru-RU");
    const { bootstrapI18n, dateLocaleForUi, getActiveUiLocale, t } = await import("./i18n");

    await expect(bootstrapI18n()).resolves.toBe("ru");
    expect(getActiveUiLocale()).toBe("ru");
    expect(t("Language")).toBe("Язык");
    expect(dateLocaleForUi()).toBe("ru");
  });

  it("keeps the last locale when rapid setUiLocale calls finish out of order", async () => {
    const { setItemAsync } = await import("expo-secure-store");
    const { applyMobileUiDirection } = await import("./ui-direction");
    const { getActiveUiLocale, resetI18nForTests, setUiLocale } = await import("./i18n");
    resetI18nForTests("en");

    const gates = new Map<string, { release: () => void; wait: Promise<void> }>();
    for (const locale of ["en", "zh-CN", "ru"] as const) {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.set(locale, { release, wait });
    }
    vi.mocked(setItemAsync).mockImplementation(async (_key, value) => {
      await gates.get(String(value))?.wait;
    });

    const first = setUiLocale("en");
    const second = setUiLocale("zh-CN");
    // First write is slower to settle; second must still win after the queue drains.
    queueMicrotask(() => gates.get("zh-CN")?.release());
    queueMicrotask(() => gates.get("en")?.release());
    await Promise.all([first, second]);

    expect(getActiveUiLocale()).toBe("zh-CN");
    expect(setItemAsync).toHaveBeenLastCalledWith("ardurbot.uiLocale", "zh-CN");
    expect(applyMobileUiDirection).toHaveBeenLastCalledWith("zh-CN");
  });
});
