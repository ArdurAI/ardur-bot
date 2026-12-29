import type { LearningProposal, RuntimePin } from "@ardurbot/contracts";
import type { BoardRun } from "@ardurbot/contracts/board";
import { BoardError } from "@ardurbot/contracts/board";
import { IsolationError, observeBoardItems, type Pool, type PrismaClient } from "@ardurbot/db";
import { MemoryService, PostgresDocumentStore } from "@ardurbot/memory";
import { memoryDatabaseFake, serialMemoryLock } from "@ardurbot/testkit/memory-fakes";
import { describe, expect, it, vi } from "vitest";
import { createBoardNotificationDelivery } from "./board/notifications.js";
import { pendingCloseAction, releaseChangedBoardClose } from "./board/pending-close.js";
import { BoardService } from "./board/service.js";
import { createLearningApplyService } from "./learning-apply.js";
import { applyGrantedLearning } from "./learning-auto-apply.js";
import { createLearningGrants } from "./learning-grants.js";
import { inverseLearningChange } from "./learning-inverse.js";
import { projectLearningObservation } from "./learning-outcomes.js";
import { policySuppressed } from "./learning-policy.js";
import { proposalDiff, proposalFingerprint } from "./learning-proposal.js";
import { parseRevisionMarkdown, revisionMarkdown } from "./memory/markdown-files.js";

const actor = { spaceId: "space", userId: "user" };
const scope = { ...actor, botId: "bot" };
const pin: RuntimePin = {
  runtimeKind: "pi",
  provider: "openai-compatible",
  modelId: "fixture",
  effort: "medium",
  credentialId: "connection",
  revision: 1,
};
type Row = Record<string, unknown>;
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Row[]).some((v) => matches(row, v));
    if (key === "spaceId_userId" || key === "spaceId_userId_fingerprint")
      return matches(row, value as Row);
    if (value && typeof value === "object" && !(value instanceof Date)) {
      const condition = value as Row;
      if ("not" in condition) {
        if (condition.not === null) return row[key] != null;
        return row[key] !== condition.not;
      }
      if ("lte" in condition) {
        const left = row[key];
        if (left == null || condition.lte == null) return false;
        const leftMs = left instanceof Date ? left.getTime() : Date.parse(String(left));
        const rightMs =
          condition.lte instanceof Date
            ? condition.lte.getTime()
            : Date.parse(String(condition.lte));
        return leftMs <= rightMs;
      }
      if ("equals" in condition)
        return String(row[key]).toLowerCase() === String(condition.equals).toLowerCase();
      if ("gte" in condition) return Number(row[key]) >= Number(condition.gte);
      if ("gt" in condition) return Number(row[key]) > Number(condition.gt);
      if ("in" in condition) return (condition.in as unknown[]).includes(row[key]);
    }
    return row[key] === value || (row[key] === undefined && value === null);
  });
}
function table(rows: Row[]) {
  return {
    findMany: vi.fn(async ({ where }: { where?: Row } = {}) =>
      rows.filter((row) => matches(row, where)),
    ),
    findFirst: vi.fn(
      async ({ where }: { where: Row }) => rows.find((row) => matches(row, where)) ?? null,
    ),
    findUnique: vi.fn(
      async ({ where }: { where: Row }) => rows.find((row) => matches(row, where)) ?? null,
    ),
    findUniqueOrThrow: vi.fn(async ({ where }: { where: Row }) => {
      const row = rows.find((row) => matches(row, where));
      if (!row) throw new Error("Missing");
      return row;
    }),
    count: vi.fn(
      async ({ where }: { where: Row }) => rows.filter((row) => matches(row, where)).length,
    ),
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `row-${rows.length}`, createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    }),
    delete: vi.fn(async ({ where }: { where: Row }) => {
      const index = rows.findIndex((row) => matches(row, where));
      if (index < 0) throw new Error("Missing");
      const [row] = rows.splice(index, 1);
      return row;
    }),
    update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const row = rows.find((row) => matches(row, where));
      if (!row) throw new Error("Missing");
      Object.assign(row, data);
      return row;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const found = rows.filter((row) => matches(row, where));
      found.forEach((row) => {
        Object.assign(row, data);
      });
      return { count: found.length };
    }),
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = rows.find((row) => matches(row, where));
      if (row) Object.assign(row, update);
      else rows.push(create);
      return row ?? create;
    }),
    deleteMany: vi.fn(async ({ where }: { where: Row }) => {
      const kept = rows.filter((row) => !matches(row, where));
      const count = rows.length - kept.length;
      rows.splice(0, rows.length, ...kept);
      return { count };
    }),
  };
}
function fixture() {
  const proposals: Row[] = [],
    audits: Row[] = [],
    grants: Row[] = [],
    suppressions: Row[] = [],
    skills: Row[] = [],
    filings: Row[] = [];
  const transactions = { open: 0 };
  const bot = { id: "bot", ...actor, notifyOnFinish: true, autoSpeak: false };
  const thread = { id: "thread", ...actor, historyCompactionGeneration: 0 };
  const memoryDb = memoryDatabaseFake();
  const db = {
    ...memoryDb.tx,
    $executeRaw: vi.fn(),
    learningProposal: table(proposals),
    learningAudit: table(audits),
    learningGrant: table(grants),
    learningSuppression: table(suppressions),
    agentSkill: table(skills),
    botBoardFiling: table(filings),
    boardWorkspace: table([{ id: "workspace", ownerUserId: actor.userId }]),
    actionApprovalRule: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      upsert: vi.fn(async ({ create }: { create: Row }) => ({ id: "rule", ...create })),
    },
    spaceMember: table([{ ...actor, role: "owner" }]),
    bot: table([bot]),
    thread: table([thread]),
    secret: table([]),
    botSecret: table([]),
    run: { findFirst: vi.fn(async () => ({ id: "run", ...scope, runtimePin: pin })) },
    reviewExecution: { findFirst: vi.fn(async () => ({ reviewerPin: pin, policyVersion: "v1" })) },
    spaceLearningConfig: { findUnique: vi.fn(async () => ({ enabled: true })) },
  };
  const mutex = serialMemoryLock();
  const prisma = {
    ...db,
    $transaction: (action: (tx: typeof db) => Promise<unknown>) =>
      mutex(async () => {
        const collections = [proposals, audits, grants, suppressions, skills, filings];
        const snapshot = collections.map((rows) => structuredClone(rows));
        const docs = structuredClone(memoryDb.documents),
          revisions = structuredClone(memoryDb.revisions);
        transactions.open += 1;
        try {
          return await action(db);
        } catch (error) {
          collections.forEach((rows, i) => {
            rows.splice(0, rows.length, ...snapshot[i]!);
          });
          memoryDb.documents.clear();
          for (const [id, doc] of docs) memoryDb.documents.set(id, doc);
          memoryDb.revisions.splice(0, memoryDb.revisions.length, ...revisions);
          throw error;
        } finally {
          transactions.open -= 1;
        }
      }),
  } as unknown as PrismaClient;
  const enqueue = vi.fn(async () => undefined);
  const service = new MemoryService({
    enqueue,
    open: async (context, action) =>
      action({
        access: { ...context, botIds: ["bot"] },
        store: new PostgresDocumentStore(memoryDb.tx),
        generation: 0,
        semantic: { describe: () => ({ id: "fixture" }) } as never,
      }),
  });
  const deps = {
    prisma,
    memoryDocuments: service,
    secretStore: { load: () => "fixture-redaction-value" } as never,
  };
  const apply = createLearningApplyService(deps);
  const context = {
    ...scope,
    operationId: "fixture",
    traceId: "fixture",
    signal: new AbortController().signal,
  };
  async function proposal(before?: string, overrides: Partial<LearningProposal> = {}) {
    const id = `proposal-${proposals.length}`;
    const head =
      before !== undefined
        ? await service.commit(
            { scope: "bot", path: `notes/${id}.md`, content: before, expectedRevision: 0 },
            context,
          )
        : null;
    const body: LearningProposal = {
      id,
      type: "memory",
      scope,
      target: head ? { documentId: head.id } : {},
      expectedBaseRevision: head?.revision ?? 0,
      proposedContent: "Use numbered steps.",
      rationale: "The owner requested this format.",
      evidenceIds: ["evidence"],
      confidence: { label: "model estimate", value: 0.8 },
      status: "pending",
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      diff: proposalDiff(before ?? "", "Use numbered steps."),
      ...overrides,
    };
    proposals.push({
      id,
      ...scope,
      runId: "run",
      threadId: "thread",
      historyGeneration: 0,
      status: "pending",
      body,
      fingerprint: proposalFingerprint(body),
      expiresAt: new Date(body.expiresAt),
      createdAt: new Date(),
    });
    return body;
  }
  function grant(extra: Row = {}) {
    const row: Row = {
      id: `grant-${grants.length}`,
      ...actor,
      category: "memory",
      scope: { kind: "bot", botId: "bot" },
      scopeKey: "bot:bot",
      maxPerDay: 5,
      revokedAt: null,
      expiresAt: null,
      createdAt: new Date(),
      ...extra,
    };
    grants.push(row);
    return row;
  }
  return {
    deps,
    db,
    apply,
    service,
    context,
    proposal,
    grant,
    proposals,
    audits,
    grants,
    suppressions,
    skills,
    filings,
    transactions,
    bot,
    thread,
    enqueue,
    memoryDb,
  };
}

