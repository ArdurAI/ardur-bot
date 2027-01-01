// @vitest-environment jsdom
import type { ComputerStatus, ComputerUpdate } from "@ardurbot/contracts";
import {
  COMPUTER_BOUNDARY_MESSAGES,
  COMPUTER_KINDS,
  COMPUTER_STATES,
  computerRuntimeSummary,
} from "@ardurbot/contracts";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const request = vi.hoisted(() => vi.fn());
const releaseInterrupted = vi.hoisted(() => vi.fn(async (_id: string) => {}));
const person = vi.hoisted(() => ({ owner: true }));
vi.mock("./server-owner", () => ({ useServerOwner: () => person.owner }));
vi.mock("./computer-updates", () => ({ computerUpdates: { releaseInterrupted } }));
vi.mock("./api", () => ({ rpc: request }));
vi.mock("./i18n", () => ({
  useI18n: () => ({
    t: (text: string, values?: Record<string, string>) =>
      text.replace(/\{(\w+)\}/g, (match, key) => values?.[key] ?? match),
  }),
}));
vi.mock("./focus-prompt", () => ({ allowFocusPrompt: vi.fn(), scheduleFocusPrompt: vi.fn() }));
vi.mock("./native", () => ({
  useMobileTokens: () => ({ foreground: "black", mutedForeground: "gray", destructive: "red" }),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles },
  Alert: { alert: vi.fn() },
  View: ({ children, testID }: { children: ReactNode; testID?: string }) =>
    createElement("div", { "data-testid": testID }, children),
  ScrollView: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Text: ({ children, accessibilityRole }: { children: ReactNode; accessibilityRole?: string }) =>
    createElement("span", { role: accessibilityRole }, children),
  TextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value: string;
    onChangeText: (text: string) => void;
    placeholder: string;
  }) =>
    createElement("input", {
      value,
      placeholder,
      onChange: (event: { target: { value: string } }) => onChangeText(event.target.value),
    }),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityState,
  }: {
    children: ReactNode;
    onPress: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
  }) =>
    createElement(
      "button",
      {
        type: "button",
        onClick: onPress,
        disabled,
        "aria-label": accessibilityLabel,
        "aria-pressed": accessibilityState?.selected,
      },
      children,
    ),
}));

import NewBot from "../app/new";
import { ComputerLocationPicker } from "../components/computer-location-picker";
import { ComputerModePicker } from "../components/computer-mode-picker";
import { BotRuntimeSettings, RuntimeSummary } from "../components/runtime-summary";

