import { buildSkillMd, formatSkillsCatalogInstruction, parseSkillMd } from "@ardurbot/core";
import { memoryServiceFixture } from "@ardurbot/testkit/memory-fakes";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_AGENT_SKILLS } from "./builtin-skills.js";
import {
  listAgentSkillRecords as originallistAgentSkillRecords,
  skillCreateFromTool as originalskillCreateFromTool,
  skillDeleteFromTool as originalskillDeleteFromTool,
  skillReadFromTool as originalskillReadFromTool,
  skillUpdateFromTool as originalskillUpdateFromTool,
} from "./skill-tools.js";

function makePrisma(rows: Array<Record<string, unknown>> = []) {
  const store = [...rows];
  return {
    agentSkill: {
      findMany: vi.fn(async ({ where }: { where?: Record<string, string> } = {}) =>
        store
          .filter((row) => {
            if (!where) return true;
            if (where.spaceId && row.spaceId !== where.spaceId) return false;
            if (where.userId && row.userId !== where.userId) return false;
            return true;
          })
          .map((row) => ({ ...row })),
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { name: { equals: string } } & Record<string, unknown> }) =>
          store.find(
            (row) =>
              row.spaceId === where.spaceId &&
              row.userId === where.userId &&
              String(row.name).toLowerCase() === where.name.equals.toLowerCase() &&
              row.id !== (where.NOT as { id?: string } | undefined)?.id,
          ) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        // The table has this rule too, and it also counts deleted skills.
        if (store.some((row) => String(row.name).toLowerCase() === String(data.name).toLowerCase()))
          throw new Error("Unique constraint failed");
        const row = {
          id: `skill-${store.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          source: "user",
          ...data,
        };
        store.push(row);
        return row;
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const index = store.findIndex((row) => row.id === where.id);
          if (index < 0) throw new Error("missing");
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return store[index];
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, string>;
          data: Record<string, unknown>;
        }) => {
          const index = store.findIndex(
            (row) =>
              row.id === where.id &&
              row.spaceId === where.spaceId &&
              row.userId === where.userId &&
              (!where.source || row.source === where.source),
          );
          if (index < 0) return { count: 0 };
          store[index] = { ...store[index], ...data, updatedAt: new Date() };
          return { count: 1 };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const index = store.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error("missing");
        const [removed] = store.splice(index, 1);
        return removed;
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, string> }) => {
        const index = store.findIndex(
          (row) =>
            row.id === where.id &&
            row.spaceId === where.spaceId &&
            row.userId === where.userId &&
            (!where.source || row.source === where.source),
        );
        if (index < 0) return { count: 0 };
        store.splice(index, 1);
        return { count: 1 };
      }),
    },
    _store: store,
  };
}

const owner = { spaceId: "ws-1", userId: "user-1" };

let documents = memoryServiceFixture(owner).service;
const listAgentSkillRecords = (...args: Parameters<typeof originallistAgentSkillRecords>) =>
  originallistAgentSkillRecords(args[0], args[1], documents);
const skillCreateFromTool = (...args: Parameters<typeof originalskillCreateFromTool>) =>
  originalskillCreateFromTool(args[0], args[1], args[2], documents);
const skillDeleteFromTool = (...args: Parameters<typeof originalskillDeleteFromTool>) =>
  originalskillDeleteFromTool(args[0], args[1], args[2], documents);
const skillReadFromTool = (...args: Parameters<typeof originalskillReadFromTool>) =>
  originalskillReadFromTool(args[0], args[1], args[2], documents);
const skillUpdateFromTool = async (...args: Parameters<typeof originalskillUpdateFromTool>) => {
  const read = await originalskillReadFromTool(args[0], args[1], args[2], documents);
  return originalskillUpdateFromTool(
    args[0],
    args[1],
    { ...args[2], expectedRevision: Number(read.activeRevision ?? 1) },
    documents,
  );
};

describe("skill tools", () => {
  let prisma: ReturnType<typeof makePrisma>;

  beforeEach(() => {
    prisma = makePrisma();
    documents = memoryServiceFixture(owner).service;
  });

  it("creates, reads, updates, and deletes user skills", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "1. Summarize yesterday.\n2. List blockers.",
    });
    expect(created).toMatchObject({ ok: true, name: "Daily standup" });
    expect(String(created.hint)).toContain("/Daily standup");

    const read = await skillReadFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(read).toMatchObject({
      name: "Daily standup",
      description: "Prepare standup notes",
      readOnly: false,
    });
    expect(String(read.content)).toContain("Summarize yesterday");

    const updated = await skillUpdateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Updated when-to-use",
    });
    expect(updated).toMatchObject({ ok: true, description: "Updated when-to-use" });

    const deleted = await skillDeleteFromTool(prisma as never, owner, { name: "Daily standup" });
    expect(deleted).toEqual({ ok: true, name: "Daily standup" });
    expect(await skillReadFromTool(prisma as never, owner, { name: "Daily standup" })).toEqual({
      error: "Skill not found.",
    });
  });

  it("preserves extra frontmatter keys on update", async () => {
    const content = buildSkillMd({
      name: "Review PR",
      description: "Review a pull request",
      body: "1. Read the diff.",
      frontmatter: { compatibility: "cursor", "allowed-tools": ["shell"] },
    });
    await skillCreateFromTool(prisma as never, owner, { content });
    await skillUpdateFromTool(prisma as never, owner, {
      name: "Review PR",
      body: "1. Read the diff.\n2. Leave comments.",
    });
    const read = await skillReadFromTool(prisma as never, owner, { name: "Review PR" });
    expect(String(read.content)).toContain("compatibility: cursor");
    expect(String(read.content)).toContain("Leave comments");
  });

  it("renames only via newName, not the name lookup key", async () => {
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Original",
      description: "Keep name unless newName",
      body: "body",
    });
    const skillId = String(created.id);
    const mistyped = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      name: "Should not apply",
      description: "still original name",
    });
    expect(mistyped).toMatchObject({ ok: true, name: "Original" });

    const renamed = await skillUpdateFromTool(prisma as never, owner, {
      skillId,
      newName: "Renamed",
    });
    expect(renamed).toMatchObject({ ok: true, name: "Renamed" });
  });

  it("scopes list to the owner workspace and injects catalog lines", async () => {
    prisma = makePrisma([
      {
        id: "other-1",
        spaceId: "ws-2",
        userId: "user-2",
        name: "Other workspace skill",
        description: "not visible",
        content: buildSkillMd({
          name: "Other workspace skill",
          description: "not visible",
          body: "x",
        }),
        source: "user",
      },
    ]);
    await skillCreateFromTool(prisma as never, owner, {
      name: "Daily standup",
      description: "Prepare standup notes",
      body: "steps",
    });
    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.map((row) => row.name)).toContain("Daily standup");
    expect(records.map((row) => row.name)).not.toContain("Other workspace skill");
    const catalog = formatSkillsCatalogInstruction(records);
    expect(catalog).toContain("- Daily standup: Prepare standup notes");
    expect(catalog).toContain("skill_read");
  });

  it.each(["plugin", "imported"])("rejects update/delete for %s skills", async (source) => {
    prisma = makePrisma([
      {
        id: "plugin-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name: "Tea recipe",
        description: "From somewhere else",
        content: buildSkillMd({
          name: "Tea recipe",
          description: "From somewhere else",
          body: "do not edit",
        }),
        source,
      },
    ]);
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Tea recipe",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Tea recipe" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
    expect((await listAgentSkillRecords(prisma as never, owner)).map((row) => row.name)).toContain(
      "Tea recipe",
    );
  });

  it("ships builtin skills as valid, readable, read-only SKILL.md records", async () => {
    expect(BUILTIN_AGENT_SKILLS.map((skill) => skill.name)).toContain("Interrogate");
    for (const skill of BUILTIN_AGENT_SKILLS) {
      const parsed = parseSkillMd(skill.content);
      expect(parsed).toMatchObject({ name: skill.name, description: skill.description });
      // / picker truncates at 72; keep descriptions short so "review only" stays visible.
      expect(skill.description.length).toBeLessThanOrEqual(72);
    }

    const records = await listAgentSkillRecords(prisma as never, owner);
    const interrogate = records.find((row) => row.name === "Interrogate");
    expect(interrogate).toMatchObject({
      id: "builtin:Interrogate",
      source: "builtin",
      readOnly: true,
    });
    expect(formatSkillsCatalogInstruction(records)).toContain("- Interrogate:");
    expect(formatSkillsCatalogInstruction(records)).toContain("Review only");

    const read = await skillReadFromTool(prisma as never, owner, { name: "interrogate" });
    expect(read).toMatchObject({ name: "Interrogate", source: "builtin", readOnly: true });
    expect(String(read.content)).toContain("Do not modify files");

    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: "interrogate",
        description: "shadow the builtin",
        body: "steps",
      }),
    ).toEqual({ error: 'A skill named "Interrogate" already exists.' });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "hijack",
      }),
    ).toEqual({ error: "Builtin and plugin skills are read-only." });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Interrogate" })).toEqual({
      error: "Builtin and plugin skills are read-only.",
    });
  });

  it.each(["interrogate", " Interrogate "])("preserves a saved skill named %j", async (name) => {
    prisma = makePrisma([
      {
        id: "legacy-1",
        spaceId: owner.spaceId,
        userId: owner.userId,
        name,
        description: "my review recipe",
        content: buildSkillMd({
          name,
          description: "my review recipe",
          body: "my steps",
        }),
        source: "user",
      },
    ]);

    const records = await listAgentSkillRecords(prisma as never, owner);
    expect(records.filter((skill) => skill.name.trim().toLowerCase() === "interrogate")).toEqual([
      expect.objectContaining({ id: "legacy-1", source: "user", readOnly: false }),
    ]);
    expect(await skillReadFromTool(prisma as never, owner, { name: "Interrogate" })).toMatchObject({
      name,
      source: "user",
      readOnly: false,
    });
    expect(await skillReadFromTool(prisma as never, owner, { skillId: "legacy-1" })).toMatchObject({
      name,
      source: "user",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Interrogate",
        description: "still mine",
      }),
    ).toMatchObject({ ok: true });
    expect(await skillDeleteFromTool(prisma as never, owner, { name: "Interrogate" })).toEqual({
      ok: true,
      name: name.trim(),
    });
  });

  it("rejects oversized skill content", async () => {
    const body = "x".repeat(100_001);
    const created = await skillCreateFromTool(prisma as never, owner, {
      name: "Huge",
      description: "too big",
      body,
    });
    expect(created).toMatchObject({ error: expect.stringContaining("at most") });
  });

  it("rejects overlong skill names on structured create and rename", async () => {
    const longName = "N".repeat(81);
    expect(
      await skillCreateFromTool(prisma as never, owner, {
        name: longName,
        description: "ok description",
        body: "steps",
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });

    await skillCreateFromTool(prisma as never, owner, {
      name: "Short",
      description: "ok description",
      body: "steps",
    });
    expect(
      await skillUpdateFromTool(prisma as never, owner, {
        name: "Short",
        newName: longName,
      }),
    ).toEqual({ error: "Skill name must be at most 80 characters." });
  });

  it("lets the name of a deleted skill be used again", async () => {
    const prisma = makePrisma();
    const db = prisma as never;
    const first = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "Old" });
    expect(await skillDeleteFromTool(db, owner, { name: "Pour tea" })).toMatchObject({ ok: true });
    const second = await skillCreateFromTool(db, owner, { name: "pour Tea", description: "New" });
    expect(second).toMatchObject({ ok: true, name: "pour Tea" });
    // The deleted one stays, so that it can still be restored from its history.
    expect(prisma._store.find((row) => row.id === first.id)?.name).toBe(
      `Pour tea (deleted ${String(first.id).slice(-8)})`,
    );

    await skillDeleteFromTool(db, owner, { name: "pour Tea" });
    await skillCreateFromTool(db, owner, { name: "Make tea", description: "Third" });
    expect(
      await skillUpdateFromTool(db, owner, { name: "Make tea", newName: "Pour tea" }),
    ).toMatchObject({ ok: true, name: "Pour tea" });
  });

  it("lets the name of a skill without a document be used again", async () => {
    const prisma = makePrisma();
    const db = prisma as never;
    const first = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "Old" });
    const left = () => prisma._store.find((row) => row.id === first.id)!;
    left().documentId = "document-of-a-removed-bot";
    expect(
      await skillCreateFromTool(db, owner, { name: "Pour tea", description: "New" }),
    ).toMatchObject({ ok: true, name: "Pour tea" });
    expect(left().name).toMatch(/^Pour tea \(deleted /);
  });

  it("gives a restored skill a name with which it can be edited", async () => {
    const prisma = makePrisma();
    const db = prisma as never;
    const context = {
      ...owner,
      operationId: "test",
      traceId: "test",
      signal: new AbortController().signal,
    };
    const first = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "Old" });
    const row = () => prisma._store.find((item) => item.id === first.id)!;
    await skillDeleteFromTool(db, owner, { name: "Pour tea" });
    const second = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "New" });
    const head = (await documents.read(String(row().documentId), context))!;
    await documents.restore(head.id, 1, head.revision, context);

    // While another skill has the name, the restored one keeps the longer one, also in its text.
    const longName = `Pour tea (deleted ${String(first.id).slice(-8)})`;
    const listed = (await listAgentSkillRecords(db, owner)).find((skill) => skill.id === first.id)!;
    expect(listed.name).toBe(longName);
    const read = await skillReadFromTool(db, owner, { name: longName });
    expect(parseSkillMd(String(read.content))).toMatchObject({ name: longName });
    expect(
      await skillUpdateFromTool(db, owner, { name: longName, content: `${read.content}\nMore` }),
    ).toMatchObject({ ok: true, name: longName });

    expect(second).toMatchObject({ ok: true });
  });

  it("gives a restored skill its own name back when it is free", async () => {
    const prisma = makePrisma();
    const db = prisma as never;
    const context = {
      ...owner,
      operationId: "test",
      traceId: "test",
      signal: new AbortController().signal,
    };
    const first = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "Old" });
    await skillDeleteFromTool(db, owner, { name: "Pour tea" });
    const second = await skillCreateFromTool(db, owner, { name: "Pour tea", description: "New" });
    prisma._store.splice(
      prisma._store.findIndex((row) => row.id === second.id),
      1,
    );
    const documentId = String(prisma._store.find((row) => row.id === first.id)!.documentId);
    const head = (await documents.read(documentId, context))!;
    await documents.restore(head.id, 1, head.revision, context);
    expect((await listAgentSkillRecords(db, owner)).map((skill) => skill.name)).toContain(
      "Pour tea",
    );
    expect(prisma._store.find((row) => row.id === first.id)?.name).toBe("Pour tea");
  });

  it("does not take the name of a skill that is still there", async () => {
    const prisma = makePrisma();
    await skillCreateFromTool(prisma as never, owner, { name: "Pour tea", description: "One" });
    expect(
      await skillCreateFromTool(prisma as never, owner, { name: "Pour tea", description: "Two" }),
    ).toMatchObject({ error: expect.stringContaining("already exists") });
    expect(prisma._store.map((row) => row.name)).toEqual(["Pour tea"]);
  });
});
