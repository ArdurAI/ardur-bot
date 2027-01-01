// @vitest-environment jsdom
import { SpaceLearningConfigSchema } from "@ardurbot/contracts";
import { unknownCapacity } from "@ardurbot/contracts/fleet";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IntegrationSetup from "../app/integration-setup";
import { ComputerLimitsDetails } from "../components/computer-limits-details";
import { FleetStatus } from "../components/fleet-status";
import { HostComputerStatus } from "../components/host-computer-status";
import { RuntimeSettings } from "../components/runtime-settings";
import { LearningCurator } from "./LearningCurator";

const { rpc, replace } = vi.hoisted(() => ({ rpc: vi.fn(), replace: vi.fn() }));
vi.mock("./server-owner", () => ({ useServerOwner: () => true }));
vi.mock("./api", () => ({ rpc }));
vi.mock("expo-router", () => ({ useRouter: () => ({ replace }) }));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("./i18n", () => ({
  dateLocaleForUi: () => "en",
  useI18n: () => ({ t: (text: string) => text }),
}));
vi.mock("./message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("./native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  StyleSheet: { create: (styles: unknown) => styles },
  Switch: (props: {
    accessibilityLabel?: string;
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) =>
    createElement("button", {
      type: "button",
      "aria-label": props.accessibilityLabel,
      onClick: () => props.onValueChange(!props.value),
    }),
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) =>
    createElement("span", { role: accessibilityRole }, children),
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, children),
  Button: ({ title, onPress }: { title: string; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, title),
}));

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  rpc.mockReset().mockResolvedValue({});
  replace.mockClear();
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferNextRpc() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  rpc.mockReturnValueOnce(
    new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    }),
  );
  return { resolve, reject };
}

async function press(label: string) {
  const button = [...node.querySelectorAll("button")].find((b) => b.textContent === label);
  await act(async () => button!.click());
}