const status = {
  botId: "bot",
  kind: "desktop",
  mode: "dedicated",
  state: "stopped",
} as ComputerStatus;
it.each(["host", "sandbox"] as const)(
  "preselects the same %s location on phone with equal structure",
  async (value) => {
    await act(async () =>
      root.render(
        createElement(ComputerLocationPicker, {
          value,
          hostAvailable: true,
          sandboxAvailable: true,
          onChange: vi.fn(),
        }),
      ),
    );
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons).toHaveLength(2);
    expect(buttons.map((button) => button.childElementCount)).toEqual([2, 2]);
    expect(buttons.map((button) => button.getAttribute("aria-pressed"))).toEqual(
      value === "host" ? ["true", "false"] : ["false", "true"],
    );
  },
);
it.each(["container", "hosted", "test", "account"] as const)(
  "uses the existing %s Sandbox consequence on phone",
  async (sandboxBoundary) => {
    await act(async () =>
      root.render(
        createElement(ComputerLocationPicker, {
          value: "sandbox",
          hostAvailable: true,
          sandboxAvailable: true,
          sandboxBoundary,
          onChange: vi.fn(),
        }),
      ),
    );
    const sandbox = container.querySelector('[aria-label="Sandbox"]')!;
    expect(sandbox.textContent).toContain(COMPUTER_BOUNDARY_MESSAGES[sandboxBoundary]);
    if (sandboxBoundary !== "container")
      expect(sandbox.textContent).not.toContain(COMPUTER_BOUNDARY_MESSAGES.container);
  },
);
it("the phone create screen offers the server's own computer to its owner only", async () => {
  person.owner = false;
  request.mockImplementation(async (procedure) =>
    procedure === "computer/creationOptions"
      ? {
          defaultLocation: "sandbox",
          hostAvailable: false,
          sandboxAvailable: true,
          container: null,
          team: null,
        }
      : [],
  );
  await act(async () => root.render(createElement(NewBot)));
  expect(container.querySelector('[aria-label="Sandbox"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="This computer"]')).toBeNull();
});
it("the phone create screen leaves out a computer that bots on this server cannot use", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/creationOptions"
      ? {
          defaultLocation: "sandbox",
          hostAvailable: false,
          hostSupported: false,
          sandboxAvailable: true,
          container: null,
          team: null,
        }
      : [],
  );
  await act(async () => root.render(createElement(NewBot)));
  expect(container.querySelector('[aria-label="Sandbox"]')).not.toBeNull();
  expect(container.querySelector('[aria-label="This computer"]')).toBeNull();
});
it.each(["hosted", "test"] as const)(
  "the phone create screen forwards the %s deployment boundary",
  async (sandboxBoundary) => {
    request.mockImplementation(async (procedure) =>
      procedure === "computer/creationOptions"
        ? {
            defaultLocation: "sandbox",
            hostAvailable: false,
            sandboxAvailable: true,
            sandboxBoundary,
            container: null,
            team: null,
          }
        : [],
    );
    await act(async () => root.render(createElement(NewBot)));
    expect(container.querySelector('[aria-label="Sandbox"]')?.textContent).toContain(
      COMPUTER_BOUNDARY_MESSAGES[sandboxBoundary],
    );
  },
);
it.each(["codex-app-server", "claude-code", "antigravity", "hermes"] as const)(
  "disables Sandbox for the phone's %s runtime",
  async (runtimeKind) => {
    await act(async () =>
      root.render(
        createElement(ComputerLocationPicker, {
          value: "host",
          hostAvailable: true,
          sandboxAvailable: true,
          runtimeKind,
          onChange: vi.fn(),
        }),
      ),
    );
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Sandbox"]')?.disabled).toBe(
      true,
    );
    expect(
      container.querySelector<HTMLButtonElement>('[aria-label="This computer"]')?.disabled,
    ).toBe(false);
    expect(container.textContent).toContain("Other locations are unavailable for");
    expect(container.textContent).not.toContain("{runtime}");
  },
);
it("keeps the unavailable host visible with its reason on phone", async () => {
  await act(async () =>
    root.render(
      createElement(ComputerLocationPicker, {
        value: "sandbox",
        hostAvailable: false,
        sandboxAvailable: true,
        onChange: vi.fn(),
      }),
    ),
  );
  expect(container.querySelector<HTMLButtonElement>('[aria-label="This computer"]')?.disabled).toBe(
    true,
  );
  expect(container.textContent).toContain("Connect the host service to choose This computer.");
});
it("points a saved runtime/location mismatch to desktop rather than moving on phone", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/status" ? { ...status, kind: "docker" } : [],
  );
  await act(async () =>
    root.render(
      createElement(BotRuntimeSettings, { botId: "bot", mode: "dedicated", runtimeKind: "hermes" }),
    ),
  );
  const repair = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Move to This computer",
  )!;
  await act(async () => repair.click());
  expect(Alert.alert).toHaveBeenCalledWith("Move to This computer", "Change location on desktop.");
  expect(request.mock.calls.some((call) => call[0] === "computer/configure")).toBe(false);
});
it("does not offer the owner a move that this server can never make", async () => {
  request.mockImplementation(async (procedure) => {
    if (procedure === "me") return { hostSupported: false };
    return procedure === "computer/status" ? { ...status, kind: "docker" } : [];
  });
  await act(async () =>
    root.render(
      createElement(BotRuntimeSettings, { botId: "bot", mode: "dedicated", runtimeKind: "hermes" }),
    ),
  );
  expect(container.textContent).toContain("Bots on this server cannot work on your computer.");
  expect(container.textContent).not.toContain("Move to This computer");
});
it("does not send others to a change of location that only the owner can make", async () => {
  person.owner = false;
  request.mockImplementation(async (procedure) =>
    procedure === "computer/status" ? { ...status, kind: "docker" } : [],
  );
  await act(async () =>
    root.render(
      createElement(BotRuntimeSettings, { botId: "bot", mode: "dedicated", runtimeKind: "hermes" }),
    ),
  );
  expect(container.textContent).toContain(
    "Only the owner of this server can use its own computer. Choose another runtime.",
  );
  expect(container.querySelector("button")).toBeNull();
});
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  request.mockReset();
  releaseInterrupted.mockClear();
  vi.mocked(Alert.alert).mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  person.owner = true;
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
it.each(Object.keys(COMPUTER_KINDS) as ComputerStatus["kind"][])(
  "renders the same execution facts as web for %s",
  async (kind) => {
    const current = { ...status, kind };
    await act(async () => root.render(createElement(RuntimeSummary, { status: current })));
    const facts = computerRuntimeSummary(current)!;
    expect(container.textContent).toContain(facts.location);
    expect(container.textContent).toContain(facts.reach);
    expect(container.textContent).toContain(facts.sharing);
    await act(async () =>
      root.render(createElement(RuntimeSummary, { status: current, mode: "team" })),
    );
    expect(container.textContent).toContain("Bots share files and installed tools");
  },
);
it.each([
  ["team", "Shared with team", "Bots share files and installed tools"],
  ["dedicated", "Only this bot", null],
] as const)("shows only the %s choice's sharing facts", async (mode, label, warning) => {
  await act(async () =>
    root.render(createElement(ComputerModePicker, { value: mode, onChange: vi.fn() })),
  );
  expect(container.textContent).toContain(label);
  if (warning) expect(container.textContent).toContain(warning);
  else expect(container.textContent).not.toContain("Bots share files and installed tools");
});
it("reads the saved pin without booting or changing the computer", async () => {
  request.mockImplementation(async (procedure) => (procedure === "computer/status" ? status : []));
  await act(async () =>
    root.render(createElement(BotRuntimeSettings, { botId: "bot", mode: "dedicated" }, null)),
  );
  expect(container.textContent).toContain("Where this bot runs");
  expect(container.textContent).toContain("Runs as you; can use your files and signed-in tools");
  expect(request.mock.calls.map((call) => call[0])).toEqual([
    "computer/status",
    "computer/connections",
    "computer/updates",
  ]);
});
it("shows the location, sharing choice and consequence once in bot settings", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/status" ? { ...status, mode: "team" } : [],
  );
  await act(async () =>
    root.render(
      createElement(
        BotRuntimeSettings,
        { botId: "bot", mode: "team" },
        createElement(ComputerModePicker, {
          value: "team",
          onChange: vi.fn(),
          showConsequence: false,
        }),
      ),
    ),
  );
  for (const fact of [
    "This computer",
    "Runs as you; can use your files and signed-in tools",
    "Shared with team",
    "Bots share files and installed tools",
    "Stopped",
  ]) {
    expect(container.textContent?.split(fact).length).toBe(2);
  }
});

