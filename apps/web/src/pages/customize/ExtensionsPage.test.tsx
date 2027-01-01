// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as NativeModule from "./native";

const rpcMocks = vi.hoisted(() => ({
  integrationsList: vi.fn(),
  servers: vi.fn(),
}));

const bridgeMocks = vi.hoisted(() => ({
  bridge: {
    customization: {
      list: vi.fn().mockResolvedValue([]),
      prepare: vi.fn().mockResolvedValue(null),
      prepareDrop: vi.fn().mockResolvedValue(null),
      cancel: vi.fn().mockResolvedValue(undefined),
      install: vi.fn().mockResolvedValue({}),
      configure: vi.fn().mockResolvedValue({}),
      uninstall: vi.fn().mockResolvedValue(undefined),
      selectPaths: vi.fn().mockResolvedValue([]),
    },
  } as any,
}));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
  }),
}));

vi.mock("@ardurbot/ui-web", () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    AlertDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div data-testid="alert-dialog">{children}</div> : null,
    AlertDialogAction: (props: ComponentProps<"button">) => <button {...props} />,
    AlertDialogCancel: (props: ComponentProps<"button">) => <button {...props} />,
    AlertDialogContent: Container,
    AlertDialogDescription: Container,
    AlertDialogFooter: Container,
    AlertDialogHeader: Container,
    AlertDialogTitle: Container,
    Badge: Container,
    Button: ({
      variant: _variant,
      size: _size,
      children,
      ...props
    }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
      <button {...props}>{children}</button>
    ),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div data-testid="dialog">{children}</div> : null,
    DialogContent: Container,
    DialogFooter: Container,
    DialogHeader: Container,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    DropdownMenu: Container,
    DropdownMenuContent: Container,
    DropdownMenuItem: Container,
    DropdownMenuTrigger: Container,
    Skeleton: (props: ComponentProps<"div">) => <div {...props} />,
  };
});

vi.mock("../../lib/desktop", () => ({
  desktopBridge: () => bridgeMocks.bridge,
}));

vi.mock("../../lib/rpc", () => ({
  rpc: {
    integrations: {
      list: rpcMocks.integrationsList,
    },
    mcp: { servers: { list: rpcMocks.servers } },
    bots: { list: async () => [] },
  },
  selectedSpaceId: () => "test-space",
}));

vi.mock("../../components/integrations/catalog/McpToolReview", () => ({
  McpToolReview: ({ server }: { server: { name: string } }) => <p>Reviewing {server.name}</p>,
}));

vi.mock("./native", async (original) => ({
  ...(await original<typeof NativeModule>()),
  ensureCustomizationHost: vi.fn().mockResolvedValue(undefined),
}));

import ExtensionsPage from "./ExtensionsPage";

