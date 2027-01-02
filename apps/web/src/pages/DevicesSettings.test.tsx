// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ArdurBotDesktop } from "@ardurbot/contracts";
import { ORPCError } from "@orpc/client";
import type { ComponentProps } from "react";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const GUIDE = "../../../../docs/self-host.md";
const qr = vi.hoisted(() => vi.fn(() => new Uint8Array([1, 0, 0, 1])));
vi.mock("toqr", () => ({ toQR: qr }));

const api = vi.hoisted(() => ({
  list: vi.fn(),
  start: vi.fn(),
  revoke: vi.fn(),
  rename: vi.fn(),
  confirm: vi.fn(),
  installations: vi.fn(),
  channelStart: vi.fn(),
  configure: vi.fn(),
  bots: vi.fn(),
}));
vi.mock("../lib/rpc", () => ({
  rpc: {
    devices: api,
    pairing: api,
    channelPairing: {
      installations: api.installations,
      start: api.channelStart,
      configure: api.configure,
    },
    bots: { list: api.bots },
  },
}));
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, i) => text + part + (values[i] ?? ""), "");
  return { useLingui: () => ({ t }) };
});
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ variant: _variant, ...props }: ComponentProps<"button"> & { variant?: string }) => (
    <button {...props} />
  ),
  NativeSelect: (props: ComponentProps<"select">) => <select {...props} />,
  NativeSelectOption: (props: ComponentProps<"option">) => <option {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked: boolean;
    onCheckedChange: (v: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => onCheckedChange(event.target.checked)}
      {...props}
    />
  ),
}));

