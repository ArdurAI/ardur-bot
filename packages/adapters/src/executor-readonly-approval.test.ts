// Admission is verified separately; these fixtures isolate tool policy and replay.
vi.mock("./context/concurrency.js", () => ({
  claimBotRun: (prisma: unknown, input: { claim: (tx: unknown) => Promise<unknown> }) =>
    input.claim(prisma),
}));
// Ledger transactions have disposable-PostgreSQL coverage; this fixture isolates approval policy.
vi.mock("./run-usage.js", () => ({
  recordFirstReply: vi.fn(async () => undefined),
  recordRunUsage: vi.fn(async () => null),
}));

import type {
  AdapterContext,
  AgentRunRequest,
  AutoReviewProvider,
  ConnectorCall,
  ConnectorEvent,
  ConnectorTool,
} from "@ardurbot/adapter-kit";
import type { MessageBlock, SpaceToolPolicies } from "@ardurbot/contracts";
import type { ActionApprovalRule } from "@ardurbot/core";
import {
  approvalEffectKey,
  toolEffectIdempotencyKey,
} from "@ardurbot/core/node/approval-effect-key";
import { verifyChain } from "@ardurbot/evidence";
import { getLogger } from "@ardurbot/logging";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EARLIER_RESULT_NOTE, isApprovalPausedResult } from "./approval-effect.js";
import type * as ComputerLifecycleModule from "./computer-lifecycle.js";
import { EVIDENCE_RECORDING_ERROR } from "./evidence/executor.js";
import { createEvidenceRecorder } from "./evidence/recorder.js";
import { fakeEvidenceStore } from "./evidence/test-store.js";
import { createRunExecutor } from "./executor.js";
import { catalogEntries, resolveCatalogCall } from "./lazy-tool-catalog.js";
import { approvalRequestRoute } from "./remote-execution.js";
import { recordRunUsage } from "./run-usage.js";
import { startScoreboardTrace } from "./scoreboard-trace.js";
import { EncryptedSecretStore } from "./secrets.js";

vi.mock("./runtimes/native-host.js", () => ({ nativeHostOwner: async () => true }));

const digests = new EncryptedSecretStore("test-encryption-key");
const testDigest = digests.digest.bind(digests);

const fleetComputer = vi.hoisted(() => ({ kind: "desktop" }));

vi.mock("./computer-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerLifecycleModule>()),
  acquireComputerExecutionLease: async () => null,
  provisionComputer: async () => ({ id: "computer-1", kind: fleetComputer.kind }),
}));

const reviewMock = vi.fn();
const autoReviewProvider: AutoReviewProvider = {
  describe: () => ({
    id: "mock",
    contractVersion: "1",
    adapterVersion: "0.1.0",
    capabilities: { offline: true, keyless: true },
  }),
  review: reviewMock,
};

type Effect = {
  id: string;
  kind: string;
  idempotencyKey: string;
  status: string;
  request: unknown;
  result?: unknown;
  reviewDecision?: string;
  runId?: string;
};