describe("independent learning consent", () => {
  it("applies at the expected revision, records both pins and approver, and schedules projection", async () => {
    const f = fixture(),
      p = await f.proposal("Before");
    const result = await f.apply.approve(p.id, actor);
    expect(result.proposal).toMatchObject({
      status: "applied",
      appliedRevisionId: `${p.target.documentId}:2`,
    });
    const head = await f.service.read(p.target.documentId!, f.context);
    expect(head).toMatchObject({
      content: p.proposedContent,
      revision: 2,
      author: { kind: "learning-loop", userId: "user" },
      learning: {
        proposalId: p.id,
        approvingUserId: "user",
        originatingPin: pin,
        reviewerPin: pin,
        policyVersion: "v1",
        parentRevision: 1,
      },
    });
    expect(f.audits[0]).toMatchObject({
      action: "approve",
      proposalId: p.id,
      beforeRevisionId: `${head!.id}:1`,
      afterRevisionId: `${head!.id}:2`,
    });
    expect(JSON.stringify(f.audits)).not.toContain(p.proposedContent);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
  });
  it("marks a stale suggestion superseded without overwriting the head", async () => {
    const f = fixture(),
      p = await f.proposal("Before");
    await f.service.update(p.target.documentId!, "Later", 1, f.context);
    expect((await f.apply.approve(p.id, actor)).proposal).toMatchObject({
      status: "superseded",
      blockedReason: "This changed since the suggestion was made",
    });
    expect((await f.service.read(p.target.documentId!, f.context))?.content).toBe("Later");
  });
  it("refuses protected and repository targets, including a memory proposal aimed at a skill", async () => {
    for (const mode of ["protected", "repository", "wrong-type"]) {
      const f = fixture();
      const head = await f.service.commit(
        { scope: "bot", path: "skills/existing.md", content: "Before", expectedRevision: 0 },
        f.context,
      );
      const p = await f.proposal(undefined, {
        type: mode === "wrong-type" ? "memory" : "skill",
        target: { documentId: head.id },
        expectedBaseRevision: 1,
      });
      f.skills.push({
        id: "skill",
        documentId: head.id,
        ...scope,
        protected: mode === "protected",
        origin: mode === "repository" ? "repository" : "learned",
        source: "learned",
      });
      await expect(f.apply.approve(p.id, actor)).rejects.toThrow();
      expect((await f.service.read(head.id, f.context))?.revision).toBe(1);
    }
  });
  it("rejects and suppresses the original and edited fingerprints without persisting a reason", async () => {
    const f = fixture(),
      p = await f.proposal();
    await f.apply.edit(p.id, actor, { proposedContent: "Use a checklist." });
    await f.apply.reject(p.id, actor, "Private reason");
    expect(f.suppressions).toHaveLength(2);
    expect(JSON.stringify(f.audits)).not.toContain("Private reason");
    const repeat = await f.proposal();
    f.grant();
    await applyGrantedLearning(f.deps, "run");
    expect(f.proposals.find((row) => row.id === repeat.id)?.status).toBe("pending");
  });
  it("redacts edited content, recomputes the diff, and applies that content", async () => {
    const f = fixture(),
      p = await f.proposal("Before");
    f.db.secret.findMany.mockResolvedValueOnce([{ id: "test", ciphertext: "opaque" }]);
    const edited = await f.apply.edit(p.id, actor, {
      proposedContent: "Use a checklist. fixture-redaction-value",
    });
    expect(edited.proposal.diff).toContain("+Use a checklist. [redacted]");
    expect(JSON.stringify(f.proposals)).not.toContain("fixture-redaction-value");
    const result = await f.apply.approve(p.id, actor);
    expect((await f.service.read(result.proposal.documentId!, f.context))?.content).toBe(
      edited.proposal.proposedContent,
    );
  });
  it("undoes the head as a new revision with the parent content", async () => {
    const f = fixture(),
      p = await f.proposal("Before");
    await f.apply.approve(p.id, actor);
    const result = await f.apply.revert(p.id, actor);
    expect(result.proposal).toMatchObject({
      status: "reverted",
      revertedRevisionId: `${p.target.documentId}:3`,
    });
    expect(await f.service.read(p.target.documentId!, f.context)).toMatchObject({
      content: "Before",
      revision: 3,
      learning: { action: "revert", parentRevision: 2 },
    });
    expect(f.audits.at(-1)?.action).toBe("revert");
  });
  it("returns both versions for overlapping later edits and never changes the head", async () => {
    const f = fixture(),
      p = await f.proposal("Before");
    await f.apply.approve(p.id, actor);
    await f.service.update(p.target.documentId!, "Keep this later work", 2, f.context);
    const result = await f.apply.revert(p.id, actor);
    expect(result.conflict).toEqual({
      before: "Before",
      applied: p.proposedContent,
      current: "Keep this later work",
      expectedRevision: 3,
    });
    expect((await f.service.read(p.target.documentId!, f.context))?.revision).toBe(3);
  });
  it("preserves nonoverlapping later work when applying the inverse", async () => {
    const f = fixture(),
      p = await f.proposal("Heading\nOld\nFooter", { proposedContent: "Heading\nNew\nFooter" });
    await f.apply.approve(p.id, actor);
    await f.service.update(p.target.documentId!, "Heading\nNew\nFooter\nLater work", 2, f.context);
    await f.apply.revert(p.id, actor);
    expect((await f.service.read(p.target.documentId!, f.context))?.content).toBe(
      "Heading\nOld\nFooter\nLater work",
    );
  });
  it("tombstones a created document but conflicts if it received later edits", async () => {
    for (const later of [false, true]) {
      const f = fixture(),
        p = await f.proposal();
      const applied = await f.apply.approve(p.id, actor);
      const id = applied.proposal.documentId!;
      if (later) await f.service.update(id, "Keep", 1, f.context);
      const result = await f.apply.revert(p.id, actor);
      const head = await f.service.read(id, f.context);
      expect(head?.deletedAt !== null).toBe(!later);
      expect(Boolean(result.conflict)).toBe(later);
      if (!later) expect(head?.revision).toBe(2);
    }
  });
  it("creates learned skills in the common document catalog", async () => {
    const f = fixture(),
      p = await f.proposal(undefined, {
        type: "skill",
        proposedContent:
          "---\nname: Procedure\ndescription: Repeatable steps\n---\nUse a numbered checklist.",
      });
    await f.apply.approve(p.id, actor);
    expect(f.skills[0]).toMatchObject({
      origin: "learned",
      source: "learned",
      botId: "bot",
      content: "",
      activeRevision: 1,
    });
    expect((await f.service.read(f.skills[0]!.documentId as string, f.context))?.content).toBe(
      p.proposedContent,
    );
  });
  it("reads a deleted skill of the same name inside its own transaction", async () => {
    const f = fixture();
    const proposedContent = "---\nname: Procedure\ndescription: Steps\n---\nUse a list.";
    const first = await f.proposal(undefined, { type: "skill", proposedContent });
    await f.apply.approve(first.id, actor);
    const documentId = f.skills[0]!.documentId as string;
    await f.service.delete(documentId, 1, f.context);
    const read = vi.spyOn(f.service, "read");
    const second = await f.proposal(undefined, { type: "skill", proposedContent });
    await f.apply.approve(second.id, actor);
    const reads = read.mock.calls.filter(([id]) => id === documentId);
    expect(reads.length).toBeGreaterThan(0);
    // A read of its own would wait for the lock which the approval holds.
    for (const [, context] of reads) expect(context.databaseTransaction).toBeDefined();
    expect(f.skills.map((row) => row.name)).toEqual([
      expect.stringMatching(/^Procedure \(deleted /),
      "Procedure",
    ]);
  });
  it("renames a skill to the name of a deleted one, and back", async () => {
    const f = fixture();
    const skill = (name: string) => `---\nname: ${name}\ndescription: Steps\n---\nUse a list.`;
    const add = async (name: string) => {
      const p = await f.proposal(undefined, { type: "skill", proposedContent: skill(name) });
      await f.apply.approve(p.id, actor);
      return f.skills.at(-1)!;
    };
    const remove = async (row: Record<string, unknown>) =>
      f.service.delete(row.documentId as string, 1, f.context);
    const old = await add("Procedure");
    await remove(old);
    const current = await add("Checklist");
    const rename = await f.proposal(undefined, {
      type: "skill",
      target: { documentId: current.documentId as string },
      expectedBaseRevision: 1,
      proposedContent: skill("Procedure"),
    });
    expect((await f.apply.approve(rename.id, actor)).proposal.status).toBe("applied");
    expect(f.skills.map((row) => row.name)).toEqual([
      expect.stringMatching(/^Procedure \(deleted /),
      "Procedure",
    ]);
    // Undo gives the earlier name back, also when a deleted skill has it by now.
    const other = await add("Checklist");
    await remove(other);
    await f.apply.revert(rename.id, actor);
    expect(f.skills.map((row) => row.name)).toEqual([
      expect.stringMatching(/^Procedure \(deleted /),
      "Checklist",
      expect.stringMatching(/^Checklist \(deleted /),
    ]);
  });
  it("refuses a name which another skill uses", async () => {
    const f = fixture();
    const skill = (name: string) => `---\nname: ${name}\ndescription: Steps\n---\nUse a list.`;
    const suggest = (name: string, documentId?: string) =>
      f.proposal(undefined, {
        type: "skill",
        ...(documentId ? { target: { documentId }, expectedBaseRevision: 1 } : {}),
        proposedContent: skill(name),
      });
    await f.apply.approve((await suggest("Procedure")).id, actor);
    await f.apply.approve((await suggest("Checklist")).id, actor);
    const checklist = f.skills.at(-1)!.documentId as string;
    const taken = "A skill with that name already exists.";
    await expect(f.apply.approve((await suggest("procedure")).id, actor)).rejects.toThrow(taken);
    await expect(
      f.apply.approve((await suggest("Procedure", checklist)).id, actor),
    ).rejects.toThrow(taken);
    // A change which keeps the name is still fine.
    const same = await f.apply.approve((await suggest("Checklist", checklist)).id, actor);
    expect(same.proposal.status).toBe("applied");
  });
  it("only applies typed visible settings and safely undoes them", async () => {
    const f = fixture(),
      p = await f.proposal(undefined, {
        type: "preference",
        proposedContent: undefined,
        typedDelta: { key: "bot.autoSpeak", value: true },
        settingBefore: false,
      });
    await f.apply.approve(p.id, actor);
    expect(f.bot.autoSpeak).toBe(true);
    await f.apply.revert(p.id, actor);
    expect(f.bot.autoSpeak).toBe(false);
    const unsupported = await f.proposal(undefined, {
      type: "preference",
      proposedContent: undefined,
      typedDelta: { key: "hidden.instructions", value: "Do something" },
    });
    expect((await f.apply.approve(unsupported.id, actor)).proposal.status).toBe("pending");
  });
  it("keeps shared skills and display-only categories pending", async () => {
    for (const type of ["skill", "policy-suggestion", "pin-insight", "harness-issue"] as const) {
      const f = fixture(),
        p = await f.proposal(undefined, {
          type,
          ...(type === "skill" ? { scope: { spaceId: "space" } } : {}),
        });
      expect((await f.apply.approve(p.id, actor)).proposal).toMatchObject({
        status: "pending",
        blockedReason: expect.any(String),
      });
      expect(f.memoryDb.documents.size).toBe(0);
    }
  });
  it("refuses cross-space, wrong-owner, expired, missing-member and deleted-source applies", async () => {
    for (const mode of ["space", "owner", "member", "deleted", "expired"]) {
      const f = fixture(),
        p = await f.proposal(
          undefined,
          mode === "expired" ? { expiresAt: "2020-01-01T00:00:00.000Z" } : {},
        );
      if (mode === "member") f.db.spaceMember.findUnique.mockResolvedValueOnce(null);
      if (mode === "deleted") f.thread.historyCompactionGeneration++;
      const action = f.apply.approve(
        p.id,
        mode === "space"
          ? { ...actor, spaceId: "other" }
          : mode === "owner"
            ? { ...actor, userId: "other" }
            : actor,
      );
      if (mode === "expired") expect((await action).proposal.status).toBe("expired");
      else await expect(action).rejects.toThrow();
      expect(f.memoryDb.documents.size).toBe(0);
    }
  });
  it("rolls the document and proposal back if audit persistence fails", async () => {
    const f = fixture(),
      p = await f.proposal();
    f.db.learningAudit.create.mockRejectedValueOnce(new Error("Write failed"));
    await expect(f.apply.approve(p.id, actor)).rejects.toThrow();
    expect(f.memoryDb.documents.size).toBe(0);
    expect(f.proposals[0]?.status).toBe("pending");
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});

describe("personal grants", () => {
  it("offers a grant only after five manual approvals in the same category and scope", async () => {
    const f = fixture(),
      service = createLearningGrants(f.deps.prisma);
    for (let i = 0; i < 5; i++) {
      const p = await f.proposal();
      await f.apply.approve(p.id, actor);
      if (i < 4) expect((await service.list(actor)).offers).toEqual([]);
    }
    expect((await service.list(actor)).offers).toEqual([
      { category: "memory", scope: { kind: "bot", botId: "bot" } },
    ]);
    await expect(
      service.create(actor, {
        category: "skill",
        scope: { kind: "bot", botId: "bot" },
        limits: { maxPerDay: 5 },
      }),
    ).rejects.toThrow();
    const grant = await service.create(actor, {
      category: "memory",
      scope: { kind: "bot", botId: "bot" },
      limits: { maxPerDay: 2 },
    });
    expect(grant.limits.maxPerDay).toBe(2);
    expect(f.audits.at(-1)?.action).toBe("grant-created");
    expect((await service.list(actor)).offers).toEqual([]);
    await service.revoke(actor, grant.id);
    expect(f.audits.at(-1)?.action).toBe("grant-revoked");
  });
  it("does not silently turn the offer into a grant and respects Not now", async () => {
    const f = fixture(),
      service = createLearningGrants(f.deps.prisma);
    for (let i = 0; i < 5; i++) {
      const p = await f.proposal();
      await f.apply.approve(p.id, actor);
    }
    expect(f.grants).toEqual([]);
    await service.decline(actor, { category: "memory", scope: { kind: "bot", botId: "bot" } });
    expect((await service.list(actor)).offers).toEqual([]);
  });
  it("the review job cannot call apply without a grant", async () => {
    const f = fixture();
    await f.proposal();
    await applyGrantedLearning(f.deps, "run");
    expect(f.db.learningGrant.findUnique).not.toHaveBeenCalled();
    expect(f.proposals[0]?.status).toBe("pending");
    expect(f.memoryDb.documents.size).toBe(0);
    await expect(f.apply.autoApply("proposal-0", "absent")).rejects.toThrow();
  });
  it("rechecks a revoked, expired, exhausted, disabled or wrong-scope grant at apply time", async () => {
    for (const mode of ["revoked", "expired", "quota", "disabled", "scope", "deleted"]) {
      const f = fixture(),
        p = await f.proposal(),
        grant = f.grant();
      if (mode === "revoked") grant.revokedAt = new Date();
      if (mode === "expired") grant.expiresAt = new Date(0);
      if (mode === "quota") grant.maxPerDay = 0;
      if (mode === "disabled")
        f.db.spaceLearningConfig.findUnique.mockResolvedValueOnce({ enabled: false });
      if (mode === "scope") grant.scopeKey = "user";
      if (mode === "deleted") f.thread.historyCompactionGeneration++;
      await expect(f.apply.autoApply(p.id, grant.id as string)).rejects.toThrow();
      expect(f.memoryDb.documents.size).toBe(0);
    }
  });
  it("applies a matching grant through the same lifecycle and preserves its audit", async () => {
    const f = fixture(),
      p = await f.proposal(),
      grant = f.grant();
    await applyGrantedLearning(f.deps, "run");
    expect(f.proposals[0]?.status).toBe("applied");
    expect(f.audits[0]).toMatchObject({
      action: "auto-apply",
      grantId: grant.id,
      proposalId: p.id,
    });
    expect(f.memoryDb.revisions[0]?.learning).toMatchObject({ grantId: grant.id });
  });
  it("cannot use a personal grant for shared skills or a suppressed fingerprint", async () => {
    const f = fixture(),
      p = await f.proposal(),
      grant = f.grant();
    f.suppressions.push({ ...actor, fingerprint: proposalFingerprint(p) });
    await expect(f.apply.autoApply(p.id, grant.id as string)).rejects.toThrow();
    const shared = await f.proposal(undefined, { type: "skill", scope: { spaceId: "space" } });
    expect((await f.apply.autoApply(shared.id, grant.id as string)).proposal.status).toBe(
      "pending",
    );
    expect(f.memoryDb.documents.size).toBe(0);
  });
});
it("inverse edits fail closed on ambiguous spans and preserve unrelated additions", () => {
  expect(inverseLearningChange("a\nold\nz", "a\nnew\nz", "a\nnew\nz\nlater")).toBe(
    "a\nold\nz\nlater",
  );
  expect(inverseLearningChange("old", "new", "new\nnew")).toBeNull();
  expect(inverseLearningChange("a\nremoved\nz", "a\nz", "later\na\nz")).toBe(
    "later\na\nremoved\nz",
  );
});

it("round-trips learning attribution in portable Markdown and clears it on a manual edit", async () => {
  const f = fixture(),
    p = await f.proposal("Before");
  await f.apply.approve(p.id, actor);
  const head = (await f.service.read(p.target.documentId!, f.context))!;
  expect(parseRevisionMarkdown(revisionMarkdown(head)).learning).toEqual(head.learning);
  await f.service.update(head.id, "Manual change", head.revision, f.context);
  const next = await f.service.read(head.id, f.context);
  expect(next?.learning).toBeUndefined();
  expect(next?.author.kind).toBe("user");
});

it("enforces the daily grant limit after a successful automatic application", async () => {
  const f = fixture(),
    first = await f.proposal(),
    second = await f.proposal(undefined, { proposedContent: "Use headings." });
  const grant = f.grant({ maxPerDay: 1 });
  await f.apply.autoApply(first.id, grant.id as string);
  await expect(f.apply.autoApply(second.id, grant.id as string)).rejects.toThrow(
    "daily learning limit",
  );
  expect(f.proposals[1]?.status).toBe("pending");
  expect(f.memoryDb.documents.size).toBe(1);
});
it("revocation between a queued lookup and apply stops the write", async () => {
  const f = fixture(),
    proposal = await f.proposal(),
    grant = f.grant();
  f.db.learningGrant.findUnique.mockImplementationOnce(async () => {
    const queued = { ...grant };
    grant.revokedAt = new Date();
    return queued;
  });
  await expect(f.apply.autoApply(proposal.id, grant.id as string)).rejects.toThrow();
  expect(f.memoryDb.documents.size).toBe(0);
});
it("serializes simultaneous approvals so only one revision and audit are created", async () => {
  const f = fixture(),
    proposal = await f.proposal();
  const results = await Promise.allSettled([
    f.apply.approve(proposal.id, actor),
    f.apply.approve(proposal.id, actor),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(f.memoryDb.revisions).toHaveLength(1);
  expect(f.audits).toHaveLength(1);
});

it("keeps user-scope grants distinct from bot-scope approvals and grants", async () => {
  const f = fixture(),
    grants = createLearningGrants(f.deps.prisma);
  for (let i = 0; i < 5; i++) {
    const proposal = await f.proposal();
    await f.apply.approve(proposal.id, actor);
  }
  await expect(
    grants.create(actor, { category: "memory", scope: { kind: "user" }, limits: { maxPerDay: 5 } }),
  ).rejects.toThrow();
  const proposal = await f.proposal(undefined, { scope: actor });
  const botGrant = f.grant();
  await expect(f.apply.autoApply(proposal.id, botGrant.id as string)).rejects.toThrow();
  const userGrant = f.grant({ scope: { kind: "user" }, scopeKey: "user" });
  const result = await f.apply.autoApply(proposal.id, userGrant.id as string);
  expect((await f.service.read(result.proposal.documentId!, f.context))?.scopeKey.kind).toBe(
    "user",
  );
});
it("returns a conflict when later work tombstoned the applied document", async () => {
  const f = fixture(),
    proposal = await f.proposal("Before");
  await f.apply.approve(proposal.id, actor);
  await f.service.delete(proposal.target.documentId!, 2, f.context);
  const result = await f.apply.revert(proposal.id, actor);
  expect(result.conflict).toMatchObject({ current: "", expectedRevision: 3 });
  expect((await f.service.read(proposal.target.documentId!, f.context))?.revision).toBe(3);
});

it("shows the actual visible setting when an intervening preference edit conflicts with undo", async () => {
  const f = fixture(),
    proposal = await f.proposal(undefined, {
      type: "preference",
      proposedContent: undefined,
      typedDelta: { key: "bot.autoSpeak", value: true },
      settingBefore: false,
    });
  await f.apply.approve(proposal.id, actor);
  f.bot.autoSpeak = false;
  const result = await f.apply.revert(proposal.id, actor);
  expect(JSON.parse(result.conflict!.current)).toEqual({ key: "bot.autoSpeak", value: false });
  expect(f.bot.autoSpeak).toBe(false);
});

it("applies a read policy only by human approval and stores the exact bot scope", async () => {
  const f = fixture();
  const p = await f.proposal(undefined, {
    type: "policy-suggestion",
    policyTool: "GMAIL_LIST_MESSAGES",
    proposedContent: undefined,
    typedDelta: { key: "approval.tool", value: "GMAIL_LIST_MESSAGES" },
  });
  await expect(f.apply.autoApply(p.id, f.grant().id as string)).rejects.toThrow();
  expect(f.db.actionApprovalRule.upsert).not.toHaveBeenCalled();
  const result = await f.apply.approve(p.id, actor);
  expect(result.proposal.status).toBe("applied");
  expect(result.proposal.policyRuleId).toBe("rule");
  expect(f.db.actionApprovalRule.upsert).toHaveBeenCalledWith(
    expect.objectContaining({
      create: expect.objectContaining({
        botId: "bot",
        scopeKey: "bot:bot",
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "GMAIL_LIST_MESSAGES",
      }),
    }),
  );
  expect(f.memoryDb.revisions).toHaveLength(0);
});
it("refuses consequential policy suggestions even on the manual apply path", async () => {
  const f = fixture();
  const p = await f.proposal(undefined, {
    type: "policy-suggestion",
    policyTool: "GMAIL_SEND_EMAIL",
    proposedContent: undefined,
    typedDelta: { key: "approval.tool", value: "GMAIL_SEND_EMAIL" },
  });
  await expect(f.apply.approve(p.id, actor)).rejects.toThrow();
  expect(f.db.actionApprovalRule.upsert).not.toHaveBeenCalled();
});
it("rejecting a policy suggestion suppresses it for thirty days without writing an approval rule", async () => {
  const f = fixture();
  const p = await f.proposal(undefined, {
    type: "policy-suggestion",
    policyTool: "GMAIL_LIST_MESSAGES",
    proposedContent: undefined,
    typedDelta: { key: "approval.tool", value: "GMAIL_LIST_MESSAGES" },
  });
  f.suppressions.push({
    ...actor,
    fingerprint: proposalFingerprint(p),
    createdAt: new Date("2020-01-01Z"),
  });
  await f.apply.reject(p.id, actor);
  expect(f.db.actionApprovalRule.upsert).not.toHaveBeenCalled();
  const rejectedAt = f.suppressions[0]!.createdAt as Date;
  expect(rejectedAt.getTime()).toBeGreaterThan(new Date("2020-01-01Z").getTime());
  expect(policySuppressed(rejectedAt, new Date(rejectedAt.getTime() + 29 * 86400000))).toBe(true);
  expect(policySuppressed(rejectedAt, new Date(rejectedAt.getTime() + 30 * 86400000))).toBe(false);
});
it("requires human approval for curator reverts and shares Undo's revision path", async () => {
  const f = fixture();
  const original = await f.proposal("Original instruction.");
  const applied = (await f.apply.approve(original.id, actor)).proposal;
  const suggestion = await f.proposal(undefined, {
    operation: "revert-suggestion",
    revertsProposalId: original.id,
    target: { documentId: applied.documentId },
    proposedContent: "",
    observation: { revisionId: applied.appliedRevisionId } as never,
  });
  // Stored observations are validated contracts, not arbitrary rationale text.
  const row = f.proposals.find((r) => r.id === suggestion.id)!;
  (row.body as LearningProposal).observation = projectLearningObservation({
    documentId: applied.documentId!,
    revisionId: applied.appliedRevisionId!,
    createdAt: new Date(),
    now: new Date(),
    runs: [],
    exposures: [],
  });
  await expect(f.apply.autoApply(suggestion.id, f.grant().id as string)).rejects.toThrow();
  expect((await f.service.read(applied.documentId!, f.context))!.content).toBe(
    "Use numbered steps.",
  );
  expect((await f.apply.approve(suggestion.id, actor)).proposal.status).toBe("reverted");
  expect((await f.service.read(applied.documentId!, f.context))!.content).toBe(
    "Original instruction.",
  );
  expect(f.proposals.find((r) => r.id === original.id)!.status).toBe("reverted");
});

it.each(["memory-import", "memory-edit"] as const)(
  "never automatically applies %s, even with a matching grant",
  async (operation) => {
    const f = fixture();
    const p = await f.proposal(undefined, { operation });
    const grant = f.grant();
    await expect(f.apply.autoApply(p.id, String(grant.id))).rejects.toThrow("no longer allowed");
    expect(f.memoryDb.documents.size).toBe(0);
  },
);
it("approves a user import with its kind and requires approval before deleting and undoing it", async () => {
  const f = fixture();
  f.db.reviewExecution.findFirst.mockResolvedValue({
    reviewerPin: pin,
    policyVersion: "memory-settings-v1",
    userId: actor.userId,
    botId: "bot",
    completedAt: new Date(),
  } as never);
  f.db.run.findFirst.mockResolvedValue(null as never);
  const p = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-import",
    documentKind: "profile",
    proposedContent: "Studies plants.",
  });
  expect(f.memoryDb.documents.size).toBe(0);
  const saved = await f.apply.approve(p.id, actor);
  const head = await f.service.read(saved.proposal.documentId!, f.context);
  expect(head).toMatchObject({ kind: "profile", content: "Studies plants." });
  expect(parseRevisionMarkdown(revisionMarkdown(head!)).kind).toBe("profile");
  const removal = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-edit",
    memoryAction: "delete",
    documentKind: "profile",
    target: { documentId: head!.id },
    expectedBaseRevision: head!.revision,
    proposedContent: "",
  });
  expect((await f.service.read(head!.id, f.context))?.deletedAt).toBeNull();
  await f.apply.approve(removal.id, actor);
  expect((await f.service.read(head!.id, f.context))?.deletedAt).not.toBeNull();
  await f.apply.revert(removal.id, actor);
  expect(await f.service.read(head!.id, f.context)).toMatchObject({
    kind: "profile",
    content: "Studies plants.",
    deletedAt: null,
    revision: 3,
  });
});

it("identifies a masked credential line while leaving other imports approvable", async () => {
  const f = fixture();
  const secret = "T4h7K0m3P8q2R5s9V1x6Y3z8B4c7D2f5";
  f.db.secret.findMany.mockResolvedValue([{ id: "stored", ciphertext: "fixture" }]);
  f.deps.secretStore = { load: () => secret } as never;
  f.db.reviewExecution.findFirst.mockResolvedValue({
    reviewerPin: pin,
    policyVersion: "memory-settings-v1",
    userId: actor.userId,
    botId: "bot",
    completedAt: new Date(),
  } as never);
  const blocked = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-import",
    proposedContent: `- Ordinary text.\n- Key ${secret} in prose.`,
  });
  await expect(f.apply.approve(blocked.id, actor)).rejects.toMatchObject({
    proposalId: blocked.id,
    lineNumber: 2,
    maskedLine: "- Key [redacted] in prose.",
  });
  const safe = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-import",
    proposedContent: "- Keep reports and projects.",
  });
  const approved = await f.apply.approve(safe.id, actor);
  expect((await f.service.read(approved.proposal.documentId!, f.context))?.content).toBe(
    "- Keep reports and projects.",
  );
});

