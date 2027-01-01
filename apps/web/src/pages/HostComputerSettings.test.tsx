// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ status: vi.fn(), disconnect: vi.fn(), clear: vi.fn() }));
vi.mock("../lib/rpc", () => ({ rpc: { host: fake } }));
const translate = (parts: TemplateStringsArray, ...values: unknown[]) =>
  parts.reduce((text, part, i) => text + part + (values[i] ?? ""), "");
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({ t: translate }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
}));

import { HostComputerSettings } from "./HostComputerSettings";

const containers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of containers.splice(0)) await cleanup();
  delete window.ardurbotDesktop;
  vi.unstubAllGlobals();
});
async function render(page = <HostComputerSettings />) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  containers.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(page));
  return container;
}
it.each(["disconnects", "rejects"])(
  "keeps current host status when an old poll %s",
  async (outcome) => {
    let finish!: () => void;
    const current = { configured: true, connected: true, health: null, roots: [] };
    fake.status
      .mockReturnValueOnce(
        new Promise((resolve, reject) => {
          finish = () =>
            outcome === "rejects"
              ? reject(new Error("old poll"))
              : resolve({ ...current, connected: false });
        }),
      )
      .mockResolvedValue(current);
    const container = await render(
      <StrictMode>
        <HostComputerSettings />
      </StrictMode>,
    );
    expect(container.textContent).toContain("Host service: Connected");
    await act(async () => finish());
    expect(container.textContent).toContain("Host service: Connected");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  },
);

it("keeps the disconnected status when a pre-disconnect poll finishes late", async () => {
  vi.useFakeTimers();
  const connected = { configured: true, connected: true, health: null, roots: [] };
  let finish!: () => void;
  fake.status
    .mockResolvedValueOnce(connected)
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(connected);
      }),
    )
    .mockResolvedValue({ ...connected, configured: false, connected: false });
  try {
    const container = await render();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    const disconnect = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Disconnect this computer",
    )!;
    await act(async () => disconnect.click());
    expect(container.textContent).toContain("Not set up");
    await act(async () => finish());
    expect(container.textContent).toContain("Not set up");
  } finally {
    vi.useRealTimers();
    fake.disconnect.mockClear();
  }
});

it("forgets a failed check once this computer can be checked again", async () => {
  vi.useFakeTimers();
  fake.status.mockRejectedValueOnce(new Error("offline"));
  fake.status.mockResolvedValue({ configured: true, connected: true, health: null, roots: [] });
  try {
    const container = await render();
    const alert = () => container.querySelector('[role="alert"]');
    expect(alert()?.textContent).toBe("Could not check this computer.");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain("Host service: Connected");
    expect(alert()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [false, "Not set up"],
  [true, "Not running — open the desktop app"],
])("shows the minimal disconnected copy (%s)", async (configured, copy) => {
  fake.status.mockResolvedValue({ configured, connected: false, health: null, roots: [] });
  const container = await render();
  expect(container.textContent).toContain(`Host service: ${copy}`);
  expect(container.textContent).toContain("This computer");
  expect(container.textContent).toContain(
    "Trusted folders are added and removed in the desktop app.",
  );
});
it("shows versions and registered folders, and revokes before clearing desktop storage", async () => {
  fake.status.mockResolvedValue({
    roots: ["/fixture/projects"],
    configured: true,
    connected: true,
    health: {
      roots: ["/fixture/projects"],
      claude: { version: "2.1.259" },
      codex: { version: "0.156.1" },
      environment: {
        tools: [
          { name: "gh", status: "signed in" },
          { name: "kubectl", status: "not checked" },
          { name: "docker", status: "not checked" },
        ],
        diagnostic:
          "Your login shell profile failed to load (zsh, exit 1); commands run with a default PATH",
      },
    },
  });
  window.ardurbotDesktop = {
    platform: "darwin",
    host: {
      state: async () => ({ configured: true, roots: ["/fixture/projects"] }),
      setup: vi.fn(),
      addRoot: vi.fn(),
      removeRoot: vi.fn(),
      clear: fake.clear,
    },
  } as unknown as NonNullable<Window["ardurbotDesktop"]>;
  const container = await render();
  expect(container.textContent).toContain("This Mac");
  expect(container.textContent).toContain(
    "Host service: Connected · claude 2.1.259 · codex 0.156.1",
  );
  expect(container.textContent).toContain("/fixture/projects");
  expect(container.textContent).toContain("Tools: gh, kubectl, docker");
  expect(container.textContent).not.toContain("in the desktop app");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Your login shell profile failed to load (zsh, exit 1)",
  );
  const disconnect = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Disconnect this computer",
  )!;
  await act(async () => disconnect.click());
  expect(fake.disconnect).toHaveBeenCalledOnce();
  expect(fake.clear).toHaveBeenCalledOnce();
  expect(fake.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
    fake.clear.mock.invocationCallOrder[0]!,
  );
});

