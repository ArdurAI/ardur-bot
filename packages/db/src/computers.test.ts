import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "./client.js";
import { adoptComputersWithoutProvider } from "./computers.js";

function fixture() {
  const updateMany = vi.fn(async () => ({ count: 2 }));
  return { updateMany, prisma: { computer: { updateMany } } as unknown as PrismaClient };
}

describe("computers saved while the deployment had no provider", () => {
  it("gives never-started computers the provider the deployment has now", async () => {
    const f = fixture();
    expect(await adoptComputersWithoutProvider(f.prisma, "docker")).toBe(2);
    expect(f.updateMany).toHaveBeenCalledWith({
      where: { kind: "none", connectionId: null, providerRef: null },
      data: { kind: "docker" },
    });
  });

  it.each(["none", "desktop"])("changes nothing while the provider is %s", async (provider) => {
    const f = fixture();
    expect(await adoptComputersWithoutProvider(f.prisma, provider)).toBe(0);
    expect(f.updateMany).not.toHaveBeenCalled();
  });
});
