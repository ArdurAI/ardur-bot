import type { Connection } from "@ardurbot/contracts";
import { Button, Input } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState } from "react";
import { errorMessage } from "../../../lib/orpc-action-message";
import { rpc } from "../../../lib/rpc";
import { ListSection, PageError } from "../../../pages/customize/CustomizeControls";

/** Apps connected from a chat. They live outside the integration registry. */
export function OtherIntegrations() {
  const { t } = useLingui();
  const [accounts, setAccounts] = useState<Connection[]>();
  const [busy, setBusy] = useState(false);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reads = useRef(0);
  const last = useRef<Promise<unknown>>(Promise.resolve());

  async function load() {
    const mine = ++reads.current;
    try {
      const rows = await rpc.connections.list();
      if (mine !== reads.current) return;
      setAccounts(rows.filter((row) => row.status !== "revoked"));
      setUnread(false);
    } catch {
      if (mine === reads.current) setUnread(true);
    }
  }
  useEffect(() => {
    void load();
    return () => {
      reads.current += 1;
    };
  }, []);

  /** One after the other: leaving a changed name by pressing "Delete" starts both. */
  function run(action: () => Promise<unknown>, fallback: string) {
    last.current = last.current.then(async () => {
      setError(null);
      try {
        await action();
      } catch (caught) {
        setError(errorMessage(caught, fallback));
      }
      // Also after a failure: the change may have arrived although its answer did not.
      await load();
    });
    return last.current;
  }
  async function press(action: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    await run(action, fallback);
    setBusy(false);
  }

  // A removal can fail at the provider although the app is gone from the list.
  if (!unread && !error && !accounts?.length) return null;
  return (
    <div className="space-y-3" data-testid="other-integrations">
      {accounts?.length ? (
        <ListSection title={t`Other integrations`} count={accounts.length}>
          {accounts.map((row) => (
            <Account
              key={row.id}
              row={row}
              busy={busy}
              onCheck={() =>
                void press(
                  () => rpc.connections.complete({ connectionId: row.id }),
                  t`Could not connect`,
                )
              }
              onRemove={() =>
                void press(async () => {
                  await rpc.connections.revoke({ connectionId: row.id });
                  setAccounts((rows) => rows?.filter((entry) => entry.id !== row.id));
                }, t`Could not revoke connection`)
              }
              onRename={(displayName) =>
                void run(async () => {
                  const saved = await rpc.connections.rename({ connectionId: row.id, displayName });
                  setAccounts((rows) =>
                    rows?.map((entry) =>
                      entry.id === row.id ? { ...entry, displayName: saved.displayName } : entry,
                    ),
                  );
                }, t`Could not rename connection`)
              }
            />
          ))}
        </ListSection>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : unread ? (
        <PageError message={t`Could not load integrations`} retry={() => void load()} />
      ) : null}
    </div>
  );
}

function Account({
  row,
  busy,
  onCheck,
  onRemove,
  onRename,
}: {
  row: Connection;
  busy: boolean;
  onCheck(): void;
  onRemove(): void;
  onRename(name: string): void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [name, setName] = useState(row.displayName);
  const [confirming, setConfirming] = useState(false);
  const sent = useRef(row.displayName);
  useEffect(() => {
    // What was typed after the name was sent stays.
    setName((typed) => (typed.trim() === sent.current ? row.displayName : typed));
    sent.current = row.displayName;
  }, [row.displayName]);
  function save() {
    const next = name.trim();
    if (!next) setName(row.displayName);
    else if (next !== row.displayName) {
      sent.current = next;
      onRename(next);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 py-3 text-sm">
      <span id={`${id}-app`} className="max-w-32 min-w-0 truncate text-muted-foreground">
        {row.provider}
      </span>
      <Input
        id={`${id}-name`}
        className="min-w-32 flex-1"
        aria-label={t`Account label`}
        aria-labelledby={`${id}-app ${id}-name`}
        maxLength={80}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {row.status === "connected" ? null : (
        <Button variant="outline" disabled={busy} onClick={onCheck}>{t`Check`}</Button>
      )}
      <Button
        variant={confirming ? "destructive" : "outline"}
        aria-label={
          confirming ? t`Confirm delete ${row.displayName}` : t`Delete ${row.displayName}`
        }
        disabled={busy}
        onClick={() => {
          if (confirming) onRemove();
          setConfirming(!confirming);
        }}
      >
        {confirming ? t`Confirm delete` : t`Delete`}
      </Button>
      {row.status === "connected" ? null : (
        <p className="w-full text-muted-foreground">
          {row.status === "pending" ? t`Finish signing in in your browser.` : t`Needs sign-in`}
        </p>
      )}
    </div>
  );
}
