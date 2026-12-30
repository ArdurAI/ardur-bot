// @vitest-environment jsdom
import { ORPCError } from "@orpc/client";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changeInput } from "../../test/settings-ui";
import { SkillDraftCard } from "./SkillDraftCard";

const skills = vi.hoisted(() => ({ updateDraft: vi.fn(), save: vi.fn(), testRun: vi.fn() }));
vi.mock("../../lib/rpc", () => ({ rpc: { skills } }));

const draft = (skillId: string) => ({
  kind: "skill_draft" as const,
  skillId,
  name: "Search for tea",
  goal: "Search for tea",
  playbook: {
    whenToUse: "Search for tea",
    inputs: [],
    steps: ["Click left button at (1, 2)."],
    howToCheck: "Look",
    whatToReturn: "A summary",
    approvalBoundaries: "Ask first",
    failureHandling: "Stop",
  },
  status: "draft" as const,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.resetAllMocks();
  skills.updateDraft.mockResolvedValue({ activeRevision: 2 });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <SkillDraftCard block={draft("one")} onRefresh={async () => {}} onAddRoutine={() => {}} />
        <SkillDraftCard block={draft("two")} onRefresh={async () => {}} onAddRoutine={() => {}} />
      </>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const card = () => container.querySelector<HTMLElement>('[data-testid="skill-draft-card"]')!;
const press = (name: string) =>
  act(async () =>
    [...card().querySelectorAll("button")].find((button) => button.textContent === name)!.click(),
  );
const alert = () => container.querySelector('[role="alert"]')?.textContent;

it("says so when a draft could not be saved or tested", async () => {
  skills.save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await press("Save");
  expect(alert()).toBe("Could not save this skill. Try again.");
  expect(card().textContent).not.toContain("Saved");

  skills.testRun.mockRejectedValueOnce(new ORPCError("CONFLICT", { message: "This bot is busy." }));
  await press("Test");
  expect(alert()).toBe("This bot is busy.");
});

it("offers to save again after a saved draft was changed", async () => {
  await press("Save");
  expect(card().textContent).toContain("Saved");
  await changeInput(card().querySelector("input")!, "Search for green tea");
  await press("Save");
  expect(skills.save).toHaveBeenLastCalledWith({ skillId: "one", name: "Search for green tea" });
});

it("takes no changes while it saves", async () => {
  let done!: () => void;
  skills.save.mockReturnValueOnce(new Promise<void>((resolve) => (done = resolve)));
  await press("Save");
  expect(card().querySelector("input")!.matches(":disabled")).toBe(true);
  await act(async () => done());
  expect(card().querySelector("input")!.matches(":disabled")).toBe(false);
});

it("gives the fields of two drafts their own ids", () => {
  const ids = [...container.querySelectorAll("[id]")].map((element) => element.id);
  expect(new Set(ids).size).toBe(ids.length);
});
