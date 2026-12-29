import {
  ProtectedLocationsPatchInputSchema,
  ProtectedLocationsReadInputSchema,
  ProtectedLocationViewsSchema,
} from "@ardurbot/contracts/protected-locations";
import { eventIterator, oc } from "@orpc/contract";
import * as z from "zod";
import { accountContract } from "./account.js";
import { AiConsentQuerySchema, AiConsentStatusSchema } from "./ai-consent.js";
import { ATTACHMENT_MAX_BASE64_LENGTH, ATTACHMENT_MAX_COUNT } from "./attachments.js";
import { boardContract } from "./board.js";
import { botCommsContract } from "./bot-comms.js";
import {
  CapabilityPreferencesPatchSchema,
  CapabilityPreferencesSchema,
  CapabilitySettingsSchema,
  ComputerNetworkInputSchema,
} from "./capability-settings.js";
import { ThreadSendResultSchema } from "./chief-loop.js";
import { CommandBlockSchema } from "./command-blocks.js";
import { ComparisonExportSchema, comparisonsContract } from "./comparison.js";
import {
  ComputerConfigurationSchema,
  ComputerConnectionInputSchema,
  ComputerConnectionSettingsSchema,
} from "./computer-connections.js";
import {
  BriefSchema,
  ConcurrentRunsSchema,
  ContextBudgetsSchema,
  ContextMetricsSchema,
  ContextSettingsSchema,
} from "./context.js";
import { customizationContract } from "./customization.js";
import { dashboardContract, RoutineOverviewSchema, UsageSummarySchema } from "./dashboard.js";
import { delegationsContract } from "./delegation.js";
import { devicesContract, pairingContract } from "./dispatch.js";
import type { ThreadSnapshot } from "./domain.js";
import {
  ActionApprovalRuleSchema,
  ActionAutoReviewSettingsSchema,
  AgentSecretInputSchema,
  AgentSecretSchema,
  AgentSkillCatalogEntrySchema,
  AgentSkillSchema,
  AppBootstrapSchema,
  ArtifactSchema,
  ArtifactWithContentSchema,
  AvatarStyleSchema,
  BotMcpServerSchema,
  BotSchema,
  BotSectionSchema,
  CapabilityInstallSchema,
  ClearGroupMemberModelPinInput,
  ComputerModeSchema,
  ComputerReleaseReasonSchema,
  ComputerStatusSchema,
  ComputerUpdateSchema,
  ConnectionCatalogItemSchema,
  ConnectionSchema,
  CreateAgentSkillInput,
  CreateBotInput,
  CreateGroupInput,
  CreateRoutineInput,
  CreateScratchpadItemInput,
  DeploymentSettingsSchema,
  ExternalConversationPolicySchema,
  GroupDetailSchema,
  GroupSchema,
  IntegrationCatalogResultSchema,
  McpServerConfigInput,
  McpServerSchema,
  MemoryScopeSchema,
  MeSchema,
  MessagingAgentConnectionSchema,
  MessagingChannelMembershipSchema,
  MessagingLinkedIdentitySchema,
  MessagingStatusSchema,
  ModelCatalogEntrySchema,
  ModelConnectInputSchema,
  ModelCredentialSchema,
  ModelIdSchema,
  ModelOAuthBeginSchema,
  REPLY_QUOTE_MAX_LENGTH,
  ReorderBotsInput,
  RoutineSchema,
  ScratchpadItemSchema,
  ScratchpadItemStatusSchema,
  ServerUpdateCheckSchema,
  ServerUpdateRequestSchema,
  ServerUpdateRunSchema,
  ServerUpdateStatusSchema,
  SetGroupMemberModelPinInput,
  SkillPlaybookSchema,
  SpaceMemoryConfigSchema,
  SpaceNavigationSchema,
  SpaceSchema,
  TaughtSkillSchema,
  TeachRecordingEventSchema,
  ThreadMessagePageSchema,
  ThreadSnapshotSchema,
  UpdateAgentSkillInput,
  UpdateBotInput,
  UpdateExternalConversationPolicyInput,
  UpdateGroupInput,
  UsageRecordSchema,
  VoiceCatalogEntrySchema,
  VoiceCredentialSchema,
  VoiceInfoSchema,
  VoiceStatusSchema,
} from "./domain.js";
import { ProductEventSchema } from "./events.js";
import { evidenceContract } from "./evidence.js";
import { featuresContract } from "./features.js";
import {
  FleetConnectionDetailsSchema,
  FleetSchema,
  FleetTargetSchema,
  FleetTestResultSchema,
  FleetUpdateResultSchema,
  PlacementSettingsSchema,
} from "./fleet.js";
import { type GoalsContract, goalsContract } from "./goal.js";
import { HostStatusSchema } from "./host-bridge.js";
import {
  IDE_FILE_BYTES,
  IdeChangeSchema,
  IdeEntrySchema,
  IdeFileSchema,
  IdePathSchema,
  IdeRootSchema,
} from "./ide.js";
import { Id, IsoDate } from "./ids.js";
import {
  IntegrationCatalogListSchema,
  IntegrationConnectionSchema,
  IntegrationGrantSchema,
  IntegrationManifestSchema,
  IntegrationResourceChoiceSchema,
  IntegrationResourceConstraintsSchema,
  IntegrationResourceKindSchema,
  IntegrationResourceToolSchema,
  IntegrationToolReviewSchema,
  SpaceToolPoliciesSchema,
} from "./integration-catalog.js";
import {
  IntegrationProviderConfigSchema,
  IntegrationSetupStateSchema,
} from "./integration-settings.js";
import {
  CuratorReportSchema,
  LearningActionSchema,
  LearningCountsSchema,
  LearningEditSchema,
  LearningGrantInputSchema,
  LearningGrantSchema,
  LearningInboxSchema,
  LearningJourneyEntrySchema,
  LearningObservationSchema,
  LearningProposalSchema,
  ProposalEvidenceSchema,
  SetLearningReviewerInput,
  SpaceLearningConfigInput,
  SpaceLearningConfigSchema,
} from "./learning.js";
import { LearningInsightsSchema } from "./learning-insights.js";
import {
  LocalImportActionSchema,
  LocalImportResponseSchema,
  LocalImportRootsSchema,
  LocalImportSelectionSchema,
  LocalImportStatusSchema,
} from "./local-import.js";
import { McpCredentialFlagsSchema, McpHeadersSchema } from "./mcp.js";
import {
  MemoryBundleSchema,
  MemoryDocumentHeadSchema,
  MemoryDocumentPageSchema,
  MemoryHistoryPageSchema,
  MemoryImportPreviewSchema,
  MemoryPageInput,
  MemoryScopeRemapSchema,
  MemorySyncStateSchema,
} from "./memory-documents.js";
import { MemoryIntentInputSchema } from "./memory-intent.js";
import { channelPairingContract } from "./messaging-actions.js";
import { OllamaPullProgressSchema, OllamaStatusSchema } from "./ollama.js";
import {
  NotificationActivitySchema,
  PreferencesPatchSchema,
  UserPreferencesSchema,
} from "./preferences.js";
import { ExportDownloadSchema } from "./privacy.js";
import { FeedbackReasonSchema, MessageReactionSchema } from "./reactions.js";
import { RoutineRunSchema, RunsListOutputSchema } from "./runs.js";
import { HermesRuntimeConfigPreviewSchema, RuntimeConfigIssueSchema } from "./runtime-config.js";
import { RuntimeCapabilityReportSchema } from "./runtime-evidence.js";
import { RuntimeAvailabilitySchema, RuntimeKindSchema, RuntimePinSchema } from "./runtime-pins.js";
import { RuntimeReliabilitySchema } from "./runtime-reliability.js";
import { SearchQueryOutputSchema } from "./search.js";
import { teamContract } from "./team.js";
import {
  WorkspaceContextSchema,
  WorkspaceFileSchema,
  WorkspaceFilesSchema,
  WorkspaceGitSchema,
  WorkspaceRootBindingSchema,
  WorkspaceTasksSchema,
} from "./workspace.js";

