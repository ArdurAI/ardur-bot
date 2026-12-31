import type { CapabilityInstall } from "@ardurbot/contracts";
import { Button, Input, NativeSelect, NativeSelectOption } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../../../lib/orpc-action-message";
import { rpc } from "../../../lib/rpc";
import { ListSection, PageError } from "../../../pages/customize/CustomizeControls";

type ApiKind = "api" | "graphql";

/** APIs that a person adds by address, and tool servers that were added on the phone. */
export function OwnApis({ onBusyChange }: { onBusyChange?(busy: boolean): void }) {
  const { t } = useLingui();
  const [sources, setSources] = useState<CapabilityInstall[]>();
  const [unread, setUnread] = useState(false);
  const [adding, setAdding] = useState<ApiKind>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reads = useRef(0);

  async function load() {
    const mine = ++reads.current;
    try {
      const rows = (await rpc.capabilities.list()).filter((row) =>
        ["mcp", "api", "graphql"].includes(row.kind),
      );
      if (mine !== reads.current) return;
      setSources(rows);
      setUnread(false);
      return rows;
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

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  /** Whether the change was made. Without an answer only the list can tell. */
  async function run(
    action: () => Promise<unknown>,
    fallback: string,
    arrived: (rows: CapabilityInstall[]) => boolean,
  ) {
    setBusy(true);
    setError(null);
    let failure: unknown;
    try {
      await action();
    } catch (caught) {
      failure = caught;
    }
    const rows = await load();
    const done =
      !failure || (!(failure instanceof ORPCError) && rows !== undefined && arrived(rows));
    if (!done) setError(errorMessage(failure, fallback));
    setBusy(false);
    return done;
  }

  return (
    <div className="space-y-3" data-testid="own-apis">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-sm text-muted-foreground">
          {t`Add an API by its address. All your bots in this space can use it.`}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setError(null);
              setAdding("api");
            }}
          >{t`Add OpenAPI`}</Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setError(null);
              setAdding("graphql");
            }}
          >{t`Add GraphQL`}</Button>
        </div>
      </div>
      {adding ? (
        <AddApi
          key={adding}
          kind={adding}
          busy={busy}
          onCancel={() => {
            setError(null);
            setAdding(undefined);
          }}
          onAdd={async (input) => {
            const known = new Set(sources?.map(({ id }) => id));
            const added = await run(
              () => rpc.capabilities.install(input),
              t`Could not install connector`,
              (rows) =>
                sources !== undefined &&
                rows.some(({ id, name }) => !known.has(id) && name === input.name),
            );
            if (added) setAdding(undefined);
          }}
        />
      ) : null}
      {error ? (
        <p role="alert" ref={bringIntoView} className="text-sm break-words text-destructive">
          {error}
        </p>
      ) : unread ? (
        <PageError message={t`Could not load integrations`} retry={() => void load()} />
      ) : null}
      {sources?.length ? (
        <ListSection title={t`Your APIs`} count={sources.length}>
          {sources.map((source) => (
            <Source
              key={source.id}
              source={source}
              busy={busy}
              onRemove={() =>
                void run(
                  () => rpc.capabilities.remove({ id: source.id }),
                  t`Could not remove connector`,
                  (rows) => !rows.some(({ id }) => id === source.id),
                )
              }
            />
          ))}
        </ListSection>
      ) : null}
    </div>
  );
}

