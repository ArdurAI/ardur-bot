// @vitest-environment jsdom

import { ORPCError } from "@orpc/client";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { renderSettings } from "../../test/settings-ui";
import { TeachComputerOverlayControl } from "./TeachComputerOverlay";

const { start } = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../../lib/rpc", () => ({
  rpc: { computer: { boot: async () => ({}) }, skills: { list: async () => [], start } },
}));

const find = <T extends HTMLElement>(id: string) =>
  document.querySelector<T>(`[data-testid="${id}"]`);

async function startWith(error: unknown) {
  start.mockRejectedValue(error);
  await renderSettings(
    <TeachComputerOverlayControl botId="bot" computer={null} onRefresh={async () => undefined} />,
  );
  await act(async () => find("teach-start-button")!.click());
  const goal = find<HTMLTextAreaElement>("teach-goal-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      goal,
      "Make tea",
    );
    goal.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Start recording",
  )!;
  await act(async () => button.click());
}

it("offers the running recording when the server says that this bot is being taught", async () => {
  await startWith(
    new ORPCError("CONFLICT", {
      message: "You are already teaching this bot.",
      data: { reason: "already-teaching" },
    }),
  );
  expect(find("teach-goal-input")).toBeNull();
  expect(find("teach-refresh-recovery")!.textContent).toContain(
    "You are already teaching this bot.",
  );
});

it("keeps the form open after another refusal", async () => {
  await startWith(new ORPCError("CONFLICT", { message: "Somebody else has the screen." }));
  expect(find("teach-refresh-recovery")).toBeNull();
  expect(find("teach-chrome-popover")!.textContent).toContain("Somebody else has the screen.");
});