it.each([undefined, "profile"] as const)(
  "preserves citations when applying a proposal with category %s",
  async (documentKind) => {
    const f = fixture();
    const references = ["https://sources.example.test/original"];
    const head = await f.service.commit(
      {
        scope: "bot",
        path: "notes/cited.md",
        content: "Use paragraphs.",
        kind: "topic",
        references,
        expectedRevision: 0,
      },
      f.context,
    );
    const proposal = await f.proposal(undefined, {
      target: { documentId: head.id },
      expectedBaseRevision: head.revision,
      documentKind,
    });
    await f.apply.approve(proposal.id, actor);
    expect(await f.service.read(head.id, f.context)).toMatchObject({
      content: "Use numbered steps.",
      references,
      kind: documentKind ?? "topic",
    });
    expect(
      (await f.service.exportBundle(f.context)).documents[0]?.revisions.at(-1)?.references,
    ).toEqual(references);
  },
);

it("preserves current citations when undoing a category change", async () => {
  const f = fixture();
  const p = await f.proposal("Use paragraphs.", { documentKind: "profile" });
  await f.apply.approve(p.id, actor);
  const head = (await f.service.read(p.target.documentId!, f.context))!;
  const references = ["https://sources.example.test/later"];
  await f.service.commit(
    {
      id: head.id,
      scope: "bot",
      path: head.path,
      content: head.content,
      kind: head.kind,
      references,
      expectedRevision: head.revision,
    },
    f.context,
  );
  await f.apply.revert(p.id, actor);
  expect(await f.service.read(head.id, f.context)).toMatchObject({
    content: "Use paragraphs.",
    kind: "topic",
    references,
  });
});

