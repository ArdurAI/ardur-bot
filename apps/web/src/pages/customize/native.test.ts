import { ORPCError } from "@orpc/client";
import { expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../../lib/desktop", () => ({ desktopBridge: () => bridge.current }));

import { customizationReason, ensureCustomizationHost, settingsUnreadable } from "./native";

const fromDesktop = (text: string) =>
  new Error(`Error invoking remote method 'desktop.customization.list': ${text}`);

it("keeps a reason written for people and drops what the system says", () => {
  const locked = "Unlock this computer's password store, then quit and reopen the app.";
  expect(customizationReason(fromDesktop(`Error: ${locked}`))).toBe(locked);
  expect(customizationReason(fromDesktop("Error: A bundle file replaces a directory."))).toBe(
    "A bundle file replaces a directory.",
  );
  expect(customizationReason(new Error("Connect this computer first."))).toBe(
    "Connect this computer first.",
  );
  for (const text of [
    "Error: ENOENT: no such file or directory, open '/home/me/extensions.enc'",
    "Error: net::ERR_CONNECTION_REFUSED",
    "TypeError: Cannot read properties of undefined (reading 'id')",
    "TimeoutError: The operation was aborted due to timeout.",
    "SyntaxError: Unexpected token < in JSON.",
  ])
    expect(customizationReason(fromDesktop(text))).toBe("");
  expect(customizationReason(new TypeError("Failed to fetch"))).toBe("");
});

it("takes the server's reason as it is, and no general fault", () => {
  const reason = "SKILL.md: line 3: expected a name";
  expect(customizationReason(fromDesktop(`ServerRefusal: ${reason}`))).toBe(reason);
  expect(customizationReason(new ORPCError("BAD_REQUEST", { message: reason }))).toBe(reason);
  expect(
    customizationReason(new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal error." })),
  ).toBe("");
});

it("knows settings that this computer cannot open", () => {
  const reason = "This computer cannot open the settings of your extensions.";
  const error = fromDesktop(`SettingsUnreadable: ${reason}`);
  expect(settingsUnreadable(error)).toBe(true);
  expect(customizationReason(error)).toBe(reason);
  expect(
    settingsUnreadable(
      fromDesktop("Error: Unlock this computer's password store, then quit and reopen the app."),
    ),
  ).toBe(false);
});

it("asks for a pairing only when the app is connected to another server", async () => {
  const setup = vi.fn(async () => undefined);
  const app = (packaged: boolean, state: object) => ({
    customization: { info: async () => ({ packaged }) },
    host: { state: async () => state, setup },
  });
  // The app's own services run on this computer: there is nothing to pair with.
  bridge.current = app(true, { configured: false, local: true });
  await ensureCustomizationHost();
  bridge.current = app(true, { configured: true });
  await ensureCustomizationHost();
  bridge.current = app(false, { configured: false });
  await ensureCustomizationHost();
  expect(setup).not.toHaveBeenCalled();
  bridge.current = app(true, { configured: false });
  await ensureCustomizationHost();
  expect(setup).toHaveBeenCalledOnce();
});
