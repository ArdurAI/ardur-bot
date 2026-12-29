import type { IntegrationGrant } from "@ardurbot/contracts";

type BotAccess = Pick<IntegrationGrant, "botId" | "access" | "toolIds"> & {
  needsReview?: boolean;
};

/**
 * The choices to save: only those that differ from what the window loaded. A choice that
 * somebody made elsewhere in the meantime, or a limit that waits for a review, stays as it is.
 */
export function changedBotAccess(
  current: readonly BotAccess[],
  loaded: readonly BotAccess[],
  toolIds: readonly string[],
) {
  return current
    .filter((entry) => {
      const before = loaded.find((other) => other.botId === entry.botId);
      if (!before) return entry.access !== "inherit";
      if (before.access !== entry.access) return true;
      // Saving the tools of the space is the review of a bot that uses exactly those.
      if (entry.access === "inherit") return before.needsReview === true;
      return (
        entry.access === "custom" &&
        (entry.toolIds.length !== before.toolIds.length ||
          entry.toolIds.some((id) => !before.toolIds.includes(id)))
      );
    })
    .map((entry) => ({
      botId: entry.botId,
      access: entry.access,
      toolIds: entry.access === "custom" ? entry.toolIds.filter((id) => toolIds.includes(id)) : [],
    }));
}

/**
 * What a bot gets when its checkbox is ticked: its own limit, if it had one when switched off.
 * A limit without tools is one too. When it waits for a review, the window asks for it.
 */
export function restoredBotAccess(botId: string, loaded: readonly BotAccess[]) {
  const before = loaded.find((entry) => entry.botId === botId);
  const needsReview = before?.needsReview ?? false;
  const limited =
    before?.access === "custom" ||
    (before?.access === "none" && (needsReview || before.toolIds.length > 0));
  return limited
    ? { botId, access: "custom" as const, toolIds: before.toolIds, needsReview }
    : { botId, access: "inherit" as const, toolIds: [], needsReview };
}