const botId = z.object({ botId: Id });
const groupId = z.object({ groupId: Id });

const threadTarget = z
  .object({
    botId: Id.optional(),
    groupId: Id.optional(),
    threadId: Id.optional(),
  })
  .superRefine((input, ctx) => {
    const hasBot = Boolean(input.botId);
    const hasGroup = Boolean(input.groupId);
    if (hasBot === hasGroup) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of botId or groupId",
        path: ["botId"],
      });
    }
  });

const structuredMentionTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bot"), id: Id }),
  z.object({ kind: z.literal("group"), id: Id }),
  z.object({ kind: z.literal("routine"), id: Id }),
  z.object({ kind: z.literal("connector"), id: Id }),
  z.object({ kind: z.literal("mcp"), id: Id }),
  z.object({ kind: z.literal("folder"), id: z.string().min(1).max(4096) }),
]);

const threadSendInput = threadTarget
  .safeExtend({
    text: z.string().optional(),
    artifactIds: z.array(Id).max(ATTACHMENT_MAX_COUNT).optional(),
    /** Bare bot ids (legacy) or typed mention chips from the composer. */
    mentions: z
      .array(z.union([Id, structuredMentionTarget]))
      .max(64)
      .optional(),
    replyToMessageId: Id.optional(),
    replyQuote: z.string().trim().min(1).max(REPLY_QUOTE_MAX_LENGTH).optional(),
    clientNonce: z.string().min(1).max(200).optional(),
  })
  .superRefine((input, ctx) => {
    const text = input.text?.trim() ?? "";
    const artifactIds = input.artifactIds ?? [];
    if (!text && artifactIds.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "Provide text or at least one attachment",
        path: ["text"],
      });
    }
    if (input.replyQuote && !input.replyToMessageId) {
      ctx.addIssue({
        code: "custom",
        message: "replyQuote requires replyToMessageId",
        path: ["replyQuote"],
      });
    }
  });

const CommandReference = z.object({ runId: Id, commandId: Id });
// Keep IDE-only construction removable from the browser contracts barrel.
const ideContract = /* @__PURE__ */ createIdeContract();
function createIdeContract() {
  return {
    roots: oc.output(z.array(IdeRootSchema)),
    target: oc.input(WorkspaceRootBindingSchema).output(IdeRootSchema),
    list: oc
      .input(z.object({ rootId: Id, path: IdePathSchema.default("") }))
      .output(
        z.object({ entries: z.array(IdeEntrySchema), hiddenCount: z.number().int().nonnegative() }),
      ),
    read: oc.input(z.object({ rootId: Id, path: IdePathSchema.min(1) })).output(IdeFileSchema),
    save: oc
      .input(
        z.object({
          rootId: Id,
          path: IdePathSchema.min(1),
          content: z.string().max(IDE_FILE_BYTES),
          version: z.string().regex(/^[a-f0-9]{64}$/),
          approved: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          saved: z.boolean(),
          approvalRequired: z.boolean(),
          version: z.string().optional(),
          reason: z.string().optional(),
        }),
      ),
    changes: oc
      .input(
        z.object({
          rootId: Id,
          since: z.iso.datetime(),
          until: z.iso.datetime(),
          cursor: Id.optional(),
          target: WorkspaceRootBindingSchema.optional(),
          changeId: Id.optional(),
        }),
      )
      .output(z.object({ items: z.array(IdeChangeSchema), nextCursor: Id.nullable() })),
  };
}

