import type { BackgroundJob, JobPublisher } from "@ardurbot/adapter-kit";
import type { PrismaClient } from "@ardurbot/db";
import { getLogger } from "@ardurbot/logging";
import { LEARNING_POLICY_VERSION, loadLearningRecords } from "./learning-records.js";

export async function enqueueLearningReview(
  deps: { prisma: PrismaClient; jobs: JobPublisher },
  runId: string,
) {
  const run = await deps.prisma.run.findUnique({ where: { id: runId }, select: { spaceId: true } });
  if (!run) return;
  const config = await deps.prisma.spaceLearningConfig.findUnique({
    where: { spaceId: run.spaceId },
  });
  if (!config?.enabled) return;
  const source = await loadLearningRecords(deps.prisma, runId);
  if (!source) return;
  await deps.jobs.enqueue({
    name: "learning.review",
    payload: {
      runId,
      historyGeneration: source.run.thread.historyCompactionGeneration,
      evidenceWatermark: source.watermark,
      policyVersion: LEARNING_POLICY_VERSION,
    },
    replaceKey: `learning.review:${runId}`,
    availableAt: new Date(Date.now() + 1500),
  });
}

/** A run completion or feedback schedules one pass this far ahead; later triggers join it. */
export const INSIGHTS_DEBOUNCE_MS = 15 * 60_000;

/**
 * Debounced: the first trigger schedules a pass; triggers before it runs join that pass. After a
 * clear or a bot deletion the pass runs now instead, so removed requests stop being quoted.
 */
export async function enqueueLearningInsights(
  { jobs }: { jobs: JobPublisher },
  identity: { spaceId: string; userId: string },
  options: { immediate?: boolean } = {},
) {
  const job: BackgroundJob = {
    name: "learning.insights",
    payload: { ...identity },
    replaceKey: `learning.insights:${identity.spaceId}:${identity.userId}`,
    ...(options.immediate
      ? {}
      : { preserveRunAt: true, availableAt: new Date(Date.now() + INSIGHTS_DEBOUNCE_MS) }),
  };
  try {
    await jobs.enqueue(job);
  } catch (firstError) {
    // Retry the same job: a debounced pass keeps its original deadline and an
    // immediate pass still runs now, so removed requests stop being quoted.
    const retry = async (delayMs: number) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
      });
      await jobs.enqueue(job);
    };
    void retry(250)
      .catch(() => retry(1_000))
      .catch((error) => getLogger().error("learning.insights enqueue retries exhausted", error));
    throw firstError;
  }
}