async function tick(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

it("does not redirect from a different screen when setup permission arrives late", async () => {
  const setup = deferNextRpc();
  await act(async () => root.render(createElement(IntegrationSetup)));
  expect(rpc).toHaveBeenCalledWith("integrationSetup/get");
  await act(async () => root.render(null));
  await act(async () => setup.resolve({ canConfigure: false }));
  expect(replace).not.toHaveBeenCalled();
});

it("still redirects when the current screen cannot configure integrations", async () => {
  rpc.mockResolvedValueOnce({ canConfigure: false });
  await act(async () => root.render(createElement(IntegrationSetup)));
  expect(replace).toHaveBeenCalledExactlyOnceWith("/integrations");
});

const runtime = {
  kind: "codex-app-server",
  botId: "first",
  onKind: vi.fn(),
  modelKey: "",
  onModel: vi.fn(),
  effort: "",
  onEffort: vi.fn(),
  experimental: true,
  onExperimental: vi.fn(),
} as const;

/** What the server answers about a sign-in that it no longer knows. */
const expired = () => Object.assign(new Error("Sign-in expired."), { code: "NOT_FOUND" });

async function startConnect() {
  rpc.mockResolvedValue({ models: [], signedIn: false });
  await act(async () => root.render(createElement(RuntimeSettings, runtime)));
  const login = deferNextRpc();
  await press("Connect");
  expect(rpc).toHaveBeenLastCalledWith("runtimes/connectCodex");
  return login;
}

it("ignores a sign-in failure after switching runtimes", async () => {
  const login = await startConnect();
  await act(async () =>
    root.render(createElement(RuntimeSettings, { ...runtime, kind: "hermes" })),
  );
  await act(async () => login.reject(new Error("offline")));
  expect(node.querySelector('[role="alert"]')).toBeNull();
});

it.each([
  { stage: "Connect", timing: "after" },
  { stage: "status poll", timing: "before" },
  { stage: "status poll", timing: "after" },
])(
  "keeps the signed-in result when a previous $stage fails $timing Check again finishes",
  async ({ stage, timing }) => {
    let pending = await startConnect();
    if (stage === "status poll") {
      await act(async () => pending.resolve({ loginId: "old" }));
      pending = deferNextRpc();
      await tick(1_000);
    }
    const availability = deferNextRpc();
    await press("Check again");
    const fail = () => act(async () => pending.reject(new Error("offline")));
    if (timing === "before") await fail();
    await act(async () => availability.resolve({ models: [], signedIn: true }));
    if (timing === "after") await fail();
    expect(node.textContent).toContain("Signed in");
    expect(node.querySelector('[role="alert"]')).toBeNull();
  },
);

it.each(["before", "after"])(
  "discards the old login when Connect completes %s the bot changes",
  async (timing) => {
    const login = await startConnect();
    const finish = () => act(async () => login.resolve({ loginId: "old" }));
    if (timing === "before") await finish();
    await act(async () =>
      root.render(createElement(RuntimeSettings, { ...runtime, botId: "next" })),
    );
    if (timing === "after") await finish();
    await tick(1_000);
    expect(rpc).not.toHaveBeenCalledWith("runtimes/connectStatus", { loginId: "old" });
    expect(rpc).toHaveBeenCalledWith("runtimes/cancelConnect", { loginId: "old" });
  },
);

it("keeps polling the newer sign-in if the first Connect finishes last", async () => {
  const older = await startConnect();
  rpc.mockResolvedValueOnce({ loginId: "new" });
  await press("Connect");
  await act(async () => older.resolve({ loginId: "old" }));
  await tick(1_000);
  expect(rpc).toHaveBeenLastCalledWith("runtimes/connectStatus", { loginId: "new" });
  expect(rpc).not.toHaveBeenCalledWith("runtimes/cancelConnect", { loginId: "new" });
});

it("accepts a slow sign-in check while the next one is still in flight", async () => {
  const login = await startConnect();
  await act(async () => login.resolve({ loginId: "current" }));
  const first = deferNextRpc();
  const second = deferNextRpc();
  await tick(2_000);
  rpc.mockResolvedValue({ models: [], signedIn: true });
  await act(async () => first.resolve({ status: "ready" }));
  await act(async () => second.reject(expired()));
  expect(node.textContent).toContain("Signed in");
  expect(node.querySelector('[role="alert"]')).toBeNull();
});

it("keeps the sign-in when a status check is lost, and ends it when the server refuses", async () => {
  const login = await startConnect();
  await act(async () => login.resolve({ loginId: "current" }));
  rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  await tick(1_000);
  expect(node.querySelector('[role="alert"]')).toBeNull();
  expect(rpc).not.toHaveBeenCalledWith("runtimes/cancelConnect", { loginId: "current" });
  rpc.mockRejectedValueOnce(expired());
  await tick(1_000);
  expect(node.querySelector('[role="alert"]')?.textContent).toBe(
    "Sign-in expired. Connect Codex again.",
  );
});

it("does not expire a sign-in when an older status check fails after a newer one", async () => {
  const login = await startConnect();
  await act(async () => login.resolve({ loginId: "current" }));
  const first = deferNextRpc();
  rpc.mockResolvedValueOnce({ status: "pending" });
  await tick(2_000);
  expect(rpc.mock.calls.slice(-2)).toEqual([
    ["runtimes/connectStatus", { loginId: "current" }],
    ["runtimes/connectStatus", { loginId: "current" }],
  ]);
  await act(async () => first.reject(expired()));
  expect(node.querySelector('[role="alert"]')).toBeNull();
  expect(rpc).not.toHaveBeenCalledWith("runtimes/cancelConnect", { loginId: "current" });
});

const computer = { id: "office", name: "Office", capacity: unknownCapacity(), bots: [] };
const report = {
  id: "latest",
  startedAt: "2026-01-01T00:00:00Z",
  completedAt: null,
  status: "running",
  checked: 7,
  staleIds: [],
  flaggedIds: [],
  proposalIds: [],
  durationMs: 100,
  tokens: null,
};

describe.each([
  {
    procedure: "host/status",
    component: createElement(HostComputerStatus),
    interval: 5_000,
    older: { connected: false, configured: true, roots: [] },
    newer: { connected: true, configured: true, roots: [] },
    expected: "Connected",
  },
  {
    procedure: "fleet/list",
    component: createElement(FleetStatus),
    interval: 30_000,
    older: { targets: [{ ...computer, state: "unavailable" }] },
    newer: { targets: [{ ...computer, state: "connected" }] },
    expected: "Connected",
  },
  {
    procedure: "computer/status",
    component: createElement(ComputerLimitsDetails, { bot: { id: "bot", name: "Builder" } }),
    expand: "Builder",
    interval: 30_000,
    older: { executionBoundary: "container" },
    newer: { executionBoundary: "host-account" },
    expected: "Host account",
  },
  {
    procedure: "learning/curator",
    component: createElement(LearningCurator, {
      settings: SpaceLearningConfigSchema.parse({ destination: null }),
      busy: false,
      change: vi.fn(),
    }),
    expand: "Curator",
    interval: 15_000,
    older: { reports: [] },
    newer: { reports: [report] },
    expected: "Checked: 7",
  },
])("$procedure polling", ({ component, expand, procedure, interval, older, newer, expected }) => {
  it("shows a slow result while the next poll is still in flight", async () => {
    const first = deferNextRpc();
    const second = deferNextRpc();
    await act(async () => root.render(component));
    if (expand) await press(expand);
    await tick(interval + 1);
    await act(async () => first.resolve(newer));
    expect(node.textContent).toContain(expected);
    await act(async () => second.resolve(newer));
  });

  it.each(["resolves", "rejects"])("keeps the result if poll one %s last", async (outcome) => {
    const first = deferNextRpc();
    rpc.mockResolvedValueOnce(newer);
    await act(async () => root.render(component));
    if (expand) await press(expand);
    expect(rpc.mock.calls[0]?.[0]).toBe(procedure);
    await tick(interval);
    expect(rpc.mock.calls[1]?.[0]).toBe(procedure);
    expect(node.textContent).toContain(expected);
    const current = node.textContent;
    await act(async () => {
      if (outcome === "resolves") first.resolve(older);
      else first.reject(new Error("offline"));
    });
    expect(node.textContent).toBe(current);
  });
});

it("shows a requested learning check soon, in words and without internal ids", async () => {
  const done = { ...report, status: "completed", staleIds: ["internal-skill-id"] };
  let reports: unknown[] = [];
  rpc.mockImplementation(async (path: string) => (path === "learning/curator" ? { reports } : {}));
  await act(async () =>
    root.render(
      createElement(LearningCurator, {
        settings: SpaceLearningConfigSchema.parse({ destination: null }),
        busy: false,
        change: async (action: () => Promise<unknown>) => void (await action()),
      }),
    ),
  );
  await press("Curator");
  await press("Run now");
  // A busy worker starts the check later than the first look.
  await tick(2000);
  await tick(2000);
  expect(node.textContent).toContain("No checks yet.");
  reports = [done];
  await tick(2000);
  expect(node.textContent).toContain("Completed");
  expect(node.textContent).toContain(new Date(done.startedAt).toLocaleString("en"));
  expect(node.textContent).not.toContain("internal-skill-id");
});

it("saves the consolidation choice while no model is connected", async () => {
  rpc.mockImplementation(async (path: string) =>
    path === "learning/curator" ? { reports: [] } : {},
  );
  const destination = {
    runtimeKind: "pi" as const,
    provider: null,
    modelId: null,
    effort: "medium",
    credentialId: null,
    revision: 0,
  };
  await act(async () =>
    root.render(
      createElement(LearningCurator, {
        settings: SpaceLearningConfigSchema.parse({ destination }),
        busy: false,
        change: async (action: () => Promise<unknown>) => void (await action()),
      }),
    ),
  );
  await press("Curator");
  const choice = node.querySelector<HTMLElement>('[aria-label="Propose consolidation"]');
  await act(async () => choice!.click());
  expect(rpc).toHaveBeenCalledWith(
    "learning/configure",
    expect.objectContaining({ enabled: false, consolidationEnabled: true, reviewerPin: null }),
  );
});
