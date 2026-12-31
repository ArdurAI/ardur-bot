import * as z from "zod";
import { BotSecretDestination } from "./bot-secrets.js";
import { ChiefDispatchSchema, ChiefReceiptKeySchema, ChiefResultSchema } from "./chief-loop.js";
import {
  CommandAuditPayloadSchema,
  CommandBlockSchema,
  CommandEventPayloadSchema,
  ToolResumedPayloadSchema,
} from "./command-blocks.js";
import { ContextSnapshotSchema } from "./context.js";
import { Id } from "./ids.js";
import { McpTransportSchema } from "./mcp.js";
import { RunFailurePayloadSchema } from "./provider-errors.js";
import { FeedbackSchema } from "./reactions.js";
import { RuntimeConfigOperationManifestSchema } from "./runtime-config.js";

export const ProductEventType = z.enum([
  "thread.message.created",
  "thread.cleared",
  "thread.message.updated",
  "thread.message.reaction",
  "thread.progress",
  "thread.artifact",
  "thread.ask",
  "thread.choice",
  "thread.meta",
  "thread.computer",
  "thread.subagent",
  "thread.cloud_agent",
  "run.started",
  "run.suspended",
  "run.resumed",
  "run.context",
  "run.configurationApplied",
  "run.checkpointed",
  "run.waiting_input",
  "run.retry_scheduled",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "computer.status",
  "computer.file.changed",
  "computer.takeover.requested",
  "computer.placement.requested",
  "computer.takeover.granted",
  "computer.takeover.released",
  "memory.revised",
  "routine.created",
  "routine.updated",
  "routine.fired",
  "skill.teaching.started",
  "skill.teaching.stopped",
  "skill.draft.created",
  "skill.saved",
  "effect.recorded",
  "command.intent",
  "command.started",
  "command.finished",
  "command.exported",
  "command.shared",
  "agent.tool.called",
  "agent.tool.completed",
  "agent.tool.resumed",
  "effect.reconciled",
  "usage.recorded",
  "delegation.progress",
  "bot.spawned",
  "bot.updated",
  "bot.pinBackfilled",
  "bot.archived",
  "bot.deleted",
  "group.created",
  "group.updated",
  "group.memberModelPin.set",
  "group.memberModelPin.cleared",
  "group.handoff",
  "chief.control",
  "goal.started",
  "goal.assigned",
  "goal.wake",
  "goal.stopped",
  "goal.exhausted",
  "goal.submitted",
  "goal.plan-updated",
  "goal.plan-outcome",
  "goal.plan-step",
  "goal.accepted",
  "goal.rejected",
  "bot.message.queued",
  "bot.message.delivered",
  "bot.message.read",
  "bot.message.replied",
  "bot.message.held",
  "bot.message.denied",
  "bot.message.expired",
  "bot.traffic.paused",
  "bot.traffic.resumed",
  "bot.traffic.limited",
]);
export type ProductEventType = z.infer<typeof ProductEventType>;

export const MessageRole = z.enum(["user", "bot", "system"]);
export const BotMessageIntent = z.enum(["request", "result", "question", "status", "fyi"]);
export type BotMessageIntent = z.infer<typeof BotMessageIntent>;

export const MAX_CHART_DATA_ROWS = 5_000;

const ChartSpec = z.record(z.string(), z.any());

function embeddedChartRowCount(spec: Record<string, unknown>): number {
  const specData = Array.isArray(spec.data) ? spec.data.length : 0;
  const markData = Array.isArray(spec.marks)
    ? spec.marks.reduce((total, mark) => {
        if (!mark || typeof mark !== "object" || !Array.isArray(mark.data)) return total;
        return total + mark.data.length;
      }, 0)
    : 0;
  return specData + markData;
}

const ChartBlock = z
  .object({
    kind: z.literal("chart"),
    name: z.string(),
    /** Declarative Observable Plot spec, validated by render_plot before publish.
        z.any keeps the inferred type JSON-assignable for persistence. */
    spec: ChartSpec,
    data: z.array(z.any()).max(MAX_CHART_DATA_ROWS),
  })
  .superRefine((block, ctx) => {
    if (block.data.length + embeddedChartRowCount(block.spec) <= MAX_CHART_DATA_ROWS) return;
    ctx.addIssue({
      code: "custom",
      message: `Chart data exceeds the ${MAX_CHART_DATA_ROWS.toLocaleString("en-US")}-row limit`,
    });
  });

