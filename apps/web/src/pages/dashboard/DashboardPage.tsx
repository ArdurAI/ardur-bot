import { TEAM_REFRESH_MS } from "@ardurbot/core";
import { Button, Skeleton } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react";
import { Trans } from "@lingui/react/macro";
import type { ErrorInfo, ReactNode } from "react";
import { Component, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { lazy } from "../../lib/preload-recovery";
import { DashboardAccountArea } from "./DashboardAccountArea";
import type { DashboardPanel, PanelActions } from "./panels";
import { useDashboardPanels } from "./panels";
import type { LogOutState } from "./use-account-menu";

type Cached = { data: unknown; at: number };
let cacheScope = "";
const cache = new Map<string, Cached>();
export function clearDashboardCache() {
  cache.clear();
  cacheScope = "";
}

const LearningDialog = lazy(() => import("./LearningDialog"));
const Board = lazy(() => import("../board/Board").then((module) => ({ default: module.Board })));

export function DashboardPage({
  scope,
  spaceId,
  account,
  hasBoard,
  ...actions
}: {
  scope: string;
  spaceId?: string;
  /** Boards belong to the owner of the server. Nobody else can open one. */
  hasBoard: boolean;
  account: {
    name: string;
    menuOpen: boolean;
    onMenuOpenChange: (open: boolean) => void;
    onUsage: () => void;
    logOutState: LogOutState;
    onLogOut: () => void;
  };
} & Pick<PanelActions, "openSettings">) {
  const [learningOpen, setLearningOpen] = useState(false);
  const panels = useDashboardPanels().filter((panel) => hasBoard || panel.id !== "work");
  const location = useLocation();
  const boardAddress =
    location.pathname === "/app/board" ||
    new URLSearchParams(location.search).get("view") === "board";
  const board = hasBoard && boardAddress;
  if (cacheScope !== scope) {
    cache.clear();
    cacheScope = scope;
  }
  return (
    <section className="min-h-0 flex-1 overflow-auto p-4 md:p-6" data-testid="dashboard">
      {boardAddress && !hasBoard ? <Navigate to="/app?view=dashboard" replace /> : null}
      <h1 id="dashboard-heading" className="mb-3 text-lg font-medium">
        <Trans>Dashboard</Trans>
      </h1>
      {hasBoard ? (
        <nav
          aria-labelledby="dashboard-heading"
          className="mb-5 flex w-fit gap-0.5 rounded-lg bg-muted p-0.5"
        >
          <Link
            to="/app?view=dashboard"
            aria-current={!board ? "page" : undefined}
            className={`rounded-md px-3 py-1 text-sm ${!board ? "bg-background shadow-sm" : "text-muted-foreground"}`}
          >
            <Trans>Overview</Trans>
          </Link>
          <Link
            to="/app/board"
            aria-current={board ? "page" : undefined}
            className={`rounded-md px-3 py-1 text-sm ${board ? "bg-background shadow-sm" : "text-muted-foreground"}`}
          >
            <Trans>Board</Trans>
          </Link>
        </nav>
      ) : null}
      {board ? (
        <Suspense fallback={<PanelSkeleton />}>
          {spaceId ? (
            <Board
              key={scope}
              scope={scope}
              spaceId={spaceId}
              openSettings={() => actions.openSettings("boards")}
            />
          ) : (
            <PanelSkeleton />
          )}
        </Suspense>
      ) : (
        <>
          <DashboardAccountArea
            name={account.name}
            menuOpen={account.menuOpen}
            onMenuOpenChange={account.onMenuOpenChange}
            onSettings={() => actions.openSettings("general")}
            onIntegrations={() => actions.openSettings("integrations")}
            onUsage={account.onUsage}
            logOutState={account.logOutState}
            onLogOut={account.onLogOut}
          />
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 lg:grid-cols-2">
            {panels.map((panel) =>
              spaceId ? (
                <DashboardPanelView
                  key={`${scope}:${panel.id}`}
                  panel={panel}
                  scope={scope}
                  spaceId={spaceId}
                  {...actions}
                  openLearning={() => setLearningOpen(true)}
                />
              ) : (
                <DashboardPanelFrame key={panel.id} panel={panel}>
                  <PanelSkeleton />
                </DashboardPanelFrame>
              ),
            )}
          </div>
        </>
      )}
      {learningOpen ? (
        <Suspense fallback={null}>
          <LearningDialog onClose={() => setLearningOpen(false)} />
        </Suspense>
      ) : null}
    </section>
  );
}

export function DashboardPanelView({
  panel,
  scope,
  spaceId,
  ...actions
}: {
  panel: DashboardPanel;
  scope: string;
  spaceId: string;
} & Omit<PanelActions, "refresh">) {
  const { i18n } = useLingui();
  const [value, setValue] = useState<Cached | undefined>(() =>
    cacheScope === scope ? cache.get(panel.id) : undefined,
  );
  const [error, setError] = useState(false);
  const [renderKey, setRenderKey] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const pending = useRef<Promise<void> | null>(null);
  const lastRead = useRef(value?.at ?? 0);
  const refresh = useCallback((): Promise<void> => {
    if (pending.current) return pending.current;
    const abort = controller.current;
    if (!abort || abort.signal.aborted) return Promise.resolve();
    const request = panel
      .load({ signal: abort.signal, spaceId })
      .then((data) => {
        if (abort.signal.aborted) return;
        const next = { data, at: Date.now() };
        if (cacheScope === scope) cache.set(panel.id, next);
        lastRead.current = next.at;
        setValue(next);
        setError(false);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      })
      .finally(() => {
        if (pending.current === request) pending.current = null;
      });
    pending.current = request;
    return request;
  }, [panel, scope, spaceId]);
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    pending.current = null;
    const poll = () => {
      if (!document.hidden && Date.now() - lastRead.current >= TEAM_REFRESH_MS) void refresh();
    };
    poll();
    const timer = setInterval(poll, TEAM_REFRESH_MS);
    document.addEventListener("visibilitychange", poll);
    return () => {
      abort.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [refresh]);
  const retry = () => {
    setRenderKey((key) => key + 1);
    void refresh();
  };
  return (
    <DashboardPanelFrame panel={panel}>
      {error ? <PanelError retry={retry} /> : null}
      {!value && !error ? <PanelSkeleton /> : null}
      {value ? (
        <PanelBoundary key={renderKey} retry={retry}>
          {value.data === null ? (
            <p className="text-sm text-muted-foreground">{i18n._(panel.empty)}</p>
          ) : (
            <Suspense fallback={<PanelSkeleton />}>
              {panel.render(value.data, { ...actions, refresh })}
            </Suspense>
          )}
        </PanelBoundary>
      ) : null}
    </DashboardPanelFrame>
  );
}

function DashboardPanelFrame({ panel, children }: { panel: DashboardPanel; children: ReactNode }) {
  const { i18n } = useLingui();
  return (
    <section
      data-panel={panel.id}
      data-group={panel.group}
      className={`min-w-0 rounded-xl border border-border bg-card p-4 ${panel.group === "now" ? "lg:col-span-2" : ""}`}
    >
      <h2 className="mb-3 text-sm font-medium">{i18n._(panel.title)}</h2>
      {children}
    </section>
  );
}

function PanelSkeleton() {
  return <Skeleton aria-busy="true" className="h-20 rounded-lg" />;
}

function PanelError({ retry }: { retry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-2 text-sm">
      <span>
        <Trans>Could not load</Trans>
      </span>
      <Button variant="ghost" size="sm" onClick={retry}>
        <Trans>Retry</Trans>
      </Button>
    </div>
  );
}
class PanelBoundary extends Component<
  { children: ReactNode; retry: () => void },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    /* The inline retry stays local to this panel. */
  }
  override render() {
    return this.state.failed ? <PanelError retry={this.props.retry} /> : this.props.children;
  }
}