function boardFixture(filed: { duplicate: boolean; updatedAt?: string }) {
  const f = fixture();
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: filed.updatedAt ?? "2026-09-25T12:00:00.000Z",
  };
  const hostCalls: Array<{ call: string; transactions: number }> = [];
  const host = (call: string) => hostCalls.push({ call, transactions: f.transactions.open });
  const close = vi.fn(async (..._args: unknown[]) => {
    host("close");
    return [{ ...item, status: "closed" }];
  });
  const show = vi.fn(async () => {
    host("show");
    return item;
  });
  const boardService = {
    withFilingLock: vi.fn(async (_scope: unknown, work: () => Promise<unknown>) => work()),
    fileLearningProposal: vi.fn(async (_scope: unknown, proposalId: string) => {
      host("file");
      f.filings.push({
        id: `filing-${f.filings.length}`,
        ...actor,
        botId: "bot",
        workspaceId: "workspace",
        itemId: "board-a",
        learningProposalId: proposalId,
        reused: filed.duplicate,
      });
      return {
        workspaceId: "workspace",
        duplicate: filed.duplicate,
        item: { ...item, updatedAt: "2026-09-25T12:00:00.000Z", commentCount: 0 },
      };
    }),
    provider: vi.fn(async () => ({ show, close })),
    notePendingCloseFailure: vi.fn(async (filingId: string) => {
      const row = f.filings.find((filing) => filing.id === filingId);
      if (!row?.closePending) return;
      const previous = typeof row.closeAttempts === "number" ? row.closeAttempts : 0;
      row.closeAttempts = previous + 1;
      row.closeNextAt = new Date();
    }),
    dropFinalPendingClose: vi.fn(async (filingId: string) => {
      const index = f.filings.findIndex((filing) => filing.id === filingId);
      if (index >= 0) f.filings.splice(index, 1);
    }),
    finishClose: vi.fn(
      async (
        _scope: unknown,
        filing: {
          id: string;
          spaceId: string;
          closePending?: string | null;
          itemId?: string | null;
          workspaceId?: string | null;
          closeUpdatedAt?: string | null;
          closeCommentCount?: number | null;
        },
      ) => {
        if (!filing.closePending || !filing.itemId || !filing.workspaceId) return "done";
        const current = await show();
        const action = pendingCloseAction(current, {
          closePending: filing.closePending,
          closeUpdatedAt: filing.closeUpdatedAt,
          closeCommentCount: filing.closeCommentCount,
        });
        if (action === "changed") {
          await releaseChangedBoardClose(f.deps.prisma, filing as never);
          return action;
        }
        if (action === "close") await close([current.id], filing.closePending);
        await f.deps.prisma.botBoardFiling.deleteMany({
          where: { id: filing.id, spaceId: filing.spaceId },
        });
        return action;
      },
    ),
  };
  const apply = createLearningApplyService({ ...f.deps, boardService: boardService as never });
  const proposal = () =>
    f.proposal(undefined, {
      type: "board-item",
      proposedContent: undefined,
      boardItem: {
        title: "Finish the import follow-up",
        description: "The run stopped before the import finished.",
        acceptanceCriteria: "The import completes.",
      },
    });
  return { f, apply, boardService, close, show, hostCalls, proposal };
}