it.each(Object.entries(COMPUTER_STATES))(
  "renders the shared phrase for %s on phone",
  async (state, label) => {
    await act(async () =>
      root.render(
        createElement(RuntimeSummary, {
          status: { ...status, state: state as ComputerStatus["state"] },
        }),
      ),
    );
    expect(container.textContent).toContain(label);
  },
);

it.each([true, false])(
  "offers confirmed release on phone only when permitted: %s",
  async (canReleaseReservation) => {
    const update: ComputerUpdate = {
      id: "interrupted",
      botId: "other",
      computerId: "computer",
      name: "Builder",
      mode: "team",
      action: "update",
      stage: "saving",
      status: "interrupted",
      canReleaseReservation,
    };
    request.mockImplementation(async (procedure) =>
      procedure === "computer/status"
        ? { ...status, computerId: "computer", state: "suspending" }
        : procedure === "computer/updates"
          ? [update]
          : [],
    );
    await act(async () =>
      root.render(createElement(BotRuntimeSettings, { botId: "bot", mode: "dedicated" })),
    );
    expect(container.textContent).toContain("Saving your workspace");
    expect(container.textContent).not.toContain("Starting");
    expect(container.textContent).toContain("The last update was interrupted.");
    const button = [...container.querySelectorAll("button")].find(
      (entry) => entry.textContent === "Release computer",
    );
    expect(Boolean(button)).toBe(canReleaseReservation);
    if (!button) return;
    await act(async () => button.click());
    expect(Alert.alert).toHaveBeenCalledWith(
      "Release interrupted computer?",
      "Make sure nothing is still running on this computer.",
      expect.any(Array),
    );
    expect(releaseInterrupted).not.toHaveBeenCalled();
    await act(async () => vi.mocked(Alert.alert).mock.calls[0]![2]![1]!.onPress!());
    expect(releaseInterrupted).toHaveBeenCalledExactlyOnceWith("interrupted");
  },
);

