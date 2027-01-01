import { afterAll, describe, expect, it } from "vitest";
import { createDb, isLostDatabaseQuery } from "./client.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl ? describe.sequential : describe.skip;

describePostgres("a connection that the database ends (PostgreSQL)", () => {
  const { prisma, pool } = createDb(databaseUrl ?? "postgres://127.0.0.1:9/none");
  afterAll(async () => {
    await prisma.$disconnect();
    await pool.end();
  });

  // What a stopping database does to a query that is under way.
  const cut = "select pg_terminate_backend(pg_backend_pid())";

  it("is recognised in a plain query and in a transaction, and the next query works", async () => {
    const plain = await prisma.$queryRawUnsafe(cut).catch((error: unknown) => error);
    const inside = await prisma
      .$transaction((tx) => tx.$queryRawUnsafe(cut))
      .catch((error: unknown) => error);
    expect([plain, inside].map((error) => [isLostDatabaseQuery(error), String(error)])).toEqual([
      [true, expect.any(String)],
      [true, expect.any(String)],
    ]);
    await expect(prisma.$queryRaw`select 1 as one`).resolves.toEqual([{ one: 1 }]);
  });

  it("does not take an ordinary failure for a lost database", async () => {
    const error = await prisma.$queryRaw`select * from no_such_table`.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isLostDatabaseQuery(error)).toBe(false);
  });
});