it.each([false, true])(
  "undoes an unchanged board item and leaves a changed item alone (changed=%s)",
  async (changed) => {
    const {
      f,
      apply,
      boardService,
      close,
      hostCalls,
      proposal: create,
    } = boardFixture({
      duplicate: false,
      updatedAt: changed ? "2026-09-25T13:00:00.000Z" : undefined,
    });
    const proposal = await create();
    await expect(apply.autoApply(proposal.id, f.grant().id as string)).rejects.toThrow();
    expect(boardService.fileLearningProposal).not.toHaveBeenCalled();
    const applied = await apply.approve(proposal.id, actor);
    expect(applied.proposal).toMatchObject({
      status: "applied",
      appliedBoardItem: { workspaceId: "workspace", itemId: "board-a", duplicate: false },
    });
    const undone = await apply.revert(proposal.id, actor);
    if (changed) {
      expect(close).not.toHaveBeenCalled();
      expect(undone.conflict?.current).toBe(
        "This board item changed after it was filed. Review it on the Board.",
      );
    } else {
      expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
      expect(undone.proposal.status).toBe("reverted");
    }
    expect(hostCalls.map((call) => call.call)).toEqual(
      changed ? ["file", "show"] : ["file", "show", "close"],
    );
    expect(hostCalls.every((call) => call.transactions === 0)).toBe(true);
    expect(boardService.withFilingLock).toHaveBeenCalledTimes(2);
  },
);

it("undoes a reused, human-created board item by removing only the association", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: true });
  const proposal = await create();
  f.filings.push({
    id: "human",
    ...actor,
    botId: null,
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: null,
    reused: false,
  });
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({ itemId: "board-a", duplicate: true });
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.conflict).toBeUndefined();
  expect(undone.proposal.status).toBe("reverted");
  expect(close).not.toHaveBeenCalled();
  expect(show).not.toHaveBeenCalled();
  expect(f.filings.map((row) => row.id)).toEqual(["human"]);
  expect(f.audits.map((row) => row.action)).toEqual(["approve", "revert"]);
});

it("keeps a created item when recording its id fails, then the next approval owns it and Undo closes it", async () => {
  const f = fixture();
  const created = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    title: "Finish the import follow-up",
  };
  const close = vi.fn(async () => [{ ...created, status: "closed" }]);
  const show = vi.fn(async () => created);
  let listed = 0;
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => {
      listed += 1;
      return listed === 1 ? [] : [created];
    }),
    create: vi.fn(async () => created),
    show,
    close,
  } as never);
  let updates = 0;
  const update = f.db.botBoardFiling.update.getMockImplementation()!;
  f.db.botBoardFiling.update.mockImplementation(async (args: { where: Row; data: Row }) => {
    updates += 1;
    if (updates <= 3) throw new Error("timeout exceeded when trying to connect");
    return update(args);
  });
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  await expect(apply.approve(proposal.id, actor)).rejects.toThrow(
    /timeout exceeded when trying to connect/,
  );
  expect(f.filings).toEqual([
    expect.objectContaining({ learningProposalId: proposal.id, itemId: "board-a", reused: false }),
  ]);
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal).toMatchObject({
    status: "applied",
    appliedBoardItem: { itemId: "board-a", duplicate: false },
  });
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
});

it("does not file a board item for a proposal rejected while approval waited", async () => {
  const { f, apply, boardService, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  boardService.withFilingLock.mockImplementationOnce(async (_scope, work) => {
    await apply.reject(proposal.id, actor);
    return work();
  });
  await expect(apply.approve(proposal.id, actor)).rejects.toThrow(
    "This suggestion is no longer pending.",
  );
  expect(boardService.fileLearningProposal).not.toHaveBeenCalled();
  expect(f.proposals[0]).toMatchObject({ status: "rejected" });
});

it("closes an unchanged filed item on Reject, leaves a changed item, and never closes a reused item", async () => {
  const unchanged = boardFixture({ duplicate: false });
  const pending = await unchanged.proposal();
  unchanged.f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: pending.id,
    reused: false,
  });
  unchanged.show.mockResolvedValue({
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
  });
  const rejected = await unchanged.apply.reject(pending.id, actor);
  expect(unchanged.close).toHaveBeenCalledWith(["board-a"], "Rejected from Learning");
  expect(rejected.proposal.status).toBe("rejected");
  expect(unchanged.f.filings).toEqual([]);

  const changed = boardFixture({ duplicate: false });
  const edited = await changed.proposal();
  changed.f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: edited.id,
    reused: false,
  });
  changed.show.mockResolvedValue({
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T13:00:00.000Z",
  });
  const left = await changed.apply.reject(edited.id, actor);
  expect(changed.close).not.toHaveBeenCalled();
  expect(changed.f.filings).toHaveLength(1);
  expect(left.proposal.status).toBe("rejected");
  expect(left.conflict).toMatchObject({
    code: "board-left-open",
    current:
      "This board item changed after it was filed, so it was left open for review on the Board.",
  });

  const reused = boardFixture({ duplicate: true });
  const linked = await reused.proposal();
  reused.f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: linked.id,
    reused: true,
  });
  const kept = await reused.apply.reject(linked.id, actor);
  expect(reused.close).not.toHaveBeenCalled();
  expect(reused.show).not.toHaveBeenCalled();
  expect(kept.proposal.status).toBe("rejected");
  expect(reused.f.filings.map((row) => row.itemId)).toEqual(["board-a"]);
});

it("closes the item on Undo and Reject with the person's own board access after the bot is unticked from the board", async () => {
  const f = fixture();
  const workspace = {
    id: "workspace",
    spaceId: actor.spaceId,
    ownerUserId: actor.userId,
    kind: "space",
    path: "",
    prefix: "work",
    name: "Board",
    enabled: true,
    initialized: true,
    isDefault: true,
    allowAllBots: true,
    allowedBotIds: [] as string[],
  };
  Object.assign(f.deps.prisma, {
    deploymentSettings: { findUnique: async () => ({ ownerUserId: actor.userId }) },
    user: { findUniqueOrThrow: async () => ({ name: "Owner" }) },
    boardWorkspace: table([workspace]),
    boardFollow: { findMany: async () => [] },
  });
  const bot = await f.deps.prisma.bot.findFirst({ where: { id: "bot" } });
  Object.assign(bot!, { name: "Builder", computer: { kind: "desktop" } });
  const status: Record<string, string> = { "board-a": "open", "board-b": "open" };
  const requests: BoardRun[] = [];
  const beads = (id: string) => ({
    id,
    title: `Follow-up ${id}`,
    description: "",
    issue_type: "task",
    status: status[id],
    priority: 2,
    created_at: "2026-09-25T12:00:00Z",
    updated_at: "2026-09-25T12:00:00Z",
    comment_count: 0,
    close_reason: status[id] === "closed" ? "Closed" : "",
  });
  const localRun = vi.fn(async (request: BoardRun) => {
    requests.push(request);
    const [command, ...rest] = request.argv;
    const id = rest.find((arg) => arg.startsWith("board-")) ?? "board-a";
    if (command === "close") status[id] = "closed";
    return {
      ok: true as const,
      stdout: command === "show" || command === "close" ? JSON.stringify([beads(id)]) : "[]",
    };
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture", localRun });
  vi.spyOn(board, "fileLearningProposal").mockImplementation(async (_scope, proposalId) => {
    f.filings.push({
      id: "filing-a",
      ...actor,
      botId: "bot",
      workspaceId: "workspace",
      itemId: "board-a",
      learningProposalId: proposalId,
      reused: false,
    });
    return {
      workspaceId: "workspace",
      duplicate: false,
      item: { id: "board-a", updatedAt: "2026-09-25T12:00:00Z", commentCount: 0 } as never,
    };
  });
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  const boardItem = {
    type: "board-item" as const,
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  };
  const approved = await f.proposal(undefined, boardItem);
  await apply.approve(approved.id, actor);
  const pending = await f.proposal(undefined, boardItem);
  // An earlier approval created this item, then its save failed, so the suggestion is pending.
  f.filings.push({
    id: "filing-b",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-b",
    learningProposalId: pending.id,
    reused: false,
  });
  // Untick the suggestion's bot from the board's allowed bots.
  workspace.allowAllBots = false;
  await expect(board.provider({ ...actor, botId: "bot" }, "workspace")).rejects.toMatchObject({
    problem: { code: "forbidden" },
  });

  const undone = await apply.revert(approved.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(undone).not.toHaveProperty("code");
  const rejected = await apply.reject(pending.id, actor);
  expect(rejected.proposal.status).toBe("rejected");
  expect(rejected).not.toHaveProperty("code");

  const closes = requests.filter((request) => request.argv[0] === "close");
  expect(closes.map((request) => [request.argv, request.actor])).toEqual([
    [["close", "board-a", "--reason", "Undone from Learning"], "Owner"],
    [["close", "board-b", "--reason", "Rejected from Learning"], "Owner"],
  ]);
  expect(f.filings).toEqual([]);
});

it("refuses to edit a board item and leaves its content unchanged", async () => {
  const { f, apply, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  const before = structuredClone(f.proposals[0]?.body);
  await expect(
    apply.edit(proposal.id, actor, { proposedContent: "A different follow-up." }),
  ).rejects.toThrow("This suggestion cannot be edited here.");
  expect(f.proposals[0]?.body).toEqual(before);
  expect(f.audits.map((row) => row.action)).not.toContain("edit");
});

it("undoes an approved category edit without overwriting later category changes", async () => {
  const f = fixture();
  f.db.reviewExecution.findFirst.mockResolvedValue({
    reviewerPin: pin,
    policyVersion: "memory-settings-v1",
    userId: actor.userId,
    botId: "bot",
    completedAt: new Date(),
  } as never);
  const imported = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-import",
    documentKind: "profile",
    proposedContent: "Studies plants.",
  });
  const saved = (await f.apply.approve(imported.id, actor)).proposal;
  const edit = await f.proposal(undefined, {
    scope: actor,
    operation: "memory-edit",
    documentKind: "topic",
    target: { documentId: saved.documentId },
    expectedBaseRevision: 1,
    proposedContent: "Garden planning.",
  });
  await f.apply.approve(edit.id, actor);
  expect((await f.service.read(saved.documentId!, f.context))?.kind).toBe("topic");
  const head = (await f.service.read(saved.documentId!, f.context))!;
  await f.service.commit(
    {
      id: head.id,
      scope: "user",
      path: head.path,
      content: head.content,
      kind: "preferences",
      expectedRevision: head.revision,
    },
    f.context,
  );
  expect((await f.apply.revert(edit.id, actor)).conflict).toBeDefined();
  const later = (await f.service.read(head.id, f.context))!;
  await f.service.commit(
    {
      id: head.id,
      scope: "user",
      path: head.path,
      content: later.content,
      kind: "topic",
      expectedRevision: later.revision,
    },
    f.context,
  );
  await f.apply.revert(edit.id, actor);
  expect(await f.service.read(head.id, f.context)).toMatchObject({
    kind: "profile",
    content: "Studies plants.",
  });
});

function panelCounts(rows: Row[]) {
  const counted = rows.filter((row) => row.botId && row.itemId && row.reused !== true);
  return {
    filed: counted.length,
    done: counted.filter((row) => row.outcome === "completed").length,
    open: counted.filter((row) => row.outcome == null).length,
    other: counted.filter((row) => row.outcome === "closed-other").length,
  };
}

it("owns the item created after a reservation when recording the id never landed, and reuses an older item", async () => {
  const f = fixture();
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  const created = {
    id: "board-a",
    status: "open",
    createdAt,
    updatedAt: createdAt,
    title: "Finish the import follow-up",
  };
  const close = vi.fn(async () => [{ ...created, status: "closed" }]);
  const show = vi.fn(async () => created);
  let listed = 0;
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => {
      listed += 1;
      return listed === 1 ? [] : [created];
    }),
    create: vi.fn(async () => created),
    show,
    close,
  } as never);
  const update = f.db.botBoardFiling.update.getMockImplementation()!;
  f.db.botBoardFiling.update.mockImplementation(async () => {
    throw new Error("timeout exceeded when trying to connect");
  });
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  await expect(apply.approve(proposal.id, actor)).rejects.toThrow(
    /timeout exceeded when trying to connect/,
  );
  expect(f.filings[0]?.itemId ?? null).toBeNull();
  expect(f.filings[0]?.reused).toBe(false);
  f.db.botBoardFiling.update.mockImplementation(update);
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-a",
    duplicate: false,
  });
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", learningProposalId: proposal.id, reused: false }),
  ]);
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");

  const older = fixture();
  const previous = {
    id: "board-b",
    status: "open",
    createdAt: "2020-01-01T00:00:00.000Z",
    updatedAt: "2020-01-01T00:00:00.000Z",
    title: "Finish the import follow-up",
  };
  const olderClose = vi.fn(async () => [{ ...previous, status: "closed" }]);
  const olderBoard = new BoardService({ prisma: older.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(olderBoard, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(olderBoard, "provider").mockResolvedValue({
    list: vi.fn(async () => [previous]),
    create: vi.fn(async () => previous),
    show: vi.fn(async () => previous),
    close: olderClose,
  } as never);
  const olderApply = createLearningApplyService({ ...older.deps, boardService: olderBoard });
  const earlier = await older.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  older.filings.push({
    id: "reservation",
    ...actor,
    botId: "bot",
    workspaceId: null,
    itemId: null,
    learningProposalId: earlier.id,
    reused: false,
    titleKey: "finish the import follow-up",
    createdAt: new Date(),
  });
  const reused = await olderApply.approve(earlier.id, actor);
  expect(reused.proposal.appliedBoardItem).toMatchObject({ duplicate: true });
  expect(older.filings.some((row) => row.reused === true && row.itemId === "board-b")).toBe(true);
  await olderApply.revert(earlier.id, actor);
  expect(olderClose).not.toHaveBeenCalled();
});

it("drops an undone filing so the Work panel and Overview do not count it as closed otherwise", async () => {
  const { f, apply, close, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  expect(f.filings).toHaveLength(1);
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
  Object.assign(f.deps.prisma, { boardFollow: { findMany: vi.fn(async () => []) } });
  await observeBoardItems(f.deps.prisma, "workspace", [
    {
      id: "board-a",
      title: "Finish the import follow-up",
      status: "closed",
      assignee: null,
      commentCount: 0,
      closedAt: "2026-09-25T12:00:00.000Z",
      closeReason: "Undone from Learning",
    } as never,
  ]);
  expect(panelCounts(f.filings)).toEqual({ filed: 0, done: 0, open: 0, other: 0 });
});

function deferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushMicrotasks() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function racingBoard(f: ReturnType<typeof fixture>) {
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    title: "Finish the import follow-up",
  };
  const close = vi.fn(async () => [{ ...item, status: "closed" }]);
  const show = vi.fn(async () => item);
  const create = vi.fn(async () => item);
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => []),
    create,
    show,
    close,
  } as never);
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  return { item, close, show, create, apply };
}

