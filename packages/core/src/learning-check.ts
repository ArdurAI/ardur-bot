import type { CuratorReport } from "@ardurbot/contracts";

/** A learning check that somebody asked for on this page. */
export interface RequestedLearningCheck {
  at: number;
  /** The newest report before that. The check has begun when another one is the newest. */
  after: string | undefined;
}

const AT_MOST_MS = 60_000;

/**
 * A check ends within seconds of its start, so its page looks again soon. It can wait for a busy
 * worker first, and one that broke off stays "running" for ever: both only count for a minute.
 */
export function learningCheckEndsSoon(
  last: Pick<CuratorReport, "id" | "status" | "startedAt"> | undefined,
  requested: RequestedLearningCheck | null,
  now = Date.now(),
): boolean {
  const running = last?.status === "running";
  if (requested && now - requested.at < AT_MOST_MS) return running || last?.id === requested.after;
  return running && now - Date.parse(last.startedAt) < AT_MOST_MS;
}
