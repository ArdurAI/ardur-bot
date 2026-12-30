// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate, useParams } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { authReturnPath } from "./lib/auth-return-path";
import { rpc } from "./lib/rpc";
import { readOpenTo, writeOpenTo } from "./pages/shell/open-to";

let mockSessionUser: { id: string } | null = { id: "viewer" };
let mockSessionPending = false;
const refetch = vi.fn<() => Promise<void>>();

vi.mock("./lib/auth", () => ({
  authClient: {
    useSession: () => ({
      data: mockSessionUser ? { user: mockSessionUser } : null,
      isPending: mockSessionPending,
      error: null,
      refetch,
    }),
  },
}));
vi.mock("./lib/performance", () => ({ markOnce: () => {}, markAfterPaint: () => {} }));
vi.mock("./components/PreferencesProvider", () => ({
  PreferencesProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./pages/system/QuickComposer", () => ({ QuickComposer: () => null }));
vi.mock("./pages/Auth", () => ({
  AuthPage: ({ mode }: { mode: string }) => {
    const location = useLocation();
    return (
      <output data-testid="auth-page">{`${mode}:${location.pathname}${location.search}`}</output>
    );
  },
  PasswordResetPage: () => null,
}));
vi.mock("./pages/Onboarding", () => ({
  OnboardingPage: () => <output data-testid="onboarding-page">onboarding</output>,
}));
vi.mock("./pages/GuidedOnboarding", () => ({
  GuidedOnboardingPage: () => (
    <output data-testid="guided-onboarding-page">guided account setup</output>
  ),
}));
vi.mock("./pages/ide/IdePage", () => ({ default: () => <output>ide</output> }));
vi.mock("./pages/Shell", () => ({
  ShellPage: ({
    dashboard,
    team,
    board,
  }: {
    dashboard?: boolean;
    team?: boolean;
    board?: boolean;
  }) => {
    const params = useParams();
    return (
      <output>
        {dashboard
          ? "dashboard"
          : team
            ? "team"
            : board
              ? "board"
              : `bots:${params.botId ?? params.groupId ?? "list"}`}
      </output>
    );
  },
}));
vi.mock("./pages/IntegrationSetup", () => ({ IntegrationSetupPage: () => null }));
vi.mock("./pages/LocalSettings", () => ({ LocalSettingsPage: () => null }));
vi.mock("./pages/McpOAuthCallback", () => ({ McpOAuthCallbackPage: () => null }));
vi.mock("./pages/SharedCommand", () => ({
  SharedCommandPage: () => null,
  SharedCommandSignIn: () => null,
}));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  mockSessionUser = { id: "viewer" };
  mockSessionPending = false;
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    clear: () => storage.clear(),
    get length() {
      return storage.size;
    },
  });
  node = document.createElement("div");
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it.each([
  ["/app", "dashboard"],
  ["/app/board?workspace=board&item=item-1", "dashboard"],
  ["/app?view=board", "dashboard"],
  ["/app/bots", "bots:list"],
  ["/app/bot-id?m=message", "bots:bot-id"],
  ["/app/g/group-id", "bots:group-id"],
  ["/app/team", "team"],
  ["/app/board", "dashboard"],
])("preserves %s", async (path, expected) => {
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path!]}>
        <App />
      </MemoryRouter>,
    ),
  );
  expect(node.textContent).toBe(expected);
});
it("honors the local Open to setting, while explicit Dashboard navigation still works", async () => {
  expect(readOpenTo()).toBe("dashboard");
  writeOpenTo("bots");
  expect(readOpenTo()).toBe("bots");
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/app"]}>
        <App />
      </MemoryRouter>,
    ),
  );
  expect(node.textContent).toBe("bots:list");
  await act(async () =>
    root.render(
      <MemoryRouter key="explicit" initialEntries={["/app?view=dashboard"]}>
        <App />
      </MemoryRouter>,
    ),
  );
  expect(node.textContent).toBe("dashboard");
  writeOpenTo("dashboard");
});
it("defaults malformed preferences to Dashboard and does not use an account identifier", () => {
  localStorage.setItem("ardurbot:open-to", "other");
  expect(readOpenTo()).toBe("dashboard");
  writeOpenTo("bots");
  expect(localStorage.length).toBe(1);
  writeOpenTo("dashboard");
});

it("keeps a deferred desktop model on the authenticated guided route", async () => {
  vi.stubGlobal("ardurbotDesktop", {
    guidedSetup: { returnToSetup: vi.fn(), refreshAccount: vi.fn() },
  });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/guided-onboarding?step=finish"]}>
        <App />
      </MemoryRouter>,
    ),
  );
  expect(node.querySelector('[data-testid="guided-onboarding-page"]')?.textContent).toBe(
    "guided account setup",
  );
  expect(node.querySelector('[data-testid="onboarding-page"]')).toBeNull();
});

