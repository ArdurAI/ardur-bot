// @vitest-environment jsdom
import type { Routine } from "@ardurbot/contracts";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { renderSettings } from "../test/settings-ui";

vi.mock("../components/FeatureDocsLink", () => ({ FeatureDocsLink: () => null }));
vi.mock("./RoutineHistory", () => ({ RoutineHistory: () => null }));
vi.mock("./RoutineSchedule", () => ({ RoutineSchedule: () => null }));

import {
  draftFromRoutine,
  emptyRoutineDraft,
  RoutineEditor,
  routineChanges,
} from "./RoutineEditor";

it("asks for a new key and keeps what went wrong in view", async () => {
  const onRotateKey = vi.fn();
  const onEnsureWebhook = vi.fn();
  const { container } = await renderSettings(
    <RoutineEditor
      draft={{ ...emptyRoutineDraft(), webhookEnabled: true }}
      onChange={vi.fn()}
      editing={{ id: "routine-1", crons: [], active: true } as unknown as Routine}
      timezone="UTC"
      webhook={{ path: "/hook", secret: null, configured: true }}
      githubPath="/git"
      messageProviders={[]}
      saving={false}
      running={false}
      error="Could not run routine"
      onBack={vi.fn()}
      onClose={vi.fn()}
      onSave={vi.fn()}
      onTestRun={vi.fn()}
      onDelete={vi.fn()}
      onEnsureWebhook={onEnsureWebhook}
      onRotateKey={onRotateKey}
    />,
  );
  const rotate = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Rotate key",
  )!;
  await act(async () => rotate.click());
  expect(onRotateKey).toHaveBeenCalledOnce();
  expect(onEnsureWebhook).not.toHaveBeenCalled();
  // "Test run" is at the top of a long panel, and the message below its last button.
  const alert = container.querySelector('[role="alert"]');
  expect(alert?.textContent).toBe("Could not run routine");
  expect(alert?.classList.contains("sticky")).toBe(true);
});

it("saves only what was changed since the routine was opened", () => {
  const routine: Routine = {
    id: "routine-1",
    botId: "bot-1",
    name: "Tea",
    prompt: "Make tea",
    crons: ["0 9 * * 1,2,3,4,5", "17 4 2 6 *", "0  7 * * *"],
    timezone: "UTC",
    active: true,
    notify: true,
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    lastRunAt: null,
    nextRunAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const opened = draftFromRoutine(routine);
  const sent = (draft: Partial<typeof opened>) =>
    JSON.parse(JSON.stringify(routineChanges(routine, { ...opened, ...draft })));

  expect(sent({})).toEqual({});
  expect(sent({ name: "Coffee" })).toEqual({ name: "Coffee" });
  expect(sent({ name: "", prompt: "" })).toEqual({ name: "Routine", prompt: "Check in." });
  expect(sent({ active: false, webhookEnabled: true })).toEqual({
    active: false,
    webhookEnabled: true,
  });
  expect(sent({ messageProvider: "slack" })).toEqual({ messageProvider: "slack" });
  expect(sent({ schedules: opened.schedules.slice(1, 2) })).toEqual({ crons: ["17 4 2 6 *"] });
  expect(sent({ schedules: [] })).toEqual({ crons: [] });
  const listening = { ...routine, messageProvider: "slack" };
  expect(
    routineChanges(listening, { ...draftFromRoutine(listening), messageProvider: null }),
  ).toMatchObject({ messageProvider: null });
});
