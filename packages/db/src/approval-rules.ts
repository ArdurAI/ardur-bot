import type { Prisma } from "./client.js";

export type ApprovalRuleInput = {
  spaceId: string;
  createdByUserId: string;
  effect: "always_allow" | "require_approval";
  matchKind: "tool" | "connector" | "category";
  matchValue: string;
  botId?: string | null;
};

/**
 * Save a rule and drop the opposite one for the same match and scope. Otherwise an older
 * "ask" would keep winning after the owner chose "always allow".
 */
export async function setApprovalRule(
  tx: Pick<Prisma.TransactionClient, "actionApprovalRule" | "$executeRaw">,
  { botId, ...rule }: ApprovalRuleInput,
  options: { overridesBotId?: string } = {},
) {
  const scopeKey = botId ? `bot:${botId}` : "all";
  const { effect, ...match } = rule;
  // Two opposite choices at the same moment would each delete the other's rule, or keep both.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('approval-rules'), hashtext(${`${rule.spaceId}:${rule.createdByUserId}`}))`;
  await tx.actionApprovalRule.deleteMany({
    where: {
      ...match,
      effect: effect === "always_allow" ? "require_approval" : "always_allow",
      scopeKey: options.overridesBotId
        ? { in: [scopeKey, `bot:${options.overridesBotId}`] }
        : scopeKey,
    },
  });
  return tx.actionApprovalRule.upsert({
    where: {
      spaceId_createdByUserId_effect_matchKind_matchValue_scopeKey: { ...rule, scopeKey },
    },
    create: { ...rule, botId: botId ?? null, scopeKey },
    update: {},
  });
}
