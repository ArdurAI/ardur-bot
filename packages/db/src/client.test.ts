import { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDb,
  createFilingLockPool,
  createPool,
  isDatabaseUnreachable,
  isLostDatabaseQuery,
  isTooManyDatabaseConnections,
  parsePositiveInteger,
  retryOnTooManyConnections,
} from "./client.js";

const pools: Array<{ end: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe("createDb", () => {
  it("caps the pg pool and swallows idle-client errors so they cannot crash the process", () => {
    const { pool } = createDb("postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot", {
      poolMax: 3,
      applicationName: "ardurbot-test",
    });
    pools.push(pool);

    expect(pool.options.max).toBe(3);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("ardurbot-test");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(pool.listenerCount("connect")).toBeGreaterThan(0);

    expect(() => pool.emit("error", new Error("idle client lost"))).not.toThrow();
  });

  it("defaults to a four-connection pool", () => {
    const { pool } = createDb("postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot");
    pools.push(pool);
    expect(pool.options.max).toBe(4);
  });
});

describe("createFilingLockPool", () => {
  it("uses six connections and the same checkout settings as the shared pool", () => {
    const pool = createFilingLockPool("postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot", {
      applicationName: "ardurbot-filing-lock",
    });
    pools.push(pool);
    expect(pool.options.max).toBe(6);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("ardurbot-filing-lock");
  });
});

describe("createFilingLockPool connect", () => {
  it("fails a checkout on 53300 at once so the filing wait decides, while the shared pool backs off", async () => {
    vi.useFakeTimers();
    const full = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
    const connect = vi.spyOn(Pool.prototype, "connect").mockImplementation((async () => {
      throw full;
    }) as never);
    try {
      const url = "postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot";
      const lock = createFilingLockPool(url);
      const shared = createPool(url);
      pools.push(lock, shared);
      const outcome = (pool: { connect: () => Promise<unknown> }) => {
        const state = { settled: false, error: undefined as unknown };
        pool.connect().then(
          () => {
            state.settled = true;
          },
          (error: unknown) => {
            state.settled = true;
            state.error = error;
          },
        );
        return state;
      };
      const locked = outcome(lock);
      await vi.advanceTimersByTimeAsync(0);
      expect(locked).toEqual({ settled: true, error: full });
      expect(connect).toHaveBeenCalledTimes(1);
      const waited = outcome(shared);
      await vi.advanceTimersByTimeAsync(0);
      expect(waited.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(waited).toEqual({ settled: true, error: full });
      expect(connect).toHaveBeenCalledTimes(9);
    } finally {
      connect.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("parsePositiveInteger", () => {
  it("falls back when the value is missing, zero, or not an integer", () => {
    expect(parsePositiveInteger(undefined, 8)).toBe(8);
    expect(parsePositiveInteger("0", 8)).toBe(8);
    expect(parsePositiveInteger("nope", 8)).toBe(8);
    expect(parsePositiveInteger("6", 8)).toBe(6);
  });
});

describe("isTooManyDatabaseConnections", () => {
  it("recognises Prisma P2037 and Postgres 53300", () => {
    expect(isTooManyDatabaseConnections({ code: "P2037" })).toBe(true);
    expect(isTooManyDatabaseConnections({ code: "53300" })).toBe(true);
    expect(
      isTooManyDatabaseConnections(
        new Error("Too many database connections opened: sorry, too many clients already"),
      ),
    ).toBe(true);
    expect(isTooManyDatabaseConnections(new Error("relation does not exist"))).toBe(false);
    expect(isTooManyDatabaseConnections(undefined)).toBe(false);
  });

  it("walks a nested cause, matching the pg-pool unhandledRejection shape", () => {
    const root = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
    expect(isTooManyDatabaseConnections(new Error("pool.connect failed", { cause: root }))).toBe(
      true,
    );
  });

  it.each([
    { code: "P2037" },
    { code: "53300" },
    new Error("Too many database connections opened"),
    new Error("sorry, too many clients already"),
  ])("finds capacity errors inside nested aggregate members (%s)", (error) => {
    const failure = new AggregateError([
      new Error("provision failed"),
      new Error("record failed", { cause: new AggregateError([error]) }),
    ]);
    expect(isTooManyDatabaseConnections(new Error("setup", { cause: failure }))).toBe(true);
  });

  it("skips cycles without skipping other aggregate members", () => {
    const failure = new AggregateError([]);
    failure.errors.push(new Error("rollback", { cause: failure }), failure);
    expect(isTooManyDatabaseConnections(failure)).toBe(false);
    failure.errors.unshift({ code: "53300" });
    expect(isTooManyDatabaseConnections(failure)).toBe(true);
  });
});

describe("isDatabaseUnreachable", () => {
  const coded = (code: string) => Object.assign(new Error("failed"), { code });

  it.each([
    coded("ENOTFOUND"),
    coded("ECONNREFUSED"),
    coded("57P01"),
    coded("57P03"),
    coded("P1001"),
    new Error("Connection terminated unexpectedly"),
    new Error("timeout exceeded when trying to connect"),
    new Error("Client has encountered a connection error and is not queryable"),
    new Error("checkout failed", { cause: coded("ECONNREFUSED") }),
    new AggregateError([new Error("first"), coded("ECONNRESET")]),
  ])("recognises a database that is away (%s)", (error) => {
    expect(isDatabaseUnreachable(error)).toBe(true);
  });

  it("leaves every other failure alone", () => {
    expect(isDatabaseUnreachable(new Error("relation does not exist"))).toBe(false);
    expect(isDatabaseUnreachable(coded("23505"))).toBe(false);
    expect(isDatabaseUnreachable(coded("53300"))).toBe(false);
    expect(isDatabaseUnreachable(undefined)).toBe(false);
  });
});

describe("isLostDatabaseQuery", () => {
  it("recognises a real query to a port where nothing listens", async () => {
    const { prisma, pool } = createDb("postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot");
    pools.push(pool);
    const plain = await prisma.run.findFirst().catch((error: unknown) => error);
    const inside = await prisma
      .$transaction((tx) => tx.run.findFirst())
      .catch((error: unknown) => error);
    expect([plain, inside].map(isLostDatabaseQuery)).toEqual([true, true]);
    await prisma.$disconnect();
  });

  it("does not mistake a model or a computer that refuses a connection for the database", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    expect(isLostDatabaseQuery(new Error("fetch failed", { cause: refused }))).toBe(false);
    expect(isDatabaseUnreachable(refused)).toBe(true);
  });
});

describe("retryOnTooManyConnections", () => {
  it("retries 53300 and returns the first success", async () => {
    const sleep = vi.fn(async () => undefined);
    let attempts = 0;
    const result = await retryOnTooManyConnections(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
        }
        return "ok";
      },
      { sleep },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("does not retry unrelated failures", async () => {
    const error = new Error("relation does not exist");
    await expect(
      retryOnTooManyConnections(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("createPool", () => {
  it("builds a bounded pool with connect-retry and idle-error listeners", () => {
    const pool = createPool("postgres://ardurbot:ardurbot@127.0.0.1:9/ardurbot", {
      poolMax: 2,
      applicationName: "ardurbot-pool-test",
    });
    pools.push(pool);
    expect(pool.options.max).toBe(2);
    expect(pool.options.connectionTimeoutMillis).toBe(10_000);
    expect(pool.options.idleTimeoutMillis).toBe(0);
    expect(pool.options.application_name).toBe("ardurbot-pool-test");
    expect(pool.listenerCount("error")).toBeGreaterThan(0);
    expect(pool.listenerCount("connect")).toBeGreaterThan(0);
    expect(() => pool.emit("error", new Error("idle client lost"))).not.toThrow();
  });
});
