// @vitest-environment jsdom

import { ORPCError } from "@orpc/client";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
}));

import { StartGoalForm } from "./GoalForm";

afterEach(() => {
  document.body.innerHTML = "";
});

it("opens the goal form with the owner controls and a bounded default", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => root.render(<StartGoalForm groupId="group" onStart={vi.fn()} />));
  expect(element.textContent).toContain("Start goal");
  expect(element.textContent).toContain("Objective");
  expect(element.textContent).toContain("Done when (one per line)");
  expect(element.textContent).toContain("Until (defaults to eight hours)");
  expect(element.textContent).toContain("Token limit");
  expect(element.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe("600000");
  expect(element.querySelector("button")?.disabled).toBe(true);
  const docs = element.querySelector<HTMLAnchorElement>(
    'a[aria-label="Learn more about Start goal"]',
  );
  expect(docs?.href).toBe("https://ardur.ai/docs/features/group-goals/#step-fill-goal-form");
  expect(docs?.target).toBe("_blank");
  const objective = element.querySelector<HTMLInputElement>("input:not([type])")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      objective,
      "Draft objective",
    );
    objective.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => docs!.click());
  expect(objective.value).toBe("Draft objective");
  await act(async () => root.unmount());
});

it("says that it takes ten conditions, and sends nothing", async () => {
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const onStart = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<StartGoalForm groupId="group" onStart={onStart} />));
  await typeObjective(element, "Make tea");
  const start = [...element.querySelectorAll("button")].find(
    (button) => button.textContent === "Start goal",
  )!;
  const type = async (lines: number) => {
    const field = element.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "The cup is warm\n\n".repeat(lines),
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => start.click());
  };
  await type(11);
  expect(onStart).not.toHaveBeenCalled();
  expect(element.querySelector('[role="alert"]')?.textContent).toBe("List at most 10 conditions.");
  await type(10);
  expect(onStart.mock.calls[0]![0].doneWhen).toHaveLength(10);
  expect(element.querySelector('[role="alert"]')).toBeNull();
  await act(async () => root.unmount());
});

async function typeObjective(element: HTMLElement, value: string) {
  const objective = element.querySelector<HTMLInputElement>("input:not([type])")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      objective,
      value,
    );
    objective.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it.each([
  [
    "board-link",
    new ORPCError("BAD_REQUEST", {
      message: "localized server text the client must not match",
      data: { reason: "board-link" },
    }),
    "Could not link that board item.",
  ],
  [
    "other",
    new ORPCError("BAD_REQUEST", { message: "deadline in the past" }),
    "Could not start goal. Check the deadline and try again.",
  ],
  [
    "active-goal",
    new ORPCError("CONFLICT", { data: { reason: "active-goal" } }),
    "This group already has a goal. Stop it, or accept its result when it is done.",
  ],
  [
    "too long",
    new ORPCError("BAD_REQUEST", {
      data: { issues: [{ code: "too_big", origin: "string", maximum: 4000 }] },
    }),
    "A text is too long. The limit is 4000 characters.",
  ],
  [
    "generic",
    new Error("private diagnostic"),
    "Could not start goal. Check the deadline and try again.",
  ],
] as const)(
  "matches the server error by code (%s), not its text",
  async (_kind, failure, shown) => {
    const element = document.createElement("div");
    document.body.append(element);
    const root = createRoot(element);
    const onStart = vi.fn().mockRejectedValue(failure);
    await act(async () => root.render(<StartGoalForm groupId="group" onStart={onStart} />));
    await typeObjective(element, "Draft objective");
    await act(async () => {
      [...element.querySelectorAll("button")]
        .find((button) => button.textContent === "Start goal")!
        .click();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(element.querySelector('[role="alert"]')?.textContent).toBe(shown);
    expect(element.textContent).not.toContain("private diagnostic");
    await act(async () => root.unmount());
  },
);