async function pendingBoard(f: ReturnType<typeof fixture>) {
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
    titleKey: "finish the import follow-up",
  });
  return proposal;
}

it("owns a Beads item listed at the reservation's whole second and reuses the previous second", async () => {
  const reservedAt = new Date(Date.now() - 2_000);
  reservedAt.setMilliseconds(171);
  const sameSecond = new Date(Math.floor(reservedAt.getTime() / 1000) * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const f = fixture();
  const created = {
    id: "board-a",
    status: "open",
    createdAt: sameSecond,
    updatedAt: sameSecond,
    title: "Finish the import follow-up",
  };
  const close = vi.fn(async () => [{ ...created, status: "closed" }]);
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => [created]),
    create: vi.fn(async () => created),
    show: vi.fn(async () => created),
    close,
  } as never);
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  f.filings.push({
    id: "reservation",
    ...actor,
    botId: "bot",
    workspaceId: null,
    itemId: null,
    learningProposalId: proposal.id,
    reused: false,
    titleKey: "finish the import follow-up",
    createdAt: reservedAt,
  });
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-a",
    duplicate: false,
  });
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", learningProposalId: proposal.id, reused: false }),
  ]);
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");

  const older = fixture();
  const previousSecond = new Date(Math.floor(reservedAt.getTime() / 1000) * 1000 - 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const previous = {
    id: "board-b",
    status: "open",
    createdAt: previousSecond,
    updatedAt: previousSecond,
    title: "Finish the import follow-up",
  };
  const olderClose = vi.fn(async () => [{ ...previous, status: "closed" }]);
  const olderBoard = new BoardService({ prisma: older.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(olderBoard, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(olderBoard, "provider").mockResolvedValue({
    list: vi.fn(async () => [previous]),
    create: vi.fn(async () => previous),
    show: vi.fn(async () => previous),
    close: olderClose,
  } as never);
  const olderApply = createLearningApplyService({ ...older.deps, boardService: olderBoard });
  const earlier = await older.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  older.filings.push({
    id: "reservation",
    ...actor,
    botId: "bot",
    workspaceId: null,
    itemId: null,
    learningProposalId: earlier.id,
    reused: false,
    titleKey: "finish the import follow-up",
    createdAt: reservedAt,
  });
  const reused = await olderApply.approve(earlier.id, actor);
  expect(reused.proposal.appliedBoardItem).toMatchObject({ duplicate: true });
  expect(older.filings.some((row) => row.reused === true && row.itemId === "board-b")).toBe(true);
  await olderApply.revert(earlier.id, actor);
  expect(olderClose).not.toHaveBeenCalled();
});

it("stops a racing Reject before it closes an item approval still holds", async () => {
  const f = fixture();
  const { close, create, apply } = racingBoard(f);
  const proposal = await pendingBoard(f);
  const gate = deferred();
  let saves = 0;
  const original = f.deps.prisma.$transaction.bind(f.deps.prisma);
  f.deps.prisma.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
    saves += 1;
    if (saves === 2) {
      await gate.promise;
    }
    return original(fn);
  }) as typeof f.deps.prisma.$transaction;
  const approved = apply.approve(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  const rejected = apply.reject(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  expect(close).not.toHaveBeenCalled();
  gate.resolve();
  const approveResult = await approved;
  const rejectResult = await rejected;
  expect(approveResult.ok).toBe(true);
  if (approveResult.ok) expect(approveResult.value.proposal.status).toBe("applied");
  expect(rejectResult.ok).toBe(false);
  if (!rejectResult.ok) {
    expect(rejectResult.error).toBeInstanceOf(Error);
    expect((rejectResult.error as Error).message).toBe("This suggestion is no longer pending.");
  }
  expect(close).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", learningProposalId: proposal.id, reused: false }),
  ]);
  expect(f.proposals[0]?.status).toBe("applied");
});

it("stops a racing approval before it files an item Reject already settled", async () => {
  const f = fixture();
  const { close, create, show, apply } = racingBoard(f);
  const proposal = await pendingBoard(f);
  const gate = deferred();
  show.mockImplementationOnce(async () => {
    await gate.promise;
    return {
      id: "board-a",
      status: "open",
      createdAt: "2026-09-25T12:00:00.000Z",
      updatedAt: "2026-09-25T12:00:00.000Z",
      title: "Finish the import follow-up",
    };
  });
  const rejected = apply.reject(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  const approved = apply.approve(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  expect(create).not.toHaveBeenCalled();
  gate.resolve();
  const rejectResult = await rejected;
  const approveResult = await approved;
  expect(rejectResult.ok).toBe(true);
  if (rejectResult.ok) expect(rejectResult.value.proposal.status).toBe("rejected");
  expect(approveResult.ok).toBe(false);
  if (!approveResult.ok) {
    expect((approveResult.error as Error).message).toBe("This suggestion is no longer pending.");
  }
  expect(close).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith(["board-a"], "Rejected from Learning");
  expect(create).not.toHaveBeenCalled();
  expect(f.filings).toEqual([]);
  expect(f.proposals[0]?.status).toBe("rejected");
});

it("stops a racing Undo before it closes an item approval still holds, then undoes once approval finishes", async () => {
  const f = fixture();
  const { close, apply } = racingBoard(f);
  const proposal = await pendingBoard(f);
  const gate = deferred();
  const parked = deferred();
  let saves = 0;
  const original = f.deps.prisma.$transaction.bind(f.deps.prisma);
  f.deps.prisma.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
    saves += 1;
    if (saves === 2) {
      const result = await original(fn);
      parked.resolve();
      await gate.promise;
      return result;
    }
    return original(fn);
  }) as typeof f.deps.prisma.$transaction;
  const approved = apply.approve(proposal.id, actor);
  await parked.promise;
  const undone = apply.revert(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  for (let i = 0; i < 500 && close.mock.calls.length === 0; i += 1) await Promise.resolve();
  expect(close).not.toHaveBeenCalled();
  expect(f.filings).toHaveLength(1);
  gate.resolve();
  await approved;
  const undoResult = await undone;
  expect(undoResult.ok).toBe(true);
  if (undoResult.ok) expect(undoResult.value.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
  expect(f.filings).toEqual([]);
  expect(f.proposals[0]?.status).toBe("reverted");
});

it("stops a racing approval before it files an item Undo already settled", async () => {
  const f = fixture();
  const { close, create, show, apply } = racingBoard(f);
  const proposal = await pendingBoard(f);
  await apply.approve(proposal.id, actor);
  close.mockClear();
  create.mockClear();
  const gate = deferred();
  show.mockImplementationOnce(async () => {
    await gate.promise;
    return {
      id: "board-a",
      status: "open",
      createdAt: "2026-09-25T12:00:00.000Z",
      updatedAt: "2026-09-25T12:00:00.000Z",
      title: "Finish the import follow-up",
    };
  });
  const undone = apply.revert(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  const approved = apply.approve(proposal.id, actor).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await flushMicrotasks();
  expect(close).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(f.filings).toHaveLength(1);
  gate.resolve();
  const undoResult = await undone;
  const approveResult = await approved;
  expect(undoResult.ok).toBe(true);
  if (undoResult.ok) expect(undoResult.value.proposal.status).toBe("reverted");
  expect(approveResult.ok).toBe(false);
  if (!approveResult.ok) {
    expect((approveResult.error as Error).message).toBe("This suggestion is no longer pending.");
  }
  expect(close).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
  expect(create).not.toHaveBeenCalled();
  expect(f.filings).toEqual([]);
  expect(f.proposals[0]?.status).toBe("reverted");
});

it("holds the filing lock through the learning save", async () => {
  const state = { open: 0 };
  const held = new Map<string, number>();
  let clients = 0;
  const pool = {
    connect: vi.fn(async () => {
      const id = ++clients;
      state.open += 1;
      return {
        query: vi.fn(async (sql: string, values: unknown[] = []) => {
          const key = String(values[1]);
          if (sql.includes("pg_try_advisory_lock")) {
            if (held.has(key)) return { rows: [{ acquired: false }] };
            held.set(key, id);
            return { rows: [{ acquired: true }] };
          }
          if (sql.includes("pg_advisory_unlock")) {
            if (held.get(key) === id) held.delete(key);
            return { rows: [{ released: true }] };
          }
          throw new Error(sql);
        }),
        release: vi.fn(() => {
          state.open -= 1;
        }),
      };
    }),
  };
  const f = fixture();
  const created = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    title: "Finish the import follow-up",
  };
  const board = new BoardService({
    prisma: f.deps.prisma,
    dataDir: "/fixture",
    lockPool: pool as never,
  });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => []),
    create: vi.fn(async () => created),
    show: vi.fn(async () => created),
    close: vi.fn(async () => [{ ...created, status: "closed" }]),
  } as never);
  const opens: number[] = [];
  const original = f.deps.prisma.$transaction.bind(f.deps.prisma);
  f.deps.prisma.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) => {
    opens.push(state.open);
    return original(fn);
  }) as typeof f.deps.prisma.$transaction;
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: "Finish the import follow-up",
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  await apply.approve(proposal.id, actor);
  expect(opens.at(-1)).toBe(1);
  expect(opens).toContain(0);
});