describe("ExtensionsPage", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    bridgeMocks.bridge = {
      customization: {
        list: vi.fn().mockResolvedValue([]),
        prepare: vi.fn().mockResolvedValue(null),
        prepareDrop: vi.fn().mockResolvedValue(null),
        cancel: vi.fn().mockResolvedValue(undefined),
        install: vi.fn().mockResolvedValue({}),
        configure: vi.fn().mockResolvedValue({}),
        uninstall: vi.fn().mockResolvedValue(undefined),
        selectPaths: vi.fn().mockResolvedValue([]),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows empty catalogue state with title, message, Add button running prepare, and Close button", async () => {
    rpcMocks.integrationsList.mockResolvedValue({
      catalog: [
        {
          id: "github",
          name: "GitHub",
          vendor: "github",
          transport: "remote-http",
          available: true,
        },
      ],
    });

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    const browseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Browse extensions",
    );
    expect(browseBtn).toBeDefined();

    await act(async () => {
      browseBtn!.click();
    });

    expect(container.querySelector("h2")?.textContent).toBe("Browse extensions");
    expect(
      container.textContent?.includes(
        "No extensions are in the built-in catalogue yet. Use Add to install an extension bundle (.mcpb or .dxt file) from this computer.",
      ),
    ).toBe(true);

    const dialogButtons = Array.from(
      container.querySelector('[data-testid="dialog"]')?.querySelectorAll("button") ?? [],
    );
    const addBtn = dialogButtons.find((b) => b.textContent?.trim() === "Add");
    const closeBtn = dialogButtons.find((b) => b.textContent?.trim() === "Close");

    expect(addBtn).toBeDefined();
    expect(closeBtn).toBeDefined();

    // Clicking Add runs the same action as the page's Add button
    await act(async () => {
      addBtn!.click();
    });
    expect(bridgeMocks.bridge.customization.prepare).toHaveBeenCalledWith("test-space");

    // Close button closes the dialog
    await act(async () => {
      browseBtn!.click();
    });
    const newCloseBtn = Array.from(
      container.querySelector('[data-testid="dialog"]')?.querySelectorAll("button") ?? [],
    ).find((b) => b.textContent?.trim() === "Close");
    await act(async () => {
      newCloseBtn!.click();
    });
    expect(container.querySelector('[data-testid="dialog"]')).toBeNull();
  });

  it("shows failed request state with message and Retry button which retries loading", async () => {
    rpcMocks.integrationsList.mockRejectedValueOnce(new Error("Network failed"));

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    const browseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Browse extensions",
    );
    await act(async () => {
      browseBtn!.click();
    });

    expect(container.querySelector("h2")?.textContent).toBe("Browse extensions");
    expect(
      container.textContent?.includes(
        "Could not load the extension catalogue. Check the connection and try again.",
      ),
    ).toBe(true);

    const dialogButtons = Array.from(
      container.querySelector('[data-testid="dialog"]')?.querySelectorAll("button") ?? [],
    );
    const retryBtn = dialogButtons.find((b) => b.textContent?.trim() === "Retry");
    expect(retryBtn).toBeDefined();

    // Clicking Retry attempts to load again
    rpcMocks.integrationsList.mockResolvedValueOnce({ catalog: [] });
    await act(async () => {
      retryBtn!.click();
    });
    expect(rpcMocks.integrationsList).toHaveBeenCalledTimes(2);
    expect(
      container.textContent?.includes(
        "No extensions are in the built-in catalogue yet. Use Add to install an extension bundle (.mcpb or .dxt file) from this computer.",
      ),
    ).toBe(true);
  });

  it("renders non-empty catalogue items with Install button", async () => {
    rpcMocks.integrationsList.mockResolvedValue({
      catalog: [
        {
          id: "local-ext",
          name: "My Local Extension",
          vendor: "Acme",
          transport: "stdio",
          available: true,
        },
      ],
    });

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    const browseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Browse extensions",
    );
    await act(async () => {
      browseBtn!.click();
    });

    expect(container.querySelector("h2")?.textContent).toBe("Browse extensions");
    expect(container.textContent?.includes("My Local Extension")).toBe(true);
    expect(container.textContent?.includes("Acme")).toBe(true);

    const dialogButtons = Array.from(
      container.querySelector('[data-testid="dialog"]')?.querySelectorAll("button") ?? [],
    );
    const installBtn = dialogButtons.find((b) => b.textContent?.trim() === "Install");
    expect(installBtn).toBeDefined();
  });

  it("renders missing desktop bridge fallback when not in desktop", async () => {
    bridgeMocks.bridge = undefined;

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    expect(container.textContent?.includes("Open the desktop app to manage extensions.")).toBe(
      true,
    );
  });

  it("shows visible accessible loading state while catalogue request is in flight and renders items when resolved", async () => {
    let resolveList!: (value: any) => void;
    rpcMocks.integrationsList.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve;
      }),
    );

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    const browseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Browse extensions",
    );
    await act(async () => {
      browseBtn!.click();
    });

    expect(container.querySelector("h2")?.textContent).toBe("Browse extensions");
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Loading the extension catalogue…",
    );

    await act(async () => {
      resolveList({
        catalog: [
          {
            id: "local-ext",
            name: "My Local Extension",
            vendor: "Acme",
            transport: "stdio",
            available: true,
          },
        ],
      });
    });

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent?.includes("My Local Extension")).toBe(true);
  });

  it("shows visible accessible loading state during retry after rejection", async () => {
    let rejectList!: (error: any) => void;
    rpcMocks.integrationsList.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectList = reject;
      }),
    );

    await act(async () => {
      root.render(<ExtensionsPage />);
    });

    const browseBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Browse extensions",
    );
    await act(async () => {
      browseBtn!.click();
    });

    // Initial in-flight request shows loading state
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Loading the extension catalogue…",
    );

    // Reject initial request -> shows error with Retry
    await act(async () => {
      rejectList(new Error("Network failed"));
    });

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(
      container.textContent?.includes(
        "Could not load the extension catalogue. Check the connection and try again.",
      ),
    ).toBe(true);

    const dialogButtons = Array.from(
      container.querySelector('[data-testid="dialog"]')?.querySelectorAll("button") ?? [],
    );
    const retryBtn = dialogButtons.find((b) => b.textContent?.trim() === "Retry");
    expect(retryBtn).toBeDefined();

    // Set up second deferred promise for retry
    let resolveRetry!: (value: any) => void;
    rpcMocks.integrationsList.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRetry = resolve;
      }),
    );

    // Click Retry -> shows loading state again while retry is in flight
    await act(async () => {
      retryBtn!.click();
    });

    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Loading the extension catalogue…",
    );

    // Resolve retry request
    await act(async () => {
      resolveRetry({
        catalog: [
          {
            id: "local-ext",
            name: "My Local Extension",
            vendor: "Acme",
            transport: "stdio",
            available: true,
          },
        ],
      });
    });

    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent?.includes("My Local Extension")).toBe(true);
  });

  it("says why the installed extensions cannot be read, and not that there are none", async () => {
    const reason = "Unlock this computer's password store, then quit and reopen the app.";
    bridgeMocks.bridge.customization.list = vi
      .fn()
      .mockRejectedValue(
        new Error(`Error invoking remote method 'desktop.customization.list': Error: ${reason}`),
      );
    await act(async () => {
      root.render(<ExtensionsPage />);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(reason);
    expect(container.textContent).not.toContain("No items found.");
  });

  it("shows the tools of an extension right after the install, and keeps the install when that fails", async () => {
    const button = (name: string) =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === name)!;
    const preview = { id: "preview", name: "Tea timer", fields: [], tools: [], runtimes: {} };
    const bridge = bridgeMocks.bridge.customization;
    bridge.prepareDrop = vi.fn();
    bridge.prepare = vi.fn().mockResolvedValue(preview);
    bridge.install = vi.fn().mockResolvedValue({ id: "tea" });
    rpcMocks.servers.mockResolvedValue([
      { id: "1", name: "Other", managedBy: "plugin", managedId: "tea" },
      { id: "2", name: "Tea timer", managedBy: "extension", managedId: "tea" },
    ]);
    const install = async () => {
      await act(async () => button("Drag .MCPB or .DXT files here to install").click());
      await act(async () => button("Install").click());
    };
    await act(async () => root.render(<ExtensionsPage />));
    await install();
    expect(bridge.install).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Reviewing Tea timer");

    await act(async () => root.render(<ExtensionsPage key="again" />));
    rpcMocks.servers.mockRejectedValue(new TypeError("Failed to fetch"));
    bridge.install.mockImplementation(async () => {
      const item = { id: "tea", name: "Tea timer", description: "", state: "installed" };
      bridge.list.mockResolvedValue([{ ...item, fields: [] }]);
      return item;
    });
    expect(button("Configure")).toBeUndefined();
    await install();
    expect(button("Configure")).toBeDefined();
    // The install dialog closes, so nobody installs the same extension twice.
    expect(button("Install")).toBeUndefined();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(bridge.install).toHaveBeenCalledTimes(2);
  });

  it("offers to start over only for settings this computer cannot open, and asks first", async () => {
    const reason = "This computer cannot open the settings of your extensions.";
    const failure = (name: string) =>
      new Error(`Error invoking remote method 'desktop.customization.list': ${name}: ${reason}`);
    const startOver = vi.fn().mockResolvedValue(undefined);
    const button = (name: string) =>
      [...container.querySelectorAll("button")].filter((item) => item.textContent === name);
    bridgeMocks.bridge.customization.startOver = startOver;
    bridgeMocks.bridge.customization.list = vi.fn().mockRejectedValue(failure("Error"));
    await act(async () => root.render(<ExtensionsPage />));
    expect(button("Start over")).toHaveLength(0);

    bridgeMocks.bridge.customization.list = vi
      .fn()
      .mockRejectedValueOnce(failure("SettingsUnreadable"))
      .mockResolvedValue([]);
    await act(async () => button("Try again")[0]!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(reason);
    await act(async () => button("Start over")[0]!.click());
    expect(startOver).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Start over with extensions?");
    await act(async () => button("Start over").at(-1)!.click());
    expect(startOver).toHaveBeenCalledWith("test-space");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Start over")).toHaveLength(0);
  });
});
