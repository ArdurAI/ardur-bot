// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  signUp: vi.fn(),
  signIn: vi.fn(),
  refetch: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("../lib/auth", () => ({
  authClient: {
    useSession: () => ({ data: null, isPending: false, refetch: auth.refetch }),
    signUp: { email: auth.signUp },
    signIn: { email: auth.signIn },
    requestPasswordReset: auth.reset,
  },
}));
vi.mock("../lib/rpc", () => ({ clearSpaceSelection: vi.fn() }));
vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray) => parts.join(""),
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Label: (props: ComponentProps<"label">) => (
    <label htmlFor={props.htmlFor} {...props}>
      {props.children}
    </label>
  ),
}));

import { AuthPage } from "./Auth";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete window.ardurbotDesktop;
  vi.unstubAllGlobals();
});

it("waits for the public session refetch before entering onboarding", async () => {
  let finishRefresh!: () => void;
  auth.signUp.mockResolvedValue({ data: { token: "fixture-token" }, error: null });
  auth.refetch.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishRefresh = resolve;
      }),
  );
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/sign-up"]}>
        <Routes>
          <Route path="/sign-up" element={<AuthPage mode="up" />} />
          <Route path="/onboarding" element={<output data-testid="onboarding">ready</output>} />
        </Routes>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(auth.signUp).toHaveBeenCalledOnce();
  expect(auth.refetch).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-testid="onboarding"]')).toBeNull();

  await act(async () => finishRefresh());
  expect(container.querySelector('[data-testid="onboarding"]')?.textContent).toBe("ready");
});

it.each([
  ["/sign-in?error=TOKEN_EXPIRED", "This link is invalid or expired. Sign in to get a new one."],
  ["/sign-in", undefined],
])("says why a confirmation link did not work: %s", async (address, message) => {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[address]}>
        <AuthPage mode="in" />
      </MemoryRouter>,
    );
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
});

it("keeps the guided destination through sign-up and returns there after registration", async () => {
  auth.signUp.mockResolvedValue({ data: { token: "fixture-token" }, error: null });
  auth.refetch.mockResolvedValue(undefined);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/sign-in?next=%2Fguided-onboarding%3Fstep%3Dmodel"]}>
        <Routes>
          <Route path="/sign-in" element={<AuthPage mode="in" />} />
          <Route path="/sign-up" element={<AuthPage mode="up" />} />
          <Route path="/guided-onboarding" element={<output data-testid="guided">ready</output>} />
          <Route path="/onboarding" element={<output data-testid="legacy">legacy</output>} />
        </Routes>
      </MemoryRouter>,
    );
  });
  expect(
    container.querySelector<HTMLAnchorElement>('a[href^="/sign-up"]')?.getAttribute("href"),
  ).toBe("/sign-up?next=%2Fguided-onboarding%3Fstep%3Dmodel");
  await act(async () => container.querySelector<HTMLAnchorElement>('a[href^="/sign-up"]')?.click());
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(container.querySelector('[data-testid="guided"]')?.textContent).toBe("ready");
  expect(container.querySelector('[data-testid="legacy"]')).toBeNull();
});

async function submitForgotPassword() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/forgot-password"]}>
        <AuthPage mode="forgot" />
      </MemoryRouter>,
    );
  });
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

it("sends the reset link when the button is pressed before the server has answered", async () => {
  const resetUrl = "https://bot.example.test/reset-password";
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockImplementation(async () => Response.json({ passwordReset: true, resetUrl })),
  );
  auth.reset.mockResolvedValue({ error: null });
  await submitForgotPassword();
  expect(auth.reset).toHaveBeenCalledWith({ email: "", redirectTo: resetUrl });
  expect(container.textContent).toContain("Check your email");
});

it("says who can help when the server sends no email", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ passwordReset: false, resetUrl: null })),
  );
  await submitForgotPassword();
  expect(container.querySelector('[role="status"]')?.textContent).toBe(
    "This server sends no email. The person who runs it can make a link for a new password.",
  );
  expect(container.querySelector("input")).toBeNull();
  expect(auth.reset).not.toHaveBeenCalled();
});

it("sets a new password in the desktop app that runs the server", async () => {
  const start = vi.fn(async () => undefined);
  const passwordReset = { available: async () => true, start };
  window.ardurbotDesktop = { passwordReset } as unknown as NonNullable<
    typeof window.ardurbotDesktop
  >;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ passwordReset: false, resetUrl: null })),
  );
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/forgot-password"]}>
        <AuthPage mode="forgot" />
      </MemoryRouter>,
    );
  });
  const button = container.querySelector<HTMLButtonElement>("button")!;
  expect(button.textContent).toBe("Choose a new password");
  expect(container.querySelector('[role="status"]')).toBeNull();
  await act(async () => button.click());
  expect(start).toHaveBeenCalledWith();
  expect(container.querySelector('[role="alert"]')).toBeNull();
  start.mockRejectedValueOnce(new Error("refused"));
  await act(async () => button.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not reset password");
});

it.each([
  [
    "the server does not answer",
    async () => {
      throw new TypeError("Failed to fetch");
    },
    "Could not reach the server",
  ],
])("names the reason when %s", async (_case, answer, message) => {
  vi.stubGlobal("fetch", vi.fn(answer));
  await submitForgotPassword();
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
  expect(auth.reset).not.toHaveBeenCalled();
});

it.each([
  [
    { status: 422, code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", message: "User already exists." },
    "An account with this email already exists.",
  ],
  [
    { status: 400, code: "VALIDATION_ERROR", message: "[body.email] Invalid email address" },
    "This is not a valid email address.",
  ],
  [{ status: 400, message: "Registration is closed" }, "Registration is closed"],
  [{ status: 502, statusText: "Bad Gateway" }, "Could not continue"],
])("says in plain words why a sign-up was refused", async (error, message) => {
  auth.signUp.mockResolvedValue({ data: null, error });
  await act(async () => {
    root.render(
      <MemoryRouter>
        <AuthPage mode="up" />
      </MemoryRouter>,
    );
  });
  await act(async () => {
    container
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
});
