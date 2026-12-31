import type { AiRecipient } from "@ardurbot/contracts";
import { AI_DATA_DISCLOSURES } from "@ardurbot/contracts";
import { afterEach, expect, it, vi } from "vitest";

const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({ Alert: { alert }, Linking: { openURL: vi.fn() } }));

import { promptAiConsent } from "./ai-consent";
import { resetI18nForTests, t } from "./i18n";

afterEach(() => resetI18nForTests());

it.each(["ru", "zh-CN"] as const)("asks before sharing data in the language %s", async (locale) => {
  resetI18nForTests(locale);
  for (const use of ["model", "voice", "memory"] as const) {
    const recipient: AiRecipient = { key: use, name: "Example", use, detail: "", allowed: false };
    const answer = promptAiConsent(recipient);
    const [title, text, buttons] = alert.mock.lastCall!;
    expect(title).toBe(t("Share data with {name}?", { name: "Example" }));
    expect(title).not.toContain("Share data");
    expect(t(AI_DATA_DISCLOSURES[use])).not.toBe(AI_DATA_DISCLOSURES[use]);
    expect(text).toContain(t(AI_DATA_DISCLOSURES[use]));
    const labels = buttons.map((button: { text: string }) => button.text);
    expect(labels).toEqual([t("Not now"), t("Privacy policy"), t("Allow")]);
    expect(labels).not.toContain("Allow");
    buttons[2].onPress();
    await expect(answer).resolves.toBe(true);
  }
});
