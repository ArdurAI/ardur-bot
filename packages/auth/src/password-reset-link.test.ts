import { expect, it, vi } from "vitest";
import type { Auth } from "./index.js";
import { passwordResetLink } from "./password-reset-link.js";

const MESSAGING = "person@messaging.invalid";

function authWith(user: { id: string; email: string } | null) {
  const internalAdapter = {
    findUserByEmail: vi.fn(async () => (user ? { user, accounts: [] } : null)),
    createVerificationValue: vi.fn(async (_value: Record<string, unknown>) => undefined),
  };
  return { auth: { $context: { internalAdapter } } as unknown as Auth, internalAdapter };
}

it("makes a link for one hour that the reset page understands", async () => {
  const { auth, internalAdapter } = authWith({ id: "user-1", email: "a@example.test" });
  const before = Date.now();
  const link = await passwordResetLink(auth, "https://bot.example.test", " a@example.test ");
  expect(internalAdapter.findUserByEmail).toHaveBeenCalledWith("a@example.test");
  const url = new URL(link!);
  expect(url.origin + url.pathname).toBe("https://bot.example.test/reset-password");
  const [saved] = internalAdapter.createVerificationValue.mock.calls[0]!;
  expect(saved.identifier).toBe(`reset-password:${url.searchParams.get("token")}`);
  expect(saved.value).toBe("user-1");
  const lifetime = (saved.expiresAt as Date).getTime() - before;
  expect(lifetime).toBeGreaterThanOrEqual(3_600_000);
  expect(lifetime).toBeLessThan(3_610_000);
});

it.each([
  ["nobody uses", "b@example.test", null],
  ["only a chat app uses", MESSAGING, { id: "user-2", email: MESSAGING }],
])("makes no link for an address that %s", async (_case, email, user) => {
  const { auth, internalAdapter } = authWith(user);
  expect(await passwordResetLink(auth, "https://bot.example.test", email)).toBeNull();
  expect(internalAdapter.createVerificationValue).not.toHaveBeenCalled();
});