it("returns an authenticated registration route to guided account setup", async () => {
  vi.stubGlobal("ardurbotDesktop", { guidedSetup: { returnToSetup: vi.fn() } });
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/sign-up?next=%2Fguided-onboarding%3Fstep%3Dmodel"]}>
        <App />
      </MemoryRouter>,
    ),
  );
  expect(node.querySelector('[data-testid="guided-onboarding-page"]')).not.toBeNull();
});

it.each([
  ["/onboarding", "/sign-in?next=%2Fonboarding"],
  ["/guided-onboarding?step=finish", "/sign-in?next=%2Fguided-onboarding%3Fstep%3Dfinish"],
  ["/mcp/oauth/callback", "/sign-in?next=%2Fmcp%2Foauth%2Fcallback"],
  [
    "/mcp/oauth/callback?code=sample&state=local-state",
    "/sign-in?next=%2Fmcp%2Foauth%2Fcallback%3Fcode%3Dsample%26state%3Dlocal-state",
  ],
  ["/integrations/setup", "/sign-in?next=%2Fintegrations%2Fsetup"],
  ["/integrations/setup?mode=mcp", "/sign-in?next=%2Fintegrations%2Fsetup%3Fmode%3Dmcp"],
  ["/app/board", "/sign-in?next=%2Fapp%2Fboard"],
  ["/app/ide", "/sign-in?next=%2Fapp%2Fide"],
  ["/app/team", "/sign-in?next=%2Fapp%2Fteam"],
  ["/app", "/sign-in?next=%2Fapp"],
  ["/app/bots", "/sign-in?next=%2Fapp%2Fbots"],
  ["/app/g/group-id", "/sign-in?next=%2Fapp%2Fg%2Fgroup-id"],
  ["/app/bot-id", "/sign-in?next=%2Fapp%2Fbot-id"],
])(
  "redirects unauthenticated visit to %s to sign-in with preserved return path",
  async (path, expectedSignIn) => {
    mockSessionUser = null;
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>,
      ),
    );
    expect(node.querySelector('[data-testid="auth-page"]')?.textContent).toBe(
      `in:${expectedSignIn}`,
    );
    expect(
      authReturnPath(new URL(expectedSignIn, "http://localhost").searchParams.get("next")),
    ).toBe(path);
  },
);

it("keeps the sign-up form in place while the session is asked for again", async () => {
  mockSessionUser = null;
  const show = () =>
    act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/sign-up"]}>
          <App />
        </MemoryRouter>,
      ),
    );
  await show();
  const form = node.querySelector('[data-testid="auth-page"]');
  expect(form).not.toBeNull();
  // What Better Auth reports when the tab becomes visible again.
  mockSessionPending = true;
  await show();
  expect(node.querySelector('[data-testid="auth-page"]')).toBe(form);
});

it("waits for the new session after signing in instead of going back to the sign-in page", async () => {
  mockSessionUser = null;
  const show = () =>
    act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/sign-up"]}>
          <Go />
          <App />
        </MemoryRouter>,
      ),
    );
  let go!: ReturnType<typeof useNavigate>;
  const Go = () => {
    go = useNavigate();
    return null;
  };
  await show();
  mockSessionPending = true;
  await act(async () => go("/onboarding"));
  await show();
  expect(node.querySelector('[data-testid="auth-page"]')).toBeNull();
  mockSessionPending = false;
  mockSessionUser = { id: "new" };
  await show();
  expect(node.querySelector('[data-testid="onboarding-page"]')).not.toBeNull();
});

it("looks at the session at once when the server refuses the sign-in of a request", async () => {
  const render = () =>
    act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/app/bot-id"]}>
          <App />
        </MemoryRouter>,
      ),
    );
  let done = () => {};
  refetch.mockReset().mockImplementation(() => new Promise((resolve) => (done = resolve)));
  const answer = vi.fn(async () => new Response("{}", { status: 503 }));
  vi.stubGlobal("fetch", answer);
  await render();
  const ask = () => act(async () => void (await rpc.me().catch(() => undefined)));
  await ask();
  expect(answer).toHaveBeenCalledOnce();
  expect(refetch).not.toHaveBeenCalled();

  answer.mockImplementation(async () => new Response("{}", { status: 401 }));
  await ask();
  await ask();
  expect(refetch).toHaveBeenCalledOnce();
  expect(node.textContent).toBe("bots:bot-id");

  // The sign-in is good and only a space is gone: no look after look while requests are refused.
  vi.useFakeTimers();
  await act(async () => done());
  await ask();
  expect(refetch).toHaveBeenCalledOnce();
  // The refusal during the pause is not forgotten.
  await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
  expect(refetch).toHaveBeenCalledTimes(2);

  // The person really is signed out, and comes back to the same page after signing in.
  mockSessionUser = null;
  await act(async () => done());
  await render();
  expect(node.textContent).toBe("in:/sign-in?next=%2Fapp%2Fbot-id");
  vi.useRealTimers();
});