const BOARD_TITLE = "Finish the import follow-up";

async function hollowProposal(f: ReturnType<typeof fixture>, reservedAt: Date) {
  const proposal = await f.proposal(undefined, {
    type: "board-item",
    proposedContent: undefined,
    boardItem: {
      title: BOARD_TITLE,
      description: "The run stopped before the import finished.",
      acceptanceCriteria: "The import completes.",
    },
  });
  f.filings.push({
    id: "reservation",
    ...actor,
    botId: "bot",
    workspaceId: null,
    itemId: null,
    learningProposalId: proposal.id,
    reused: false,
    titleKey: "finish the import follow-up",
    createdAt: reservedAt,
  });
  return proposal;
}

function listedBoard(
  f: ReturnType<typeof fixture>,
  listed: {
    id: string;
    createdAt: string;
    filedBy?: { runId: string; botId: string; botName: string } | null;
  },
) {
  const open = {
    id: listed.id,
    status: "open",
    createdAt: listed.createdAt,
    updatedAt: listed.createdAt,
    title: BOARD_TITLE,
    filedBy: listed.filedBy ?? null,
  };
  const created = {
    id: "board-new",
    status: "open",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    title: BOARD_TITLE,
  };
  const close = vi.fn(async (ids: string[]) => [
    { ...(ids[0] === created.id ? created : open), status: "closed" },
  ]);
  const create = vi.fn(async () => created);
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "workspace").mockResolvedValue({ id: "workspace" } as never);
  vi.spyOn(board, "provider").mockResolvedValue({
    list: vi.fn(async () => [open]),
    create,
    show: vi.fn(async (id: string) => (id === created.id ? created : open)),
    close,
  } as never);
  const apply = createLearningApplyService({ ...f.deps, boardService: board });
  return { apply, create, close, open };
}

it("does not claim a next-day same-title item", async () => {
  const f = fixture();
  const reservedAt = new Date(Date.now() - 60_000);
  const { apply, create, close } = listedBoard(f, {
    id: "board-human",
    createdAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  const proposal = await hollowProposal(f, reservedAt);
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-human",
    duplicate: true,
  });
  expect(create).not.toHaveBeenCalled();
  await apply.revert(proposal.id, actor);
  expect(close).not.toHaveBeenCalled();
});

it("does not claim an item that another run already filed", async () => {
  const f = fixture();
  const reservedAt = new Date(Date.now() - 60_000);
  const { apply, create, close } = listedBoard(f, {
    id: "board-other",
    createdAt: new Date(reservedAt.getTime() + 30_000).toISOString(),
    filedBy: { runId: "other-run", botId: "other", botName: "Other" },
  });
  const proposal = await hollowProposal(f, reservedAt);
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-other",
    duplicate: true,
  });
  expect(create).not.toHaveBeenCalled();
  expect(f.filings.some((row) => row.itemId === "board-other" && row.reused === false)).toBe(false);
  await apply.revert(proposal.id, actor);
  expect(close).not.toHaveBeenCalled();
});

it("owns an item created inside the reservation window when it has no filer", async () => {
  const f = fixture();
  const reservedAt = new Date(Date.now() - 60_000);
  const { apply, create, close } = listedBoard(f, {
    id: "board-owned",
    createdAt: new Date(reservedAt.getTime() + 30_000).toISOString(),
  });
  const proposal = await hollowProposal(f, reservedAt);
  const applied = await apply.approve(proposal.id, actor);
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-owned",
    duplicate: false,
  });
  expect(create).not.toHaveBeenCalled();
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-owned"], "Undone from Learning");
});

it("links an open item as reused when its hollow reservation is older than 15 minutes", async () => {
  const f = fixture();
  const reservedAt = new Date(Date.now() - 20 * 60_000);
  const { apply, create, close } = listedBoard(f, {
    id: "board-later",
    createdAt: new Date(reservedAt.getTime() + 60_000).toISOString(),
  });
  const proposal = await hollowProposal(f, reservedAt);
  const applied = await apply.approve(proposal.id, actor);
  expect(f.filings.some((row) => row.id === "reservation")).toBe(false);
  expect(create).not.toHaveBeenCalled();
  expect(applied.proposal.appliedBoardItem).toMatchObject({
    itemId: "board-later",
    duplicate: true,
  });
  expect(f.filings.some((row) => row.itemId === "board-later" && row.reused === true)).toBe(true);
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).not.toHaveBeenCalled();
});

it("leaves the item open and the filing intact when Undo's learning save loses the compaction generation", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  show.mockImplementation(async () => {
    f.thread.historyCompactionGeneration += 1;
    return {
      id: "board-a",
      status: "open",
      createdAt: "2026-09-25T12:00:00.000Z",
      updatedAt: "2026-09-25T12:00:00.000Z",
    };
  });
  await expect(apply.revert(proposal.id, actor)).rejects.toBeInstanceOf(IsolationError);
  expect(close).not.toHaveBeenCalled();
  expect(f.filings).toHaveLength(1);
  expect(f.filings[0]).toMatchObject({ itemId: "board-a", learningProposalId: proposal.id });
  expect(f.proposals[0]?.status).toBe("applied");
});

it("leaves Undo reverted with a close marker when the board close fails, and a retry finishes it", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  const pending = await apply.revert(proposal.id, actor);
  expect(pending).toMatchObject({ code: "board-closing" });
  expect(pending).not.toHaveProperty("sentence");
  expect(f.proposals[0]?.status).toBe("reverted");
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", closePending: "Undone from Learning" }),
  ]);
  close.mockImplementation(async () => {
    item.status = "closed";
    item.closeReason = "Undone from Learning";
    return [{ ...item }];
  });
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.proposal.status).toBe("reverted");
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
  expect(f.filings).toEqual([]);
});

it("drops the filing for good, with no closing marker, when Undo's close can never succeed", async () => {
  const {
    f,
    apply,
    boardService,
    close,
    show,
    proposal: create,
  } = boardFixture({
    duplicate: false,
  });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(
    new BoardError({
      code: "access_lost",
      message: "This board is only available to this computer's owner.",
    }),
  );
  const result = await apply.revert(proposal.id, actor);
  expect(result).not.toMatchObject({ code: "board-closing" });
  expect(result.proposal.status).toBe("reverted");
  expect(boardService.dropFinalPendingClose).toHaveBeenCalledOnce();
  expect(f.filings).toEqual([]);
});

it("treats a board item already closed as Undone from Learning as a finished Undo", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => ({ ...item }));
  close.mockRejectedValueOnce(new Error("beads down"));
  const pending = await apply.revert(proposal.id, actor);
  expect(pending).toMatchObject({ code: "board-closing" });
  expect(pending).not.toHaveProperty("sentence");
  expect(f.proposals[0]?.status).toBe("reverted");
  expect(f.filings[0]).toMatchObject({ closePending: "Undone from Learning" });
  item.status = "closed";
  item.closeReason = "Undone from Learning";
  close.mockClear();
  const finished = await apply.revert(proposal.id, actor);
  expect(finished.proposal.status).toBe("reverted");
  expect(close).not.toHaveBeenCalled();
  expect(f.filings).toEqual([]);
});

it("leaves the item open and the filing intact when Reject's learning save loses the compaction generation", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
  });
  show.mockImplementation(async () => {
    f.thread.historyCompactionGeneration += 1;
    return {
      id: "board-a",
      status: "open",
      createdAt: "2026-09-25T12:00:00.000Z",
      updatedAt: "2026-09-25T12:00:00.000Z",
    };
  });
  await expect(apply.reject(proposal.id, actor)).rejects.toBeInstanceOf(IsolationError);
  expect(close).not.toHaveBeenCalled();
  expect(f.filings).toHaveLength(1);
  expect(f.proposals[0]?.status).toBe("pending");
});

