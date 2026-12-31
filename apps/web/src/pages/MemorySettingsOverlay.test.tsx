// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  location: vi.fn(),
  connectProvider: vi.fn(),
  testProvider: vi.fn(),
  setDefaultScope: vi.fn(),
  gitLocation: vi.fn(),
  syncState: vi.fn(async () => null),
  retrySync: vi.fn(),
}));
vi.mock("../lib/rpc", () => ({
  rpc: {
    memory: api,
    me: async () => ({ spaceId: "space", userId: "user" }),
    bots: { list: async () => [] },
  },
}));
vi.mock("../lib/artifact-open", () => ({ downloadArtifactBytes: vi.fn() }));
vi.mock("./KnowledgeSection", () => ({
  SpaceMemorySection: () => <div>Documents and Skills</div>,
}));
vi.mock("./memory-providers/registry", () => {
  const entry = {
    id: "fixture",
    name: "Fixture service",
    SettingsForm: ({ onConnect }: { onConnect: (draft: unknown) => void }) => (
      <div>
        Service settings
        <button type="button" onClick={() => onConnect({ settings: {}, credentials: {} })}>
          Connect
        </button>
      </div>
    ),
  };
  return {
    defaultMemoryProviderSettings: () => entry,
    memoryProviderSettings: () => entry,
    MEMORY_PROVIDER_SETTINGS: [entry],
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + (values[index] ?? ""), "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@ardurbot/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
    Textarea: (props: ComponentProps<"textarea">) => <textarea {...props} />,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
    NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
    Dialog: Container,
    DialogContent: Container,
    DialogClose: Container,
    DialogTitle: Container,
    DialogDescription: Container,
  };
});

