import type { SandboxProvider } from "@ardurbot/adapter-kit";
import type { HostCommandApproval } from "@ardurbot/contracts";
import { ALL_DEVICE_SCOPES, canonicalDispatchJson } from "@ardurbot/contracts";
import { peerEffectArgsDigest } from "@ardurbot/core/node/peer-effect-digest";
import type { PrismaClient } from "@ardurbot/db";
import { deviceDigest } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { boundDirectApprovalRequest } from "./approval-effect.js";
import {
  allowedAtHome,
  currentRemoteDecision,
  deviceThreadProjection,
  REMOTE_APPROVAL_MARKER,
  remoteBuiltinApprovalRoute,
  remoteCeiling,
  requireAnsweringDevice,
  revalidateDeviceApprovalExecution,
  stopRemoteComputerWork,
  validateDeviceApproval,
} from "./remote-execution.js";

function fixture() {
  const run = {
    id: "run",
    botId: "bot",
    taskId: "task",
    spaceId: "space",
    userId: "owner",
    originDeviceGrantId: "phone",
    remoteDeviceGrantIds: ["phone"],
    status: "waiting_input",
  };
  const grant = {
    id: "phone",
    instanceId: "home",
    spaceId: "space",
    userId: "owner",
    scopes: [...ALL_DEVICE_SCOPES],
    revokedAt: null as Date | null,
    lastPresenceAt: new Date(),
  };
  const request = boundDirectApprovalRequest(
    { connectorId: "mcp", resourceId: "connector", resourceRevision: 2, toolName: "deploy" },
    { target: "test" },
    REMOTE_APPROVAL_MARKER,
  );
  const effect: { id: string; kind: string; runId: string; request: unknown } = {
    id: "effect",
    kind: "deploy",
    runId: "run",
    request,
  };
  const binding = {
    effectId: "effect",
    instanceId: "home",
    spaceId: "space",
    userId: "owner",
    taskId: "task",
    runId: "run",
    botId: "bot",
    nonce: "single-use",
    requestFingerprint: deviceDigest(canonicalDispatchJson(request)),
    expiresAt: new Date(Date.now() + 60_000),
    answeredAt: null as Date | null,
    executedAt: null as Date | null,
    answeredByGrantId: null as string | null,
  };
  const assignment = {
    server: { revision: 2, catalogId: null, enabled: true },
    allowedTools: ["deploy"],
    allowAllTools: false,
  };
  const tx = {
    run: { findUnique: vi.fn(async () => run), update: vi.fn(async () => run) },
    deviceGrant: {
      findUnique: vi.fn(async (_input: { where: { id: string } }) => grant),
      findFirst: vi.fn(async () => (grant.revokedAt ? null : grant)),
    },
    instanceIdentity: {
      findUnique: vi.fn(async () => ({ instanceId: "home", scopes: ALL_DEVICE_SCOPES })),
    },
    spaceMember: { findUnique: vi.fn(async () => ({ id: "member" })) },
    bot: { findFirst: vi.fn(async () => ({ id: "bot" })) },
    botMcpServer: { findFirst: vi.fn(async () => assignment) },
    remoteAuthorityPolicy: {
      findMany: vi.fn(async () => [] as { layer: string; scopes: string[] }[]),
    },
    deviceAuditEvent: { create: vi.fn(async () => ({})) },
    deviceApprovalBinding: {
      findUnique: vi.fn(async () => binding),
      updateMany: vi.fn(async ({ data }) => {
        Object.assign(binding, data);
        return { count: 1 };
      }),
    },
    externalEffect: { findUniqueOrThrow: vi.fn(async () => effect) },
  };
  return {
    db: tx as unknown as PrismaClient,
    tx,
    run,
    grant,
    binding,
    effect,
    assignment,
    answer: {
      effectId: "effect",
      nonce: "single-use",
      requestFingerprint: binding.requestFingerprint,
      grantId: "phone",
      instanceId: "home",
    },
  };
}
describe("executor device boundary", () => {
  it("binds a preparation hold to one owner device answer without granting a write", async () => {
    const f = fixture();
    f.effect.kind = "peer_hold";
    f.effect.request = { deliveryId: "held-delivery", preparationOnly: true };
    f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
    f.answer.requestFingerprint = f.binding.requestFingerprint;
    Object.assign(f.tx, {
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
    });
    await validateDeviceApproval(f.db, f.effect, f.answer);
    expect(f.binding.answeredByGrantId).toBe("phone");
    expect(f.tx.deviceApprovalBinding.updateMany).toHaveBeenCalledTimes(1);
  });
  it.each(["program", "argv", "identity", "workspace", "cwd", "computerId"])(
    "binds device approval to the unredacted host %s",
    async (field) => {
      const f = fixture();
      const hostCommand: HostCommandApproval = {
        id: "github",
        argv: ["gh", "issue", "create", "--title", "ghp_fixturevalue123"],
        identity: "fixture-account",
        workspace: null,
        cwd: "/workspace",
        computerId: "computer",
      };
      f.effect.request = boundDirectApprovalRequest(
        {
          connectorId: "mcp",
          resourceId: "connector",
          resourceRevision: 2,
          toolName: "execute_command",
          hostCommand,
        },
        { args: hostCommand.argv.slice(1) },
        REMOTE_APPROVAL_MARKER,
      );
      f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
      f.answer.requestFingerprint = f.binding.requestFingerprint;
      if (field === "program") hostCommand.argv[0] = "glab";
      else if (field === "argv") hostCommand.argv[4] = "ghp_otherfixture456";
      else if (field === "identity") hostCommand.identity = "other-fixture-account";
      else if (field === "workspace") hostCommand.workspace = "other-workspace";
      else if (field === "cwd") hostCommand.cwd = "/other-workspace";
      else hostCommand.computerId = "other-computer";
      await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow(
        "changed or expired",
      );
      f.binding.answeredByGrantId = "phone";
      await expect(
        revalidateDeviceApprovalExecution(f.db, f.effect.id, f.run.id, "execute_command"),
      ).rejects.toThrow("changed or expired");
      expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
    },
  );
  it("asks about a deploy the bot may run, then permits it with presence, and blocks after revocation", async () => {
    const f = fixture();
    f.grant.lastPresenceAt = new Date(0);
    expect(await remoteCeiling(f.db, "run", "deploy")).toBe("ask");
    f.grant.lastPresenceAt = new Date();
    expect(await remoteCeiling(f.db, "run", "deploy")).toBe("allowed");
    f.grant.revokedAt = new Date();
    await expect(remoteCeiling(f.db, "run", "deploy")).rejects.toThrow("no longer allowed");
  });
  it("refuses what nobody can be asked about", async () => {
    const f = fixture();
    f.grant.scopes = ["dispatch", "ordinary"];
    expect(await remoteCeiling(f.db, "run", "shell")).toBe("ask");
    for (const tool of ["run_subagent", "message_bot", "spawn_bot", "ask_members"])
      await expect(remoteCeiling(f.db, "run", tool)).rejects.toThrow("may not give work to others");
    for (const tool of ["list_bots", "search_connectors"])
      await expect(remoteCeiling(f.db, "run", tool)).rejects.toThrow("Go on without it");
    await expect(remoteCeiling(f.db, "run", "set_tool_policy")).rejects.toThrow("at home");
  });
  it("counts only the owner's own answer in the app as an answer at home", async () => {
    const f = fixture();
    const effect = { ...f.effect, decision: "allow", decisionByUserId: "owner" };
    const db = {
      ...f.tx,
      externalEffect: { findUnique: async () => effect },
    } as unknown as PrismaClient;
    const run = { id: "run", userId: "owner" };
    expect(await allowedAtHome(db, run, "effect")).toBe(true);
    f.binding.answeredByGrantId = "phone";
    expect(await allowedAtHome(db, run, "effect")).toBe(false);
    f.binding.answeredByGrantId = null;
    for (const change of [
      { decision: "deny" },
      { decisionByUserId: "someone-else" },
      { runId: "other-run" },
    ]) {
      const before = { ...effect };
      Object.assign(effect, change);
      expect(await allowedAtHome(db, run, "effect")).toBe(false);
      Object.assign(effect, before);
    }
  });
  it("rechecks every contributing device after steering and delegation", async () => {
    const f = fixture();
    f.run.remoteDeviceGrantIds.push("phone-b");
    f.tx.deviceGrant.findUnique.mockImplementation(async ({ where }) =>
      where.id === "phone-b" ? { ...f.grant, scopes: ["read" as const] } : f.grant,
    );
    expect((await currentRemoteDecision(f.db, "run", "shell")).allowed).toBe(false);
  });
  it("keeps the card open for home when a phone answers for a device with fewer rights", async () => {
    const f = fixture();
    f.run.originDeviceGrantId = "chat";
    f.tx.deviceGrant.findUnique.mockImplementation(async ({ where }) =>
      where.id === "chat"
        ? { ...f.grant, id: "chat", scopes: ["dispatch" as const, "ordinary" as const] }
        : f.grant,
    );
    await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow(
      "needs approval at home",
    );
    expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
    await validateDeviceApproval(f.db, f.effect, { ...f.answer, decision: "deny" });
    expect(f.binding.answeredByGrantId).toBe("phone");
  });
  it("leaves a bound hold of a task from home open when the phone may not do the action", async () => {
    const f = fixture();
    f.run.originDeviceGrantId = "";
    f.run.remoteDeviceGrantIds = [];
    f.grant.scopes = ["approve", "dispatch", "ordinary"];
    const bound = {
      kind: "connector-write",
      toolName: "destination.write",
      resourceRef: "destination:drafts",
      argsDigest: peerEffectArgsDigest({ title: "Draft" }),
      args: { title: "Draft" },
    };
    f.effect.kind = "peer_hold";
    f.effect.request = {
      deliveryId: "held-delivery",
      authorityFingerprint: "fingerprint",
      requestedEffects: [bound],
      preparationOnly: false,
      boundEffect: bound,
    };
    f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
    const answer = { ...f.answer, requestFingerprint: f.binding.requestFingerprint };
    Object.assign(f.tx, {
      deploymentSettings: { findUnique: vi.fn(async () => ({ ownerUserId: "owner" })) },
    });
    await expect(validateDeviceApproval(f.db, f.effect, answer)).rejects.toThrow(
      "needs approval at home",
    );
    expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
  });
  it.each(["allow", "deny"] as const)(
    "keeps a task from home free of the limits of the phone that says %s",
    async (decision) => {
      const f = fixture();
      f.run.originDeviceGrantId = "";
      f.run.remoteDeviceGrantIds = [];
      await validateDeviceApproval(f.db, f.effect, { ...f.answer, decision });
      expect(f.binding.answeredByGrantId).toBe("phone");
      expect(f.tx.run.update).not.toHaveBeenCalled();
      // The phone never joined the task, and its own rights still decide about its yes.
      await requireAnsweringDevice(f.db, "effect", "run", "deploy");
      f.grant.revokedAt = new Date();
      await expect(requireAnsweringDevice(f.db, "effect", "run", "deploy")).rejects.toThrow(
        "no longer",
      );
      await expect(
        revalidateDeviceApprovalExecution(f.db, "effect", "run", "deploy"),
      ).rejects.toThrow("no longer");
      expect(f.binding.executedAt).toBeNull();
    },
  );
  it("never takes a connected tool for the built-in one of the same name", async () => {
    const f = fixture();
    f.grant.scopes = ["approve", "dispatch", "ordinary"];
    f.effect.request = boundDirectApprovalRequest(
      { connectorId: "mcp", resourceId: "connector", resourceRevision: 2, toolName: "read_file" },
      { target: "test" },
      REMOTE_APPROVAL_MARKER,
    );
    f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
    const answer = { ...f.answer, requestFingerprint: f.binding.requestFingerprint };
    await expect(validateDeviceApproval(f.db, f.effect, answer)).rejects.toThrow("at home");
    expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
  });
  it("rejects an unbound legacy approval", async () => {
    const f = fixture();
    await expect(
      validateDeviceApproval(f.db, { ...f.effect, request: { target: "test" } }, f.answer),
    ).rejects.toThrow("older approval");
  });
  it("rejects changed arguments, revisions, expiry and a reused approval nonce", async () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => {
        f.answer.requestFingerprint = "changed";
      },
      (f: ReturnType<typeof fixture>) => {
        f.assignment.server.revision = 3;
      },
      (f: ReturnType<typeof fixture>) => {
        f.binding.expiresAt = new Date(0);
      },
      (f: ReturnType<typeof fixture>) => {
        f.binding.answeredAt = new Date();
      },
    ]) {
      const f = fixture();
      mutate(f);
      await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow();
      expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
    }
  });
  it("accepts an exact bound approval and revalidates revocation before execution", async () => {
    const f = fixture();
    await validateDeviceApproval(f.db, f.effect, f.answer);
    expect(f.binding.answeredByGrantId).toBe("phone");
    f.grant.revokedAt = new Date();
    await expect(
      revalidateDeviceApprovalExecution(f.db, "effect", "run", "deploy"),
    ).rejects.toThrow("no longer");
    expect(f.binding.executedAt).toBeNull();
  });
});

