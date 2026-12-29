// @vitest-environment jsdom

import { SpaceLearningConfigSchema } from "@ardurbot/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const learning = vi.hoisted(() => ({ curator: vi.fn(), curate: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { learning } }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
  Switch: () => null,
}));

import { LearningCurator } from "./LearningCurator";

it("shows the result of a requested check soon and without internal ids", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const startedAt = "2026-12-29T12:07:25.798Z";
  learning.curate.mockResolvedValue({ ok: true });
  learning.curator.mockResolvedValue({ reports: [], skills: [] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <LearningCurator
          settings={SpaceLearningConfigSchema.parse({ destination: null })}
          busy={false}
          change={async (action) => void (await action())}
        />,
      ),
    );
    expect(container.textContent).toContain("No checks yet.");
    learning.curator.mockResolvedValue({
      reports: [
        {
          startedAt,
          status: "completed",
          checked: 3,
          staleIds: ["internal-skill-id"],
          flaggedIds: [],
          proposalIds: [],
          durationMs: 24,
          tokens: 0,
        },
      ],
      skills: [],
    });
    const run = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Run now",
    );
    await act(async () => run?.click());
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(container.textContent).not.toContain("No checks yet.");
    expect(container.textContent).toContain(new Date(startedAt).toLocaleString());
    expect(container.textContent).not.toContain("internal-skill-id");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
