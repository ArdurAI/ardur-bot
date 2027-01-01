// @vitest-environment jsdom
import type { Brief } from "@ardurbot/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { rpc } from "../lib/rpc";
import { BotContext, BriefDocument, ContextMetrics, RunContext } from "./Context";

vi.mock("../lib/rpc", () => ({
  rpc: {
    briefs: { list: vi.fn(), update: vi.fn() },
    metrics: { context: vi.fn() },
    context: { settings: vi.fn() },
    bots: { update: vi.fn() },
    integrations: { available: vi.fn(async () => [{ id: "one", name: "Notes" }]) },
  },
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings.join("") }),
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({
    size: _size,
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & { size?: string; variant?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: (props: ComponentProps<"button">) => <button {...props} />,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
const brief: Brief = {
  botId: "chief",
  groupId: "alpha",
  groupName: "Alpha",
  threadId: "thread-alpha",
  documentId: "document",
  revision: 4,
  content: "## Goal\nRelease Alpha",
  rewrittenAt: "2026-09-24T12:00:00Z",
  reason: null,
};

it("renders unknown measurements without inventing cache hits and displays the default route", async () => {
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () =>
    root.render(
      <>
        <ContextMetrics />
        <RunContext run={{ routingRule: "default", contextSnapshot: null }} />
      </>,
    ),
  );
  expect(node.textContent).toContain("Routed by default");
  expect(node.textContent).toContain("Time to first token");
  expect(node.textContent).not.toContain("0%");
  expect(node.textContent).not.toContain("0 ms");
  await act(async () => root.unmount());
});
it("edits a brief with its revision and keeps an explicit conflict visible", async () => {
  vi.mocked(rpc.briefs.update)
    .mockResolvedValueOnce({ revision: 5 })
    .mockRejectedValueOnce(new Error("conflict"));
  const saved = vi.fn();
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<BriefDocument brief={brief} saved={saved} />));
  expect(node.textContent).toContain("Release Alpha");
  await act(async () => node.querySelector("button")!.click());
  expect(node.querySelector("textarea")?.maxLength).toBe(6000);
  await act(async () => node.querySelector("button")!.click());
  expect(rpc.briefs.update).toHaveBeenCalledWith({
    botId: "chief",
    groupId: "alpha",
    content: brief.content,
    expectedRevision: 4,
  });
  expect(saved).toHaveBeenCalledOnce();
  await act(async () => node.querySelector("button")!.click());
  await act(async () => node.querySelector("button")!.click());
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("Could not save changes");
  await act(async () => root.unmount());
});
it("loads two named group briefs and the concurrency setting on demand", async () => {
  vi.mocked(rpc.briefs.list).mockResolvedValue([
    brief,
    {
      ...brief,
      groupId: "beta",
      groupName: "Beta",
      threadId: "thread-beta",
      content: "## Goal\nPlan Beta",
    },
  ]);
  vi.mocked(rpc.metrics.context).mockResolvedValue({ today: [], sevenDays: [] });
  vi.mocked(rpc.context.settings).mockResolvedValue({ concurrentRuns: 3 } as never);
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<BotContext botId="chief" />));
  await act(async () => {
    const details = node.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  expect(node.textContent).toContain("Release Alpha");
  expect(node.textContent).toContain("Plan Beta");
  expect(node.querySelector("input")?.value).toBe("3");
  expect(rpc.briefs.list).toHaveBeenCalledWith({ botId: "chief", groupId: undefined });
  await act(async () => root.unmount());
});

it("shows the last failure and next try time, and removes the time once retry state clears", async () => {
  const node = document.createElement("div");
  const root = createRoot(node);
  const nextAttemptAt = "2026-10-04T08:00:00Z";
  await act(async () =>
    root.render(
      <BriefDocument
        saved={vi.fn()}
        brief={{
          ...brief,
          reason: "Hermes needs a model with at least 64K context; change the model and try again.",
          nextAttemptAt,
        }}
      />,
    ),
  );
  expect(node.textContent).toContain("Hermes needs a model with at least 64K context");
  expect(node.querySelector('[data-testid="brief-next-try"]')?.textContent).toBe(
    `Next try at ${new Date(nextAttemptAt).toLocaleString()}`,
  );
  await act(async () => root.render(<BriefDocument brief={brief} saved={vi.fn()} />));
  expect(node.querySelector('[data-testid="brief-next-try"]')).toBeNull();
  await act(async () => root.unmount());
});

it("keeps a connected integration visible when its tools need review", async () => {
  vi.mocked(rpc.integrations.available).mockResolvedValueOnce([
    { id: "one", name: "Notes", toolsNeedReview: true },
  ]);
  vi.mocked(rpc.briefs.list).mockResolvedValueOnce([]);
  vi.mocked(rpc.metrics.context).mockResolvedValueOnce({ today: [], sevenDays: [] });
  vi.mocked(rpc.context.settings).mockResolvedValueOnce({ concurrentRuns: 3 } as never);
  const node = document.createElement("div");
  const root = createRoot(node);
  await act(async () => root.render(<BotContext botId="bot" />));
  await act(async () => {
    node.querySelector("details")!.open = true;
    node.querySelector("details")!.dispatchEvent(new Event("toggle"));
  });
  expect(node.textContent).toContain("Notes — Connected · tools need review");
  expect(node.textContent).not.toContain("None available");
  await act(async () => root.unmount());
});

it("saves only a changed number of runs, and says so when that fails", async () => {
  vi.mocked(rpc.bots.update).mockReset();
  vi.mocked(rpc.briefs.list).mockResolvedValue([]);
  vi.mocked(rpc.metrics.context).mockResolvedValue({ today: [], sevenDays: [] });
  vi.mocked(rpc.context.settings)
    .mockRejectedValueOnce(new Error("Failed to fetch"))
    .mockResolvedValue({ concurrentRuns: 8 } as never);
  const node = document.body.appendChild(document.createElement("div"));
  const root = createRoot(node);
  await act(async () => root.render(<BotContext botId="chief" />));
  await act(async () => {
    const details = node.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
  // Without the saved number there is nothing to show, and nothing to save by accident.
  expect(node.textContent).toContain("Could not load data");
  expect(node.textContent).not.toContain("None available");
  expect(node.querySelector("input")).toBeNull();
  await act(async () => node.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  const input = node.querySelector("input")!;
  expect(input.value).toBe("8");
  const leave = async (value?: string) => {
    await act(async () => {
      if (value) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => void input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  };
  await leave();
  await leave("40");
  expect(input.value).toBe("8");
  expect(rpc.bots.update).not.toHaveBeenCalled();
  vi.mocked(rpc.bots.update).mockRejectedValueOnce(new Error("Failed to fetch"));
  await leave("4");
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("Could not save changes");
  await leave();
  expect(rpc.bots.update).toHaveBeenCalledTimes(2);
  expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "chief", concurrentRuns: 4 });
  expect(node.querySelector('[role="alert"]')).toBeNull();

  // A second choice before the first one is stored is sent after it, also when it is the old one.
  let stored!: () => void;
  vi.mocked(rpc.bots.update).mockReturnValueOnce(
    new Promise((resolve) => {
      stored = () => resolve({} as never);
    }),
  );
  await leave("6");
  await leave("4");
  expect(rpc.bots.update).toHaveBeenCalledTimes(3);
  expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "chief", concurrentRuns: 6 });
  await act(async () => stored());
  expect(rpc.bots.update).toHaveBeenCalledTimes(4);
  expect(rpc.bots.update).toHaveBeenLastCalledWith({ botId: "chief", concurrentRuns: 4 });
  await act(async () => root.unmount());
  node.remove();
});
