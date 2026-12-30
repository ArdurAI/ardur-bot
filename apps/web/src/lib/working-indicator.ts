import { t } from "@lingui/core/macro";

export interface WorkingIndicatorBot {
  name?: string;
  status?: string;
  /** The bot's run is waiting out a provider's rate limit before it tries again. */
  retrying?: boolean;
  /** The run is queued behind a request to use the bot's screen. */
  waitsForScreen?: boolean;
}

/**
 * The thread's working indicator. A room bot whose run is still queued is waiting for a
 * free place, and a bot whose run is queued to retry a provider's rate limit is waiting
 * for the model; the row says so only while every listed bot waits the same way.
 */
export function workingIndicatorLabel(
  bots: readonly WorkingIndicatorBot[],
  options: { room: boolean },
): string {
  const waiting = waitingIndicatorLabel(bots, options);
  if (waiting) return waiting;
  const workingBotName = bots.length === 1 ? bots[0]?.name : undefined;
  return workingBotName != null && workingBotName !== ""
    ? t`${workingBotName} is working`
    : t`Bots are working`;
}

/** What every listed bot waits for. The moving pictures say "working", so only this is written out. */
export function waitingIndicatorLabel(
  bots: readonly WorkingIndicatorBot[],
  options: { room: boolean },
): string | undefined {
  if (bots.length > 0 && bots.every((bot) => bot.retrying)) {
    return t`Waiting for the model`;
  }
  if (bots.length > 0 && bots.every((bot) => bot.waitsForScreen)) {
    return t`Waiting until you answer the screen request above`;
  }
  if (
    options.room &&
    bots.length > 0 &&
    bots.every((bot) => bot.status === "queued" && !bot.retrying)
  ) {
    return t`Waiting for a free place`;
  }
  return undefined;
}