import { ServerOwnerContext } from "../lib/server-owner";
import { MemorySettingsOverlay } from "./MemorySettingsOverlay";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function mounted(element: ReactNode, run: (container: HTMLDivElement) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(element));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it("shows the Git repository form exactly once when Git is chosen as the location", async () => {
  await mounted(
    <MemorySettingsOverlay
      embedded
      config={null}
      onConfigChange={() => undefined}
      onClose={() => undefined}
    />,
    async (container) => {
      const location = container.querySelector("select")!;
      expect(location.value).toBe("postgres");
      await act(async () => {
        location.value = "git";
        location.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(container.querySelectorAll('[data-testid="git-memory-settings"]')).toHaveLength(1);
      const urlLabels = [...container.querySelectorAll("label")].filter((label) =>
        label.textContent?.includes("Repository URL"),
      );
      expect(urlLabels).toHaveLength(1);
      expect(container.querySelectorAll('input[aria-label="Repository URL"]')).toHaveLength(1);
      expect(container.querySelectorAll('select[aria-label="Publication mode"]')).toHaveLength(1);
      expect(
        container.querySelectorAll('select[aria-label="Repository authentication"]'),
      ).toHaveLength(1);
    },
  );
});

it("shows the Git repository form exactly once when Git is already configured", async () => {
  await mounted(
    <MemorySettingsOverlay
      embedded
      config={
        {
          provider: "builtin",
          documentStore: "git",
          documentSettings: {
            url: "https://github.com/fixture/memory.git",
            branch: "main",
            mode: "publish",
            host: "github.com",
          },
          generation: 3,
        } as never
      }
      onConfigChange={() => undefined}
      onClose={() => undefined}
    />,
    async (container) => {
      const location = container.querySelector("select")!;
      expect(location.value).toBe("git");
      expect(container.querySelectorAll('[data-testid="git-memory-settings"]')).toHaveLength(1);
      expect(container.querySelectorAll('input[aria-label="Repository URL"]')).toHaveLength(1);
      expect(container.querySelectorAll('select[aria-label="Publication mode"]')).toHaveLength(1);
    },
  );
});

it("keeps the chosen location and a single Publication mode control when the config loads late", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const props = {
    embedded: true,
    onConfigChange: () => undefined,
    onClose: () => undefined,
  };
  try {
    await act(async () => root.render(<MemorySettingsOverlay {...props} config={undefined} />));
    const location = container.querySelector("select")!;
    await act(async () => {
      location.value = "git";
      location.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(location.value).toBe("git");
    // The saved config arrives after the user already picked Git (the screenshot-job race).
    await act(async () =>
      root.render(
        <MemorySettingsOverlay
          {...props}
          config={
            {
              provider: "builtin",
              documentStore: "postgres",
              documentSettings: {},
              generation: 0,
              defaultMemoryScope: "isolated",
            } as never
          }
        />,
      ),
    );
    expect(container.querySelectorAll('[data-testid="git-memory-settings"]')).toHaveLength(1);
    expect(container.querySelectorAll('select[aria-label="Publication mode"]')).toHaveLength(1);
    expect(container.querySelector("select")!.value).toBe("git");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("renders one Publication mode control without a React key warning when generation and refresh are both 0", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await mounted(
    <MemorySettingsOverlay
      embedded
      config={
        {
          provider: "builtin",
          documentStore: "git",
          documentSettings: {
            url: "https://github.com/fixture/memory.git",
            branch: "main",
            mode: "publish",
            host: "github.com",
          },
          generation: 0,
          defaultMemoryScope: "isolated",
        } as never
      }
      onConfigChange={() => undefined}
      onClose={() => undefined}
    />,
    async (container) => {
      expect(container.querySelectorAll('[data-testid="git-memory-settings"]')).toHaveLength(1);
      expect(container.querySelectorAll('select[aria-label="Publication mode"]')).toHaveLength(1);
      const keyWarnings = consoleError.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("same key")),
      );
      expect(keyWarnings).toHaveLength(0);
    },
  );
});

it("offers a folder on the server to its owner only", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const choices = async (owner: boolean) => {
    await act(async () =>
      root.render(
        <ServerOwnerContext value={owner}>
          <MemorySettingsOverlay
            embedded
            config={null}
            onConfigChange={() => undefined}
            onClose={() => undefined}
          />
        </ServerOwnerContext>,
      ),
    );
    return [...container.querySelector("select")!.options].map((option) => option.value);
  };
  try {
    expect(await choices(true)).toEqual(["postgres", "obsidian", "git", "service"]);
    expect(await choices(false)).toEqual(["postgres", "git", "service"]);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps the folder being typed when the config loads late", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const props = {
    embedded: true,
    onConfigChange: () => undefined,
    onClose: () => undefined,
  };
  try {
    await act(async () => root.render(<MemorySettingsOverlay {...props} config={null} />));
    const location = container.querySelector("select")!;
    await act(async () => {
      location.value = "obsidian";
      location.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const folder = container.querySelector(
      'input[aria-label="Memory folder on your server"]',
    )! as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        folder,
        "/typed/in-progress",
      );
      folder.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(folder.value).toBe("/typed/in-progress");
    // The saved config arrives while the person is still typing the folder.
    await act(async () =>
      root.render(
        <MemorySettingsOverlay
          {...props}
          config={
            {
              provider: "builtin",
              documentStore: "postgres",
              documentSettings: {},
              generation: 0,
              defaultMemoryScope: "isolated",
            } as never
          }
        />,
      ),
    );
    expect(folder.value).toBe("/typed/in-progress");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it("goes back to the saved scope when a new one could not be saved", async () => {
  api.setDefaultScope.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await mounted(
    <MemorySettingsOverlay
      embedded
      config={
        {
          provider: "mem0",
          documentStore: "builtin",
          documentSettings: {},
          defaultMemoryScope: "isolated",
          generation: 1,
        } as never
      }
      onConfigChange={() => undefined}
      onClose={() => undefined}
    />,
    async (container) => {
      const scope = [...container.querySelectorAll("select")].find((node) =>
        node.querySelector('option[value="shared"]'),
      )!;
      expect(scope.value).toBe("isolated");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(
          scope,
          "shared",
        );
        scope.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(api.setDefaultScope).toHaveBeenCalledWith({ defaultMemoryScope: "shared" });
      expect(container.textContent).toContain("Could not change the default scope. Retry.");
      expect(scope.value).toBe("isolated");
    },
  );
});

it("offers the default scope only for a service, and sends it with the first connection", async () => {
  await mounted(
    <MemorySettingsOverlay
      embedded
      config={null}
      onConfigChange={() => undefined}
      onClose={() => undefined}
    />,
    async (container) => {
      expect(container.textContent).not.toContain("Default scope");
      const location = container.querySelector("select")!;
      await act(async () => {
        location.value = "service";
        location.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(container.textContent).toContain("Default scope");

      // Nothing is stored yet, so the choice goes along with the first connection.
      const scope = [...container.querySelectorAll("select")].find((node) =>
        node.querySelector('option[value="shared"]'),
      )!;
      await act(async () => {
        scope.value = "shared";
        scope.dispatchEvent(new Event("change", { bubbles: true }));
      });
      api.location.mockResolvedValueOnce({ documents: 0, revisions: 0, conflicts: [], hash: "h" });
      const press = (label: string) =>
        act(async () =>
          [...container.querySelectorAll("button")]
            .find((button) => button.textContent === label)!
            .click(),
        );
      await press("Connect");
      await press("Use this location");
      expect(api.connectProvider).toHaveBeenCalledWith(
        expect.objectContaining({ defaultMemoryScope: "shared" }),
      );
    },
  );
});