function AddApi({
  kind,
  busy,
  onAdd,
  onCancel,
}: {
  kind: ApiKind;
  busy: boolean;
  onAdd(input: Parameters<typeof rpc.capabilities.install>[0]): Promise<void>;
  onCancel(): void;
}) {
  const { t } = useLingui();
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [auth, setAuth] = useState<"none" | "bearer" | "header" | "query">("none");
  const [keyName, setKeyName] = useState("");
  const [credential, setCredential] = useState("");
  const named = auth === "header" || auth === "query";
  const nameLabel = auth === "query" ? t`Parameter name` : t`Header name`;
  const keyLabel = auth === "bearer" ? t`Bearer token` : t`API key`;
  function submit(event: FormEvent) {
    event.preventDefault();
    const address = source.trim();
    void onAdd({
      kind,
      name: name.trim() || (URL.canParse(address) ? new URL(address).host.slice(0, 120) : "API"),
      source: address,
      credential: auth === "none" ? undefined : credential.trim(),
      config: {
        ...(kind === "api" ? { openApi: true } : {}),
        auth: { type: auth, ...(named ? { name: keyName.trim() } : {}) },
      },
    });
  }
  return (
    <form className="space-y-3 rounded-lg border border-border p-3" onSubmit={submit}>
      <h3 className="text-sm font-medium">
        {kind === "api" ? t`Import OpenAPI JSON` : t`Add GraphQL endpoint`}
      </h3>
      <Input
        autoFocus
        required
        type="url"
        maxLength={2048}
        aria-label={t`Server URL`}
        placeholder={
          kind === "api" ? "https://example.com/openapi.json" : "https://example.com/graphql"
        }
        value={source}
        onChange={(event) => setSource(event.target.value)}
      />
      <Input
        maxLength={120}
        aria-label={t`Display name`}
        placeholder={t`Display name`}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <NativeSelect
        className="w-full"
        aria-label={t`Authentication`}
        value={auth}
        onChange={(event) => {
          const next = event.target.value as typeof auth;
          setAuth(next);
          setKeyName(next === "query" ? "api_key" : "x-api-key");
        }}
      >
        <NativeSelectOption value="none">{t`No authentication`}</NativeSelectOption>
        <NativeSelectOption value="bearer">{t`Bearer token`}</NativeSelectOption>
        <NativeSelectOption value="header">{t`API key header`}</NativeSelectOption>
        <NativeSelectOption value="query">{t`API key in the address`}</NativeSelectOption>
      </NativeSelect>
      {named ? (
        <Input
          required
          maxLength={120}
          aria-label={nameLabel}
          placeholder={nameLabel}
          value={keyName}
          onChange={(event) => setKeyName(event.target.value)}
        />
      ) : null}
      {auth === "none" ? null : (
        <>
          <Input
            required
            type="password"
            autoComplete="new-password"
            maxLength={16_384}
            aria-label={keyLabel}
            placeholder={keyLabel}
            value={credential}
            onChange={(event) => setCredential(event.target.value)}
          />
          <p className="text-sm text-muted-foreground">
            {t`Credentials are encrypted and never sent to the model.`}{" "}
            {kind === "api"
              ? t`This key goes to the address above and to the server that its document names.`
              : null}
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? t`Verifying…` : t`Verify and add`}
        </Button>
        <Button variant="outline" disabled={busy} onClick={onCancel}>{t`Cancel`}</Button>
      </div>
    </form>
  );
}

function Source({
  source,
  busy,
  onRemove,
}: {
  source: CapabilityInstall;
  busy: boolean;
  onRemove(): void;
}) {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState(false);
  const operations = source.config.operations;
  const count = Array.isArray(operations) ? operations.length : undefined;
  return (
    <div className="flex flex-wrap items-center gap-2 py-3 text-sm">
      <div className="min-w-32 flex-1">
        <p className="truncate">{source.name}</p>
        <p className="truncate text-muted-foreground">
          {source.source}
          {count === undefined ? null : ` · ${t`Tools: ${count}`}`}
        </p>
      </div>
      <Button
        variant={confirming ? "destructive" : "outline"}
        aria-label={confirming ? t`Confirm delete ${source.name}` : t`Delete ${source.name}`}
        disabled={busy}
        onClick={() => {
          if (confirming) onRemove();
          setConfirming(!confirming);
        }}
      >
        {confirming ? t`Confirm delete` : t`Delete`}
      </Button>
    </div>
  );
}

/** On a small screen the message would be below the edge. */
function bringIntoView(element: HTMLElement | null) {
  element?.scrollIntoView?.({ block: "nearest" });
}