export const SecretAskPurpose = z.enum(["otp", "password", "api_key"]);
export type SecretAskPurpose = z.infer<typeof SecretAskPurpose>;

export const GroupModelFailureNotice = z.object({
  id: z.enum([
    "group-model-locality-denied",
    "group-model-credential-missing",
    "group-model-usage-limit",
    "group-model-sign-in-expired",
    "group-model-unavailable",
  ]),
  botName: z.string(),
});
export type GroupModelFailureNotice = z.infer<typeof GroupModelFailureNotice>;

export const MessageBlock = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("chief_result"),
    result: ChiefResultSchema,
    name: z.string(),
    mimeType: z.string(),
    botId: Id,
    groupId: Id.optional(),
  }),
  z.object({
    kind: z.literal("chief_receipt"),
    requestMessageId: Id,
    key: ChiefReceiptKeySchema,
    chiefDispatch: ChiefDispatchSchema.optional(),
    memberName: z.string().optional(),
    text: z.string(),
  }),
  z.object({ kind: z.literal("command"), command: CommandBlockSchema }),
  z.object({
    kind: z.literal("text"),
    text: z.string(),
    notice: GroupModelFailureNotice.optional(),
  }),
  z.object({
    kind: z.literal("card"),
    lines: z.array(z.object({ k: z.string(), v: z.string() })),
  }),
  z.object({
    kind: z.literal("ask"),
    text: z.string(),
    approvalEffectId: Id.optional(),
    peerHold: z.boolean().optional(),
    /** A held desk request whose approval binds one exact effect, not preparation. */
    peerEffectBound: z.boolean().optional(),
    detail: z.string().optional(),
    /** Exact approval text: render verbatim, with expandable full contents. */
    preformatted: z.boolean().optional(),
    input: z.enum(["text", "secret"]).optional(),
    /** Why the secret is needed; drives field label on the masked card. */
    purpose: SecretAskPurpose.optional(),
    credential: BotSecretDestination.optional(),
    status: z.enum(["pending", "answered"]).optional(),
    answer: z.string().optional(),
    actions: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          outcome: z.enum(["created", "cancelled"]).optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    kind: z.literal("choice"),
    question: z.string(),
    subtitle: z.string().optional(),
    options: z.array(z.object({ id: z.string(), letter: z.string(), label: z.string() })),
    /** Set once the user picks an option; renders the picker as answered. */
    answerId: z.string().optional(),
  }),
  z.object({
    /** Inline app authorization card (Composio-backed): logo, name, one-line
        description, and an Authorize button that flips to connected. */
    kind: z.literal("app_connect"),
    connectorId: z.string().optional(),
    provider: z.string(),
    name: z.string(),
    description: z.string(),
    logo: z.string().nullable(),
    status: z.enum(["pending", "connected"]),
  }),
  z.object({
    kind: z.literal("connect"),
    name: z.string(),
    initial: z.string(),
    color: z.string(),
    status: z.enum(["pending", "connected"]),
  }),
  z.object({
    kind: z.literal("computer"),
    state: z.string(),
    text: z.string(),
  }),
  z.object({ kind: z.literal("meta"), text: z.string() }),
  z.object({
    kind: z.literal("progress"),
    text: z.string(),
    /** Provider-generated tool status rather than assistant-authored narration. */
    activity: z.literal(true).optional(),
    /** Supplied reasoning summary; without it a plain progress block is narration. */
    reasoning: z.literal(true).optional(),
    /** The reply's text is still growing; drives the typewriter cursor. */
    streaming: z.literal(true).optional(),
    pendingToolNames: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal("steps"),
    steps: z.array(
      z.object({
        label: z.string(),
        count: z.number().int().positive(),
        /** How many of these calls came back with an error. Absent when none did. */
        failed: z.number().int().positive().optional(),
      }),
    ),
    durationMs: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.literal("subagent"),
    agentId: z.string(),
    name: z.string(),
    task: z.string(),
    status: z.enum(["running", "completed", "failed"]),
    progress: z.string().optional(),
    result: z.string().optional(),
  }),
  z.object({
    kind: z.literal("child_bot"),
    botId: z.string(),
    name: z.string(),
    title: z.string().optional(),
    status: z.enum(["created", "archived", "deleted"]),
  }),
  z.object({
    /** Compact card for a remote cloud coding agent (not the bot computer). */
    kind: z.literal("cloud_agent"),
    agentId: z.string(),
    title: z.string(),
    status: z.enum(["running", "finished", "failed", "cancelled"]),
    url: z.string(),
    branch: z.string().optional(),
    prUrl: z.string().optional(),
    latestRunId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("skill_draft"),
    activeRevision: z.number().int().positive().optional(),
    skillId: Id,
    name: z.string(),
    goal: z.string(),
    playbook: z.object({
      whenToUse: z.string(),
      inputs: z.array(z.string()),
      steps: z.array(z.string()),
      howToCheck: z.string(),
      whatToReturn: z.string(),
      approvalBoundaries: z.string(),
      failureHandling: z.string(),
    }),
    status: z.enum(["draft", "saved"]),
  }),
  ChartBlock,
  z.object({
    /** Approval card for an agent-created MCP server. The user completes the
        OAuth popup (or confirms no authorization is needed) in the UI. */
    kind: z.literal("mcp_approval"),
    name: z.string(),
    serverId: Id,
    transport: McpTransportSchema,
    endpoint: z.string().nullable(),
    /** The program with its arguments, for a server that runs as a program. */
    command: z.string().nullish(),
    needsOAuth: z.boolean(),
  }),
  z.object({
    kind: z.literal("image"),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
  }),
  z.object({
    kind: z.literal("file"),
    artifactId: Id,
    mimeType: z.string(),
    name: z.string(),
    size: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("handoff"),
    chiefDispatch: ChiefDispatchSchema.optional(),
    fromBotId: Id,
    toBotId: Id,
    text: z.string(),
    /** Links ownership transfers in one user-started group turn. */
    hop: z.number().int().positive().optional(),
  }),
  z.object({
    /** A group-chat message delivered into a member bot's own thread. */
    kind: z.literal("channel_message"),
    provider: z.string(),
    /** Per-message network when a provider spans multiple transports. */
    transport: z.string().optional(),
    channelId: Id,
    fromAddress: z.string(),
    fromLabel: z.string(),
    text: z.string(),
    /** Set when the bot's own owner wrote it. Everything else in a group comes from somebody else. */
    fromOwner: z.literal(true).optional(),
    hop: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /** Shown in the sending bot's own chat, so the user can see what it sent. */
    kind: z.literal("bot_message_sent"),
    chiefDispatch: ChiefDispatchSchema.optional(),
    toBotId: Id,
    toBotName: z.string(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
    delegationId: Id.optional(),
    deliveryId: Id.optional(),
    deliveryState: z
      .enum([
        "held",
        "queued",
        "delivered",
        "read",
        "replied",
        "denied",
        "expired",
        "cancelled",
        "failed",
      ])
      .optional(),
    queuedForBusy: z.boolean().optional(),
  }),
  z.object({
    /** Peer content in a bot's chat: an incoming prompt or a completed reply. */
    kind: z.literal("bot_message_received"),
    fromBotId: Id,
    fromBotName: z.string(),
    /** The sender belongs to somebody else and wrote over an agent connection. */
    fromAnotherPerson: z.boolean().optional(),
    recipientBotName: z.string().optional(),
    text: z.string(),
    intent: BotMessageIntent.optional(),
    delegationId: Id.optional(),
    deliveryId: Id.optional(),
    deliveryState: z
      .enum([
        "held",
        "queued",
        "delivered",
        "read",
        "replied",
        "denied",
        "expired",
        "cancelled",
        "failed",
      ])
      .optional(),
    queuedForBusy: z.boolean().optional(),
    /** Completed replies may be bounded in the coordinator receipt. */
    truncated: z.boolean().optional(),
    fullLength: z.number().int().nonnegative().optional(),
    /** Sender-thread echo this delivery answers, when applicable. */
    returnToMessageId: Id.optional(),
    /** Links in a bot-started chain; absent when a person started it. */
    hop: z.number().int().nonnegative().optional(),
  }),
  z.object({
    /**
     * One group-coordination round: the coordinator's request to room members and
     * how each asked member fared. This is coordination, not a reply — surfaces
     * collapse it to a single line and show the details only when expanded.
     */
    kind: z.literal("coordination"),
    /** The ask's idempotency key (`group-ask:<round>:<run>:<callId>`); identifies the round. */
    nonce: z.string(),
    /** Ask round within the coordinator's turn chain, 1-based. */
    round: z.number().int().positive(),
    /** The request exactly as the asked members received it. */
    text: z.string(),
    /** Short progress notes the coordinator posted while the round was open. */
    updates: z.array(z.string()),
    members: z.array(
      z.object({
        botId: Id,
        name: z.string(),
        outcome: z.enum(["pending", "answered", "failed", "stopped", "waiting"]),
        /** Why a failed member could not answer, as a code each screen translates. */
        reasonCode: z
          .enum(["auth", "rate-limit", "model-unavailable", "stopped", "other"])
          .optional(),
        /** Legacy plain cause; early rounds stored an English sentence here. */
        reason: z.string().optional(),
      }),
    ),
    /** Wall-clock of the latest edit, for readers that order the line by activity. */
    updatedAt: z.string().optional(),
  }),
]);
export type MessageBlock = z.infer<typeof MessageBlock>;

