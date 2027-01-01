import { listAgentSkillRecords } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import { buildSkillMd } from "@ardurbot/core";
import type { PrismaClient } from "@ardurbot/db";
import { memoryServiceFixture } from "@ardurbot/testkit/memory-fakes";
import { describe, expect, it, vi } from "vitest";
import { createAgentSkillsService } from "./agent-skills.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@example.test",
  isDeploymentOwner: true,
};

function savedSkill(name: string, source = "user") {
  return {
    id: "saved-1",
    spaceId: actor.spaceId,
    userId: actor.userId,
    name,
    description: "Saved review recipe",
    content: buildSkillMd({ name, description: "Saved review recipe", body: "Saved steps" }),
    source,
    componentKind: "skill",
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

function setup(rows: ReturnType<typeof savedSkill>[] = []) {
  type Where = {
    id?: string;
    spaceId: string;
    userId: string;
    source?: string;
    componentKind?: { not: string };
  };
  const matches = (row: ReturnType<typeof savedSkill>, where: Where) =>
    Object.entries(where).every(([key, value]) =>
      key === "componentKind" && typeof value === "object"
        ? row.componentKind !== value.not
        : row[key as keyof typeof row] === value,
    );
  const agentSkill = {
    findMany: vi.fn(async ({ where }: { where: Where }) =>
      rows.filter((row) => matches(row, where)),
    ),
    findFirst: vi.fn(async ({ where }: { where: Where }) =>
      rows.find((row) => matches(row, where)),
    ),
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: object }) => {
      const row = rows.find((row) => matches(row, where));
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
    deleteMany: vi.fn(async ({ where }: { where: Where }) => {
      const index = rows.findIndex((row) => matches(row, where));
      if (index < 0) return { count: 0 };
      rows.splice(index, 1);
      return { count: 1 };
    }),
  };
  const documents = memoryServiceFixture(actor).service;
  return {
    agentSkill,
    documents,
    service: createAgentSkillsService({ agentSkill } as unknown as PrismaClient, documents),
  };
}

describe("built-in skill precedence in the API", () => {
  it("hides automatic plugin instructions from selectable catalogs while retaining runtime instructions", async () => {
    const rows = [
      {
        ...savedSkill("fixture:instructions", "plugin"),
        id: "instructions",
        componentKind: "instructions",
      },
      { ...savedSkill("fixture:review", "plugin"), id: "command", componentKind: "command" },
      { ...savedSkill("fixture:skill", "plugin"), id: "skill" },
    ];
    const { service, agentSkill, documents } = setup(rows);
    for (const catalog of [await service.list(actor), await service.listWithContent(actor)]) {
      expect(catalog.map((row) => row.id)).not.toContain("instructions");
      expect(catalog.map((row) => row.id)).toEqual(expect.arrayContaining(["command", "skill"]));
    }
    const runtime = await listAgentSkillRecords(
      { agentSkill } as unknown as PrismaClient,
      actor,
      documents,
    );
    expect(runtime).toContainEqual(
      expect.objectContaining({
        id: "instructions",
        componentKind: "instructions",
        content: expect.stringContaining("Saved steps"),
      }),
    );
  });
  it.each(["interrogate", " Interrogate "])(
    "keeps %j listed, readable and mutable",
    async (name) => {
      const { service } = setup([savedSkill(name)]);
      await expect(service.list(actor)).resolves.toEqual([
        expect.objectContaining({ id: "saved-1", name, readOnly: false }),
      ]);
      await expect(service.listWithContent(actor)).resolves.toEqual([
        expect.objectContaining({ id: "saved-1", content: expect.stringContaining("Saved steps") }),
      ]);
      await expect(service.get(actor, { name: " INTERROGATE " })).resolves.toMatchObject({
        id: "saved-1",
        source: "user",
      });
      await expect(service.get(actor, { skillId: "saved-1" })).resolves.toMatchObject({ name });
      await expect(
        service.update(actor, {
          skillId: "saved-1",
          expectedRevision: 1,
          description: "Updated recipe",
        }),
      ).resolves.toMatchObject({ name: name.trim(), description: "Updated recipe" });
      await expect(service.remove(actor, "saved-1")).resolves.toEqual({ ok: true });
      await expect(service.get(actor, { name: "Interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
    },
  );

  it("removes an imported skill, but does not change its text", async () => {
    const { service } = setup([savedSkill("Tea", "imported")]);
    await expect(
      service.update(actor, { skillId: "saved-1", expectedRevision: 1, body: "Changed" }),
    ).rejects.toThrow("read-only");
    await expect(service.remove(actor, "saved-1")).resolves.toEqual({ ok: true });
    await expect(service.get(actor, { skillId: "saved-1" })).rejects.toThrow();
  });

  it("preserves plugin precedence and read-only enforcement", async () => {
    const { service, agentSkill } = setup([savedSkill(" Interrogate ", "plugin")]);
    await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
      id: "saved-1",
      source: "plugin",
      readOnly: true,
    });
    await expect(
      service.update(actor, { skillId: "saved-1", expectedRevision: 1, body: "Changed" }),
    ).rejects.toThrow("read-only");
    await expect(service.remove(actor, "saved-1")).rejects.toThrow("read-only");
    expect(agentSkill.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ content: "Changed" }) }),
    );
    expect(agentSkill.deleteMany).not.toHaveBeenCalled();
  });

  it.each([{ spaceId: "other-space" }, { userId: "other-user" }])(
    "does not let foreign skills shadow the builtin: %j",
    async (foreignOwner) => {
      const { service } = setup([{ ...savedSkill(" Interrogate "), ...foreignOwner }]);
      await expect(service.get(actor, { name: "interrogate" })).resolves.toMatchObject({
        id: "builtin:Interrogate",
        readOnly: true,
      });
      await expect(service.list(actor)).resolves.toEqual([
        expect.objectContaining({ id: "builtin:Interrogate" }),
      ]);
      await expect(service.get(actor, { skillId: "saved-1" })).rejects.toThrow();
    },
  );
});
