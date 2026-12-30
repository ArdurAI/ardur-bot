// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => ({ bootstrap: vi.fn(), spaces: { list: vi.fn() } }));
let chosen: string | null;
const clearSpaceSelection = vi.hoisted(() => vi.fn());
vi.mock("./rpc", () => ({ rpc, clearSpaceSelection, selectedSpaceId: () => chosen }));

const replace = vi.fn();
const start = async () => (await import("./bootstrap")).takeInitialBootstrap("bot");

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("location", { pathname: "/", replace });
  chosen = "deleted";
  clearSpaceSelection.mockImplementation(() => {
    chosen = null;
  });
  rpc.bootstrap.mockRejectedValue(new Error("Unauthorized"));
  rpc.spaces.list.mockResolvedValue({ spaces: [{ id: "personal" }] });
});

it("forgets a space that was deleted and starts again", async () => {
  await expect(start()).rejects.toThrow("Unauthorized");
  expect(rpc.spaces.list).toHaveBeenCalledWith({}, { context: { spaceId: null } });
  expect(chosen).toBeNull();
  expect(replace).toHaveBeenCalledWith("/app");
});

it.each([
  [
    "the space is still there",
    () => rpc.spaces.list.mockResolvedValue({ spaces: [{ id: chosen }] }),
  ],
  ["the sign-in has ended", () => rpc.spaces.list.mockRejectedValue(new Error("Unauthorized"))],
  ["the browser cannot forget it", () => clearSpaceSelection.mockImplementation(() => undefined)],
])("does not start again when %s", async (_name, set) => {
  set();
  await expect(start()).rejects.toThrow("Unauthorized");
  expect(chosen).toBe("deleted");
  expect(replace).not.toHaveBeenCalled();
});

it("does not ask when no space was chosen or the start worked", async () => {
  chosen = null;
  await expect(start()).rejects.toThrow("Unauthorized");
  chosen = "personal";
  rpc.bootstrap.mockResolvedValue({ me: {} });
  await expect(start()).resolves.toEqual({ me: {} });
  expect(rpc.spaces.list).not.toHaveBeenCalled();
});