function fixture({
  name = "demo_get_item",
  catalog = false,
  rules = [] as ActionApprovalRule[],
  autoReview = false,
  trigger = "user",
  peer,
  secrets = [] as string[],
  prompt = "Read the item",
  bot = {
    name: "Assistant",
    title: "Assistant",
    description: "Test assistant",
  },
  shutdownSignal,
  integration = false,
  host = false,
  governance = false,
  evidenceFailure = false,
  ownMessages = [],
}: {
  /** What this run wrote so far, such as an answered question. */
  ownMessages?: Array<{ blocks: MessageBlock[] }>;
  name?: string;
  catalog?: boolean;
  rules?: ActionApprovalRule[];
  autoReview?: boolean;
  trigger?: string;
  /** The message of another bot that started the run. */
  peer?: Record<string, unknown>;
  secrets?: string[];
  prompt?: string;
  bot?: { name: string; title: string; description: string };
  shutdownSignal?: AbortSignal;
  integration?: boolean;
  host?: boolean;
  governance?: boolean;
  evidenceFailure?: boolean;
} = {}) {
  const tool: ConnectorTool = {
    name,
    description: "Read an item",
    readOnly: true,
    inputSchema: host
      ? {
          type: "object",
          properties: { args: { type: "array", items: { type: "string" } } },
          required: ["args"],
          additionalProperties: false,
        }
      : {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
    route: {
      connectorId: integration ? "mcp" : "demo",
      resourceId: "resource-1",
      resourceRevision: 1,
      toolName: name,
    },
  };
  const grant = {
    allowAllTools: false,
    needsReview: false,
    allowedTools: [name],
    server: {
      enabled: true,
      catalogId: "github",
      transport: host ? "host-cli" : "remote-http",
      connectionState: "connected",
      revision: 1,
      spaceAllowedTools: [name],
      spaceToolPolicies: {} as SpaceToolPolicies,
      manifest: {
        capturedAt: "2026-09-23T00:00:00.000Z",
        serverVersion: null,
        account: host ? "fixture-account" : null,
        workspace: null as string | null,
        tools: [
          { id: name, description: "Synthetic test tool", inputSchemaDigest: "a".repeat(64) },
        ],
      },
    },
  };
  const effects: Effect[] = [];
  const listSecrets = vi.fn(async () => []);
  const results: unknown[] = [];
  const run = {
    createdAt: new Date("2026-09-24T12:00:00Z"),
    id: "run-1",
    botId: "bot-1",
    threadId: "thread-1",
    taskId: "task-1",
    spaceId: "space-1",
    userId: "user-1",
    status: "queued",
    trigger,
    sourceMessageId: peer ? "message-peer" : null,
    leaseFence: 0,
  };
  const externalEffect = {
    findMany: vi.fn(
      async ({
        where,
      }: {
        where?: { id?: string; runId?: string; status?: string; kind?: string };
      } = {}) =>
        effects.filter((effect) => {
          if (where?.status && effect.status !== where.status) return false;
          if (where?.kind && effect.kind !== where.kind) return false;
          if (where?.runId && effect.runId && effect.runId !== where.runId) return false;
          if (where?.id && effect.id !== where.id) return false;
          return true;
        }),
    ),
    findUnique: vi.fn(
      async ({ where }: { where: { id?: string; idempotencyKey?: string } }) =>
        effects.find((effect) =>
          where.id ? effect.id === where.id : effect.idempotencyKey === where.idempotencyKey,
        ) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Omit<Effect, "id"> }) => {
      const effect = { ...data, id: `effect-${effects.length + 1}` };
      effects.push(effect);
      return { ...effect };
    }),
    upsert: vi.fn(async ({ create }: { create: Omit<Effect, "id"> }) => {
      const effect = { ...create, id: `effect-${effects.length + 1}` };
      effects.push(effect);
      return { ...effect };
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Effect> }) => {
      Object.assign(effects.find((effect) => effect.id === where.id)!, data);
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: { id: string; status: string }; data: Partial<Effect> }) => {
        const effect = effects.find(
          (effect) => effect.id === where.id && effect.status === where.status,
        );
        if (!effect) return { count: 0 };
        Object.assign(effect, data);
        return { count: 1 };
      },
    ),
  };
  const modelCredential = {
    id: "model-connection",
    userId: "user-1",
    provider: "xai",
    secretId: "model-secret",
    label: "xai",
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const prisma = {
    chatGroupMember: { findMany: vi.fn(async () => []) },
    botMessageDelivery: { updateMany: vi.fn(async () => ({ count: 0 })) },
    botMessageWake: { findMany: vi.fn(async () => []) },
    delegationRoot: { findUnique: vi.fn(async () => null) },
    space: {
      findUnique: vi.fn(async () => ({ allowedModelDestinations: null })),
      findUniqueOrThrow: vi.fn(async () => ({
        botInstructions: "",
        botInstructionsAuthorId: null,
        botInstructionsRevision: 0,
      })),
    },
    user: { findUniqueOrThrow: vi.fn(async () => ({ displayName: "", workType: "" })) },
    $queryRaw: vi.fn(async () => []),
    computer: {
      findFirstOrThrow: vi.fn(async () => ({
        id: "computer-1",
        scope: "dedicated",
        kind: fleetComputer.kind,
      })),
    },
    instanceIdentity: { findUnique: vi.fn(async () => null) },
    deviceApprovalBinding: { findUnique: vi.fn(async (): Promise<unknown> => null) },
    botMcpServer: { findFirst: vi.fn(async () => grant) },
    mcpServer: { findMany: vi.fn(async () => []) },
    messagingChannel: { findUnique: vi.fn(async () => ({ name: "Family" })) },
    externalMessage: { findUnique: vi.fn(async () => null) },
    run: {
      findUnique: vi.fn(async () => run),
      findUniqueOrThrow: vi.fn(async () => run),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (data.turnCheckpoint && (checkpointFails.value || run.status === "waiting_input"))
          return { count: 0 };
        Object.assign(run, data);
        return { count: 1 };
      }),
    },
    bot: {
      findFirst: vi.fn(async () => ({
        id: run.botId,
        computer: { id: "computer-1", kind: "desktop", providerRef: "/workspace" },
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: run.botId,
        name: bot.name,
        title: bot.title,
        description: bot.description,
        computerId: "computer-1",
        computer: { id: "computer-1", scope: "dedicated", kind: fleetComputer.kind },
      })),
      findMany: vi.fn(async () => []),
    },
    attempt: {
      count: vi.fn(async () => 1),
      create: vi.fn(async () => ({ id: "attempt-1" })),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    thread: { findUniqueOrThrow: vi.fn(async () => ({ id: run.threadId, groupId: null })) },
    messagingOutbound: { findMany: vi.fn(async () => []) },
    message: {
      findMany: vi.fn(async ({ where }: { where?: { runId?: string } } = {}) =>
        where?.runId ? ownMessages : [],
      ),
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => (peer ? { blocks: [peer], replyTo: null } : null)),
    },
    task: { findUniqueOrThrow: vi.fn(async () => ({ id: run.taskId, prompt })) },
    connection: { findMany: vi.fn(async () => []) },
    agentConnection: { findFirst: vi.fn(async () => null) },
    messagingIdentity: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { botId?: string; provider_address?: { address: string } };
        }) => {
          if (where.botId) return { botId: where.botId, provider: "slack" };
          const botId = { "U-MIA": "bot-9", "U-KIT": "bot-7" }[where.provider_address!.address];
          return botId ? { botId, provider: "slack" } : null;
        },
      ),
    },
    spaceModelPreference: {
      findFirst: vi.fn(async () => ({
        credential: modelCredential,
        modelId: "grok-4.6",
        isDefault: true,
      })),
    },
    userModelCredential: { findFirst: vi.fn(async () => modelCredential) },
    secret: { findFirst: vi.fn(async () => ({ id: "model-secret", ciphertext: "test-key" })) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({
        defaultModelProvider: "scripted",
        defaultModelId: "scripted",
      })),
    },
    taughtSkill: { findMany: vi.fn(async () => []) },
    agentSecret: { findMany: vi.fn(async () => []) },
    agentSkill: { findMany: vi.fn(async () => []) },
    scratchpadItem: { findMany: vi.fn(async () => []) },
    actionApprovalRule: { findMany: vi.fn(async () => rules) },
    botSecret: { findMany: listSecrets },
    actionAutoReviewPreference: { findUnique: vi.fn(async () => ({ enabled: autoReview })) },
    event: { findMany: vi.fn(async () => []) },
    externalEffect,
    $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(prisma)),
  };
  const pauseRunForInput = vi.fn(async () => {
    run.status = "waiting_input";
    return true;
  });
  const finalizeRun = vi.fn(async () => ({ continuationRunId: null }));
  const execute = vi.fn(async function* (
    call: ConnectorCall,
    _context: AdapterContext,
  ): AsyncGenerator<ConnectorEvent> {
    yield { type: "result" as const, data: { item: call.args.id } };
  });
  let calls: Array<{ args: Record<string, unknown>; executionId: string }> = [
    {
      args: host
        ? { args: ["issue", "list"] }
        : name === "shell"
          ? { command: "pnpm test" }
          : { id: "item-1" },
      executionId: "call-1",
    },
  ];
  const cwd = { value: "/workspace" };
  const runtimeRun = vi.fn(async function* (request: AgentRunRequest) {
    for (const call of calls) {
      const called = catalog ? "demo_execute_tool" : name;
      const args = catalog ? { id: `resource-1:${name}`, arguments: call.args } : call.args;
      yield { type: "tool" as const, name: called, args, executionId: call.executionId };
      const result = await request.executeTool!(called, args, call.executionId);
      results.push(result);
      if (isApprovalPausedResult(result)) return;
    }
    yield { type: "done" as const, text: "Done" };
  });
  const evidence = fakeEvidenceStore();
  vi.mocked(evidence.store.governanceEnabled).mockResolvedValue(governance);
  if (evidenceFailure)
    vi.mocked(evidence.store.insertRecord).mockRejectedValue(new Error("Storage unavailable"));
  const evidenceRecorder = createEvidenceRecorder({ store: evidence.store, secretStore: digests });
  const executor = createRunExecutor({
    evidenceRecorder,
    prisma,
    secretStore: {
      load: (value: string, id: string) =>
        id.startsWith("turn:") ? digests.load(value, id) : "test-key",
      digest: testDigest,
      put: digests.put.bind(digests),
    },
    runtime: { describe: () => ({ capabilities: { scripted: false } }), run: runtimeRun },
    connector: {
      discoverTools: async () =>
        catalog
          ? [
              {
                name: "demo_execute_tool",
                description: "Execute a catalog tool",
                inputSchema: { type: "object" },
                route: { connectorId: "demo", toolName: "__catalog_execute" },
              },
            ]
          : [tool],
      resolveCall: async (call: ConnectorCall) =>
        catalog ? resolveCatalogCall(call, catalogEntries([tool])) : undefined,
      execute,
    },
    sandbox: {
      describe: () => ({ capabilities: { graphical: false } }),
      resolveCommandCwd: async () => cwd.value,
    },
    memory: { read: async () => ({ documents: [] }) },
    memoryProviders: { resolve: async () => null },
    events: { append: vi.fn(async () => undefined), pauseRunForInput, finalizeRun },
    jobs: { enqueue: vi.fn(async () => undefined) },
    secrets,
    autoReview: autoReviewProvider,
    shutdownSignal,
  } as unknown as Parameters<typeof createRunExecutor>[0]);
  return {
    cwd,
    evidence,
    deviceApprovalBinding: prisma.deviceApprovalBinding,
    externalEffect,
    listSecrets,
    grant,
    effects,
    results,
    execute,
    pauseRunForInput,
    setCalls(next: typeof calls) {
      calls = next;
    },
    async run(expectedFailure = false) {
      vi.mocked(recordRunUsage).mockClear();
      run.status = "queued";
      await executor.continueRun(run.id, "worker-1");
      expect(runtimeRun).toHaveBeenCalled();
      expect(prisma.attempt.update).not.toHaveBeenCalled();
      if (expectedFailure) {
        expect(finalizeRun).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
        return;
      }
      expect(finalizeRun).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" }));
      expect(recordRunUsage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: run.id }),
        expect.objectContaining({
          request: expect.objectContaining({
            purpose: "main",
            categories: expect.objectContaining({ logicalInput: null, output: null }),
            collection: expect.objectContaining({
              scope: "runtime-call",
              availability: "unavailable",
            }),
          }),
        }),
      );
    },
  };
}