it("fails closed for an unknown kind", async () => {
  await act(async () =>
    root.render(
      createElement(RuntimeSummary, {
        status: { ...status, kind: "vm" as ComputerStatus["kind"] },
      }),
    ),
  );
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Choose a supported connection",
  );
});
it.each(["docker", "podman", "kubernetes", "ssh"] as const)(
  "describes a legacy desktop row by its %s connection on phone",
  async (engine) => {
    await act(async () =>
      root.render(
        createElement(RuntimeSummary, {
          status: { ...status, connectionId: "saved", mode: "team" },
          locationName: "Saved connection",
          connectionSettings: { engine },
        }),
      ),
    );
    expect(container.textContent).toContain(engine === "ssh" ? "Remote computer" : "Container");
    expect(container.textContent).toContain("Saved connection");
    expect(container.textContent).not.toContain("Runs as you");
  },
);
async function enterName() {
  const input = container.querySelector<HTMLInputElement>('input[placeholder="Name this bot"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "Builder",
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const createButton = () =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Create",
  )!;
it.each(["host", "sandbox"] as const)(
  "follows the Team %s before submit on phone",
  async (location) => {
    request.mockImplementation(async (procedure) =>
      procedure === "computer/creationOptions"
        ? {
            defaultLocation: location === "host" ? "sandbox" : "host",
            hostAvailable: true,
            container: { connectionId: null },
            sandboxAvailable: true,
            team: { location, connectionId: location === "sandbox" ? "saved" : null },
          }
        : procedure === "bots/create"
          ? { id: "new-bot", name: "Builder" }
          : [],
    );
    await act(async () => root.render(createElement(NewBot)));
    const team = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Shared with team",
    )!;
    await act(async () => team.click());
    const selected = location === "host" ? "This computer" : "Sandbox";
    const other = location === "host" ? "Sandbox" : "This computer";
    expect(
      container.querySelector(`[aria-label="${selected}"]`)?.getAttribute("aria-pressed"),
    ).toBe("true");
    expect(container.querySelector<HTMLButtonElement>(`[aria-label="${other}"]`)?.disabled).toBe(
      true,
    );
    expect(
      container.querySelector(`[aria-label="${other}"]`)?.parentElement?.textContent,
    ).toContain("Choose Only this bot to use a different location from the Team computer.");
    await enterName();
    expect(createButton().disabled).toBe(false);
    await act(async () => createButton().click());
    const input = request.mock.calls.find((call) => call[0] === "bots/create")?.[1];
    expect(input).toMatchObject({ computerMode: "team", computerLocation: location });
    if (location === "sandbox") expect(input.isolatedComputer).toEqual({ connectionId: "saved" });
    const dedicated = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Only this bot",
    )!;
    await act(async () => dedicated.click());
    expect(container.querySelector<HTMLButtonElement>(`[aria-label="${other}"]`)?.disabled).toBe(
      false,
    );
  },
);
it("keeps the server-selected sandbox independent from sharing on phone", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/creationOptions"
      ? {
          defaultLocation: "sandbox",
          hostAvailable: false,
          sandboxAvailable: true,
          container: { connectionId: "saved" },
        }
      : procedure === "computer/connections"
        ? [{ id: "saved", name: "Team engine", settings: { engine: "docker" } }]
        : procedure === "computer/list"
          ? [{ status: { kind: "desktop", connectionId: "saved", mode: "team" } }]
          : [],
  );
  await act(async () => root.render(createElement(NewBot)));
  const team = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Shared with team",
  )!;
  await act(async () => team.click());
  expect(container.querySelector('[aria-label="Sandbox"]')?.getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(container.querySelector<HTMLButtonElement>('[aria-label="This computer"]')?.disabled).toBe(
    true,
  );
  expect(request.mock.calls.some((call) => call[0] === "bots/create")).toBe(false);
});
it.each(["team", "dedicated"] as const)(
  "creates on the non-container deployment sandbox with %s sharing on phone",
  async (mode) => {
    request.mockImplementation(async (procedure) =>
      procedure === "computer/creationOptions"
        ? {
            defaultLocation: "sandbox",
            hostAvailable: false,
            sandboxAvailable: true,
            container: null,
            team: { location: "sandbox", connectionId: null },
          }
        : procedure === "bots/create"
          ? { id: "new-bot", name: "Builder" }
          : [],
    );
    await act(async () => root.render(createElement(NewBot)));
    if (mode === "team")
      await act(async () =>
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === "Shared with team")!
          .click(),
      );
    await enterName();
    expect(createButton().disabled).toBe(false);
    expect(container.textContent).not.toContain("Set up a container for isolated work.");
    await act(async () => createButton().click());
    const input = request.mock.calls.find((call) => call[0] === "bots/create")?.[1];
    expect(input).toMatchObject({ computerMode: mode, computerLocation: "sandbox" });
    expect(input).not.toHaveProperty("isolatedComputer");
  },
);
it("offers setup for new isolated work when no container is configured", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/creationOptions"
      ? {
          defaultLocation: "sandbox",
          hostAvailable: false,
          sandboxAvailable: false,
          container: null,
        }
      : [],
  );
  await act(async () => root.render(createElement(NewBot)));
  await enterName();
  expect(createButton().disabled).toBe(true);
  expect(container.textContent).toContain("Set up a container for isolated work.");
  expect(request.mock.calls.some((call) => call[0] === "bots/create")).toBe(false);
});
it("allows an explicit team choice only after showing the host and sharing warning", async () => {
  request.mockImplementation(async (procedure) =>
    procedure === "computer/creationOptions"
      ? {
          defaultLocation: "host",
          hostAvailable: true,
          sandboxAvailable: true,
          container: { connectionId: null },
        }
      : procedure === "bots/create"
        ? { id: "new-bot", name: "Builder" }
        : [],
  );
  await act(async () => root.render(createElement(NewBot)));
  await enterName();
  const team = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "Shared with team",
  )!;
  await act(async () => team.click());
  expect(container.textContent).toContain("Runs as you; can use your files and signed-in tools");
  expect(container.textContent).toContain("Bots share files and installed tools");
  await act(async () => createButton().click());
  const input = request.mock.calls.find((call) => call[0] === "bots/create")?.[1];
  expect(input).toMatchObject({ computerMode: "team", computerLocation: "host" });
  expect(input).not.toHaveProperty("isolatedComputer");
});
it.each(["docker", "desktop"])(
  "uses the dedicated container recommendation on a %s deployment",
  async (provider) => {
    request.mockImplementation(async (procedure) =>
      procedure === "computer/creationOptions"
        ? {
            defaultLocation: "sandbox",
            hostAvailable: false,
            container: { connectionId: provider === "docker" ? null : "saved" },
            sandboxAvailable: true,
          }
        : procedure === "computer/connections"
          ? provider === "desktop"
            ? [{ id: "saved", name: "Container engine", settings: { engine: "podman" } }]
            : []
          : procedure === "bots/create"
            ? { id: "new-bot", name: "Builder" }
            : [],
    );
    await act(async () => root.render(createElement(NewBot)));
    await enterName();
    await act(async () => createButton().click());
    expect(request).toHaveBeenCalledWith(
      "bots/create",
      expect.objectContaining({
        computerMode: "dedicated",
        isolatedComputer: { connectionId: provider === "docker" ? null : "saved" },
      }),
    );
  },
);

it("shows the stored missing-engine reason on the phone", async () => {
  const reason = "This computer runs on Docker, which is not configured here.";
  await act(async () =>
    root.render(
      createElement(RuntimeSummary, {
        status: { ...status, state: "running", sleepFailureReason: reason },
      }),
    ),
  );
  expect(container.textContent).toContain(reason);
});
