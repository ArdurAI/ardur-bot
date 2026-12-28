import { randomUUID } from "node:crypto";
import type { Actor } from "@ardurbot/contracts";
import { createDb, provisionMessagingIdentity } from "@ardurbot/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLearningService } from "./learning.js";

const enabled =
  process.env.CI === "1" &&
  process.env.VERIFY_DATABASE === "1" &&
  Boolean(process.env.DATABASE_URL);
// The unit suite replaces the raw row lock with a stub, so only a real database
// shows whether that statement names a table that exists.
describe.skipIf(!enabled).sequential("learning settings against Postgres", () => {
  let db: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = createDb(process.env.DATABASE_URL!);
  });
  afterAll(async () => {
    if (db) {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  });

  async function fixture() {
    const mine = await provisionMessagingIdentity(
      db.prisma,
      { provider: "sendblue", address: `fixture-${randomUUID()}` },
      { signupsEnabled: undefined, signupAllowlist: undefined },
      { sandboxProvider: "fake" },
    );
    const actor = { userId: mine.userId, spaceId: mine.spaceId } as Actor;
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const service = createLearningService({ prisma: db.prisma, jobs: jobs as never });
    return { actor, service };
  }

  it("saves a setting change for the space owner", async () => {
    const { actor, service } = await fixture();
    expect(await service.settings(actor)).toMatchObject({ insightsEnabled: true });

    await service.configure(actor, { insightsEnabled: false });

    expect(await service.settings(actor)).toMatchObject({ insightsEnabled: false });
    expect(
      await db.prisma.spaceLearningConfig.findUnique({ where: { spaceId: actor.spaceId } }),
    ).toMatchObject({ insightsEnabled: false });
  });
});
