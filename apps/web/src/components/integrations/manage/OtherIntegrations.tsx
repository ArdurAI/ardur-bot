import type { Connection, ConnectionCatalogItem } from "@ardurbot/contracts";
import { filterConnectionCatalogItems } from "@ardurbot/core";
import { Button, Input } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState } from "react";
import { connectApp } from "../../../lib/connect-app";
import { errorMessage } from "../../../lib/orpc-action-message";
import { rpc } from "../../../lib/rpc";
import { ListSection, PageError } from "../../../pages/customize/CustomizeControls";

const PAGE_SIZE = 12;

/** Apps connected through the server's app provider. They live outside the integration registry. */
export function OtherIntegrations() {
  const { t } = useLingui();
  const id = useId();
  const [accounts, setAccounts] = useState<Connection[]>();
  const [catalog, setCatalog] = useState<ConnectionCatalogItem[]>([]);
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE_SIZE);
  const [busy, setBusy] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reads = useRef(0);
  const attempt = useRef<AbortController | null>(null);

  async function readAccounts() {
    const mine = ++reads.current;
    try {
      const rows = await rpc.connections.list();
      if (mine !== reads.current) return;
      setAccounts(rows.filter((row) => row.status !== "revoked"));
      setUnread(false);
      return rows;
    } catch {
      if (mine === reads.current) setUnread(true);
    }
  }
  async function load() {
    const [rows, items] = await Promise.all([
      readAccounts(),
      rpc.connections.catalog({}).catch(() => undefined),
    ]);
    if (items) setCatalog(items);
    // Reading the apps also settles a sign-in that finished after the page stopped waiting.
    if (rows?.some((row) => row.status === "pending")) await readAccounts();
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the page opens
  useEffect(() => {
    void load();
    return () => {
      reads.current += 1;
      attempt.current?.abort();
    };
  }, []);

  async function run(key: string, action: () => Promise<unknown>, fallback: string) {
    setBusy(key);
    setError(null);
    try {
      await action();
      return true;
    } catch (caught) {
      setError(errorMessage(caught, fallback));
      return false;
    } finally {
      setBusy(null);
    }
  }
  async function add(item: ConnectionCatalogItem) {
    const count = accounts?.filter((row) => belongs(row, item)).length ?? 0;
    const controller = new AbortController();
    attempt.current = controller;
    await run(
      itemKey(item),
      async () => {
        const outcome = await connectApp(
          {
            connectorId: item.connectorId,
            provider: item.slug,
            displayName: count ? `${item.name} ${count + 1}` : item.name,
          },
          controller.signal,
        );
        if (outcome === "connected") setQuery("");
      },
      t`Could not connect`,
    );
    await readAccounts();
  }
  async function check(row: Connection) {
    await run(
      row.id,
      () => rpc.connections.complete({ connectionId: row.id }),
      t`Could not connect`,
    );
    await readAccounts();
  }
  async function remove(row: Connection) {
    const removed = await run(
      row.id,
      () => rpc.connections.revoke({ connectionId: row.id }),
      t`Could not revoke connection`,
    );
    if (removed) setAccounts((rows) => rows?.filter((entry) => entry.id !== row.id));
    await readAccounts();
  }
  async function rename(row: Connection, displayName: string) {
    setError(null);
    try {
      const saved = await rpc.connections.rename({ connectionId: row.id, displayName });
      setAccounts((rows) =>
        rows?.map((entry) =>
          entry.id === row.id ? { ...entry, displayName: saved.displayName } : entry,
        ),
      );
    } catch (caught) {
      setError(errorMessage(caught, t`Could not rename connection`));
    }
  }

  // Without an app provider on the server there is nothing to show here.
  if (!unread && !accounts?.length && !catalog.length) return null;
  const waiting = catalog.find((item) => itemKey(item) === busy);
  const found = query.trim() ? filterConnectionCatalogItems(catalog, query) : [];
  return (
    <div className="space-y-3" data-testid="other-integrations">
      {accounts ? (
        <ListSection title={t`Other integrations`} count={accounts.length}>
          {accounts.map((row) => (
            <Account
              key={row.id}
              row={row}
              app={catalog.find((item) => belongs(row, item))?.name ?? row.provider}
              busy={busy !== null}
              onCheck={() => void check(row)}
              onRemove={() => void remove(row)}
              onRename={(name) => void rename(row, name)}
            />
          ))}
          {catalog.length ? (
            <div className="space-y-2 py-3">
              <Input
                type="search"
                aria-label={t`Search apps`}
                placeholder={t`Search apps`}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setShown(PAGE_SIZE);
                }}
              />
              {found.slice(0, shown).map((item) => (
                <div
                  key={itemKey(item)}
                  className="flex items-center justify-between gap-2 text-sm"
                >
                  <span id={`${id}-${itemKey(item)}-name`} className="min-w-0 truncate">
                    {item.name}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    id={`${id}-${itemKey(item)}-add`}
                    aria-labelledby={`${id}-${itemKey(item)}-add ${id}-${itemKey(item)}-name`}
                    disabled={busy !== null}
                    onClick={() => void add(item)}
                  >
                    {busy === itemKey(item) ? t`Adding…` : t`Add`}
                  </Button>
                </div>
              ))}
              {found.length > shown ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShown((count) => count + PAGE_SIZE)}
                >{t`Show more`}</Button>
              ) : null}
              {query.trim() && !found.length ? (
                <p className="text-sm text-muted-foreground">{t`No apps match your search.`}</p>
              ) : null}
              {waiting ? (
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm text-muted-foreground">
                    {t`Waiting for sign-in in the other window.`}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => attempt.current?.abort()}
                  >{t`Cancel sign-in`}</Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </ListSection>
      ) : null}
      {unread ? (
        <PageError message={t`Could not load integrations`} retry={() => void load()} />
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function Account({
  row,
  app,
  busy,
  onCheck,
  onRemove,
  onRename,
}: {
  row: Connection;
  app: string;
  busy: boolean;
  onCheck(): void;
  onRemove(): void;
  onRename(name: string): void;
}) {
  const { t } = useLingui();
  const id = useId();
  const [name, setName] = useState(row.displayName);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => setName(row.displayName), [row.displayName]);
  function save() {
    const next = name.trim();
    if (!next) setName(row.displayName);
    else if (next !== row.displayName) onRename(next);
  }
  return (
    <div className="flex flex-wrap items-center gap-2 py-3 text-sm">
      <span id={`${id}-app`} className="w-32 min-w-0 truncate font-medium">
        {app}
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

function itemKey(item: ConnectionCatalogItem) {
  return `${item.connectorId}:${item.slug}`;
}
function belongs(row: Connection, item: ConnectionCatalogItem) {
  return row.connectorId === item.connectorId && row.provider === item.slug;
}
