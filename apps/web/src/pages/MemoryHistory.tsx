import type { MemoryDocumentHead, MemoryHistoryRevision } from "@ardurbot/contracts";
import { LOCAL_IMPORT_TOOL_NAMES } from "@ardurbot/contracts/local-import";
import { Button } from "@ardurbot/ui-web";
import { selectableRowClasses } from "@ardurbot/ui-web/lib/state-classes";
import { Trans, useLingui } from "@lingui/react/macro";
import { CheckIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";
import { LearningObservations } from "./LearningObservation";

export function MemoryHistory({
  document,
  onChange,
}: {
  document: MemoryDocumentHead;
  onChange: (doc: MemoryDocumentHead) => void;
}) {
  const { t } = useLingui();
  const [observing, setObserving] = useState(false);
  const [items, setItems] = useState<MemoryHistoryRevision[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [selected, setSelected] = useState<MemoryHistoryRevision | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [people, setPeople] = useState<{ userId: string; bots: Map<string, string> } | null>(null);
  useEffect(() => {
    let active = true;
    Promise.all([rpc.me(), rpc.bots.list()]).then(
      ([me, bots]) => {
        if (active)
          setPeople({ userId: me.userId, bots: new Map(bots.map((bot) => [bot.id, bot.name])) });
      },
      // The history stays readable without names.
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, []);
  const personName = (userId: string) => (userId === people?.userId ? t`You` : userId);
  function authorName(author: MemoryHistoryRevision["author"]) {
    if (author.kind === "learning-loop") return t`Learning`;
    if (author.kind !== "user") {
      if (!author.botId) return t`System`;
      return people ? (people.bots.get(author.botId) ?? t`Unknown bot`) : "—";
    }
    return author.userId && people ? personName(author.userId) : "—";
  }
  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    void (async () => {
      try {
        const page = await rpc.memory.history({ documentId: document.id });
        if (active) {
          setItems(page.items);
          setCursor(page.nextCursor);
          setSelected(page.items[0] ?? null);
        }
      } catch {
        if (active) {
          setItems([]);
          setSelected(null);
          setCursor(null);
          setLoadFailed(true);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [document.id, document.revision, document.gitSync?.status, retry]);
  async function more() {
    if (!cursor || busy) return;
    setBusy(true);
    try {
      const page = await rpc.memory.history({ documentId: document.id, cursor });
      setItems((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
    } catch {
      setError(t`Could not load history. Retry.`);
    } finally {
      setBusy(false);
    }
  }
  async function restore() {
    if (!selected || busy) return;
    setBusy(true);
    setError(null);
    try {
      onChange(
        await rpc.memory.restore({
          documentId: document.id,
          revision: selected.revision,
          expectedRevision: document.revision,
        }),
      );
    } catch {
      setError(t`Could not restore this revision. Reload and try again.`);
    } finally {
      setBusy(false);
    }
  }
  const before = selected
    ? items.find((revision) => revision.revision === selected.revision - 1)
    : undefined;
  if (loadFailed)
    return (
      <div data-testid="memory-history" className="h-80">
        <p role="alert">
          <Trans>Could not load history. Retry.</Trans>
        </p>
        <Button variant="outline" onClick={() => setRetry((current) => current + 1)}>
          <Trans>Retry</Trans>
        </Button>
      </div>
    );
  return (
    <div
      className="h-80 overflow-auto motion-safe:animate-in motion-safe:fade-in duration-[240ms] ease-[cubic-bezier(0.2,0.7,0.2,1)] motion-reduce:animate-none"
      data-testid="memory-history"
    >
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1">
        {items.map((revision) => {
          const isSelected = selected?.revision === revision.revision;
          return (
            <button
              key={revision.revision}
              type="button"
              className={selectableRowClasses(
                isSelected,
                "inline-flex items-center h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem]",
              )}
              onClick={() => setSelected(revision)}
              aria-pressed={isSelected}
            >
              <Trans>Revision {revision.revision}</Trans>
              {revision.commitId ? (
                <span className="font-mono text-xs">{revision.commitId.slice(0, 8)}</span>
              ) : null}
              {isSelected ? <CheckIcon className="size-3.5 shrink-0 text-foreground" /> : null}
            </button>
          );
        })}
      </div>
      {cursor ? (
        <Button disabled={busy} variant="ghost" onClick={() => void more()}>
          <Trans>More history</Trans>
        </Button>
      ) : null}
      {selected ? (
        <>
          {selected.imported ? (
            <p className="text-xs text-muted-foreground">
              <Trans>Imported from {LOCAL_IMPORT_TOOL_NAMES[selected.imported.tool]}</Trans>
            </p>
          ) : null}
          {selected.gitSync ? (
            <p className="text-xs text-muted-foreground">
              {selected.gitSync.status === "pushed"
                ? t`Pushed`
                : selected.gitSync.status === "failed"
                  ? t`Saved locally. GitHub sync failed.`
                  : t`Saved locally. Sync pending.`}
            </p>
          ) : null}
          <dl className="my-2 grid grid-cols-2 gap-1 text-xs text-muted-foreground">
            <dt>
              <Trans>Author</Trans>
            </dt>
            <dd>{authorName(selected.author)}</dd>
            {selected.runId ? (
              <>
                <dt>
                  <Trans>Run</Trans>
                </dt>
                <dd className="break-all">{selected.runId}</dd>
              </>
            ) : null}
            {selected.model ? (
              <>
                <dt>
                  <Trans>Model</Trans>
                </dt>
                <dd>
                  {`${selected.model.provider} · ${selected.model.modelId} · ${selected.model.effort ?? "—"}`}
                </dd>
              </>
            ) : null}
            {selected.learning ? (
              <>
                <dt>
                  <Trans>Approved by</Trans>
                </dt>
                <dd>{personName(selected.learning.approvingUserId)}</dd>
                {selected.learning.grantId ? (
                  <>
                    <dt>
                      <Trans>Learning grant</Trans>
                    </dt>
                    <dd>{selected.learning.grantId}</dd>
                  </>
                ) : null}
                <dt>
                  <Trans>Policy version</Trans>
                </dt>
                <dd>{selected.learning.policyVersion}</dd>
              </>
            ) : null}
            <dt>
              <Trans>Saved</Trans>
            </dt>
            <dd>{new Date(selected.createdAt).toLocaleString()}</dd>
          </dl>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <p>
                <Trans>Before</Trans>
              </p>
              <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                {before?.content ??
                  (selected.revision === 1 ? "—" : t`Load more history to compare.`)}
              </pre>
            </div>
            <div>
              <p>
                <Trans>After</Trans>
              </p>
              <pre className="whitespace-pre-wrap break-words rounded bg-muted p-2 text-xs">
                {selected.content || "—"}
              </pre>
            </div>
          </div>
          <details onToggle={(event) => setObserving(event.currentTarget.open)}>
            <summary>
              <Trans>Observations</Trans>
            </summary>
            {observing ? (
              <LearningObservations documentId={document.id} revision={selected.revision} />
            ) : null}
          </details>
          {!selected.deletedAt ? (
            <Button
              className="mt-2"
              disabled={busy || selected.revision === document.revision}
              onClick={() => void restore()}
            >
              <Trans>Restore</Trans>
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
