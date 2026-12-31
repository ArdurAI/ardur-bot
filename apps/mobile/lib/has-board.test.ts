import { beforeEach, expect, it, vi } from "vitest";
import { rpc } from "./api";
import { hasPairedDevice } from "./dispatch";
import { hasBoard } from "./has-board";

vi.mock("./api", () => ({ rpc: vi.fn() }));
vi.mock("./dispatch", () => ({ hasPairedDevice: vi.fn() }));
beforeEach(() => vi.mocked(hasPairedDevice).mockResolvedValue(false));

it.each([true, false])("asks the server who a signed-in person is: owner %s", async (owner) => {
  vi.mocked(rpc).mockResolvedValue({ isDeploymentOwner: owner });
  expect(await hasBoard()).toBe(owner);
});

it("keeps the board on a paired phone, which has no signed-in person", async () => {
  vi.mocked(hasPairedDevice).mockResolvedValue(true);
  vi.mocked(rpc).mockRejectedValue(new Error("no account"));
  expect(await hasBoard()).toBe(true);
});

it("keeps the board while the server does not answer", async () => {
  vi.mocked(rpc).mockRejectedValue(new Error("offline"));
  expect(await hasBoard()).toBe(true);
});
