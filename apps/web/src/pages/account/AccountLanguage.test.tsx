// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { UI_LOCALE_LABELS, UI_LOCALES } from "../../lib/ui-locale";
import { AccountLanguage } from "./AccountLanguage";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: (parts: TemplateStringsArray) => parts.join("") }),
}));
vi.mock("../../lib/i18n", () => ({ getActiveUiLocale: () => "en", setUiLocale: vi.fn() }));
vi.mock("../../components/SettingsRow", () => ({
  SettingsRow: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  SelectContent: ({ children }: { children: ReactNode }) => <ul>{children}</ul>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <li data-value={value}>{children}</li>
  ),
}));

it("marks every language but English as partly translated", async () => {
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<AccountLanguage />));
  const options = [...node.querySelectorAll("li")].map((item) => item.textContent);
  expect(options).toEqual(
    UI_LOCALES.map((code) =>
      code === "en" ? "English" : `${UI_LOCALE_LABELS[code]} · partly translated`,
    ),
  );
  await act(async () => root.unmount());
});
