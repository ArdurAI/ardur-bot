import type * as Adapters from "@ardurbot/adapters";
import { ComputerAdmissionError, withComputerAdmission } from "@ardurbot/adapters";
import type { Actor } from "@ardurbot/contracts";
import type { PrismaClient } from "@ardurbot/db";
import { describe, expect, it, vi } from "vitest";
import { guardComputerTakeover } from "./terminal-takeover.js";

vi.mock("@ardurbot/adapters", async (original) => ({
  ...(await original<typeof Adapters>()),
  withComputerAdmission: vi.fn(async (_db, _computer, work) => work()),
}));
const request = {
  context: { actor: { userId: "user", spaceId: "space", role: "owner" } as Actor },
  input: { botId: "bot" },
};
describe("screen and terminal takeover", () => {
  it("reports busy admission as a conflict without entering the takeover handler", async () => {
    const db = {
      bot: { findFirst: async () => ({ id: "bot", computer: { id: "computer" } }) },
    } as unknown as PrismaClient;
    const handler = vi.fn();
    vi.mocked(withComputerAdmission).mockRejectedValueOnce(
      new ComputerAdmissionError("The computer is busy; try again."),
    );
    await expect(guardComputerTakeover(db, handler)(request)).rejects.toMatchObject({
      code: "CONFLICT",
      status: 409,
    });
    expect(handler).not.toHaveBeenCalled();
  });
  it("preserves unexpected admission errors", async () => {
    const db = {
      bot: { findFirst: async () => ({ id: "bot", computer: { id: "computer" } }) },
    } as unknown as PrismaClient;
    const error = new Error("Database unavailable");
    vi.mocked(withComputerAdmission).mockRejectedValueOnce(error);
    await expect(guardComputerTakeover(db, vi.fn())(request)).rejects.toBe(error);
  });
  it.each(["running", "leased", "queued"])(
    "refuses a selected %s bot even on a dedicated computer",
    async (status) => {
      const db = {
        bot: {
          findFirst: async () => ({ id: "bot", computer: { id: "computer", scope: "dedicated" } }),
        },
        run: { findFirst: async () => ({ status }) },
      } as unknown as PrismaClient;
      const handler = vi.fn(async () => ({}));
      await expect(guardComputerTakeover(db, handler)(request)).rejects.toThrow("working");
      expect(handler).not.toHaveBeenCalled();
    },
  );
  it.each(["booting", "suspending"])(
    "waits before the admission while another turn marks the computer as %s",
    async (state) => {
      const computer = { id: "computer", providerRef: "box", state };
      const db = {
        bot: { findFirst: async () => ({ id: "bot", computer: { ...computer } }) },
        run: { findFirst: async () => null },
      } as unknown as PrismaClient;
      vi.mocked(withComputerAdmission).mockClear();
      const handler = vi.fn(async () => computer.state);
      setTimeout(() => {
        expect(withComputerAdmission).not.toHaveBeenCalled();
        computer.state = "running";
      }, 50);
      await expect(guardComputerTakeover(db, handler)(request)).resolves.toBe("running");
    },
  );
  it("does not wait for a computer that was not started yet", async () => {
    const findFirst = vi.fn(async () => ({
      id: "bot",
      computer: { id: "computer", providerRef: null, state: "booting" },
    }));
    const db = {
      bot: { findFirst },
      run: { findFirst: async () => null },
    } as unknown as PrismaClient;
    await guardComputerTakeover(db, vi.fn())(request);
    expect(findFirst).toHaveBeenCalledOnce();
  });
  it("allows the selected bot explicit takeover request", async () => {
    const db = {
      bot: { findFirst: async () => ({ id: "bot", computer: { id: "computer" } }) },
      run: { findFirst: async () => ({ status: "waiting_takeover" }) },
    } as unknown as PrismaClient;
    const handler = vi.fn(async () => ({ leaseId: "lease" }));
    await expect(guardComputerTakeover(db, handler)(request)).resolves.toEqual({
      leaseId: "lease",
    });
  });
});
