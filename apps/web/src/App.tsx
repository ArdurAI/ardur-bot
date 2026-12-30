import { LOCAL_SETTINGS_PAGE } from "@ardurbot/contracts";
import { Button } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import {
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Navigate, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import { LoadingState } from "./components/ai/primitives";
import { PreferencesProvider } from "./components/PreferencesProvider";
import { ShellSkeleton } from "./components/ShellSkeleton";
import { authClient } from "./lib/auth";
import { authReturnPath } from "./lib/auth-return-path";
import { publishDockWaitingCount } from "./lib/dock-badge";
import { markAfterPaint, markOnce } from "./lib/performance";
import { resetPreferences } from "./lib/preferences";
import { lazy, waitsFor, watchServerReturn } from "./lib/preload-recovery";
import { onUnauthorized } from "./lib/rpc";
import type { SessionGate } from "./lib/session-gate";
import { heldSessionGate, sessionGate, sessionRetryDelayMs } from "./lib/session-gate";
import { useOpenTo } from "./pages/shell/open-to";

const SESSION_LOOK_PAUSE_MS = 5_000;

const IdePage = lazy(() => import("./pages/ide/IdePage"));
const ShellPage = lazy(() =>
  import("./pages/Shell").then((module) => ({ default: module.ShellPage })),
);

// Pages for their own routes load with the route; nothing else needs them at startup.
const IntegrationSetupPage = lazy(() =>
  import("./pages/IntegrationSetup").then((module) => ({
    default: module.IntegrationSetupPage,
  })),
);
const LocalSettingsPage = lazy(() =>
  import("./pages/LocalSettings").then((module) => ({ default: module.LocalSettingsPage })),
);
const McpOAuthCallbackPage = lazy(() =>
  import("./pages/McpOAuthCallback").then((module) => ({
    default: module.McpOAuthCallbackPage,
  })),
);
const QuickComposer = lazy(() =>
  import("./pages/system/QuickComposer").then((module) => ({ default: module.QuickComposer })),
);
const SharedCommandPage = lazy(() =>
  import("./pages/SharedCommand").then((module) => ({ default: module.SharedCommandPage })),
);
const SharedCommandSignIn = lazy(() =>
  import("./pages/SharedCommand").then((module) => ({ default: module.SharedCommandSignIn })),
);

const AuthPage = lazy(() =>
  import("./pages/Auth").then((module) => ({ default: module.AuthPage })),
);
const PasswordResetPage = lazy(() =>
  import("./pages/Auth").then((module) => ({ default: module.PasswordResetPage })),
);
const OnboardingPage = lazy(() =>
  import("./pages/Onboarding").then((module) => ({ default: module.OnboardingPage })),
);
const GuidedOnboardingPage = lazy(() =>
  import("./pages/GuidedOnboarding").then((module) => ({ default: module.GuidedOnboardingPage })),
);
const WelcomePage = lazy(() =>
  import("./pages/Welcome").then((module) => ({ default: module.WelcomePage })),
);
const NotFoundPage = lazy(() => import("./pages/NotFound"));

export function App() {
  if (window.location.pathname === LOCAL_SETTINGS_PAGE)
    return (
      <Suspense fallback={<div className="h-full bg-background" />}>
        <LocalSettingsPage />
      </Suspense>
    );
  return (
    <>
      <SessionApp />
      <ServerWait />
    </>
  );
}

/** Says why a page that somebody opened does not come yet. */
function ServerWait() {
  const waits = useSyncExternalStore(watchServerReturn, waitsFor);
  return (
    <div aria-live="polite">
      {waits ? (
        <p className="pointer-events-none fixed inset-x-0 top-16 z-50 mx-auto w-fit rounded-full border border-border bg-popover px-4 py-2 text-[13.5px] text-popover-foreground shadow-md">
          {waits === "server" ? (
            <>
              <Trans>Can&apos;t reach the server.</Trans> <Trans>Reconnecting</Trans>…
            </>
          ) : (
            <>
              <Trans>Could not load</Trans>{" "}
              <Button
                variant="link"
                size="xs"
                className="pointer-events-auto"
                onClick={() => window.location.reload()}
              >
                <Trans>Reload</Trans>
              </Button>
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}

function SessionApp() {
  const [searchParams] = useSearchParams();
  const signInDestination = authReturnPath(searchParams.get("next"));
  const session = authClient.useSession();
  const [previousGate, setPreviousGate] = useState<SessionGate>("loading");
  const gate = heldSessionGate(sessionGate(session), previousGate);
  if (gate !== previousGate) setPreviousGate(gate);
  useEffect(() => {
    if (gate === "anonymous") {
      resetPreferences();
      publishDockWaitingCount(0);
    }
  }, [gate]);

  // Look at once when the server refuses a sign-in, instead of saying "try again" until the next
  // regular look. Only the answer to this look decides whether the person is signed out.
  const refetchRef = useRef(session.refetch);
  refetchRef.current = session.refetch;
  useEffect(() => {
    let looking = false;
    let again = false;
    const look = () => {
      again = looking;
      if (looking) return;
      looking = true;
      // The sign-in can be good and only a space gone. Then every request is refused, so pause.
      void refetchRef.current().finally(() => {
        setTimeout(() => {
          looking = false;
          // The sign-in can also have ended during the pause.
          if (again) look();
        }, SESSION_LOOK_PAUSE_MS);
      });
    };
    return onUnauthorized(look);
  }, []);

  useLayoutEffect(() => {
    if (session.isPending) return;
    markOnce("rk:renderer:session-committed");
    markAfterPaint("rk:renderer:session-painted");
  }, [session.isPending]);

  if (gate === "unreachable") {
    return <SessionUnavailable refetch={session.refetch} />;
  }
  if (gate === "loading") {
    return window.location.pathname.startsWith("/app") ? (
      <ShellSkeleton />
    ) : (
      <div
        className="grid h-full place-items-center text-muted-foreground"
        data-ardur-app-state="session-pending"
      >
        <Trans>Loading…</Trans>
      </div>
    );
  }

  const user = session.data?.user;
  const content = (
    <div className="h-full" data-ardur-app-state="ready">
      <Suspense
        fallback={
          user && window.location.pathname.startsWith("/app") ? (
            <ShellSkeleton />
          ) : (
            <div className="h-full bg-background" />
          )
        }
      >
        <Routes>
          <Route
            path="/desktop/quick-access"
            element={<QuickComposer signedIn={Boolean(user)} />}
          />
          <Route
            path="/commands/:runId/:commandId"
            element={user ? <SharedCommandPage /> : <SharedCommandSignIn />}
          />
          <Route path="/" element={user ? <Navigate to="/app" replace /> : <WelcomePage />} />
          <Route
            path="/sign-in"
            element={
              user ? <Navigate to={signInDestination} replace /> : <AuthPage key="in" mode="in" />
            }
          />
          <Route
            path="/sign-up"
            element={
              user ? (
                <Navigate
                  to={searchParams.has("next") ? signInDestination : "/onboarding"}
                  replace
                />
              ) : (
                <AuthPage key="up" mode="up" />
              )
            }
          />
          <Route
            path="/forgot-password"
            element={
              user ? <Navigate to="/app" replace /> : <AuthPage key="forgot" mode="forgot" />
            }
          />
          <Route path="/reset-password" element={<PasswordResetPage />} />
          <Route
            path="/onboarding"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <OnboardingPage />
              </RequireAuth>
            }
          />
          <Route
            path="/guided-onboarding"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                {window.ardurbotDesktop?.guidedSetup ? (
                  <GuidedOnboardingPage />
                ) : (
                  <Navigate to="/onboarding" replace />
                )}
              </RequireAuth>
            }
          />
          <Route
            path="/mcp/oauth/callback"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <McpOAuthCallbackPage />
              </RequireAuth>
            }
          />
          <Route
            path="/integrations/setup"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <IntegrationSetupPage />
              </RequireAuth>
            }
          />
          <Route
            path="/app/board"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <ShellPage dashboard />
              </RequireAuth>
            }
          />
          <Route
            path="/app/ide"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <IdePage />
              </RequireAuth>
            }
          />
          <Route
            path="/app/team"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <StartPage team />
              </RequireAuth>
            }
          />
          <Route
            path="/app"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <StartPage dashboard />
              </RequireAuth>
            }
          />
          <Route
            path="/app/bots"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <StartPage />
              </RequireAuth>
            }
          />
          <Route
            path="/app/g/:groupId"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <StartPage />
              </RequireAuth>
            }
          />
          <Route
            path="/app/:botId"
            element={
              <RequireAuth user={user} pending={session.isPending}>
                <StartPage />
              </RequireAuth>
            }
          />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </div>
  );
  return user ? (
    <PreferencesProvider key={user.id} userId={user.id}>
      {content}
    </PreferencesProvider>
  ) : (
    content
  );
}