it("requires positive cleanup evidence before confirming a stop", async () => {
  const releaseScreen = vi.fn(async () => undefined);
  let failed = false;
  const sandbox = {
    releaseScreen,
    async *execute(_computer: unknown, input: { argv: string[] }) {
      if (failed) throw new Error("unreachable");
      if (input.argv[3] === "ardurbot-background-probe") {
        yield { type: "stdout", data: "ardurbot-background-idle\n" };
        yield { type: "exit", code: 1 };
      } else yield { type: "exit", code: 0 };
    },
  } as unknown as SandboxProvider;
  const context = {
    operationId: "stop",
    traceId: "stop",
    spaceId: "space",
    userId: "owner",
    screenLeaseId: "run:1",
    signal: new AbortController().signal,
  };
  expect(
    await stopRemoteComputerWork(
      sandbox,
      { id: "computer", kind: "docker" } as never,
      "computer",
      "run",
      context,
    ),
  ).toBe(true);
  expect(releaseScreen).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ cancelRunWork: true }),
  );
  failed = true;
  expect(await stopRemoteComputerWork(sandbox, {} as never, "computer", "run", context)).toBe(
    false,
  );
});
it("allows denial without recent presence and removes permission-expanding controls", async () => {
  const f = fixture();
  f.grant.lastPresenceAt = new Date(0);
  await validateDeviceApproval(f.db, f.effect, { ...f.answer, decision: "deny" });
  expect(f.binding.answeredAt).not.toBeNull();
  expect(
    deviceThreadProjection({
      blocks: [{ kind: "ask", actions: [{ id: "allow" }, { id: "always" }] }],
    }),
  ).toEqual({ blocks: [{ kind: "ask", actions: [{ id: "allow" }] }] });
});