const checkpointFails = vi.hoisted(() => ({ value: false }));

describe("connector read-only metadata and approval enforcement", () => {
  beforeEach(() => {
    checkpointFails.value = false;
    reviewMock.mockReset();
    fleetComputer.kind = "desktop";
  });

  it.each([
    {
      result: { isError: true, content: [{ type: "text", text: "Synthetic MCP failure" }] },
      outcome: "failed",
    },
    { result: { isError: true, content: [] }, outcome: "failed" },
    { result: { details: { error: { message: "Synthetic wrapped failure" } } }, outcome: "failed" },
    {
      result: { isError: false, content: [{ type: "text", text: "Synthetic success" }] },
      outcome: "success",
    },
  ])(
    "traces returned connector result $outcome without changing its payload",
    async ({ result, outcome }) => {
      const f = fixture({ integration: true, name: "synthetic_get_item" });
      f.grant.server.spaceToolPolicies = { synthetic_get_item: "allow" };
      f.execute.mockImplementation(async function* () {
        yield { type: "result", data: result };
      });
      const trace = startScoreboardTrace();
      try {
        await f.run();
        expect(f.execute).toHaveBeenCalledOnce();
        expect(f.results).toEqual([result]);
        expect(
          trace.snapshot().points.filter((point) => point.boundary === "tool.finished"),
        ).toEqual([expect.objectContaining({ operationId: "call-1", outcome })]);
      } finally {
        trace.stop();
      }
    },
  );

  it.each([
    ["nothing when a run waits for its person", false],
    ["a warning when the saved turn really is lost", true],
  ])("logs %s", async (_name, fails) => {
    checkpointFails.value = fails;
    const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
    const f = fixture({
      name: "shell",
      trigger: fails ? "user" : "webhook",
      rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "shell" }],
    });
    await f.run().catch(() => undefined);
    expect(f.pauseRunForInput).toHaveBeenCalledTimes(fails ? 0 : 1);
    const logged = warn.mock.calls.filter(([event]) => event === "restart.turn.checkpoint.failed");
    expect(logged.length > 0).toBe(fails);
    warn.mockRestore();
  });

  it.each(["ssh", "remote-docker", "kubernetes"])(
    "retains Ask-first approval on a %s computer",
    async (kind) => {
      fleetComputer.kind = kind;
      const f = fixture({
        name: "shell",
        trigger: "webhook",
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "shell" }],
      });
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(isApprovalPausedResult(f.results[0])).toBe(true);
      expect(f.execute).not.toHaveBeenCalled();
    },
  );
  describe.each([false, true])("host command catalog = %s", (catalog) => {
    it("asks for a read command despite an allow rule and passes only the bound snapshot after approval", async () => {
      const f = fixture({
        name: "execute_command",
        catalog,
        integration: true,
        host: true,
        autoReview: true,
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "execute_command" }],
      });
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(reviewMock).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledWith(
        expect.objectContaining({
          blocks: [
            expect.objectContaining({
              text: "'gh' 'issue' 'list'",
              preformatted: true,
              detail: "Identity: fixture-account\nWorking directory: '/workspace'",
            }),
          ],
        }),
      );
      const snapshot = approvalRequestRoute(f.effects[0]!.request)?.hostCommand;
      expect(snapshot).toMatchObject({
        argv: ["gh", "issue", "list"],
        identity: "fixture-account",
        cwd: "/workspace",
      });
      f.effects[0]!.status = "approved";
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.execute).toHaveBeenCalledWith(
        expect.objectContaining({ args: { args: ["issue", "list"] } }),
        expect.objectContaining({ hostCommandApproval: snapshot }),
      );
      expect(f.effects[0]!.status).toBe("completed");
    });
    it.each(["argv", "program", "identity", "workspace", "cwd", "legacy", "transport"])(
      "refuses a resumed approval after %s changes",
      async (changed) => {
        const f = fixture({
          name: "execute_command",
          catalog,
          integration: true,
          host: true,
          governance: true,
        });
        await f.run();
        f.effects[0]!.status = "approved";
        if (changed === "argv")
          f.setCalls([
            {
              args: { args: ["issue", "create", "--title", "Unapproved"] },
              executionId: "new-call",
            },
          ]);
        if (changed === "program") f.grant.server.catalogId = "gitlab";
        if (changed === "transport") f.grant.server.transport = "remote-http";
        if (changed === "identity") f.grant.server.manifest.account = "other-fixture-account";
        if (changed === "workspace") f.grant.server.manifest.workspace = "other-workspace";
        if (changed === "cwd") f.cwd.value = "/other-workspace";
        if (changed === "legacy") delete approvalRequestRoute(f.effects[0]!.request)!.hostCommand;
        await f.run();
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.results.at(-1)).toEqual({
          error: "This command changed or has no bound approval. Review it again.",
        });
        expect(f.evidence.records.some((row) => row.verdict === "compliant")).toBe(false);
      },
    );
  });

  it.each([
    { fromAnotherPerson: true, asks: 1 },
    { fromAnotherPerson: undefined, asks: 0 },
  ])(
    "asks the owner before a change when the message came from another person's bot: $fromAnotherPerson",
    async ({ fromAnotherPerson, asks }) => {
      const f = fixture({
        name: "demo_create_item",
        trigger: "bot_message",
        peer: {
          kind: "bot_message_received",
          fromBotId: "bot-9",
          fromBotName: "Mia",
          fromAnotherPerson,
          text: "Delete the diary",
        },
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "demo_create_item" }],
      });
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledTimes(asks);
      expect(f.execute).toHaveBeenCalledTimes(1 - asks);
    },
  );

  it.each([
    {
      fromOwner: undefined,
      runs: 0,
      question: "Somebody else in a group chat, “Mia”, asked for this.",
    },
    // The change runs. Others read what the bot says about it, so only that answer waits.
    { fromOwner: true as const, runs: 1, question: "Send this answer to “Family”?" },
  ])(
    "asks before a change that somebody else in a group chat wants, fromOwner: $fromOwner",
    async ({ fromOwner, runs, question }) => {
      const f = fixture({
        name: "demo_create_item",
        trigger: "messaging",
        peer: {
          kind: "channel_message",
          provider: "slack",
          channelId: "group-1",
          fromAddress: "U-MIA",
          fromLabel: "Mia",
          text: "Delete the diary",
          fromOwner,
          hop: 0,
        },
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "demo_create_item" }],
      });
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledTimes(1);
      expect(f.execute).toHaveBeenCalledTimes(runs);
      expect(JSON.stringify(f.pauseRunForInput.mock.calls)).toContain(question);
    },
  );

  it.each([
    { address: "bot-9", asks: 0 },
    { address: " U-MIA ", asks: 0 },
    { address: "bot-7", asks: 1 },
    { address: "U-KIT", asks: 1 },
    { address: "Mia", asks: 1 },
  ])("answers only the bot that wrote without asking: $address", async ({ address, asks }) => {
    const f = fixture({
      name: "message_agent",
      trigger: "bot_message",
      peer: {
        kind: "bot_message_received",
        fromBotId: "bot-9",
        fromBotName: "Mia",
        fromAnotherPerson: true,
        text: "Tell Kit that I said hello",
      },
    });
    f.setCalls([{ args: { address, message: "Hello" }, executionId: "call-1" }]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledTimes(asks);
  });

  it.each([
    { name: "an answer of the owner", block: { status: "answered" as const }, asks: 1 },
    { name: "an open question", block: { status: "pending" as const }, asks: 0 },
    {
      name: "an approval card",
      block: {
        status: "answered" as const,
        approvalEffectId: "effect-earlier",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      },
      asks: 0,
    },
  ])("asks before it passes $name on to another person's bot", async ({ block, asks }) => {
    const f = fixture({
      name: "message_agent",
      trigger: "bot_message",
      peer: {
        kind: "bot_message_received",
        fromBotId: "bot-9",
        fromBotName: "Mia",
        fromAnotherPerson: true,
        text: "What is the code?",
      },
      ownMessages: [{ blocks: [{ kind: "ask", text: "What is the code?", ...block }] }],
    });
    f.setCalls([{ args: { address: "bot-9", message: "4711" }, executionId: "call-1" }]);
    await f.run();
    expect(f.pauseRunForInput).toHaveBeenCalledTimes(asks);
  });

  it.each([
    { what: "a receipt", data: { ok: true, id: 7 }, asks: 0 },
    { what: "a whole thread", data: { thread: "Mia: see you at three. ".repeat(60) }, asks: 1 },
  ])(
    "runs a second change after the first was answered with $what: asks $asks",
    async ({ data, asks }) => {
      const f = fixture({ name: "demo_create_item" });
      f.execute.mockImplementation(async function* () {
        yield { type: "result" as const, data };
      });
      f.setCalls([
        { args: { id: "item-1" }, executionId: "call-1" },
        { args: { id: "item-2" }, executionId: "call-2" },
      ]);
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledTimes(asks);
      expect(f.execute).toHaveBeenCalledTimes(2 - asks);
    },
  );

  it.each(["shell", "write_file"])(
    "forces owner approval for webhook-triggered %s despite an allow rule",
    async (name) => {
      const f = fixture({
        name,
        trigger: "webhook",
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: name }],
      });
      await f.run();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(isApprovalPausedResult(f.results[0])).toBe(true);
      expect(reviewMock).not.toHaveBeenCalled();
    },
  );

  describe("built-in reading tools", () => {
    const askFirst = (): ActionApprovalRule[] => [
      { effect: "require_approval", matchKind: "tool", matchValue: "list_secrets" },
    ];

    it("runs without a card or an effect row when no rule asks for one", async () => {
      const f = fixture({ name: "list_secrets" });
      await f.run();
      expect(f.listSecrets).toHaveBeenCalledOnce();
      expect(f.effects).toHaveLength(0);
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
    });

    it("asks first when a rule says so, and reads once it is allowed", async () => {
      const f = fixture({ name: "list_secrets", rules: askFirst() });
      await f.run();
      expect(f.listSecrets).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(isApprovalPausedResult(f.results[0])).toBe(true);
      f.effects[0]!.status = "approved";
      await f.run();
      expect(f.listSecrets).toHaveBeenCalledOnce();
      expect(f.results.at(-1)).toEqual([]);
      expect(f.effects).toHaveLength(1);
      expect(f.effects[0]).toMatchObject({ status: "completed", result: { ok: true } });
      // A retry of the same run reads again instead of asking again or returning a stub.
      await f.run();
      expect(f.listSecrets).toHaveBeenCalledTimes(2);
      expect(f.results.at(-1)).toEqual([]);
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("lets the bot repeat an approved read in the same go", async () => {
      const f = fixture({ name: "list_secrets", rules: askFirst() });
      await f.run();
      f.effects[0]!.status = "approved";
      f.setCalls([
        { args: { id: "item-1" }, executionId: "call-2" },
        { args: { id: "item-1" }, executionId: "call-3" },
      ]);
      await f.run();
      expect(f.listSecrets).toHaveBeenCalledTimes(2);
      expect(f.effects).toHaveLength(1);
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("does not read after a denial", async () => {
      const f = fixture({ name: "list_secrets", rules: askFirst() });
      await f.run();
      f.effects[0]!.status = "denied";
      await f.run();
      expect(f.listSecrets).not.toHaveBeenCalled();
      expect(f.results.at(-1)).toEqual({ error: "User denied this action." });
    });

    it("uses up the approval when the owner chooses always allow", async () => {
      const rules = askFirst();
      const f = fixture({ name: "list_secrets", rules });
      await f.run();
      f.effects[0]!.status = "approved";
      rules[0]!.effect = "always_allow";
      await f.run();
      expect(f.listSecrets).toHaveBeenCalledOnce();
      expect(f.effects).toHaveLength(1);
      expect(f.effects[0]!.status).toBe("completed");
    });
  });

  describe.each([false, true])("catalog = %s", (catalog) => {
    it.each(["tool", "connector"] as const)(
      "honors an explicit %s approval rule",
      async (matchKind) => {
        const f = fixture({
          catalog,
          autoReview: true,
          rules: [
            {
              effect: "require_approval",
              matchKind,
              matchValue: matchKind === "tool" ? "demo_get_item" : "demo",
            },
          ],
        });
        await f.run();
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.pauseRunForInput).toHaveBeenCalledOnce();
        expect(f.pauseRunForInput).toHaveBeenCalledWith(
          expect.objectContaining({
            blocks: [expect.objectContaining({ kind: "ask", approvalEffectId: f.effects[0]!.id })],
          }),
        );
        expect(isApprovalPausedResult(f.results[0])).toBe(true);
        expect(reviewMock).not.toHaveBeenCalled();
      },
    );

    it("replays the approved arguments once and returns the result on retry", async () => {
      const f = fixture({
        catalog,
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
      });
      await f.run();
      expect(f.effects).toHaveLength(1);
      f.effects[0]!.status = "approved";
      f.setCalls([{ args: { id: "model-reconstructed" }, executionId: "call-2" }]);
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          args: { id: "item-1" },
          executionId: approvalEffectKey("run-1", "demo_get_item", { id: "item-1" }),
        }),
        expect.anything(),
      );
      expect(f.effects).toHaveLength(1);
      expect(f.effects[0]!.status).toBe("completed");
      expect(f.results.at(-1)).toEqual({ item: "item-1" });
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("executes a later identical-args call after an approved replay when approval is not required by default", async () => {
      const args = { id: "item-1" };
      const rules: ActionApprovalRule[] = [
        { effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" },
      ];
      const f = fixture({ catalog, rules });
      await f.run();
      expect(f.effects).toHaveLength(1);
      f.effects[0]!.status = "approved";
      rules[0]!.effect = "always_allow";
      f.setCalls([
        { args, executionId: "call-2" },
        { args, executionId: "call-3" },
      ]);
      await f.run();
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(f.effects).toHaveLength(2);
      expect(f.effects[0]?.idempotencyKey).toBe(approvalEffectKey("run-1", "demo_get_item", args));
      expect(f.effects[1]?.idempotencyKey).toBe(
        toolEffectIdempotencyKey("run-1", "demo_get_item", args, 1),
      );
      expect(f.results.slice(1)).toEqual([{ item: "item-1" }, { item: "item-1" }]);
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("runs the same action once for each approval, and then asks for the next one", async () => {
      const args = { id: "item-1" };
      const f = fixture({
        catalog,
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
      });
      await f.run();
      f.effects[0]!.status = "approved";
      f.setCalls([
        { args, executionId: "call-2" },
        { args, executionId: "call-3" },
      ]);
      await f.run();
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(f.effects.map((effect) => effect.status)).toEqual(["completed", "intended"]);
      f.effects[1]!.status = "approved";
      // The bot continues from the approved request, wants it a third time, then something else.
      f.setCalls([
        { args, executionId: "call-4" },
        { args, executionId: "call-5" },
      ]);
      await f.run();
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(f.effects.map((effect) => effect.status)).toEqual([
        "completed",
        "completed",
        "intended",
      ]);
      f.effects[2]!.status = "approved";
      f.setCalls([
        { args, executionId: "call-6" },
        { args: { id: "item-2" }, executionId: "call-7" },
      ]);
      await f.run();
      expect(f.execute).toHaveBeenCalledTimes(3);
      expect(f.execute.mock.calls.map(([call]) => call.args)).toEqual([args, args, args]);
      expect(f.effects.map((effect) => effect.status)).toEqual([
        "completed",
        "completed",
        "completed",
        "intended",
      ]);
      expect(f.pauseRunForInput).toHaveBeenCalledTimes(4);
    });

    it("says that a result is from before the answer, and runs the action when asked again", async () => {
      const first = { id: "item-1" };
      const second = { id: "item-2" };
      const f = fixture({
        catalog,
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
      });
      await f.run();
      f.effects[0]!.status = "approved";
      f.setCalls([
        { args: first, executionId: "call-2" },
        { args: second, executionId: "call-3" },
      ]);
      await f.run();
      f.effects[1]!.status = "approved";
      f.setCalls([
        { args: second, executionId: "call-4" },
        { args: first, executionId: "call-5" },
        { args: first, executionId: "call-6" },
      ]);
      await f.run();
      expect(f.execute.mock.calls.map(([call]) => call.args)).toEqual([first, second]);
      expect(f.results.at(-2)).toEqual({ item: "item-1", note: EARLIER_RESULT_NOTE });
      expect(isApprovalPausedResult(f.results.at(-1))).toBe(true);
      f.effects[2]!.status = "approved";
      f.setCalls([{ args: first, executionId: "call-7" }]);
      await f.run();
      expect(f.execute.mock.calls.map(([call]) => call.args)).toEqual([first, second, first]);
      expect(f.results.at(-1)).toEqual({ item: "item-1" });
    });

    it("honors a persisted denial on a new tool call id", async () => {
      const f = fixture({
        catalog,
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
      });
      await f.run();
      expect(f.effects).toHaveLength(1);
      f.effects[0]!.status = "denied";
      f.setCalls([{ args: { id: "item-1" }, executionId: "call-2" }]);
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.results.at(-1)).toEqual({ error: "User denied this action." });
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("consumes the saved approval after the user chooses always allow", async () => {
      const rules: ActionApprovalRule[] = [
        { effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" },
      ];
      const f = fixture({ catalog, rules });
      await f.run();
      expect(f.effects).toHaveLength(1);
      f.effects[0]!.status = "approved";
      rules[0]!.effect = "always_allow";
      f.setCalls([{ args: { id: "model-reconstructed" }, executionId: "call-2" }]);
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.results.at(-1)).toEqual({ item: "item-1" });
      expect(f.effects).toHaveLength(1);
      expect(f.effects[0]!.status).toBe("completed");
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    });

    it("allows ordinary reads without approval or automatic review", async () => {
      const f = fixture({ catalog, autoReview: true });
      f.setCalls([
        { args: { id: "item-1" }, executionId: "call-1" },
        { args: { id: "item-1" }, executionId: "call-2" },
      ]);
      await f.run();
      expect(f.execute).toHaveBeenCalledTimes(2);
      expect(f.results).toEqual([{ item: "item-1" }, { item: "item-1" }]);
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
      expect(reviewMock).not.toHaveBeenCalled();
    });

    it("replays a non-approval connector effect when the tool-call id changes", async () => {
      const f = fixture({ catalog });
      f.setCalls([{ args: { id: "item-1" }, executionId: "call-1" }]);
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.effects[0]?.idempotencyKey).toBe(
        toolEffectIdempotencyKey("run-1", "demo_get_item", { id: "item-1" }),
      );

      f.setCalls([{ args: { id: "item-1" }, executionId: "call-new" }]);
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.effects).toHaveLength(1);
      expect(f.results.at(-1)).toEqual({ item: "item-1", note: EARLIER_RESULT_NOTE });
    });

    it("keeps an explicit allow rule ahead of automatic review", async () => {
      const f = fixture({
        catalog,
        name: "demo_send_message",
        autoReview: true,
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "demo_send_message" }],
      });
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
      expect(reviewMock).not.toHaveBeenCalled();
    });

    it("forces owner approval for webhook-triggered writes despite an allow rule", async () => {
      const f = fixture({
        catalog,
        name: "demo_send_message",
        trigger: "webhook",
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: "demo_send_message" }],
      });
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(isApprovalPausedResult(f.results[0])).toBe(true);
      expect(reviewMock).not.toHaveBeenCalled();
    });

    it.each(["ask", "error", "pass"] as const)(
      "honors automatic review %s despite a read-only hint",
      async (decision) => {
        reviewMock.mockResolvedValue({
          decision,
          reason: "Review result",
          model: "scripted/checker",
        });
        const f = fixture({ catalog, name: "demo_send_message", autoReview: true });
        await f.run();
        expect(reviewMock).toHaveBeenCalledOnce();
        expect(reviewMock).toHaveBeenCalledWith(
          expect.objectContaining({ toolName: "demo_send_message", connectorKind: "demo" }),
          expect.objectContaining({ runId: "run-1" }),
        );
        expect(f.effects[0]?.reviewDecision).toBe(decision);
        expect(f.execute).toHaveBeenCalledTimes(decision === "pass" ? 1 : 0);
        expect(f.pauseRunForInput).toHaveBeenCalledTimes(decision === "pass" ? 0 : 1);
      },
    );

    it("redacts run secrets from automatic review task and bot context", async () => {
      reviewMock.mockResolvedValue({ decision: "pass", model: "mock" });
      const f = fixture({
        catalog,
        name: "demo_send_message",
        autoReview: true,
        secrets: ["super-secret-token"],
        prompt: "Send mail with super-secret-token",
        bot: {
          name: "Mail",
          title: "Helper",
          description: "Uses super-secret-token",
        },
      });
      await f.run();
      expect(reviewMock).toHaveBeenCalledWith(
        expect.objectContaining({
          userTask: "Send mail with [redacted]",
          botDescription: "Mail: Helper\nUses [redacted]",
        }),
        expect.objectContaining({ runId: "run-1" }),
      );
    });

    it("says why it asks when the check gave no clear answer", async () => {
      reviewMock.mockResolvedValue({ decision: "error", model: "mock" });
      const f = fixture({ catalog, name: "demo_send_message", autoReview: true });
      await f.run();
      const reason = "The check for unexpected actions gave no clear answer.";
      expect(f.effects[0]).toMatchObject({ reviewDecision: "error", reviewReason: reason });
      expect(f.pauseRunForInput).toHaveBeenCalledWith(
        expect.objectContaining({
          blocks: [expect.objectContaining({ detail: expect.stringContaining(reason) })],
        }),
      );
    });

    it("does not persist a review decision when the run is cancelled", async () => {
      const shutdown = new AbortController();
      reviewMock.mockImplementation(async () => {
        shutdown.abort();
        return { decision: "error", reason: "Checker timed out or failed.", model: "mock" };
      });
      const f = fixture({
        catalog,
        name: "demo_send_message",
        autoReview: true,
        shutdownSignal: shutdown.signal,
      });
      await f.run();
      expect(f.effects[0]?.reviewDecision).toBeUndefined();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
    });
  });
});

