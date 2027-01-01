// @vitest-environment jsdom

import { SpaceLearningConfigSchema } from "@ardurbot/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const learning = vi.hoisted(() => ({ curator: vi.fn(), curate: vi.fn(), configure: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { learning } }));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray) => parts.join("");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
  }) => <button type="button" {...props} onClick={() => onCheckedChange(!checked)} />,
}));

import { LearningCurator } from "./LearningCurator";

// What the server sends while no model is connected.
const noModel = {
  runtimeKind: "pi" as const,
  provider: null,
  modelId: null,
  effort: "medium",
  credentialId: null,
  revision: 0,
};

it("saves the consolidation choice while no model is connected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  learning.curator.mockResolvedValue({ reports: [], skills: [] });
  learning.configure.mockResolvedValue({ ok: true });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <LearningCurator
          settings={SpaceLearningConfigSchema.parse({ destination: noModel })}
          busy={false}
          change={async (action) => void (await action())}
        />,
      ),
    );
    const choice = container.querySelector<HTMLElement>('[aria-label="Propose consolidation"]');
    await act(async () => choice?.click());
    expect(learning.configure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ enabled: false, consolidationEnabled: true, reviewerPin: null }),
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows the result of a requested check soon and without internal ids", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const startedAt = "2026-12-29T12:07:25.798Z";
  learning.curate.mockResolvedValue({ ok: true });
  let answer: (value: unknown) => void = () => undefined;
  learning.curator
    .mockResolvedValue({ reports: [], skills: [] })
    .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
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
    expect(container.textContent).toContain("Loading…");
    expect(container.textContent).not.toContain("No checks yet.");
    await act(async () => answer({ reports: [], skills: [] }));
    expect(container.textContent).toContain("No checks yet.");
    const run = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Run now",
    );
    await act(async () => run?.click());
    // A busy worker starts the check later than the first look.
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain("No checks yet.");
    learning.curator.mockResolvedValue({
      reports: [
        {
          id: "check",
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

it("keeps looking while a check runs, but not for one that broke off", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const report = (startedAt: number, status: string) => ({
    reports: [
      {
        id: "check",
        startedAt: new Date(startedAt).toISOString(),
        status,
        checked: 3,
        staleIds: [],
        flaggedIds: [],
        proposalIds: [],
        durationMs: 24,
        tokens: 0,
      },
    ],
    skills: [],
  });
  const container = document.createElement("div");
  const root = createRoot(container);
  const show = () =>
    act(async () =>
      root.render(
        <LearningCurator
          settings={SpaceLearningConfigSchema.parse({ destination: null })}
          busy={false}
          change={async (action) => void (await action())}
        />,
      ),
    );
  try {
    learning.curator.mockReset().mockResolvedValue(report(Date.now() - 3_600_000, "running"));
    await show();
    await act(async () => vi.advanceTimersByTimeAsync(14_000));
    expect(learning.curator).toHaveBeenCalledOnce();
    learning.curator.mockResolvedValue(report(Date.now(), "running"));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(container.textContent).toContain("Running");
    learning.curator.mockResolvedValue(report(Date.now(), "completed"));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(container.textContent).toContain("Completed");
    learning.curator.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    expect(learning.curator).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