it("narrows an existing child when another device later steers its parent", async () => {
  const f = fixture();
  const run = {
    ...f.run,
    taskId: "child-task",
    remoteRootTaskId: "parent-task",
    originDeviceGrantId: null,
    remoteDeviceGrantIds: [],
  };
  const db = {
    ...f.db,
    run: {
      ...f.tx.run,
      findUnique: async () => run,
      findMany: async () => [{ ...f.run, remoteDeviceGrantIds: ["phone"] }],
    },
  } as unknown as PrismaClient;
  f.grant.revokedAt = new Date();
  expect((await currentRemoteDecision(db, "run", "shell")).allowed).toBe(false);
  expect(deviceThreadProjection({ spaces: [{ id: "space" }, { id: "other" }] }, "space")).toEqual({
    spaces: [{ id: "space" }],
  });
});

describe("channel approval ceiling", () => {
  function channelFixture() {
    const f = fixture();
    Object.assign(f.grant, { kind: "channel" });
    Object.assign(f.binding, { originDeviceGrantId: f.grant.id });
    f.effect.request = boundDirectApprovalRequest(
      { connectorId: "builtin", resourceId: "bot", resourceRevision: 1, toolName: "read_file" },
      { path: "example.txt" },
      REMOTE_APPROVAL_MARKER,
    );
    f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
    f.answer.requestFingerprint = f.binding.requestFingerprint;
    return f;
  }
  it("allows one scoped ordinary approval, never expands the channel to consequential", async () => {
    const f = channelFixture();
    await validateDeviceApproval(f.db, f.effect, f.answer);
    expect(f.tx.deviceAuditEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: "approval.channel.answered" }),
    });
    expect((await currentRemoteDecision(f.db, "run", "shell")).allowed).toBe(false);
  });
  it("only one concurrent click wins the atomic approval claim", async () => {
    const f = channelFixture();
    f.tx.deviceApprovalBinding.updateMany.mockImplementation(async ({ data }) => {
      if (f.binding.answeredAt) return { count: 0 };
      Object.assign(f.binding, data);
      return { count: 1 };
    });
    const results = await Promise.allSettled([
      validateDeviceApproval(f.db, f.effect, f.answer),
      validateDeviceApproval(f.db, f.effect, f.answer),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });
  it.each(["expired", "changed", "other-origin"])(
    "rejects a channel approval that is %s",
    async (mode) => {
      const f = channelFixture();
      if (mode === "expired") f.binding.expiresAt = new Date(0);
      if (mode === "changed")
        f.effect.request = boundDirectApprovalRequest(
          { connectorId: "builtin", resourceId: "bot", resourceRevision: 1, toolName: "read_file" },
          { path: "changed.txt" },
          REMOTE_APPROVAL_MARKER,
        );
      if (mode === "other-origin")
        Object.assign(f.binding, { originDeviceGrantId: "another-grant" });
      await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow(
        "changed or expired",
      );
    },
  );
  it("refuses a consequential answer even with forged presence and broad scopes", async () => {
    const f = channelFixture();
    f.effect.request = boundDirectApprovalRequest(
      { connectorId: "builtin", resourceId: "bot", resourceRevision: 1, toolName: "shell" },
      {},
      REMOTE_APPROVAL_MARKER,
    );
    f.binding.requestFingerprint = deviceDigest(canonicalDispatchJson(f.effect.request));
    f.answer.requestFingerprint = f.binding.requestFingerprint;
    await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow(
      "Approve this at home.",
    );
  });
});

it("binds remote built-ins to their bot resource without changing local or connector requests", () => {
  expect(
    remoteBuiltinApprovalRoute({ botId: "bot", originDeviceGrantId: "grant" }, "read_file", true),
  ).toEqual({
    connectorId: "builtin",
    resourceId: "bot",
    resourceRevision: 1,
    toolName: "read_file",
  });
  expect(remoteBuiltinApprovalRoute({ botId: "bot" }, "read_file", true)).toBeUndefined();
  expect(
    remoteBuiltinApprovalRoute({ botId: "bot", originDeviceGrantId: "grant" }, "custom", false),
  ).toBeUndefined();
});

it("rechecks Dispatch inside the approval transaction before consuming a binding", async () => {
  const f = fixture();
  f.tx.remoteAuthorityPolicy.findMany.mockResolvedValue([
    { layer: "desktop-dispatch", scopes: [] },
  ]);
  await expect(validateDeviceApproval(f.db, f.effect, f.answer)).rejects.toThrow(
    "Dispatch is off on this computer",
  );
  expect(f.tx.deviceApprovalBinding.updateMany).not.toHaveBeenCalled();
});