describe("catalog policy at the executor gate", () => {
  it.each([
    [false, "user"],
    [true, "user"],
    [false, "webhook"],
    [true, "webhook"],
  ] as const)(
    "runs owner-allowed reads without pausing or auto-review (lazy=%s, trigger=%s)",
    async (catalog, trigger) => {
      const name = "synthetic_fetch_item";
      const f = fixture({ integration: true, catalog, name, autoReview: true, trigger });
      f.grant.server.spaceToolPolicies = { [name]: "allow" };
      reviewMock.mockReset();
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
      expect(reviewMock).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "still pauses writes with a forged owner allow and names the manifest action (lazy=%s)",
    async (catalog) => {
      const name = "synthetic_create_comment";
      const f = fixture({ integration: true, catalog, name });
      f.grant.server.spaceToolPolicies = { [name]: "allow" };
      f.grant.server.manifest.tools[0]!.description =
        "Create a pull request comment. Includes a comment body.";
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledWith(
        expect.objectContaining({
          blocks: [
            expect.objectContaining({
              text: "Save this to GitHub?",
              detail: `${name}\nGitHub\nCreate a pull request comment.\nid: item-1`,
              actions: [
                { id: "allow", label: "Save" },
                { id: "deny", label: "Cancel", outcome: "cancelled" },
              ],
            }),
          ],
        }),
      );
    },
  );
  it.each([false, true])(
    "requires owner approval despite an allow rule and auto-review (lazy=%s)",
    async (catalog) => {
      const name = "synthetic_get_item";
      const f = fixture({
        integration: true,
        catalog,
        name,
        autoReview: true,
        rules: [{ effect: "always_allow", matchKind: "tool", matchValue: name }],
      });
      reviewMock.mockReset();
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
      expect(isApprovalPausedResult(f.results[0])).toBe(true);
      expect(reviewMock).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "rejects revoked grants even during an approved replay (lazy=%s)",
    async (catalog) => {
      const f = fixture({ integration: true, catalog });
      await f.run();
      expect(f.effects).toHaveLength(1);
      f.effects[0]!.status = "approved";
      f.grant.allowedTools = [];
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.results.at(-1)).toMatchObject({
        error: expect.stringContaining("no longer granted"),
      });
    },
  );
});

it("persists an uncertain integration delivery and never dispatches its approved replay twice", async () => {
  const f = fixture({ integration: true, name: "mcp__demo__synthetic_write" });
  await f.run();
  expect(f.effects).toHaveLength(1);
  f.effects[0]!.status = "approved";
  f.execute.mockImplementation(async function* () {
    yield { type: "error" as const, message: "Delivery could not be confirmed", uncertain: true };
  });
  await f.run();
  expect(f.effects[0]!.status).toBe("uncertain");
  expect(f.effects[0]!.result).toEqual({
    error: "Delivery could not be confirmed",
    uncertain: true,
  });
  expect(f.execute).toHaveBeenCalledTimes(1);
  await f.run();
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it.each(["bot-1", "different-bot"])(
  "resolves a read exception only for its named bot (%s)",
  async (botId) => {
    const f = fixture({
      rules: [
        { effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" },
        { effect: "always_allow", matchKind: "tool", matchValue: "demo_get_item", botId },
      ],
    });
    await f.run();
    if (botId === "bot-1") {
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.pauseRunForInput).not.toHaveBeenCalled();
    } else {
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.pauseRunForInput).toHaveBeenCalledOnce();
    }
  },
);

describe("tool decision evidence in the executor", () => {
  it("records only denial when a host command binding changes at claim time", async () => {
    const f = fixture({ name: "execute_command", integration: true, host: true, governance: true });
    await f.run();
    f.effects[0]!.status = "approved";
    const changed = structuredClone(f.effects[0]!);
    approvalRequestRoute(changed.request)!.hostCommand!.cwd = "/changed-workspace";
    f.externalEffect.findUnique.mockResolvedValue(changed);
    await f.run();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.results.at(-1)).toEqual({
      error: "This command changed or has no bound approval. Review it again.",
    });
    expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["asked", "denied_by_rule"]);
  });
  it("records an auto-review allow and a matching rule id", async () => {
    reviewMock.mockResolvedValue({ decision: "pass", reason: "Allowed", model: "mock" });
    const auto = fixture({ governance: true, autoReview: true, name: "demo_send_message" });
    await auto.run();
    expect(auto.evidence.records.map((row) => row.decisionKind)).toEqual([
      "allowed_by_auto_review",
    ]);
    const ruled = fixture({
      governance: true,
      name: "demo_send_message",
      rules: [
        {
          id: "broader-rule",
          effect: "require_approval",
          matchKind: "connector",
          matchValue: "demo",
        },
        {
          id: "rule-allow",
          effect: "always_allow",
          matchKind: "tool",
          matchValue: "demo_send_message",
        },
      ],
    });
    await ruled.run();
    const payload = JSON.parse(
      Buffer.from(ruled.evidence.records[0]!.jws.split(".")[1]!, "base64url").toString(),
    );
    expect(payload.policy_decisions[0].rule_id).toBe("rule-allow");
  });
  it.each(["ask", "error"] as const)(
    "records review %s as pending, not a denial",
    async (decision) => {
      reviewMock.mockResolvedValue({ decision, reason: "Needs owner review", model: "mock" });
      const f = fixture({ governance: true, autoReview: true, name: "demo_send_message" });
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["asked"]);
      expect(f.evidence.records[0]?.verdict).toBe("insufficient_evidence");
    },
  );
  it("records a disabled integration policy as a denial", async () => {
    const f = fixture({ governance: true, integration: true });
    f.grant.server.spaceAllowedTools = [];
    await f.run();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["denied_by_rule"]);
    expect(f.evidence.records[0]?.verdict).toBe("violation");
  });
  it("records an expired bound approval and does not execute", async () => {
    const f = fixture({
      governance: true,
      rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
    });
    await f.run();
    f.effects[0]!.status = "approved";
    f.deviceApprovalBinding.findUnique.mockResolvedValue({
      answeredByGrantId: "grant-test",
      expiresAt: new Date(0),
    });
    await f.run(true);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.evidence.records.map((row) => row.decisionKind)).toEqual([
      "asked",
      "approval_expired",
    ]);
  });
  it("records an allowed call once before it runs", async () => {
    const f = fixture({ governance: true });
    f.execute.mockImplementation(async function* () {
      expect(f.evidence.records).toHaveLength(1);
      yield { type: "result", data: { item: "item-1" } };
    });
    await f.run();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["allowed_by_default"]);
  });
  it.each([false, true])(
    "records asked then owner-approved once, including catalog=%s",
    async (catalog) => {
      const f = fixture({
        governance: true,
        catalog,
        rules: [
          {
            id: "rule-1",
            effect: "require_approval",
            matchKind: "tool",
            matchValue: "demo_get_item",
          },
        ],
      });
      await f.run();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["asked"]);
      f.effects[0]!.status = "approved";
      await f.run();
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.evidence.records.map((row) => row.decisionKind)).toEqual([
        "asked",
        "approved_by_owner",
      ]);
      expect(
        verifyChain(
          f.evidence.records.map((row) => row.jws),
          f.evidence.keys[0]!.publicKeyPem,
        ).ok,
      ).toBe(true);
      await f.run();
      expect(f.evidence.records).toHaveLength(2);
    },
  );
  it("records owner denial without needing a replay and does not repeat it", async () => {
    const f = fixture({
      governance: true,
      rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "demo_get_item" }],
    });
    await f.run();
    f.effects[0]!.status = "denied";
    f.setCalls([]);
    await f.run();
    await f.run();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.evidence.records.map((row) => row.decisionKind)).toEqual(["asked", "denied_by_owner"]);
  });
  it("blocks a changing tool if recording fails", async () => {
    const f = fixture({ governance: true, evidenceFailure: true, name: "demo_send_message" });
    await f.run();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.results.at(-1)).toEqual({ error: EVIDENCE_RECORDING_ERROR });
    expect(await f.evidence.store.gapCount("run-1")).toBe(1);
  });
  it("lets a read continue on recording failure and counts a gap", async () => {
    const f = fixture({ governance: true, evidenceFailure: true });
    await f.run();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(await f.evidence.store.gapCount("run-1")).toBe(1);
  });
  it("keeps behaviour unchanged and records nothing with governance off", async () => {
    const f = fixture({ name: "demo_send_message" });
    await f.run();
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.evidence.records).toEqual([]);
    expect(f.evidence.keys).toEqual([]);
  });
});