it("in local mode lists the folders this app granted, with Add folder and Remove, and no standing explainer", async () => {
  fake.status.mockResolvedValue({
    configured: false,
    connected: true,
    roots: [],
    health: { platform: "darwin", roots: [], claude: {}, codex: {} },
  });
  let folders: string[] = [];
  const addRoot = vi.fn(async () => {
    folders = ["/fixture/projects"];
    return "/fixture/projects";
  });
  const removeRoot = vi.fn(async () => {
    folders = [];
  });
  window.ardurbotDesktop = {
    platform: "darwin",
    host: {
      state: async () => ({ configured: false, local: true, roots: folders }),
      setup: vi.fn(),
      addRoot,
      removeRoot,
      clear: vi.fn(),
    },
  } as unknown as NonNullable<Window["ardurbotDesktop"]>;
  const container = await render();
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent === name);
  expect(button("Set up")).toBeUndefined();
  expect(button("Disconnect this computer")).toBeUndefined();
  expect(container.querySelector("li")).toBeNull();
  // The folder sentence belongs to the Add folder dialog, and the Fleet row above shows this
  // computer's state: nothing stands here.
  expect(container.querySelectorAll("p")).toHaveLength(0);
  expect(container.textContent).not.toMatch(/Bots can read|approvals|advisory|Local access/);

  await act(async () => button("Add folder")!.click());
  expect(addRoot).toHaveBeenCalledOnce();
  expect([...container.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    "/fixture/projectsRemove",
  ]);
  await act(async () => button("Remove")!.click());
  expect(removeRoot).toHaveBeenCalledExactlyOnceWith("/fixture/projects");
  expect(container.querySelector("li")).toBeNull();
});

it("marks a folder that is gone as not available, and still offers Remove", async () => {
  fake.status.mockResolvedValue({
    configured: false,
    connected: true,
    roots: [],
    health: { platform: "darwin", roots: [], claude: {}, codex: {} },
  });
  const removeRoot = vi.fn(async () => undefined);
  window.ardurbotDesktop = {
    platform: "darwin",
    host: {
      state: async () => ({
        configured: false,
        local: true,
        roots: ["/fixture/drive", "/fixture/projects"],
        unavailable: ["/fixture/drive"],
      }),
      setup: vi.fn(),
      addRoot: vi.fn(),
      removeRoot,
      clear: vi.fn(),
    },
  } as unknown as NonNullable<Window["ardurbotDesktop"]>;
  const container = await render();
  expect([...container.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    "/fixture/driveThis folder is not available.Remove",
    "/fixture/projectsRemove",
  ]);
  const remove = container.querySelector("li button") as HTMLButtonElement;
  await act(async () => remove.click());
  expect(removeRoot).toHaveBeenCalledExactlyOnceWith("/fixture/drive");
});

it("says nothing about local folders when paired with a server", async () => {
  fake.status.mockResolvedValue({ configured: true, connected: true, health: null, roots: [] });
  window.ardurbotDesktop = {
    platform: "linux",
    host: {
      state: async () => ({ configured: true, roots: [] }),
      setup: vi.fn(),
      addRoot: vi.fn(),
      removeRoot: vi.fn(),
      clear: vi.fn(),
    },
  } as unknown as NonNullable<Window["ardurbotDesktop"]>;
  const container = await render();
  expect(container.textContent).toContain("Add folder");
  expect(container.textContent).not.toContain("Bots can read and change files");
  expect(container.textContent).not.toContain("a command stops after five minutes");
});

function localDesktop() {
  window.ardurbotDesktop = {
    platform: "darwin",
    host: {
      state: async () => ({ configured: false, local: true, roots: [] }),
      setup: vi.fn(),
      addRoot: vi.fn(),
      removeRoot: vi.fn(),
      clear: vi.fn(),
    },
  } as unknown as NonNullable<Window["ardurbotDesktop"]>;
}
const buttons = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].map((button) => button.textContent);

it("in local mode leaves this computer's state to its Fleet row, with no host service to set up", async () => {
  localDesktop();
  fake.status.mockReturnValue(new Promise(() => undefined));
  const loading = await render();
  expect(loading.textContent).not.toContain("Host service");
  expect(buttons(loading)).not.toContain("Set up");

  fake.status.mockResolvedValue({
    configured: false,
    connected: true,
    roots: [],
    health: {
      platform: "darwin",
      roots: [],
      load: 0,
      capacity: {
        cpuCount: 8,
        cpuLoad1m: 1.5,
        memoryTotal: 16 * 1024 ** 3,
        memoryFree: 6 * 1024 ** 3,
        diskFree: 200 * 1024 ** 3,
        sampledAt: "2026-09-26T00:00:00.000Z",
        source: "host",
      },
      claude: { version: "2.1.259" },
      codex: {},
    },
  });
  const container = await render();
  expect(container.querySelector("h4")?.textContent).toBe("This Mac");
  expect(container.textContent).not.toMatch(/Host service|GB free/);
  expect(buttons(container)).toEqual(["Add folder"]);
  expect(container.querySelector("button")?.hasAttribute("aria-describedby")).toBe(false);
});

it("in local mode never offers Set up or Disconnect, even when this account cannot inspect the host", async () => {
  localDesktop();
  fake.status.mockResolvedValue({ configured: true, connected: false, health: null, roots: [] });
  const container = await render();
  expect(container.textContent).not.toMatch(/Host service|Not set up|Not running/);
  expect(buttons(container)).toEqual(["Add folder"]);
});