export const ProductEventSchema = z
  .object({
    id: Id,
    spaceId: Id,
    threadId: Id,
    botId: Id,
    seq: z.number().int().nonnegative(),
    type: ProductEventType,
    runId: Id.optional(),
    createdAt: z.string(),
    payload: z.record(z.string(), z.unknown()),
  })
  .superRefine((event, ctx) => {
    if (event.type === "run.context") {
      const result = ContextSnapshotSchema.safeParse(event.payload);
      if (!result.success)
        for (const issue of result.error.issues)
          ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
    }
    if (event.type === "run.configurationApplied") {
      const result = z
        .strictObject({
          operationId: Id,
          sourceRunId: Id,
          manifest: RuntimeConfigOperationManifestSchema,
          hash: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .safeParse(event.payload);
      if (!result.success)
        for (const issue of result.error.issues)
          ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
    }
    if (event.type.startsWith("command.")) {
      const schema =
        event.type === "command.exported" || event.type === "command.shared"
          ? CommandAuditPayloadSchema
          : CommandEventPayloadSchema;
      const parsed = schema.safeParse(event.payload);
      if (!parsed.success)
        for (const issue of parsed.error.issues)
          ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
    }
    if (event.type === "agent.tool.resumed") {
      const parsed = ToolResumedPayloadSchema.safeParse(event.payload);
      if (!parsed.success)
        for (const issue of parsed.error.issues)
          ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
    }
    if (
      event.type !== "run.failed" ||
      (event.payload.providerErrorKind === undefined && event.payload.runtimeProblem === undefined)
    )
      return;
    const result = RunFailurePayloadSchema.safeParse(event.payload);
    if (!result.success) {
      for (const issue of result.error.issues)
        ctx.addIssue({ ...issue, path: ["payload", ...issue.path] });
    }
  });
export type ProductEvent = z.infer<typeof ProductEventSchema>;

export const ThreadMessageSchema = z.object({
  feedback: z.array(FeedbackSchema).optional(),
  id: Id,
  threadId: Id,
  seq: z.number().int().nonnegative(),
  role: MessageRole,
  blocks: z.array(MessageBlock),
  botId: Id.optional(),
  replyToMessageId: Id.optional(),
  replyQuote: z.string().optional(),
  runId: Id.optional(),
  /**
   * Another program's event wrote this message. Only the server can say so: a person can write
   * the same text, and their words must stay readable.
   */
  fromEvent: z.literal(true).optional(),
  createdAt: z.string(),
});
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

export function canReactToThreadMessage(message: Pick<ThreadMessage, "id" | "blocks">): boolean {
  return (
    !message.id.startsWith("progress:") &&
    !message.id.startsWith("subagent:") &&
    !message.blocks.some((block) => block.kind === "channel_message")
  );
}
