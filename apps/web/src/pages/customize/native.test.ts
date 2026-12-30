import { ORPCError } from "@orpc/client";
import { expect, it, vi } from "vitest";

vi.mock("../../lib/desktop", () => ({ desktopBridge: () => undefined }));

import { customizationReason } from "./native";

const fromDesktop = (text: string) =>
  new Error(`Error invoking remote method 'desktop.customization.list': ${text}`);

it("keeps a reason written for people and drops what the system says", () => {
  const locked = "Unlock secure storage, then try again.";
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
