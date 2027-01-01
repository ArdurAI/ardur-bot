import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { withComputerAdmission } from "./terminal-ownership.js";

describe("shared command and takeover admission", () => {
  it("serializes takeover against a simultaneous dedicated command", async () => {
    let locked = false,
      lease: string | null = null;
    const claims: Array<{ id: string; kind: string }> = [];
    const computerAdmission = {
      findFirst: async ({ where }: { where: { kind?: string } }) =>
        claims.find((c) => !where.kind || c.kind === where.kind) ?? null,
      create: async ({ data }: { data: { id: string; kind: string } }) => {
        claims.push(data);
      },
      deleteMany: async ({ where }: { where: { id?: string } }) => {
        if (where.id)
          claims.splice(
            claims.findIndex((c) => c.id === where.id),
            1,
          );
      },
    };
    const prisma = {
      computerAdmission,
      $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        let owned = false;
        try {
          return await work({
            computerAdmission,
            $queryRaw: async () => {
              owned = !locked;
              if (owned) locked = true;
              return [{ acquired: owned }];
            },
            computer: {
              findUniqueOrThrow: async () => ({ scope: "dedicated", controlLeaseId: lease }),
            },
          });
        } finally {
          if (owned) locked = false;
        }
      },
    } as unknown as PrismaClient;
    let release = () => {};
    const command = withComputerAdmission(
      prisma,
      "computer",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await expect(
      withComputerAdmission(
        prisma,
        "computer",
        async () => {
          lease = "human";
        },
        true,
      ),
    ).rejects.toThrow("busy");
    release();
    await command;
    await withComputerAdmission(
      prisma,
      "computer",
      async () => {
        lease = "human";
      },
      true,
    );
    const execute = vi.fn(async () => {});
    await expect(withComputerAdmission(prisma, "computer", execute)).rejects.toThrow("person");
    expect(execute).not.toHaveBeenCalled();
  });
  it("keeps expired control blocked until provider cleanup clears the lease", async () => {
    const prisma = {
      $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
        work({
          $queryRaw: async () => [{ acquired: true }],
          computer: {
            findUniqueOrThrow: async () => ({
              controlLeaseId: "expired",
              controlLeaseExpiresAt: new Date(0),
            }),
          },
        }),
    } as unknown as PrismaClient;
    await expect(withComputerAdmission(prisma, "computer", async () => {})).rejects.toThrow(
      "person",
    );
  });
  it("keeps the result and frees the computer later when the database is away", async () => {
    vi.useFakeTimers();
    try {
      const deleteMany = vi.fn(async (_input: unknown) => ({ count: 1 }));
      const prisma = {
        computerAdmission: { deleteMany },
        $transaction: async () => {},
      } as unknown as PrismaClient;
      deleteMany.mockRejectedValueOnce(new Error("Connection closed"));
      await expect(withComputerAdmission(prisma, "computer", async () => "done")).resolves.toBe(
        "done",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deleteMany).toHaveBeenCalledTimes(2);
      expect(deleteMany.mock.calls[1]).toEqual(deleteMany.mock.calls[0]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deleteMany).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("renews the reservation while a command runs, and keeps it short", async () => {
    vi.useFakeTimers();
    try {
      let reserved = 0;
      const save = ({ data }: { data: { expiresAt: Date } }) => {
        reserved = data.expiresAt.getTime();
      };
      const computerAdmission = {
        findFirst: async () => null,
        deleteMany: vi.fn(async () => ({ count: 1 })),
        create: async (input: { data: { expiresAt: Date } }) => save(input),
        updateMany: vi.fn(async (input: { data: { expiresAt: Date } }) => save(input)),
      };
      const prisma = {
        computerAdmission,
        $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
          work({
            computerAdmission,
            $queryRaw: async () => [{ acquired: true }],
            computer: { findUniqueOrThrow: async () => ({ controlLeaseId: null }) },
          }),
      } as unknown as PrismaClient;
      let finish = () => {};
      const work = () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        });
      const command = withComputerAdmission(prisma, "computer", work);
      await vi.advanceTimersByTimeAsync(0);
      expect(reserved - Date.now()).toBe(5 * 60_000);

      computerAdmission.updateMany.mockRejectedValueOnce(new Error("Connection closed"));
      for (let minute = 0; minute < 20; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reserved).toBeGreaterThan(Date.now());
      }
      finish();
      await command;
      const renewals = computerAdmission.updateMany.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(computerAdmission.updateMany).toHaveBeenCalledTimes(renewals);

      void withComputerAdmission(prisma, "computer", () => new Promise(() => {}));
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(reserved).toBeGreaterThan(Date.now());
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(reserved).toBeLessThan(Date.now());
    } finally {
      vi.useRealTimers();
    }
  });
  it("removes a reservation whose answer got lost", async () => {
    const deleteMany = vi.fn(async (_input: { where: { id: string } }) => ({ count: 1 }));
    const prisma = {
      computerAdmission: { deleteMany },
      $transaction: async () => {
        throw new Error("Connection closed");
      },
    } as unknown as PrismaClient;
    const work = vi.fn(async () => {});
    await expect(withComputerAdmission(prisma, "computer", work)).rejects.toThrow("closed");
    expect(work).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledOnce();
  });
});
