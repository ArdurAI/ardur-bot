import type { ContextSnapshot } from "@ardurbot/contracts";
import { expect, it, vi } from "vitest";
import {
  aggregateContext,
  forwardRecordedBrokerUsage,
  inOrder,
  recordContextUsage,
  resumeContextSnapshot,
} from "./metrics.js";

it("forwards only accepted broker usage deltas once", async () => {
  const sink = vi.fn(async () => undefined);
  await forwardRecordedBrokerUsage(null, sink);
  await forwardRecordedBrokerUsage({ inputTokens: 12, cachedTokens: 4 }, sink);
  expect(sink).toHaveBeenCalledOnce();
  expect(sink).toHaveBeenCalledWith({ inputTokens: 12, cachedTokens: 4 });
});

it("does not let a slow older save replace a newer one", async () => {
  const record = { inputTokens: 0, timeToFirstTokenMs: null as number | null };
  let stored = { ...record };
  const delays = [20, 0];
  const save = inOrder(async () => {
    const copy = { ...record };
    await new Promise((resolve) => setTimeout(resolve, delays.shift()));
    stored = copy;
  });
  record.inputTokens = 100;
  const usage = save();
  await Promise.resolve();
  record.timeToFirstTokenMs = 12;
  await Promise.all([usage, save()]);
  expect(stored).toEqual({ inputTokens: 100, timeToFirstTokenMs: 12 });
});

it("reports a failed save and still runs the next one", async () => {
  const work = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const save = inOrder(work);
  const failed = save();
  const next = save();
  await expect(failed).rejects.toThrow("offline");
  await expect(next).resolves.toBeUndefined();
  expect(work).toHaveBeenCalledTimes(2);
});

it("keeps missing cache coverage unknown across accepted deltas and continuations", () => {
  const snapshot: ContextSnapshot = {
    layers: { stable: 0, brief: 0, summary: 0, messages: 0, recall: 0, message: 0 },
    recallRan: false,
    recallCalls: 0,
    cachedTokens: null,
    inputTokens: null,
    queueWaitMs: null,
    timeToFirstTokenMs: null,
    routingRule: null,
  };
  recordContextUsage(snapshot, null);
  expect(snapshot.inputTokens).toBeNull();
  recordContextUsage(snapshot, { inputTokens: 0, cachedTokens: 0 });
  expect(snapshot).toMatchObject({ inputTokens: 0, cachedTokens: 0 });
  recordContextUsage(snapshot, { inputTokens: 10, cachedTokens: null });
  const resumed = resumeContextSnapshot(snapshot, snapshot);
  recordContextUsage(resumed, { inputTokens: 20, cachedTokens: 5 });
  recordContextUsage(resumed, null);
  expect(resumed).toMatchObject({ inputTokens: 30, cachedTokens: null });
});

it("aggregates recorded samples for bot and group without inventing missing metrics", () => {
  const now = new Date("2026-09-24T12:00:00Z");
  const snapshot: ContextSnapshot = {
    layers: { stable: 100, brief: 100, summary: 100, messages: 100, recall: 0, message: 50 },
    recallRan: false,
    recallCalls: 0,
    cachedTokens: 50,
    inputTokens: 100,
    queueWaitMs: 10,
    timeToFirstTokenMs: 100,
    routingRule: "default",
  };
  const rows = [100, 200, 400].map((timeToFirstTokenMs) => ({
    botId: "chief",
    groupId: "group",
    createdAt: now,
    contextSnapshot: { ...snapshot, timeToFirstTokenMs },
  }));
  rows.push({
    botId: "chief",
    groupId: "group",
    createdAt: now,
    contextSnapshot: {
      ...snapshot,
      cachedTokens: null,
      inputTokens: null,
      timeToFirstTokenMs: null,
    } as unknown as (typeof rows)[number]["contextSnapshot"],
  });
  const [bot, group] = aggregateContext(
    [
      ...rows,
      { ...rows[0]!, createdAt: new Date("2026-09-01") },
      { ...rows[0]!, contextSnapshot: null },
    ],
    new Date("2026-09-24"),
  );
  expect(bot).toMatchObject({
    groupId: null,
    runs: 4,
    measuredFirstTokenRuns: 3,
    measuredCacheRuns: 3,
    timeToFirstTokenP50Ms: 200,
    timeToFirstTokenP95Ms: 400,
    averagePromptCharacters: 450,
    cacheHitRatio: 0.5,
  });
  expect(group?.groupId).toBe("group");
  expect(
    resumeContextSnapshot(
      { ...snapshot, recallCalls: 1 },
      { ...snapshot, recallCalls: 2, cachedTokens: null },
    ),
  ).toMatchObject({
    timeToFirstTokenMs: 100,
    recallCalls: 3,
    cachedTokens: null,
    inputTokens: 100,
  });
  expect(resumeContextSnapshot(snapshot, null)).toBe(snapshot);
  expect(
    aggregateContext(
      [{ ...rows[0]!, contextSnapshot: { ...snapshot, cachedTokens: 101 } }],
      now,
    )[0],
  ).toMatchObject({ measuredCacheRuns: 0, cacheHitRatio: null });
  expect(
    aggregateContext(
      [{ ...rows[0]!, contextSnapshot: { ...snapshot, cachedTokens: null, inputTokens: null } }],
      now,
    )[0]?.cacheHitRatio,
  ).toBeNull();
});