import { DevicesSettings } from "./DevicesSettings";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  api.installations.mockResolvedValue([
    { id: "installation", provider: "telegram", workspaceId: "telegram", botId: "bot" },
  ]);
  api.bots.mockResolvedValue([{ id: "bot", name: "Research bot" }]);
  api.channelStart.mockResolvedValue({
    code: "PAIRTEST1234",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  api.list.mockResolvedValue({
    listener: { enabled: true, hints: ["https://home.example.test:43119"] },
    fingerprint: "a".repeat(64),
    pending: [{ id: "pending", deviceName: "Pending phone", publicKeyFingerprint: "b".repeat(64) }],
    devices: [
      {
        id: "phone",
        deviceName: "Phone",
        scopes: ["read"],
        lastUsedAt: null,
        lastPresenceAt: null,
        revokedAt: null,
      },
    ],
  });
  api.start.mockResolvedValue({
    payload: {
      version: 1,
      challenge: "nonredeemable-test-challenge",
      instanceId: "test-home",
      homeName: "Test home",
      fingerprint: "a".repeat(64),
      certificateFingerprint: "b".repeat(64),
      hints: [],
    },
    shortCode: "TESTCODE",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.ardurbotDesktop;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}
it("shows the fingerprint, pairing and per-device revoke and confirmation controls", async () => {
  await act(async () => root.render(<DevicesSettings owner />));
  expect(container.textContent).toContain("Last present: Never");
  expect(container.textContent).toContain("a".repeat(64));
  await click("Pair device");
  expect(container.querySelector("svg[role=img]")).not.toBeNull();
  expect(container.textContent).toContain("TESTCODE");
  await click("Revoke");
  expect(api.revoke).toHaveBeenCalledWith({ id: "phone" });
  await click("Allow device");
  expect(api.confirm).toHaveBeenCalledWith({ id: "pending", allow: true });
  await click("Rename");
  expect(container.querySelector("input[aria-label='Device name']")).not.toBeNull();
  await act(async () =>
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(api.rename).toHaveBeenCalledWith({ id: "phone", deviceName: "Phone" });
});
it("forgets a failed load once the devices can be listed again", async () => {
  vi.useFakeTimers();
  api.list.mockRejectedValueOnce(new Error("offline"));
  try {
    await act(async () => root.render(<DevicesSettings owner />));
    const alert = () => container.querySelector('[role="alert"]');
    expect(alert()?.textContent).toBe("Devices are unavailable; reconnect to your home.");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).toContain("Pending phone");
    expect(alert()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
it("keeps device management with the owner", async () => {
  await act(async () => root.render(<DevicesSettings owner={false} />));
  expect(api.list).not.toHaveBeenCalled();
  expect(container.textContent).toContain("home owner account");
});

it("confirms only the current pairing request when an abandoned device list arrives last", async () => {
  let finish!: () => void;
  const old = new Promise<void>((resolve) => {
    finish = resolve;
  });
  api.list.mockImplementationOnce(async () => {
    await old;
    return {
      listener: { enabled: true, hints: [] },
      fingerprint: "old",
      devices: [],
      pending: [{ id: "old", deviceName: "Old phone", publicKeyFingerprint: "old" }],
    };
  });
  await act(async () =>
    root.render(
      <StrictMode>
        <DevicesSettings owner />
      </StrictMode>,
    ),
  );
  expect(container.textContent).toContain("Pending phone");
  await act(async () => finish());
  await click("Allow device");
  expect(api.confirm).toHaveBeenCalledExactlyOnceWith({ id: "pending", allow: true });
});

it("ignores a late desktop listener result after returning to owner settings", async () => {
  const state = await api.list();
  api.list.mockResolvedValue({ ...state, listener: { enabled: false, hints: [] } });
  let finish!: () => void;
  const old = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const listener = { available: true, enabled: false, hints: [] };
  const read = vi
    .fn()
    .mockReturnValueOnce(old.then(() => ({ ...listener, enabled: true })))
    .mockResolvedValueOnce(listener);
  window.ardurbotDesktop = {
    devices: { state: read, setEnabled: vi.fn() },
  } as unknown as ArdurBotDesktop;
  await act(async () => root.render(<DevicesSettings owner />));
  await act(async () => root.render(<DevicesSettings owner={false} />));
  await act(async () => root.render(<DevicesSettings owner />));
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(container.querySelector<HTMLInputElement>("#lan-listener")?.checked).toBe(false);
});

it("reveals chat pairing only when requested and shares the device list", async () => {
  await act(async () => root.render(<DevicesSettings owner />));
  expect(api.installations).not.toHaveBeenCalled();
  await click("Pair a chat account");
  expect(api.installations).toHaveBeenCalledOnce();
  const form = container.querySelector("form")!;
  await act(async () =>
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  );
  expect(api.channelStart).toHaveBeenCalledWith({ installationId: "installation", botId: "bot" });
  expect(container.textContent).toContain("PAIRTEST1234");
  expect(container.textContent).toContain("private message");
});

it("says where the token of a new chat bot comes from", async () => {
  api.installations.mockResolvedValue([]);
  await act(async () => root.render(<DevicesSettings owner />));
  await click("Pair a chat account");
  expect(container.textContent).toContain("create a new bot with @BotFather");
  const service = container.querySelector<HTMLSelectElement>('[aria-label="Chat service"]')!;
  for (const [provider, hint] of [
    ["discord", "Message Content intent"],
    ["slack", "connections:write"],
  ] as const) {
    await act(async () => {
      service.value = provider;
      service.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain(hint);
    expect(container.textContent).not.toContain("@BotFather");
  }
});

it("says why a chat bot could not be connected", async () => {
  api.installations.mockResolvedValue([]);
  api.configure.mockRejectedValue(
    new ORPCError("FORBIDDEN", { message: "This bot belongs to another workspace." }),
  );
  await act(async () => root.render(<DevicesSettings owner />));
  await click("Pair a chat account");
  const form = container.querySelector("form")!;
  const submit = () =>
    act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await submit();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "This bot belongs to another workspace.",
  );
  api.configure.mockRejectedValue(new TypeError("Failed to fetch"));
  await submit();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Could not pair this account. Check its settings and try again.",
  );
});

it("uses an enabled server listener on a remote desktop without the managed-home refusal", async () => {
  window.ardurbotDesktop = {
    devices: {
      state: async () => ({ enabled: false, hints: [], available: false, mode: "existing" }),
      setEnabled: vi.fn(),
    },
  } as unknown as ArdurBotDesktop;
  await act(async () => root.render(<DevicesSettings owner />));
  expect(container.querySelector("#lan-listener")).toBeNull();
  expect(container.textContent).not.toContain(
    "Phone pairing needs a home run by this app. Set up This computer to use it.",
  );
  await click("Pair device");
  expect(api.start).toHaveBeenCalledWith(expect.objectContaining({ hints: [] }));
});
it("explains the operator switch and disables pairing on a headless home without a listener", async () => {
  api.list.mockResolvedValue({
    fingerprint: "a".repeat(64),
    pending: [],
    devices: [],
    listener: { enabled: false, hints: [] },
  });
  await act(async () => root.render(<DevicesSettings owner />));
  const status = container.querySelector('[role="status"]');
  expect(status?.textContent).toBe(
    "Pairing phones is switched off on this server. How to switch it on",
  );
  // The page names no setting: one alone keeps the server from starting.
  const [, anchor] = status!.querySelector("a")!.href.split("/docs/self-host.md#");
  const guide = readFileSync(path.join(import.meta.dirname, GUIDE), "utf8");
  const headings = [...guide.matchAll(/^## (.+)$/gm)].map(([, heading]) =>
    heading!.toLowerCase().replaceAll(" ", "-"),
  );
  expect(headings).toContain(anchor);
  expect(
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Pair device")
      ?.disabled,
  ).toBe(true);
});
it("does not send somebody who runs Ardur inside the app to a server setting", async () => {
  api.list.mockResolvedValue({
    fingerprint: "a".repeat(64),
    pending: [],
    devices: [],
    listener: { enabled: false, hints: [] },
  });
  window.ardurbotDesktop = {
    devices: {
      state: async () => ({ enabled: false, hints: [], available: false, mode: "new" }),
      setEnabled: vi.fn(),
    },
  } as unknown as ArdurBotDesktop;
  await act(async () => root.render(<DevicesSettings owner />));
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "Pairing phones is not available yet when Ardur runs inside this app. Connect the app to an Ardur server to pair a phone.",
  );
  expect(container.querySelector("#lan-listener")).toBeNull();
});
it("shows the development capability and preserves a known bridge reason", async () => {
  api.list.mockResolvedValue({
    fingerprint: "a".repeat(64),
    pending: [],
    devices: [],
    listener: { enabled: false, hints: [] },
  });
  const setEnabled = vi
    .fn()
    .mockRejectedValue(
      new Error(
        "Error invoking remote method 'desktop.devices.setEnabled': Error: Connect this Mac to your network first.",
      ),
    );
  window.ardurbotDesktop = {
    devices: {
      state: async () => ({ enabled: false, hints: [], available: true, mode: "existing" }),
      setEnabled,
    },
  } as unknown as ArdurBotDesktop;
  await act(async () => root.render(<DevicesSettings owner />));
  await act(async () => container.querySelector<HTMLInputElement>("#lan-listener")!.click());
  expect(setEnabled).toHaveBeenCalledWith(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Connect this Mac to your network first.",
  );
});
it("preserves known server reasons but hides unexpected diagnostics", async () => {
  api.start.mockRejectedValueOnce(new Error("These permissions are unavailable at home."));
  await act(async () => root.render(<DevicesSettings owner />));
  await click("Pair device");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "These permissions are unavailable at home.",
  );
  api.start.mockRejectedValueOnce(new Error("private database diagnostic"));
  await click("Pair device");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "This change could not finish; try again.",
  );
});

it("asks for a desktop update when an older bridge cannot report pairing capability", async () => {
  api.list.mockResolvedValue({
    fingerprint: "a".repeat(64),
    pending: [],
    devices: [],
    listener: { enabled: false, hints: [] },
  });
  window.ardurbotDesktop = {
    devices: {
      state: async () => ({ enabled: false, hints: [] }),
      setEnabled: vi.fn(),
    },
  } as unknown as ArdurBotDesktop;
  await act(async () => root.render(<DevicesSettings owner />));
  expect(container.querySelector("#lan-listener")).toBeNull();
  expect(container.textContent).toContain("Restart the desktop app to update it.");
});

it("forgets the update hint once the app answers again", async () => {
  vi.useFakeTimers();
  const devices = await api.list();
  api.list.mockResolvedValue({ ...devices, listener: { enabled: false, hints: [] } });
  const state = vi.fn().mockResolvedValue({ enabled: false, hints: [], available: true });
  state.mockRejectedValueOnce(new Error("busy"));
  window.ardurbotDesktop = {
    devices: { state, setEnabled: vi.fn() },
  } as unknown as ArdurBotDesktop;
  try {
    await act(async () => root.render(<DevicesSettings owner />));
    const hint = "Restart the desktop app to update it.";
    expect(container.textContent?.split(hint)).toHaveLength(2);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(container.textContent).not.toContain(hint);
    expect(container.querySelector("#lan-listener")).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("does not call a finished action failed when the list cannot be read after it", async () => {
  api.revoke.mockResolvedValue({ ok: true });
  await act(async () => root.render(<DevicesSettings owner />));
  api.list.mockRejectedValueOnce(new Error("offline"));
  await click("Revoke");
  expect(api.revoke).toHaveBeenCalledWith({ id: "phone" });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Devices are unavailable; reconnect to your home.",
  );
});

it("copies the exact QR payload and labels and revokes a CLI device", async () => {
  const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  const state = await api.list();
  state.devices[0].platform = "cli";
  state.devices[0].deviceName = "Terminal";
  api.list.mockResolvedValue(state);
  await act(async () => root.render(<DevicesSettings owner />));
  expect(container.textContent).toContain("Command line");
  await click("Pair device");
  await click("Copy pairing code");
  expect(clipboard.writeText).toHaveBeenCalledWith(JSON.stringify((await api.start()).payload));
  expect(qr).toHaveBeenCalledWith(clipboard.writeText.mock.calls[0]![0]);
  await click("Revoke");
  expect(api.revoke).toHaveBeenCalledWith({ id: "phone" });
});
