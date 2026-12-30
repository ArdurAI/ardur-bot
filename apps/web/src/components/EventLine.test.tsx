// @vitest-environment happy-dom
import type { InboundEvent } from "@ardurbot/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    i18n: { locale: "en" },
    t: (parts: TemplateStringsArray, ...values: string[]) =>
      parts.reduce((label, part, index) => label + part + (values[index] ?? ""), ""),
  }),
}));
vi.mock("../lib/messaging", () => ({ messageProviderLabel: () => "Slack" }));

import { EventLine } from "./EventLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function show(event: Partial<InboundEvent>) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <EventLine
        event={{ source: "webhook", name: "webhook", routines: [], details: "{}", ...event }}
        createdAt="2026-12-30T07:30:00.000Z"
      />,
    ),
  );
  return container;
}

it("shows one line, and the raw data only when asked", () => {
  const container = show({ routines: ["Make tea"], details: '{ "kettle": "<b>on</b>" }' });
  const button = container.querySelector("button");
  expect(button?.textContent).toContain("Event from another program · Make tea · ");
  expect(container.textContent).not.toContain("kettle");
  act(() => button?.click());
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector("pre")?.textContent).toBe('{ "kettle": "<b>on</b>" }');
});

it("names events from GitHub, chat apps and named webhooks", () => {
  expect(show({ source: "github", name: "push" }).textContent).toContain("GitHub event: push");
  expect(show({ source: "messaging", name: "slack" }).textContent).toContain("Message from Slack");
  expect(show({ name: "ci.failed" }).textContent).toContain(
    "Event from another program: ci.failed",
  );
});
