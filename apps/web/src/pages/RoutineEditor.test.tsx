// @vitest-environment jsdom
import type { Routine } from "@ardurbot/contracts";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { renderSettings } from "../test/settings-ui";

vi.mock("../components/FeatureDocsLink", () => ({ FeatureDocsLink: () => null }));
vi.mock("./RoutineHistory", () => ({ RoutineHistory: () => null }));
vi.mock("./RoutineSchedule", () => ({ RoutineSchedule: () => null }));

import { emptyRoutineDraft, RoutineEditor } from "./RoutineEditor";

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
