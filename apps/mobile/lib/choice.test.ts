import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-localization", () => ({ getLocales: vi.fn(() => [{ languageTag: "en-US" }]) }));
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock("./ui-direction", () => ({ applyMobileUiDirection: vi.fn() }));

import { choicePresentation } from "./choice";
import { resetI18nForTests } from "./i18n";
import { messagePresentationSegments } from "./message-presentation";

afterEach(() => resetI18nForTests("en"));

describe("the first question of a new bot", () => {
  const block = {
    kind: "choice" as const,
    question: "What do you want me on first?",
    options: [
      { id: "day", letter: "A", label: "Day-to-day work" },
      { id: "inbox", letter: "B", label: "Inbox & email" },
    ],
  };

  it("offers every answer until one is chosen, then keeps only that one", () => {
    expect(choicePresentation(block)?.options.map((option) => option.id)).toEqual(["day", "inbox"]);
    const answered = choicePresentation({ ...block, answerId: "inbox" });
    expect(answered?.answered).toBe(true);
    expect(answered?.options.map((option) => option.id)).toEqual(["inbox"]);
  });

  it("disappears once it was closed", () => {
    expect(choicePresentation({ ...block, answerId: "_dismissed" })).toBeNull();
  });

  it("is a card of its own, not an empty bubble", () => {
    expect(messagePresentationSegments([block])).toEqual([]);
  });

  it("speaks the person's language, and leaves other questions as they are", () => {
    resetI18nForTests("ru");
    expect(choicePresentation(block)?.options[0]?.label).toBe("Повседневная работа");
    expect(choicePresentation({ ...block, question: "Tea or coffee?" })?.question).toBe(
      "Tea or coffee?",
    );
  });
});