// Keep Fleet-only construction removable from the browser contracts barrel.
const fleetContract = /* @__PURE__ */ createFleetContract();
function createFleetContract() {
  return {
    list: oc.output(FleetSchema),
    discover: oc.output(FleetTargetSchema.array()),
    test: oc.input(z.object({ connectionId: Id.nullable() })).output(FleetTestResultSchema),
    details: oc.input(z.object({ connectionId: Id })).output(FleetConnectionDetailsSchema),
    update: oc
      .input(
        z.object({
          connectionId: Id,
          connection: ComputerConnectionInputSchema,
          revision: z.iso.datetime(),
          confirmActive: z.boolean().default(false),
        }),
      )
      .output(FleetUpdateResultSchema),
    remove: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    placement: oc.input(PlacementSettingsSchema).output(PlacementSettingsSchema),
    bot: oc
      .input(
        z.object({
          botId: Id,
          moveAutomatically: z.boolean().optional(),
          decision: z.enum(["accept", "decline"]).optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
  };
}

export const groupsContract = {
  create: oc.input(CreateGroupInput).output(GroupSchema),
  list: oc.output(z.array(GroupSchema)),
  listArchived: oc.output(z.array(GroupSchema)),
  get: oc.input(groupId).output(GroupDetailSchema),
  duplicate: oc.input(groupId).output(GroupSchema),
  update: oc.input(UpdateGroupInput).output(GroupSchema),
  setMemberModelPin: oc.input(SetGroupMemberModelPinInput).output(GroupSchema),
  clearMemberModelPin: oc.input(ClearGroupMemberModelPinInput).output(GroupSchema),
  archive: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
  restore: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
  remove: oc.input(groupId).output(z.object({ ok: z.literal(true) })),
};
export type GroupsContract = typeof groupsContract;
export const threadsSendContract = oc.input(threadSendInput).output(ThreadSendResultSchema);
export type ThreadsSendContract = typeof threadsSendContract;

export const threadsContract = {
  head: oc.input(threadTarget).output(z.object({ threadId: Id, cursor: z.number().int().min(-1) })),
  get: oc.input(threadTarget).output(ThreadSnapshotSchema as z.ZodType<ThreadSnapshot>),
  messages: oc
    .input(
      threadTarget.safeExtend({
        before: z.number().int().nonnegative().optional(),
        includePeerRuns: z.boolean().optional(),
        includePeerReceipts: z.boolean().optional(),
        around: z
          .object({ messageId: Id.optional(), seq: z.number().int().nonnegative().optional() })
          .optional(),
      }),
    )
    .output(ThreadMessagePageSchema),
  subscribe: oc
    .input(threadTarget.safeExtend({ cursor: z.number().int().min(-1) }))
    .output(eventIterator(ProductEventSchema)),
  send: threadsSendContract as ThreadsSendContract,
  react: oc
    .input(
      threadTarget.safeExtend({
        messageId: Id,
        reaction: MessageReactionSchema,
        reason: FeedbackReasonSchema.optional(),
        retract: z.boolean().optional(),
        clientNonce: z.string().min(1).max(200),
      }),
    )
    .output(z.object({ ok: z.literal(true) })),
  stop: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
  followUp: oc
    .input(threadTarget.safeExtend({ text: z.string().min(1) }))
    .output(z.object({ ok: z.literal(true) })),
  clear: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
  restart: oc.input(botId).output(z.object({ ok: z.literal(true) })),
  answer: oc
    .input(threadTarget.safeExtend({ runId: Id, messageId: Id, answer: z.string().min(1) }))
    .output(z.object({ ok: z.literal(true) })),
  markRead: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
  markUnread: oc.input(threadTarget).output(z.object({ ok: z.literal(true) })),
};
export type ThreadsContract = typeof threadsContract;

type DashboardContract = typeof dashboardContract;

export const appContract = {
  features: featuresContract,
  evidence: evidenceContract,
  dashboard: dashboardContract as DashboardContract,
  board: boardContract,
  localImport: {
    credentials: oc
      .input(
        z.strictObject({
          serverId: z.string().min(1),
          env: z
            .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().min(1).max(4096))
            .refine((value) => Object.keys(value).length <= 64),
          headers: z
            .record(z.string().regex(/^[A-Za-z0-9-]+$/), z.string().min(1).max(4096))
            .refine((value) => Object.keys(value).length <= 32),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    status: oc.output(LocalImportStatusSchema),
    configure: oc
      .input(
        z.strictObject({
          autoImport: z.boolean().optional(),
          roots: LocalImportRootsSchema.optional(),
          selection: LocalImportSelectionSchema.optional(),
        }),
      )
      .output(LocalImportStatusSchema),
    run: oc.input(LocalImportActionSchema).output(LocalImportResponseSchema),
  },
  ...customizationContract,
  account: accountContract,
  channelPairing: channelPairingContract,
  devices: devicesContract,
  pairing: pairingContract,
  commands: {
    list: oc
      .input(z.object({ runId: Id, query: z.string().max(256).optional() }))
      .output(z.object({ blocks: z.array(CommandBlockSchema) })),
    open: oc.input(CommandReference).output(CommandBlockSchema),
    export: oc
      .input(z.object({ runId: Id, commandId: Id.optional() }))
      .output(z.object({ text: z.string(), filename: z.string() })),
    share: oc.input(CommandReference).output(z.object({ path: z.string() })),
    rerun: oc.input(CommandReference).output(z.object({ runId: Id })),
  },
  aiConsent: {
    status: oc.input(AiConsentQuerySchema).output(AiConsentStatusSchema),
    allow: oc
      .input(
        z.object({
          scope: z.string(),
          version: z.string(),
          keys: z.array(z.string()).min(1).max(200),
        }),
      )
      .output(AiConsentStatusSchema),
    revoke: oc.input(z.object({ key: z.string().nullable() })).output(AiConsentStatusSchema),
  },
  health: oc.output(z.object({ ok: z.literal(true), version: z.string() })),
  me: oc.output(MeSchema),
  guidedSetup: {
    status: oc.output(
      z.object({
        scope: z.string().regex(/^[a-f0-9]{64}$/),
        model: z.enum(["missing", "saved", "checked"]),
        firstBot: z.boolean(),
      }),
    ),
  },
  preferences: {
    get: oc.output(UserPreferencesSchema),
    update: oc
      .input(PreferencesPatchSchema.extend({ avatarStyle: AvatarStyleSchema.optional() }))
      .output(MeSchema.extend({ preferences: UserPreferencesSchema })),
  },
  system: {
    dispatch: oc.output(z.object({ enabled: z.boolean(), canChange: z.boolean() })),
    setDispatch: oc
      .input(z.object({ enabled: z.boolean() }))
      .output(z.object({ enabled: z.boolean(), canChange: z.boolean() })),
  },
  metrics: {
    context: oc
      .input(z.object({ botId: Id.optional(), groupId: Id.optional() }))
      .output(ContextMetricsSchema),
  },
  context: {
    settings: oc.input(z.object({ botId: Id })).output(ContextSettingsSchema),
    configure: oc
      .input(
        z.object({
          budgets: ContextBudgetsSchema.optional(),
          concurrentRuns: ConcurrentRunsSchema.optional(),
          coordinatorBotId: Id.nullable().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  briefs: {
    list: oc.input(z.object({ botId: Id, groupId: Id.optional() })).output(z.array(BriefSchema)),
    update: oc
      .input(
        z.object({
          botId: Id,
          groupId: Id.nullable().optional(),
          content: z.string().max(6000),
          expectedRevision: z.number().int().nonnegative(),
        }),
      )
      .output(z.object({ revision: z.number().int().positive() })),
  },
  spaces: {
    list: oc.output(SpaceNavigationSchema),
    create: oc.input(z.object({ name: z.string().trim().min(1).max(60) })).output(SpaceSchema),
    remove: oc
      .input(z.object({ spaceId: Id }))
      .output(z.object({ ok: z.literal(true), activeSpaceId: Id })),
  },
  bootstrap: oc.input(z.object({ botId: Id.optional() })).output(AppBootstrapSchema),
  deployment: {
    get: oc.output(DeploymentSettingsSchema),
    update: oc
      .input(
        z.object({
          signupsEnabled: z.boolean().optional(),
          signupAllowlist: z.array(z.string()).optional(),
          computerHost: z.enum(["docker", "this-mac"]).nullable().optional(),
        }),
      )
      .output(DeploymentSettingsSchema),
  },
  /**
   * Deployment-owner product updates. When the Compose updater sidecar is reachable, these proxy
   * to its `/state` `/plan` `/apply` contract. Rollback stays on the sidecar for ops only and is
   * not exposed here. Never git-fetch from the API process.
   */
  updater: {
    status: oc.output(ServerUpdateStatusSchema),
    check: oc.input(ServerUpdateRequestSchema).output(ServerUpdateCheckSchema),
    apply: oc.input(ServerUpdateRequestSchema).output(ServerUpdateRunSchema),
  },
  host: {
    status: oc.input(z.object({}).optional()).output(HostStatusSchema),
    disconnect: oc.input(z.object({}).optional()).output(z.object({ ok: z.literal(true) })),
  },
  runtimes: {
    reliability: oc.output(RuntimeReliabilitySchema),
    capabilities: oc
      .input(z.object({ runtimeKind: RuntimeKindSchema }))
      .output(RuntimeCapabilityReportSchema),
    availability: oc
      .input(
        z.object({
          runtimeKind: RuntimeKindSchema,
          botId: Id.optional(),
          refresh: z.boolean().optional(),
        }),
      )
      .output(RuntimeAvailabilitySchema),
    connectCodex: oc.output(ModelOAuthBeginSchema),
    connectStatus: oc
      .input(z.object({ loginId: z.string() }))
      .output(
        z.union([
          z.object({ status: z.enum(["pending", "ready"]) }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      ),
    cancelConnect: oc
      .input(z.object({ loginId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    installHermes: oc
      .input(z.strictObject({}).optional())
      .output(z.object({ ok: z.literal(true) })),
  },
  runtimeConfig: {
    preview: oc
      .input(
        z.object({
          runtimeKind: z.string(),
          runtimeConfig: z.unknown(),
          pin: RuntimePinSchema.omit({ revision: true }),
        }),
      )
      .output(
        z.object({
          preview: HermesRuntimeConfigPreviewSchema.optional(),
          issues: z.array(RuntimeConfigIssueSchema),
        }),
      ),
  },
  models: {
    validatePin: oc
      .input(
        RuntimePinSchema.omit({ revision: true }).extend({
          botId: Id.optional(),
          runtimeExperimental: z.boolean().optional(),
          computerLocation: z.enum(["host", "sandbox"]).optional(),
          computerMode: z.enum(["team", "dedicated"]).optional(),
          inheritBotPin: z.boolean().optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    ollama: oc
      .input(z.object({ credentialId: Id.optional() }).optional())
      .output(OllamaStatusSchema),
    testOllama: oc.input(z.object({ baseUrl: z.string() })).output(OllamaStatusSchema),
    pullOllama: oc
      .input(z.object({ model: z.string().trim().min(1).max(256), credentialId: Id.optional() }))
      .output(eventIterator(OllamaPullProgressSchema)),
    list: oc.output(z.array(ModelCatalogEntrySchema)),
    credentials: oc.output(z.array(ModelCredentialSchema)),
    connect: oc.input(ModelConnectInputSchema).output(ModelCredentialSchema),
    probeOpenAiCompatible: oc
      .input(
        z.object({
          baseUrl: z.string(),
          apiKey: z.string().optional(),
        }),
      )
      .output(z.object({ models: z.array(z.string()) })),
    beginOAuth: oc
      .input(
        z.object({
          provider: z.string(),
          label: z.string().optional(),
          modelId: ModelIdSchema.optional(),
        }),
      )
      .output(ModelOAuthBeginSchema),
    submitOAuthCode: oc
      .input(z.object({ loginId: z.string(), code: z.string().trim().min(1).max(8_192) }))
      .output(z.object({ ok: z.literal(true) })),
    completeOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(
        z.discriminatedUnion("status", [
          z.object({ status: z.literal("pending") }),
          z.object({ status: z.literal("ready") }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      ),
    finishOAuth: oc.input(z.object({ loginId: z.string() })).output(ModelCredentialSchema),
    cancelOAuth: oc
      .input(z.object({ loginId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    setDefault: oc
      .input(
        z.object({
          provider: z.string(),
          modelId: ModelIdSchema.optional(),
          credentialId: Id.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  bots: {
    list: oc.output(z.array(BotSchema)),
    listArchived: oc.output(z.array(BotSchema)),
    get: oc.input(botId).output(BotSchema),
    create: oc.input(CreateBotInput).output(BotSchema),
    duplicate: oc.input(botId).output(BotSchema),
    reorder: oc.input(ReorderBotsInput).output(z.object({ ok: z.literal(true) })),
    update: oc.input(UpdateBotInput).output(BotSchema),
    setComputer: oc.input(z.object({ botId: Id, mode: ComputerModeSchema })).output(BotSchema),
    archive: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    restore: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    remove: oc
      .input(z.object({ botId: Id, deleteMemories: z.boolean().default(false) }))
      .output(z.object({ ok: z.literal(true) })),
    rotateWebhookSecret: oc.input(botId).output(
      z.object({
        secret: z.string(),
        path: z.string(),
        webhookConfigured: z.literal(true),
      }),
    ),
  },
  groups: groupsContract as GroupsContract,
  botSections: {
    list: oc.output(z.array(BotSectionSchema)),
    create: oc
      .input(threadTarget.safeExtend({ name: z.string().trim().min(1).max(60) }))
      .output(BotSectionSchema),
    update: oc
      .input(z.object({ sectionId: Id, name: z.string().trim().min(1).max(60) }))
      .output(BotSectionSchema),
  },
  threads: threadsContract as ThreadsContract,
  ide: ideContract,
  workspace: {
    describe: oc.input(botId).output(WorkspaceContextSchema),
    list: oc
      .input(
        z.object({
          botId: Id,
          computerId: Id,
          generation: z.number().int().nonnegative(),
          path: IdePathSchema,
          rootId: Id.optional(),
        }),
      )
      .output(WorkspaceFilesSchema),
    read: oc
      .input(
        z.object({
          botId: Id,
          computerId: Id,
          generation: z.number().int().nonnegative(),
          path: IdePathSchema.min(1),
          rootId: Id.optional(),
        }),
      )
      .output(WorkspaceFileSchema),
    save: oc
      .input(
        z.object({
          botId: Id,
          computerId: Id,
          generation: z.number().int().nonnegative(),
          path: IdePathSchema.min(1),
          content: z.string().max(IDE_FILE_BYTES),
          rootId: Id.optional(),
          version: z.string().regex(/^[a-f0-9]{64}$/),
          approved: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          saved: z.boolean(),
          approvalRequired: z.boolean(),
          version: z.string().optional(),
          reason: z.string().optional(),
        }),
      ),
    tasks: oc.input(botId).output(WorkspaceTasksSchema),
    git: oc
      .input(
        z.object({
          botId: Id,
          computerId: Id,
          generation: z.number().int().nonnegative(),
          path: IdePathSchema.min(1).optional(),
          rootId: Id.optional(),
        }),
      )
      .output(WorkspaceGitSchema),
  },
  terminal: {
    close: oc
      .input(z.object({ botId: Id, computerId: Id, sessionId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    available: oc
      .input(z.object({ botId: Id, computerId: Id }))
      .output(z.object({ available: z.boolean() })),
    ticket: oc
      .input(
        z.object({
          botId: Id,
          computerId: Id,
          sessionId: Id.optional(),
          workspace: z.literal("computer").optional(),
          releaseOnDisconnect: z.boolean().optional(),
        }),
      )
      .output(z.object({ sessionId: Id, ticket: z.string(), path: z.string() })),
  },
  fleet: fleetContract,
  computer: {
    creationOptions: oc.output(
      z.object({
        defaultLocation: z.enum(["host", "sandbox"]),
        hostAvailable: z.boolean(),
        sandboxAvailable: z.boolean(),
        sandboxBoundary: z.enum(["container", "account", "hosted", "test"]).optional(),
        container: z.object({ connectionId: Id.nullable() }).nullable(),
        team: z
          .object({
            location: z.enum(["host", "sandbox"]),
            connectionId: Id.nullable(),
            name: z.string().optional(),
          })
          .nullable(),
      }),
    ),
    engine: oc.input(z.object({ connectionId: Id.nullable() })).output(
      z.object({
        name: z.enum(["docker", "podman", "kubernetes", "ssh"]),
        rootless: z.boolean(),
      }),
    ),
    list: oc.output(
      z.array(
        z.object({
          botId: Id,
          name: z.string(),
          runtimeKind: RuntimeKindSchema.optional(),
          status: ComputerStatusSchema,
        }),
      ),
    ),
    connections: oc.output(
      z.array(
        z.object({
          id: Id,
          name: z.string(),
          status: z.string().optional(),
          settings: ComputerConnectionSettingsSchema,
        }),
      ),
    ),
    connect: oc
      .input(ComputerConnectionInputSchema)
      .output(z.object({ id: Id, name: z.string(), settings: ComputerConnectionSettingsSchema })),
    contexts: oc
      .input(
        z.object({
          kubeconfig: z
            .string()
            .max(1024 * 1024)
            .optional(),
          kubeconfigPath: z.string().max(1024).optional(),
        }),
      )
      .output(z.array(z.object({ name: z.string(), local: z.boolean() }))),
    configure: oc.input(ComputerConfigurationSchema).output(ComputerUpdateSchema),

    status: oc
      .input(botId.extend({ includeLimits: z.boolean().optional() }))
      .output(ComputerStatusSchema),
    boot: oc.input(botId).output(ComputerStatusSchema),
    stop: oc.input(botId).output(ComputerStatusSchema),
    recover: oc.input(botId).output(ComputerUpdateSchema),
    reset: oc.input(botId).output(ComputerStatusSchema),
    update: oc.input(botId).output(ComputerUpdateSchema),
    updates: oc.output(z.array(ComputerUpdateSchema)),
    releaseInterrupted: oc
      .input(z.object({ id: Id, workersStopped: z.literal(true) }))
      .output(z.object({ ok: z.literal(true) })),
    dismissUpdate: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    takeover: oc.input(botId).output(z.object({ leaseId: Id, expiresAt: z.string() })),
    release: oc
      .input(
        z.object({
          botId: Id,
          reason: ComputerReleaseReasonSchema.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    input: oc
      .input(
        z.object({
          botId: Id,
          kind: z.enum(["key", "pointer", "clipboard", "scroll"]),
          payload: z.record(z.string(), z.unknown()),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    files: oc
      .input(z.object({ botId: Id, path: z.string().default("/") }))
      .output(
        z.array(z.object({ path: z.string(), kind: z.enum(["file", "dir"]), size: z.number() })),
      ),
    readFile: oc
      .input(z.object({ botId: Id, path: z.string() }))
      .output(z.object({ path: z.string(), content: z.string() })),
    screenUrl: oc.input(botId).output(z.object({ url: z.string().nullable() })),
    heartbeat: oc.input(botId).output(z.object({ ok: z.literal(true) })),
  },
  memory: {
    propose: oc.input(MemoryIntentInputSchema).output(z.array(LearningProposalSchema)),
    remember: oc
      .input(
        z.object({
          botId: Id,
          text: z.string().trim().min(1).max(20000),
          nonce: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[a-zA-Z0-9_-]+$/),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    list: oc.input(MemoryPageInput).output(MemoryDocumentPageSchema),
    update: oc
      .input(
        z.object({
          documentId: Id,
          content: z.string().max(1_000_000),
          expectedRevision: z.number().int().positive(),
        }),
      )
      .output(MemoryDocumentHeadSchema),
    history: oc
      .input(
        z.object({
          documentId: Id,
          cursor: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(100).default(50),
        }),
      )
      .output(MemoryHistoryPageSchema),
    restore: oc
      .input(
        z.object({
          documentId: Id,
          revision: z.number().int().positive(),
          expectedRevision: z.number().int().positive(),
        }),
      )
      .output(MemoryDocumentHeadSchema),
    delete: oc
      .input(z.object({ documentId: Id, expectedRevision: z.number().int().positive() }))
      .output(MemoryDocumentHeadSchema),
    retry: oc.input(z.object({ documentId: Id })).output(MemoryDocumentHeadSchema),
    export: oc.output(MemoryBundleSchema),
    import: oc
      .input(
        z.object({
          bundle: MemoryBundleSchema,
          remapping: MemoryScopeRemapSchema.optional(),
          expectedHash: z.string().optional(),
        }),
      )
      .output(MemoryImportPreviewSchema),
    gitLocation: oc
      .input(
        z.object({
          url: z.string().min(1).max(1000),
          branch: z.string().min(1).max(180),
          mode: z.enum(["publish", "propose"]),
          credential: z
            .object({ kind: z.enum(["token", "ssh"]), value: z.string().min(1).max(20000) })
            .optional(),
          connectionId: z.string().optional(),
          expectedGeneration: z.number().int().nonnegative(),
          expectedHash: z.string().optional(),
        }),
      )
      .output(
        MemoryImportPreviewSchema.extend({
          /** Documents with text the repository does not hold yet, also after its history was rewritten. */
          newDocuments: z.number(),
          connectionId: z.string(),
          generation: z.number(),
          config: SpaceMemoryConfigSchema.nullable(),
        }),
      ),
    syncState: oc.output(MemorySyncStateSchema.nullable()),
    retrySync: oc.output(z.object({ ok: z.literal(true) })),
    location: oc
      .input(
        z.object({
          location: z.enum(["postgres", "obsidian"]),
          folder: z.string().optional(),
          expectedGeneration: z.number().int().nonnegative(),
          expectedHash: z.string().optional(),
        }),
      )
      .output(
        MemoryImportPreviewSchema.extend({
          generation: z.number(),
          config: SpaceMemoryConfigSchema.nullable(),
        }),
      ),
    exportMarkdown: oc.input(z.object({ botId: Id.optional() })).output(z.string()),
    providerConfig: oc.output(SpaceMemoryConfigSchema.nullable()),
    deliveryProgress: oc.output(
      z.object({
        total: z.number(),
        delivered: z.number(),
        pending: z.number(),
        failed: z.number(),
      }),
    ),
    testProvider: oc
      .input(
        z.object({
          provider: z.string().min(1),
          settings: z.record(z.string(), z.string()),
          credentials: z.record(z.string(), z.string()),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    connectProvider: oc
      .input(
        z.object({
          provider: z.string().min(1),
          settings: z.record(z.string(), z.string()),
          credentials: z.record(z.string(), z.string()),
          defaultMemoryScope: MemoryScopeSchema.default("isolated"),
          expectedGeneration: z.number().int().nonnegative().optional(),
          expectedHash: z.string().optional(),
        }),
      )
      .output(SpaceMemoryConfigSchema),
    setDefaultScope: oc
      .input(z.object({ defaultMemoryScope: MemoryScopeSchema }))
      .output(SpaceMemoryConfigSchema),
    disconnectProvider: oc.output(z.object({ ok: z.literal(true) })),
  },
  routines: {
    overview: oc.output(RoutineOverviewSchema),
    history: oc.input(z.object({ routineId: Id })).output(z.array(RoutineRunSchema)),
    list: oc.input(botId).output(z.array(RoutineSchema)),
    create: oc.input(CreateRoutineInput).output(RoutineSchema),
    update: oc
      .input(
        z
          .object({
            routineId: Id,
            name: z.string().optional(),
            prompt: z.string().optional(),
            crons: z.array(z.string().min(1)).optional(),
            timezone: z.string().optional(),
            active: z.boolean().optional(),
            notify: z.boolean().optional(),
            webhookEnabled: z.boolean().optional(),
            githubEnabled: z.boolean().optional(),
            messageProvider: z
              .string()
              .min(1)
              .max(50)
              .regex(/^[a-z0-9._-]+$/i)
              .nullable()
              .optional(),
            /** ISO datetime to arm a never-run one-shot. */
            runAt: IsoDate.optional(),
          })
          .superRefine((value, ctx) => {
            if (
              value.crons &&
              value.crons.length === 0 &&
              value.webhookEnabled === false &&
              value.githubEnabled === false &&
              value.messageProvider === null
            ) {
              ctx.addIssue({
                code: "custom",
                message: "Add a schedule, webhook, GitHub, or message trigger",
                path: ["crons"],
              });
            }
          }),
      )
      .output(RoutineSchema),
    remove: oc.input(z.object({ routineId: Id })).output(z.object({ ok: z.literal(true) })),
    testRun: oc
      .input(
        z.object({
          routineId: Id,
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      .output(z.object({ runId: Id })),
  },
  scratchpad: {
    list: oc
      .input(
        z.object({
          botId: Id,
          status: ScratchpadItemStatusSchema.optional(),
          includeDone: z.boolean().optional(),
        }),
      )
      .output(z.array(ScratchpadItemSchema)),
    create: oc.input(CreateScratchpadItemInput).output(ScratchpadItemSchema),
    update: oc
      .input(
        z.object({
          itemId: Id,
          title: z.string().min(1).max(200).optional(),
          status: ScratchpadItemStatusSchema.optional(),
          notes: z.string().max(4_000).optional(),
        }),
      )
      .output(ScratchpadItemSchema),
    remove: oc.input(z.object({ itemId: Id })).output(z.object({ ok: z.literal(true) })),
    linkBoardItems: oc
      .input(
        z.object({
          botId: Id,
          boardWorkspaceId: Id,
          boardItemIds: z.array(Id).min(1),
        }),
      )
      .output(z.array(ScratchpadItemSchema)),
  },
  skills: {
    list: oc.input(botId).output(z.array(TaughtSkillSchema)),
    get: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    start: oc
      .input(z.object({ botId: Id, goal: z.string().min(1).max(4000) }))
      .output(TaughtSkillSchema),
    appendEvent: oc
      .input(z.object({ skillId: Id, event: TeachRecordingEventSchema }))
      .output(TaughtSkillSchema),
    snapshot: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    stop: oc.input(z.object({ skillId: Id })).output(TaughtSkillSchema),
    updateDraft: oc
      .input(
        z.object({
          skillId: Id,
          name: z.string().optional(),
          playbook: SkillPlaybookSchema,
          expectedRevision: z.number().int().positive(),
        }),
      )
      .output(TaughtSkillSchema),
    save: oc
      .input(z.object({ skillId: Id, name: z.string().optional() }))
      .output(TaughtSkillSchema),
    testRun: oc
      .input(z.object({ skillId: Id, prompt: z.string().optional() }))
      .output(z.object({ runId: Id })),
    remove: oc.input(z.object({ skillId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  learning: {
    proposal: oc.input(z.object({ proposalId: Id })).output(LearningProposalSchema),
    observation: oc
      .input(z.object({ documentId: Id, revision: z.number().int().positive() }))
      .output(LearningObservationSchema),
    journey: oc
      .input(z.object({ botId: Id.optional() }))
      .output(z.array(LearningJourneyEntrySchema)),
    curator: oc.output(
      z.object({
        reports: z.array(CuratorReportSchema),
        skills: z.array(
          z.object({
            id: Id,
            name: z.string(),
            staleAt: z.string().nullable(),
            lifecycleTag: z.string(),
          }),
        ),
      }),
    ),
    curate: oc.input(z.object({})).output(z.object({ ok: z.literal(true) })),
    skillCare: oc
      .input(
        z.object({ skillId: Id, lifecycleTag: z.enum(["normal", "recovery", "troubleshooting"]) }),
      )
      .output(z.object({ ok: z.literal(true) })),
    summary: oc.input(z.object({ botId: Id.optional() })).output(LearningCountsSchema),
    settings: oc.output(SpaceLearningConfigSchema),
    configure: oc.input(SpaceLearningConfigInput).output(SpaceLearningConfigSchema),
    setReviewer: oc.input(SetLearningReviewerInput).output(SpaceLearningConfigSchema),
    list: oc.input(z.object({ botId: Id.optional() })).output(LearningInboxSchema),
    approve: oc
      .input(z.object({ proposalId: Id, edits: LearningEditSchema.optional() }))
      .output(LearningActionSchema),
    reject: oc
      .input(z.object({ proposalId: Id, reason: z.string().max(1000).optional() }))
      .output(LearningActionSchema),
    edit: oc
      .input(z.object({ proposalId: Id, edits: LearningEditSchema }))
      .output(LearningActionSchema),
    revert: oc.input(z.object({ proposalId: Id })).output(LearningActionSchema),
    evidence: oc.input(z.object({ proposalId: Id, evidenceId: Id })).output(ProposalEvidenceSchema),
    grants: oc.output(
      z.object({
        grants: z.array(LearningGrantSchema),
        offers: z.array(LearningGrantInputSchema.pick({ category: true, scope: true })),
      }),
    ),
    createGrant: oc.input(LearningGrantInputSchema).output(LearningGrantSchema),
    revokeGrant: oc.input(z.object({ grantId: Id })).output(z.object({ ok: z.literal(true) })),
    declineGrant: oc
      .input(LearningGrantInputSchema.pick({ category: true, scope: true }))
      .output(z.object({ ok: z.literal(true) })),
    review: oc.input(z.object({ runId: Id })).output(z.object({ ok: z.literal(true) })),
    insights: oc.input(z.object({ botId: Id.optional() })).output(LearningInsightsSchema),
    dismissInsight: oc.input(z.object({ insightId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Records that the insight's action was used; the person makes the change there. */
    actOnInsight: oc.input(z.object({ insightId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Saves the bot-scoped always-allow rule an approval insight suggested, after confirmation. */
    allowInsightTool: oc
      .input(z.object({ insightId: Id }))
      .output(z.object({ ok: z.literal(true) })),
  },
  /** Claude Agent Skills (SKILL.md recipes) shared across assistants (not taught/demo skills). Pi already understands this format; we persist and inject them. */
  agentSkills: {
    list: oc.output(z.array(AgentSkillCatalogEntrySchema)),
    get: oc
      .input(
        z
          .object({ skillId: Id.optional(), name: z.string().min(1).max(80).optional() })
          .superRefine((input, ctx) => {
            if (!input.skillId && !input.name?.trim()) {
              ctx.addIssue({
                code: "custom",
                message: "Provide skillId or name",
                path: ["skillId"],
              });
            }
          }),
      )
      .output(AgentSkillSchema),
    create: oc.input(CreateAgentSkillInput).output(AgentSkillSchema),
    update: oc.input(UpdateAgentSkillInput).output(AgentSkillSchema),
    remove: oc.input(z.object({ skillId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  capabilities: {
    settings: oc.output(CapabilitySettingsSchema),
    configure: oc.input(CapabilityPreferencesPatchSchema).output(CapabilityPreferencesSchema),
    network: oc
      .input(ComputerNetworkInputSchema)
      .output(z.object({ id: z.string(), status: z.string() })),
    list: oc.output(z.array(CapabilityInstallSchema)),
    catalogSearch: oc
      .input(
        z.object({
          query: z.string().trim().max(253).default(""),
          usePublicCatalog: z.boolean().default(false),
        }),
      )
      .output(
        z.object({
          enabled: z.boolean(),
          results: z.array(IntegrationCatalogResultSchema),
        }),
      ),
    install: oc
      .input(
        z.object({
          kind: z.enum(["skill", "plugin", "mcp", "api", "graphql"]),
          name: z.string().min(1).max(120),
          source: z.string().min(1).max(2048),
          config: z.record(z.string(), z.unknown()).default({}),
          credential: z.string().max(16_384).optional(),
        }),
      )
      .output(CapabilityInstallSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  integrations: {
    list: oc.output(IntegrationCatalogListSchema),
    toolReview: oc
      .input(z.object({ connectionId: Id, botId: Id.optional() }))
      .output(IntegrationToolReviewSchema),
    reviewTools: oc
      .input(
        z.object({
          connectionId: Id,
          revision: z.number().int().nonnegative(),
          botId: Id.optional(),
          toolIds: z.array(z.string().min(1).max(200)).max(2000),
          approveSpace: z.boolean().default(false),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    status: oc.input(z.object({ connectionId: Id })).output(IntegrationConnectionSchema),
    connect: oc
      .input(
        z.object({
          catalogId: Id,
          connectionId: Id.optional(),
          host: z.string().url().optional(),
          token: z
            .string()
            .trim()
            .min(1)
            .max(16_384)
            .regex(/^[^\s]+$/)
            .optional(),
          authKind: z.enum(["oauth", "token", "host"]).optional(),
          oauthClient: z
            .object({
              clientId: z
                .string()
                .trim()
                .min(1)
                .max(1024)
                .regex(/^[^\s]+$/),
              clientSecret: z.string().min(1).max(16384).optional(),
            })
            .strict()
            .optional(),
        }),
      )
      .output(
        z.object({
          connection: IntegrationConnectionSchema,
          authorizationUrl: z.string().url().nullable(),
          sessionId: z.string().nullable(),
          status: z.literal("replaced").optional(),
        }),
      ),
    assign: oc
      .input(
        z.object({
          connectionId: Id,
          /** The tools the person saw. A later change must be reviewed again. */
          revision: z.number().int().nonnegative(),
          botIds: z.array(Id).max(500).optional(),
          overrides: z
            .array(
              z.object({
                botId: Id,
                access: z.enum(["inherit", "custom", "none"]),
                toolIds: z.array(z.string().min(1).max(200)).max(2000).default([]),
              }),
            )
            .max(500)
            .optional(),
          toolIds: z.array(z.string().min(1).max(200)).max(2000),
          spaceToolPolicies: SpaceToolPoliciesSchema.optional(),
          resourceConstraints: IntegrationResourceConstraintsSchema.optional(),
        }),
      )
      .output(z.array(IntegrationGrantSchema)),
    resourceTools: oc
      .input(z.object({ connectionId: Id, kind: IntegrationResourceKindSchema }))
      .output(z.array(IntegrationResourceToolSchema)),
    searchResources: oc
      .input(
        z.object({
          connectionId: Id,
          kind: IntegrationResourceKindSchema,
          toolId: z.string().min(1).max(200),
          args: z.record(z.string(), z.string().max(1000)),
        }),
      )
      .output(z.array(IntegrationResourceChoiceSchema)),
    grants: oc.input(z.object({ connectionId: Id })).output(z.array(IntegrationGrantSchema)),
    available: oc
      .input(botId)
      .output(
        z.array(
          z.object({ id: Id, name: z.string(), toolsNeedReview: z.boolean().default(false) }),
        ),
      ),
    revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    cancel: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    discover: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
  },
  mcp: {
    servers: {
      permissions: oc
        .input(
          z.object({
            serverId: Id,
            /** The tools the person saw. A later change must be reviewed again. */
            revision: z.number().int().nonnegative(),
            botIds: z.array(Id).max(100).optional(),
            overrides: z
              .array(
                z.object({
                  botId: Id,
                  access: z.enum(["inherit", "custom", "none"]),
                  toolIds: z.array(z.string().min(1).max(200)).max(500).default([]),
                }),
              )
              .max(100)
              .optional(),
            toolIds: z.array(z.string().min(1).max(200)).max(500),
            spaceToolPolicies: SpaceToolPoliciesSchema.optional(),
          }),
        )
        .output(z.array(IntegrationGrantSchema)),
      tools: oc.input(z.object({ serverId: Id })).output(IntegrationManifestSchema),
      list: oc.output(z.array(McpServerSchema)),
      create: oc.input(McpServerConfigInput).output(McpServerSchema),
      update: oc
        .input(
          z.union([
            z.object({ id: Id, config: McpServerConfigInput }),
            // `secret: null` drops a stale token while a header remains, since the
            // header's value can never be shown back for a person to retype.
            z.object({ id: Id, secret: z.string().min(1).max(16384).nullable() }),
            z.object({ id: Id, headers: McpHeadersSchema }),
            z.object({ id: Id, credentialFlags: McpCredentialFlagsSchema }),
            z.object({ id: Id, enabled: z.boolean() }),
          ]),
        )
        .output(McpServerSchema),
      remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    },
    assignments: {
      list: oc.input(botId).output(z.array(BotMcpServerSchema)),
      all: oc.output(z.array(BotMcpServerSchema)),
      approve: oc.input(z.object({ botId: Id, serverId: Id })).output(BotMcpServerSchema),
      replace: oc
        .input(
          z.object({
            botId: Id,
            assignments: z.array(
              z.object({
                serverId: Id,
                allowAllTools: z
                  .boolean()
                  .default(false)
                  .refine((value) => !value, "Choose explicit tools"),
                needsReview: z.boolean().default(false),
                access: z.enum(["inherit", "custom", "none"]).default("custom"),
                allowedTools: z.array(z.string().min(1).max(200)).max(500).default([]),
              }),
            ),
          }),
        )
        .output(z.array(BotMcpServerSchema)),
    },
    oauth: {
      begin: oc.input(z.object({ serverId: Id, redirectUri: z.string().url() })).output(
        z.discriminatedUnion("status", [
          z.object({
            status: z.literal("authorization_required"),
            sessionId: Id,
            authorizationUrl: z.string().url(),
          }),
          z.object({
            status: z.enum([
              "already_connected",
              "authorization_not_requested",
              "replaced",
              "disabled",
            ]),
          }),
        ]),
      ),
      complete: oc
        .input(z.object({ sessionId: Id, code: z.string().min(1), state: z.string().min(1) }))
        .output(
          z.object({
            ok: z.literal(true),
            result: z.enum(["connected", "replaced", "failed"]).default("connected"),
            /** What discovery recorded when the result is failed. */
            lastError: z.string().nullable().optional(),
          }),
        ),
      cancel: oc
        .input(z.object({ serverId: Id, sessionId: Id }))
        .output(z.object({ ok: z.literal(true) })),
      disconnect: oc.input(z.object({ serverId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  onboarding: {
    /** Seed the first-run greeting into the bot's thread (focus card is separate). */
    start: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Post the focus choice card when the thread is still idle. */
    promptFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Answer the focus choice; posts the app cards. Does not rename the bot. */
    choose: oc
      .input(z.object({ botId: Id, optionId: z.string() }))
      .output(z.object({ ok: z.literal(true) })),
    /** Dismiss the unanswered focus card without choosing an option. */
    dismissFocus: oc.input(z.object({ botId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Flip an app_connect card to connected after authorization completes. */
    appConnected: oc
      .input(
        z.object({ botId: Id, provider: z.string(), connectorId: z.string().default("composio") }),
      )
      .output(z.object({ ok: z.literal(true) })),
  },
  integrationSetup: {
    get: oc.output(IntegrationSetupStateSchema),
    save: oc.input(IntegrationProviderConfigSchema).output(z.object({ ok: z.literal(true) })),
  },
  connections: {
    catalog: oc
      .input(z.object({ query: z.string().optional(), connectorId: z.string().optional() }))
      .output(z.array(ConnectionCatalogItemSchema)),
    list: oc.output(z.array(ConnectionSchema)),
    begin: oc
      .input(
        z.object({
          connectorId: z.string().default("composio"),
          provider: z.string(),
          displayName: z.string(),
        }),
      )
      .output(z.object({ connectionId: Id, authorizationUrl: z.string().nullable() })),
    complete: oc
      .input(z.object({ connectionId: Id, code: z.string().optional() }))
      .output(ConnectionSchema),
    rename: oc
      .input(z.object({ connectionId: Id, displayName: z.string().trim().min(1).max(80) }))
      .output(ConnectionSchema),
    revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    /** Tools the connected provider exposes. Read-only; no per-tool allowlist yet. */
    tools: oc.input(z.object({ connectorId: z.string(), provider: z.string() })).output(
      z.array(
        z.object({
          name: z.string(),
          description: z.string(),
        }),
      ),
    ),
  },
  /** External messaging surface: link state, group channels, agent connections. */
  messaging: {
    status: oc.output(MessagingStatusSchema),
    link: {
      /** Issue a short-lived code the user sends to the line from a chat app. */
      start: oc
        .input(z.object({ botId: Id }))
        .output(z.object({ code: z.string(), expiresAt: z.string() })),
    },
    identities: {
      setBot: oc
        .input(z.object({ identityId: Id, botId: Id }))
        .output(MessagingLinkedIdentitySchema),
      unlink: oc.input(z.object({ identityId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    channels: {
      list: oc.output(z.array(MessagingChannelMembershipSchema)),
      // Addressed by membership, not channel: one user can have two linked
      // chat apps in the same group, and each answers for its own agent.
      respond: oc
        .input(z.object({ membershipId: Id, accept: z.boolean() }))
        .output(MessagingChannelMembershipSchema),
      leave: oc.input(z.object({ membershipId: Id })).output(z.object({ ok: z.literal(true) })),
    },
    connections: {
      list: oc.output(z.array(MessagingAgentConnectionSchema)),
      respond: oc
        .input(z.object({ connectionId: Id, accept: z.boolean() }))
        .output(MessagingAgentConnectionSchema),
      revoke: oc.input(z.object({ connectionId: Id })).output(z.object({ ok: z.literal(true) })),
    },
  },
  approvalRules: {
    list: oc.output(z.array(ActionApprovalRuleSchema)),
    set: oc
      .input(
        z.object({
          effect: z.enum(["always_allow", "require_approval"]),
          matchKind: z.enum(["tool", "connector", "category"]),
          matchValue: z.string().min(1),
          botId: Id.optional(),
        }),
      )
      .output(ActionApprovalRuleSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
  autoReview: {
    get: oc.output(ActionAutoReviewSettingsSchema),
    set: oc.input(z.object({ enabled: z.boolean() })).output(ActionAutoReviewSettingsSchema),
  },
  artifacts: {
    uploaded: oc
      .input(z.object({ cursor: Id.optional() }))
      .output(z.object({ items: z.array(ArtifactSchema), cursor: Id.nullable() })),
    deleteUploaded: oc
      .input(z.object({ artifactId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    list: oc.input(botId).output(z.array(ArtifactSchema)),
    create: oc
      .input(
        threadTarget.and(
          z.object({
            name: z.string().min(1).max(255),
            mimeType: z.string().min(1),
            contentBase64: z.string().min(1).max(ATTACHMENT_MAX_BASE64_LENGTH),
          }),
        ),
      )
      .output(ArtifactSchema),
    get: oc.input(threadTarget.and(z.object({ artifactId: Id }))).output(ArtifactWithContentSchema),
  },
  usage: {
    list: oc.output(z.array(UsageRecordSchema)),
    summary: oc.output(UsageSummarySchema),
  },
  export: {
    account: oc.output(ExportDownloadSchema),
    comparison: oc.input(z.object({ id: Id })).output(ComparisonExportSchema),
    bot: oc.input(botId).output(ExportDownloadSchema),
  },
  notifications: {
    activity: oc.output(
      z.object({
        userId: Id,
        preferences: UserPreferencesSchema,
        activities: z.array(NotificationActivitySchema),
      }),
    ),
    capabilities: oc.output(z.object({ dispatchPush: z.boolean() })),
    registerPush: oc
      .input(z.object({ token: z.string().min(8).max(512) }))
      .output(z.object({ ok: z.literal(true) })),
    unregisterPush: oc.output(z.object({ ok: z.literal(true) })),
  },
  search: {
    query: oc.input(z.object({ q: z.string().max(200) })).output(SearchQueryOutputSchema),
  },
  delegations: {
    ...delegationsContract,
    protectedLocations: oc
      .input(ProtectedLocationsReadInputSchema)
      .output(ProtectedLocationViewsSchema),
    patchProtectedLocations: oc
      .input(ProtectedLocationsPatchInputSchema)
      .output(ProtectedLocationViewsSchema),
  },
  goals: goalsContract as GoalsContract,
  botComms: botCommsContract,
  team: teamContract,
  comparisons: comparisonsContract,
  runs: {
    list: oc.input(z.object({ filter: z.enum(["active", "recent"]) })).output(RunsListOutputSchema),
  },
  voice: {
    catalog: oc.output(z.array(VoiceCatalogEntrySchema)),
    status: oc.output(VoiceStatusSchema),
    credentials: oc.output(z.array(VoiceCredentialSchema)),
    connect: oc
      .input(
        z.object({
          provider: z.string(),
          apiKey: z.string().min(8),
          voiceId: z.string().max(120).optional(),
        }),
      )
      .output(VoiceCredentialSchema),
    disconnect: oc
      .input(z.object({ provider: z.string().min(1) }))
      .output(z.object({ ok: z.literal(true) })),
    setVoice: oc
      .input(z.object({ voiceId: z.string().min(1).max(120), provider: z.string().optional() }))
      .output(VoiceStatusSchema),
    voices: oc
      .input(z.object({ provider: z.string().optional() }))
      .output(z.array(VoiceInfoSchema)),
    prepare: oc
      .input(
        z.object({
          text: z.string().max(20000),
          voiceId: z.string().max(120).optional(),
          botId: Id.optional(),
        }),
      )
      .output(z.object({ ready: z.boolean(), utterances: z.array(z.string()) })),
  },
  externalConversations: {
    updatePolicy: oc
      .input(UpdateExternalConversationPolicyInput)
      .output(ExternalConversationPolicySchema),
  },
  agentSecrets: {
    list: oc.output(z.array(AgentSecretSchema)),
    put: oc.input(AgentSecretInputSchema).output(AgentSecretSchema),
    remove: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
  },
};

export type AppContract = typeof appContract;
