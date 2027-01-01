import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolClient } from "pg";
import { Pool } from "pg";
import { type Prisma, PrismaClient } from "./generated/prisma/client.js";

export type Db = PrismaClient;

export interface DbClientOptions {
  poolMax?: number;
  applicationName?: string;
  /** Retries a checkout that Postgres refuses with 53300. On unless set to false. */
  connectRetry?: boolean;
  /** Optional SQL event sink for local query measurement. */
  queryLog?: (event: Prisma.QueryEvent) => void;
}

const DEFAULT_POOL_MAX = 4;
const CONNECT_RETRY_ATTEMPTS = 8;

export function createPool(connectionString: string, options: DbClientOptions = {}): Pool {
  const pool = new Pool({
    connectionString,
    max: options.poolMax ?? DEFAULT_POOL_MAX,
    // Fail a checkout instead of queueing forever when Postgres is already at
    // max_connections (53300) or the pool is saturated.
    connectionTimeoutMillis: 10_000,
    // 0 disables idle eviction. Dropping idle clients and reopening them on the
    // next job burst is how a tight Postgres hits 53300; keep what we already have.
    idleTimeoutMillis: 0,
    application_name: options.applicationName,
    keepAlive: true,
  });
  // graphile-worker (and Node itself) require an 'error' listener on a shared
  // pool: an idle-client disconnect is otherwise an unhandled error that kills
  // the process and orphans the TCP sessions until Postgres times them out.
  pool.on("error", () => undefined);
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
  });
  if (options.connectRetry !== false) installConnectRetry(pool);
  return pool;
}

export function createDb(
  connectionString: string,
  options: DbClientOptions = {},
): { prisma: PrismaClient; pool: Pool } {
  const pool = createPool(connectionString, options);
  const adapter = new PrismaPg(pool);
  if (options.queryLog) {
    const prisma = new PrismaClient({
      adapter,
      log: [{ emit: "event", level: "query" }],
    });
    prisma.$on("query", options.queryLog);
    return { prisma, pool };
  }
  return { prisma: new PrismaClient({ adapter }), pool };
}

/**
 * Filing locks only. Same connection settings as the shared pool, with no 53300 retry: a refused
 * checkout returns at once and the filing wait polls again. A filing holds its connection through
 * its host list, create and show, so with two a third space waited on unrelated work. Six lets
 * six spaces in one process file at once. Idle connections stay open, so the api and the worker
 * hold at most twelve between them.
 */
export const FILING_LOCK_POOL_MAX = 6;

export function createFilingLockPool(
  connectionString: string,
  options: DbClientOptions = {},
): Pool {
  return createPool(connectionString, {
    ...options,
    poolMax: FILING_LOCK_POOL_MAX,
    connectRetry: false,
  });
}

/** Looks through causes and aggregate members, because drivers and callers wrap the first error. */
function someCause(
  error: unknown,
  matches: (code: unknown, message: string, name: string) => boolean,
): boolean {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const code = "code" in current ? current.code : undefined;
    const [message, name] =
      current instanceof Error ? [current.message, current.name] : [String(current), ""];
    if (matches(code, message, name)) return true;
    if (current instanceof Error) pending.push(current.cause);
    if (current instanceof AggregateError) {
      for (const member of current.errors) pending.push(member);
    }
  }
  return false;
}

export function isTooManyDatabaseConnections(error: unknown): boolean {
  return someCause(
    error,
    (code, message) =>
      code === "P2037" ||
      code === "53300" ||
      message.includes("Too many database connections opened") ||
      message.includes("sorry, too many clients already"),
  );
}

/** Any server behind the network can be the one that does not answer. */
const NETWORK_CODES: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
]);

const DATABASE_AWAY_CODES: ReadonlySet<unknown> = new Set([
  // Postgres stops, crashed or still starts, and its connection failures.
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08006",
  // Prisma: not reachable, timed out, or closed the connection.
  "P1001",
  "P1002",
  "P1008",
  "P1017",
]);

const DATABASE_AWAY_MESSAGES = [
  // pg and pg-pool give these no code.
  "Connection terminated",
  "timeout exceeded when trying to connect",
  "Client has encountered a connection error and is not queryable",
  // Prisma can keep the text and drop the code.
  "Can't reach database server",
  "terminating connection due to administrator command",
  "the database system is shutting down",
  "the database system is starting up",
];

/**
 * True when the database itself is stopped, restarting or cut off. A model or computer that
 * refuses a connection does not count.
 */
export function isLostDatabaseQuery(error: unknown): boolean {
  return someCause(
    error,
    (code, message, name) =>
      DATABASE_AWAY_CODES.has(code) ||
      DATABASE_AWAY_MESSAGES.some((text) => message.includes(text)) ||
      (name.startsWith("PrismaClient") && NETWORK_CODES.has(code)),
  );
}

/**
 * For an error that can only come from the database: true while it is stopped, restarting or cut
 * off. It can be back at any moment.
 */
export function isDatabaseUnreachable(error: unknown): boolean {
  return someCause(error, (code) => NETWORK_CODES.has(code)) || isLostDatabaseQuery(error);
}

export async function retryOnTooManyConnections<T>(
  operation: () => Promise<T>,
  options: {
    attempts?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? CONNECT_RETRY_ATTEMPTS;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTooManyDatabaseConnections(error) || attempt >= attempts - 1) throw error;
      await sleep(Math.min(5_000, 200 * 2 ** attempt));
    }
  }
}

function installConnectRetry(pool: Pool): void {
  type ConnectCallback = (
    err: Error,
    client: PoolClient,
    done: (release?: boolean) => void,
  ) => void;
  const originalConnect = pool.connect.bind(pool) as {
    (): Promise<PoolClient>;
    (callback: ConnectCallback): void;
  };

  function connect(): Promise<PoolClient>;
  function connect(callback: ConnectCallback): void;
  function connect(callback?: ConnectCallback): Promise<PoolClient> | undefined {
    if (!callback) return retryOnTooManyConnections(() => originalConnect());
    const attempt = (n: number) => {
      originalConnect((err, client, done) => {
        if (err && isTooManyDatabaseConnections(err) && n < CONNECT_RETRY_ATTEMPTS - 1) {
          setTimeout(() => attempt(n + 1), Math.min(5_000, 200 * 2 ** n));
          return;
        }
        callback(err, client, done);
      });
    };
    attempt(0);
  }

  pool.connect = connect as Pool["connect"];
}

export function parsePositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export type { Pool } from "pg";
export * from "./generated/prisma/client.js";
export { Prisma, PrismaClient } from "./generated/prisma/client.js";