/**
 * A session lookup that never reached the server is not a sign-out, so the app
 * waits and retries here instead of routing to sign-in and stranding a signed-in
 * user. Better Auth only polls once a session exists, so the retry lives here.
 */
function SessionUnavailable({ refetch }: { refetch: () => Promise<void> }) {
  const { t } = useLingui();
  const [attempt, setAttempt] = useState(0);
  const [retryKey, setRetryKey] = useState(0);
  const retryImmediately = useRef(false);
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;

  useEffect(() => {
    let cancelled = false;
    const delay = retryImmediately.current ? 0 : sessionRetryDelayMs(attempt);
    retryImmediately.current = false;
    const timer = setTimeout(() => {
      void refetchRef.current().finally(() => {
        if (!cancelled) setAttempt((value) => value + 1);
      });
    }, delay);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [attempt, retryKey]);

  return (
    <div className="grid h-full place-items-center bg-background px-6 text-center">
      <div className="flex flex-col items-center">
        <LoadingState label={t`Reconnecting`} />
        <p className="mt-3 text-[13.5px] text-muted-foreground">
          <Trans>Can&apos;t reach the server.</Trans>
        </p>
        <div className="mt-4">
          <Button
            variant="secondary"
            className="rounded-full"
            onClick={() => {
              retryImmediately.current = true;
              setAttempt(0);
              setRetryKey((key) => key + 1);
            }}
          >
            <Trans>Retry now</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}

function RequireAuth({
  user,
  pending,
  children,
}: {
  user: unknown;
  pending: boolean;
  children: React.ReactElement;
}) {
  const location = useLocation();
  // Right after signing in, the page changes before the new session has arrived.
  if (!user && pending) return <ShellSkeleton />;
  if (!user) {
    const next = location.pathname + location.search;
    return <Navigate to={`/sign-in?next=${encodeURIComponent(next)}`} replace />;
  }
  return children;
}

function StartPage({ dashboard = false, team = false }: { dashboard?: boolean; team?: boolean }) {
  const openTo = useOpenTo();
  const [params] = useSearchParams();
  return dashboard &&
    openTo === "bots" &&
    !["dashboard", "board"].includes(params.get("view") ?? "") ? (
    <Navigate to="/app/bots" replace />
  ) : (
    <ShellPage dashboard={dashboard} team={team} />
  );
}