it("leaves Reject rejected with a close marker when the board close fails, and a retry finishes it", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
  });
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  const pending = await apply.reject(proposal.id, actor);
  expect(pending).toMatchObject({ code: "board-closing" });
  expect(pending).not.toHaveProperty("sentence");
  expect(f.proposals[0]?.status).toBe("rejected");
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", closePending: "Rejected from Learning" }),
  ]);
  close.mockImplementation(async () => {
    item.status = "closed";
    item.closeReason = "Rejected from Learning";
    return [{ ...item }];
  });
  const rejected = await apply.reject(proposal.id, actor);
  expect(rejected.proposal.status).toBe("rejected");
  expect(close).toHaveBeenCalledWith(["board-a"], "Rejected from Learning");
  expect(f.filings).toEqual([]);
});

it("drops the filing for good, with no closing marker, when Reject's close can never succeed", async () => {
  const {
    f,
    apply,
    boardService,
    close,
    show,
    proposal: create,
  } = boardFixture({
    duplicate: false,
  });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
  });
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(
    new BoardError({ code: "no_board", message: "This folder has no board" }),
  );
  const result = await apply.reject(proposal.id, actor);
  expect(result).not.toMatchObject({ code: "board-closing" });
  expect(result.proposal.status).toBe("rejected");
  expect(boardService.dropFinalPendingClose).toHaveBeenCalledOnce();
  expect(f.filings).toEqual([]);
});

it("names an Undo board conflict board-changed", async () => {
  const { apply, proposal: create } = boardFixture({
    duplicate: false,
    updatedAt: "2026-09-25T13:00:00.000Z",
  });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  const undone = await apply.revert(proposal.id, actor);
  expect(undone.conflict).toMatchObject({
    code: "board-changed",
    current: "This board item changed after it was filed. Review it on the Board.",
  });
});

it("treats a comment as a change: Undo, Reject and the retry leave a discussed item open", async () => {
  // In Beads a comment raises the comment count and leaves updatedAt as it was.
  const discussed = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    commentCount: 1,
    closeReason: null as string | null,
  };
  const undo = boardFixture({ duplicate: false });
  const applied = await undo.proposal();
  await undo.apply.approve(applied.id, actor);
  expect(undo.f.proposals[0]?.body).toMatchObject({
    appliedBoardItem: { itemId: "board-a", commentCount: 0 },
  });
  undo.show.mockResolvedValue({ ...discussed });
  const undone = await undo.apply.revert(applied.id, actor);
  expect(undo.close).not.toHaveBeenCalled();
  expect(undone.conflict).toMatchObject({ code: "board-changed" });
  expect(undo.f.proposals[0]?.status).toBe("applied");

  const reject = boardFixture({ duplicate: false });
  const pending = await reject.proposal();
  reject.f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: pending.id,
    reused: false,
  });
  reject.show.mockResolvedValue({ ...discussed });
  const left = await reject.apply.reject(pending.id, actor);
  expect(reject.close).not.toHaveBeenCalled();
  expect(left.conflict).toMatchObject({ code: "board-left-open" });

  const retry = boardFixture({ duplicate: false });
  const again = await retry.proposal();
  await retry.apply.approve(again.id, actor);
  const quiet = { ...discussed, commentCount: 0 };
  retry.show.mockImplementation(async () => ({ ...quiet }));
  retry.close.mockRejectedValueOnce(new Error("beads down"));
  const closing = await retry.apply.revert(again.id, actor);
  expect(closing.code).toBe("board-closing");
  expect(retry.f.filings[0]).toMatchObject({
    closePending: "Undone from Learning",
    closeCommentCount: 0,
  });
  quiet.commentCount = 1;
  retry.close.mockClear();
  const released = await retry.apply.revert(again.id, actor);
  expect(retry.close).not.toHaveBeenCalled();
  expect(released.proposal.boardChanged).toBe(true);
  expect(retry.f.filings).toEqual([]);
});

function notificationPool() {
  return {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
        return { rows: [] };
      },
      release: () => undefined,
    }),
  } as unknown as Pick<Pool, "connect">;
}

/** One tick: delivery commits, then the sweep runs as its own step; stop only after it ends. */
async function runBoardTick(board: BoardService, prisma: PrismaClient) {
  vi.useFakeTimers();
  const sweep = vi.spyOn(board, "sweepPendingCloses");
  const delivery = createBoardNotificationDelivery({
    prisma,
    notifications: { send: async () => undefined } as never,
    pool: notificationPool(),
    board,
  } as never);
  try {
    delivery.start();
    await vi.waitFor(() => expect(sweep).toHaveBeenCalled());
    await sweep.mock.results[0]?.value;
  } finally {
    await delivery.stop();
    sweep.mockRestore();
    vi.useRealTimers();
  }
}

function ownedFiling(proposalId: string, reason: string) {
  return {
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposalId,
    reused: false,
    closePending: reason,
    closeUpdatedAt: "2026-09-25T12:00:00.000Z",
    createdAt: new Date(),
  };
}

it("returns the closing code when Reject's close fails, and the tick closes it without another click", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
    createdAt: new Date(),
  });
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  const result = await apply.reject(proposal.id, actor).catch(() => null);
  expect(result).toMatchObject({ code: "board-closing", proposal: { status: "rejected" } });
  expect(result).not.toHaveProperty("sentence");
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", closePending: "Rejected from Learning" }),
  ]);
  close.mockImplementation(async () => {
    item.status = "closed";
    item.closeReason = "Rejected from Learning";
    return [{ ...item }];
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "provider").mockResolvedValue({ show, close } as never);
  await runBoardTick(board, f.deps.prisma);
  expect(close).toHaveBeenCalledWith(["board-a"], "Rejected from Learning");
  expect(f.filings).toEqual([]);
});

it("returns the closing code when Undo's close fails, and the tick closes it without another click", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  await apply.approve(proposal.id, actor);
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  const result = await apply.revert(proposal.id, actor).catch(() => null);
  expect(result).toMatchObject({ code: "board-closing", proposal: { status: "reverted" } });
  expect(result).not.toHaveProperty("sentence");
  expect(f.filings).toEqual([
    expect.objectContaining({ itemId: "board-a", closePending: "Undone from Learning" }),
  ]);
  close.mockImplementation(async () => {
    item.status = "closed";
    item.closeReason = "Undone from Learning";
    return [{ ...item }];
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "provider").mockResolvedValue({ show, close } as never);
  await runBoardTick(board, f.deps.prisma);
  expect(close).toHaveBeenCalledWith(["board-a"], "Undone from Learning");
  expect(f.filings).toEqual([]);
});

it("the board notification tick closes a pending filing and frees its hourly slot", async () => {
  const { f, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push(ownedFiling(proposal.id, "Rejected from Learning"));
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockImplementation(async () => {
    item.status = "closed";
    item.closeReason = "Rejected from Learning";
    return [{ ...item }];
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "provider").mockResolvedValue({ show, close } as never);
  await runBoardTick(board, f.deps.prisma);
  expect(close).toHaveBeenCalledWith(["board-a"], "Rejected from Learning");
  expect(f.filings).toEqual([]);
});

it("ends a pending close quietly when the person closes it with a different reason, even after editing it", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
    createdAt: new Date(),
  });
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  const pending = await apply.reject(proposal.id, actor);
  expect(pending.code).toBe("board-closing");
  item.updatedAt = "2026-09-25T13:00:00.000Z";
  item.status = "closed";
  item.closeReason = "Kept for the shop";
  close.mockReset();
  close.mockImplementation(async () => {
    item.closeReason = "Rejected from Learning";
    return [{ ...item }];
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "provider").mockResolvedValue({ show, close } as never);
  await runBoardTick(board, f.deps.prisma);
  expect(close).not.toHaveBeenCalled();
  expect(item.closeReason).toBe("Kept for the shop");
  expect(f.filings).toEqual([]);
  expect(f.proposals[0]?.body).not.toHaveProperty("boardChanged");
});

it("ends a pending close quietly on a later Reject when someone else already closed the item", async () => {
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
    createdAt: new Date(),
  });
  const item = {
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null as string | null,
  };
  show.mockImplementation(async () => item);
  close.mockRejectedValueOnce(new Error("beads down"));
  await apply.reject(proposal.id, actor);
  item.updatedAt = "2026-09-25T13:00:00.000Z";
  item.status = "closed";
  item.closeReason = "Kept for the shop";
  close.mockReset();
  const again = await apply.reject(proposal.id, actor);
  expect(close).not.toHaveBeenCalled();
  expect(item.closeReason).toBe("Kept for the shop");
  expect(f.filings).toEqual([]);
  expect(again.code).toBeUndefined();
  expect(again.proposal.boardClosing).toBeUndefined();
  expect(again.proposal.boardChanged).toBeUndefined();
});

it("surfaces a board notification after five failed closes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-09-25T12:00:00.000Z"));
  const notices: Array<{ title: string; changes: string[] }> = [];
  const { f, apply, close, show, proposal: create } = boardFixture({ duplicate: false });
  const proposal = await create();
  f.filings.push({
    id: "filing",
    ...actor,
    botId: "bot",
    workspaceId: "workspace",
    itemId: "board-a",
    learningProposalId: proposal.id,
    reused: false,
    createdAt: new Date(),
  });
  show.mockImplementation(async () => ({
    id: "board-a",
    status: "open",
    createdAt: "2026-09-25T12:00:00.000Z",
    updatedAt: "2026-09-25T12:00:00.000Z",
    closeReason: null,
  }));
  close.mockRejectedValue(new Error("beads down"));
  await apply.reject(proposal.id, actor).catch(() => undefined);
  Object.assign(f.deps.prisma, {
    boardFollow: {
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => ({
        id: "follow",
        version: 0,
        ...data,
      }),
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
      findMany: async () => [],
    },
    boardNotification: {
      findMany: async () => [],
      findFirst: async () => null,
      create: async ({ data }: { data: { title: string; changes: string[] } }) => {
        notices.push(data);
        return data;
      },
      update: async () => ({}),
    },
    boardWorkspace: {
      findUnique: async () => ({ id: "workspace", ownerUserId: actor.userId }),
    },
  });
  Object.assign(f.db, {
    boardFollow: f.deps.prisma.boardFollow,
    boardNotification: f.deps.prisma.boardNotification,
  });
  const board = new BoardService({ prisma: f.deps.prisma, dataDir: "/fixture" });
  vi.spyOn(board, "provider").mockResolvedValue({ show, close } as never);
  const delivery = createBoardNotificationDelivery({
    prisma: f.deps.prisma,
    notifications: { send: async () => undefined } as never,
    pool: notificationPool(),
    board,
  } as never);
  try {
    delivery.start();
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
      await vi.advanceTimersByTimeAsync(30_000);
    }
  } finally {
    await delivery.stop();
    vi.useRealTimers();
  }
  expect(notices).toEqual([
    expect.objectContaining({
      followId: "follow",
      title: "A board item filed by a bot could not be closed.",
      changes: ["close"],
    }),
  ]);
  expect(f.filings).toHaveLength(1);
});
