import type { CommandBlock } from "@ardurbot/contracts";
import { refusedByServer } from "@ardurbot/core";
import { Button } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "react-router-dom";
import { ThreadCommandBlock } from "../components/ThreadCommandBlock";
import { rpc } from "../lib/rpc";

export function SharedCommandPage() {
  const { t } = useLingui();
  const { runId = "", commandId = "" } = useParams();
  const [params] = useSearchParams();
  const spaceId = params.get("space") ?? undefined;
  const [block, setBlock] = useState<CommandBlock | null>(null);
  const [problem, setProblem] = useState<"denied" | "unread" | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setBlock(null);
    setProblem(null);
    void rpc.commands.open({ runId, commandId }, { context: { spaceId } }).then(
      (value) => {
        if (!cancelled) setBlock(value);
      },
      (error) => {
        if (!cancelled) setProblem(refusedByServer(error) ? "denied" : "unread");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [runId, commandId, spaceId, attempt]);
  return (
    <main className="mx-auto max-w-3xl p-6">
      {block ? (
        <ThreadCommandBlock key={block.commandId} block={block} spaceId={spaceId} fresh />
      ) : (
        <p role="status">
          {problem === "denied"
            ? t`This command is not available to this account.`
            : problem === "unread"
              ? t`Could not load data`
              : t`Loading…`}
        </p>
      )}
      {problem === "unread" ? (
        <Button
          size="sm"
          variant="outline"
          className="me-4 mt-4"
          onClick={() => setAttempt((count) => count + 1)}
        >
          <Trans>Retry</Trans>
        </Button>
      ) : null}
      {block || problem ? (
        <Link to="/app" className="mt-4 inline-block text-sm underline">
          <Trans>Back to home</Trans>
        </Link>
      ) : null}
    </main>
  );
}

export function SharedCommandSignIn() {
  const location = useLocation();
  return (
    <Navigate
      to={`/sign-in?${new URLSearchParams({ next: location.pathname + location.search })}`}
      replace
    />
  );
}
