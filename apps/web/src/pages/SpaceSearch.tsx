import type { SearchHit } from "@ardurbot/contracts";
import { Button } from "@ardurbot/ui-web";
import { Trans } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";

/** Searches the space while the person types. */
export function useSpaceSearch(query: string) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!query) {
      setHits([]);
      setStatus("loading");
      return;
    }
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      setStatus("loading");
      void rpc.search.query({ q: query }).then(
        (result) => {
          if (abort.signal.aborted) return;
          setHits(result.hits);
          setStatus("ready");
        },
        () => {
          if (!abort.signal.aborted) setStatus("failed");
        },
      );
    }, 200);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [query, attempt]);
  const retry = () => {
    setStatus("loading");
    setAttempt((count) => count + 1);
  };
  return { hits, status, retry };
}

export function SpaceSearchResults({
  search: { hits, status, retry },
  onRetry,
  onSelect,
}: {
  search: ReturnType<typeof useSpaceSearch>;
  /** The button goes away, so the focus needs another place. */
  onRetry: () => void;
  onSelect: (hit: SearchHit) => void;
}) {
  if (status === "failed") {
    return (
      <div role="alert" className="px-3 py-4 text-[14px] text-muted-foreground">
        <Trans>Could not search</Trans>{" "}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            retry();
            onRetry();
          }}
        >
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  }
  if (status === "loading") {
    return (
      <div className="px-3 py-4 text-[14px] text-muted-foreground">
        <Trans>Searching…</Trans>
      </div>
    );
  }
  if (!hits.length) {
    return (
      <div className="px-3 py-4 text-[14px] text-muted-foreground">
        <Trans>No results</Trans>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      {hits.map((hit) => (
        <button
          key={`${hit.kind}-${hit.botId ?? hit.groupId}-${hit.messageId ?? hit.artifactId ?? hit.routineId ?? hit.url}`}
          type="button"
          onClick={() => onSelect(hit)}
          className="rounded-xl px-2.5 py-[11px] text-start hover:bg-accent"
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-[15px] font-medium text-foreground" dir="auto">
              {hit.title}
            </span>
            <span className="shrink-0 font-mono text-[12px] tracking-wide text-muted-foreground">
              {hit.kind}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[13px] text-muted-foreground" dir="auto">
            {hit.groupName ?? hit.botName} · {hit.snippet}
          </div>
        </button>
      ))}
    </div>
  );
}
