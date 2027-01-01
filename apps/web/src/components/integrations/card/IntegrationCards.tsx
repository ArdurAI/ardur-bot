import type {
  IntegrationCatalogList,
  IntegrationConnection,
  IntegrationDescriptor,
  McpServer,
} from "@ardurbot/contracts";
import { errorDataCode, MCP_INVALID_TOKEN_CODE } from "@ardurbot/contracts";
import { Button, Input } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { connectIntegration, remoteConnection } from "../../../lib/connect-integration";
import { refreshIntegrationCatalog } from "../../../lib/integration-catalog-query";
import type { McpOauthWait } from "../../../lib/mcp-connect";
import { MCP_OAUTH_CHANNEL } from "../../../lib/mcp-oauth-channel";
import { mcpFailureSentence, mcpOutcomeSentence, mcpSignIn } from "../../../lib/mcp-sign-in";
import { rpc } from "../../../lib/rpc";
import { useServerOwner } from "../../../lib/server-owner";
import type { CatalogTab } from "../../../pages/customize/CustomizeControls";
import { CustomizeToolbar } from "../../../pages/customize/CustomizeControls";
import { connectorRows } from "../../../pages/customize/connector-rows";
import { IntegrationTable } from "../../../pages/customize/IntegrationTable";
import { connectRemoteMcp, matchesCatalogEndpoint } from "../connect-remote-mcp";
import { DirectMcpSearch } from "../DirectMcpSearch";
import { IntegrationDetails } from "../manage/IntegrationDetails";
import { OtherIntegrations } from "../manage/OtherIntegrations";
import { OwnApis } from "../manage/OwnApis";

export function IntegrationCards({
  reconnectId,
  onBusyChange,
  onOpenMcp,
}: {
  reconnectId?: string;
  onBusyChange?(busy: boolean): void;
  onOpenMcp?(serverId: string): void;
}) {
  const { t } = useLingui();
  const owner = useServerOwner();
  const [tab, setTab] = useState<CatalogTab>("catalog");
  const [query, setQuery] = useState("");
  const [finding, setFinding] = useState(false);
  const [data, setData] = useState<IntegrationCatalogList>({ catalog: [], connections: [] });
  const [loaded, setLoaded] = useState(false);
  const [remoteServers, setRemoteServers] = useState<McpServer[]>([]);
  const [selected, setSelected] = useState<string | null>(reconnectId ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [changingApis, setChangingApis] = useState(false);
  const [error, setError] = useState<"failed" | "token" | null>(null);
  // The page reads itself again every few seconds. That clears this, and never an action's error.
  const [unread, setUnread] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [oauthWait, setOauthWait] = useState<McpOauthWait | null>(null);
  const [findWaiting, setFindWaiting] = useState(false);
  const userCancelled = useRef(false);
  const oauthAttempt = useRef(0);
  const oauthAbort = useRef<AbortController | null>(null);
  // A catalog Connect/Reconnect never shares reconnectCustom's controller or attempt
  // counter: aborting or invalidating one flow must never touch the other's wait.
  const catalogAttempt = useRef(0);
  const catalogAbort = useRef<AbortController | null>(null);
  const [tokenFor, setTokenFor] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [hosts, setHosts] = useState<Record<string, string>>({});
  const [clients, setClients] = useState<
    Record<string, { clientId: string; clientSecret?: string }>
  >({});
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const popup = useRef<Window | null>(null);
  const requests = useRef<PageRequests>({ generation: 0, inFlight: 0 });
  useEffect(() => {
    onBusyChange?.(busy !== null || oauthWait !== null || findWaiting || changingApis);
    return () => onBusyChange?.(false);
  }, [busy, oauthWait, findWaiting, changingApis, onBusyChange]);
  // Leaving the page stops its polling. The sign-in finishes through its callback.
  useEffect(
    () => () => {
      oauthAttempt.current += 1;
      oauthAbort.current?.abort();
      catalogAttempt.current += 1;
      catalogAbort.current?.abort();
    },
    [],
  );
  // Runs after actions that are done, so a failed read must not make them look failed.
  const refresh = async () => {
    try {
      const value = await readLatestIntegrationPage(requests.current);
      if (!value) return;
      setData(value.catalog);
      setLoaded(true);
      setRemoteServers(value.servers);
      setUnread(false);
    } catch {
      setUnread(true);
    }
  };
  useEffect(() => {
    let active = true;
    const load = () => {
      void readLatestIntegrationPage(requests.current)
        .then((value) => {
          if (!active || !value) return;
          setData(value.catalog);
          setLoaded(true);
          setRemoteServers(value.servers);
          setUnread(false);
        })
        .catch(() => {
          if (active) setUnread(true);
        });
    };
    load();
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    // A sign-in in another window ended, so what this page said about it is old.
    channel.onmessage = () => {
      setError(null);
      load();
    };
    const timer = window.setInterval(() => {
      if (!requests.current.inFlight) load();
    }, 5000);
    return () => {
      active = false;
      channel.close();
      window.clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (reconnectId) {
      setSelected(reconnectId);
      setTab("yours");
    }
  }, [reconnectId]);
  async function connect(
    descriptor: IntegrationDescriptor,
    connection?: IntegrationConnection,
    authKind: "host" | "oauth" | "token" = descriptor.authKind,
    suppliedToken?: string,
  ): Promise<boolean> {
    const mine = ++catalogAttempt.current;
    setBusy(descriptor.id);
    setError(null);
    catalogAbort.current?.abort();
    const abort = new AbortController();
    catalogAbort.current = abort;
    try {
      const current = await connectIntegration(descriptor, connection, {
        authKind,
        token: suppliedToken ?? token,
        host: hosts[descriptor.id] || undefined,
        ...(authKind === "oauth" && clients[descriptor.id]?.clientId
          ? { oauthClient: clients[descriptor.id] }
          : {}),
        onPopup: (value) => {
          popup.current = value;
        },
        onStarted: (value) =>
          setData((current) => ({
            ...current,
            connections: [value, ...current.connections.filter((row) => row.id !== value.id)],
          })),
        signal: abort.signal,
      });
      if (mine !== catalogAttempt.current) return false;
      await refresh();
      if (current.state === "connected") setSelected(current.id);
      return current.state === "connected";
    } catch (caught) {
      if (mine === catalogAttempt.current) {
        setError(errorDataCode(caught) === MCP_INVALID_TOKEN_CODE ? "token" : "failed");
      }
      return false;
    } finally {
      if (mine === catalogAttempt.current) {
        setBusy(null);
        setToken("");
        setTokenFor(null);
        setClients((current) => ({ ...current, [descriptor.id]: { clientId: "" } }));
      }
    }
  }
  async function reconnectCustom(server: McpServer) {
    if (!server.endpoint) return;
    if (mcpSignIn(server.lastError)?.credential) {
      onOpenMcp?.(server.id);
      return;
    }
    const mine = ++oauthAttempt.current;
    oauthAbort.current?.abort();
    const abort = new AbortController();
    oauthAbort.current = abort;
    setBusy(server.id);
    setOauthWait(null);
    setError(null);
    setNotice(null);
    userCancelled.current = false;
    try {
      const outcome = await connectRemoteMcp({
        name: server.name,
        endpoint: server.endpoint,
        signal: abort.signal,
        onWaiting: (waiting) => {
          if (mine !== oauthAttempt.current) return;
          setBusy(null);
          setOauthWait(waiting);
        },
      });
      if (mine !== oauthAttempt.current) return;
      setOauthWait(null);
      await refresh();
      if (outcome.result !== "connected")
        setNotice(mcpOutcomeSentence(outcome.result, userCancelled.current, outcome.recorded));
    } catch {
      if (mine === oauthAttempt.current) setError("failed");
    } finally {
      if (mine === oauthAttempt.current) {
        setBusy(null);
        setOauthWait(null);
      }
    }
  }
  /** Runs discovery once; the server records what it found. */
  async function checkCustom(server: McpServer) {
    setBusy(server.id);
    setError(null);
    setNotice(null);
    try {
      await rpc.mcp.servers.tools({ serverId: server.id }).catch(() => undefined);
      await refresh();
    } finally {
      setBusy(null);
    }
  }
  async function removeCustom(server: McpServer) {
    if (confirmingDelete !== server.id) {
      setConfirmingDelete(server.id);
      return;
    }
    setConfirmingDelete(null);
    setBusy(server.id);
    setError(null);
    try {
      await rpc.mcp.servers.remove({ id: server.id });
      await refresh();
    } catch {
      setError("failed");
    } finally {
      setBusy(null);
    }
  }
  async function cancel(connection: IntegrationConnection) {
    setError(null);
    try {
      await rpc.integrations.cancel({ connectionId: connection.id });
      popup.current?.close();
      await refresh();
    } catch {
      setError("failed");
    } finally {
      setBusy(null);
    }
  }
  const customServers = customServerRows(data, remoteServers);
  const active = data.connections.find(
    (row) =>
      row.id === selected &&
      row.state !== "awaiting-consent" &&
      row.state !== "not-connected" &&
      row.state !== "cancelled",
  );
  const descriptor = data.catalog.find((entry) => entry.id === active?.catalogId);
  const problem =
    error || unread ? (
      <div role="alert">
        <p className="text-sm text-destructive">
          {error === "token" ? t`Enter a valid token.` : t`Could not connect or load integrations.`}
        </p>
        <Button
          variant="outline"
          onClick={() => {
            setError(null);
            void refresh();
          }}
        >{t`Try again`}</Button>
      </div>
    ) : null;
  // Leaving the page now would lose what was typed for an API that is being added.
  if (active && descriptor && !changingApis)
    return (
      <div className="space-y-4">
        {problem}
        <IntegrationDetails
          descriptor={descriptor}
          connection={active}
          onBack={() => setSelected(null)}
          onChanged={() => {
            setError(null);
            return refresh();
          }}
          onReconnect={() => {
            if (active.transport === "host-cli") void connect(descriptor, active, "host");
            else if (descriptor.authKind === "token") {
              setSelected(null);
              setTokenFor(descriptor.id);
            } else void connect(descriptor, active);
          }}
        />
      </div>
    );

  function status(connection?: IntegrationConnection) {
    if (connection?.lastError === "Sign-in timed out.") return t`Sign-in timed out.`;
    switch (connection?.state) {
      case "connected":
        return null;
      case "awaiting-consent":
        return t`Finish signing in in your browser.`;
      case "needs-sign-in":
        return t`Needs sign-in`;
      case "discovery-failed":
        return t`Could not load this account’s tools.`;
      case "cancelled":
        return t`The connection was cancelled.`;
      case "needs-client-registration":
        return t`This service needs client registration before you can connect.`;
      default:
        return null;
    }
  }
  const rows = [
    ...connectorRows({ ...data, servers: [], catalogTab: true }),
    ...connectorRows({ catalog: [], connections: [], servers: customServers }),
  ].filter(
    (row) =>
      (tab === "catalog" || !row.id.startsWith("catalog:")) &&
      row.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
  );
  return (
    <div className="space-y-4" data-testid="integration-catalog">
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          aria-expanded={finding}
          onClick={() => setFinding((open) => !open)}
        >
          {t`Find apps`}
        </Button>
      </div>
      {finding ? (
        <DirectMcpSearch
          catalog={data.catalog}
          connections={data.connections}
          onManage={(connection) => setSelected(connection.id)}
          // A connected or needs-sign-in row is managed, never replaced from here. Anything
          // else unfinished (cancelled, failed, awaiting consent, needs registration) is
          // continued instead of piling up a second row for the same app.
          onConnectCatalog={async (descriptor, accessToken, hooks, connection) => {
            setError(null);
            try {
              return await connectIntegration(descriptor, connection, {
                token: accessToken,
                host: hosts[descriptor.id] || undefined,
                ...(descriptor.authKind === "oauth" && clients[descriptor.id]?.clientId
                  ? { oauthClient: clients[descriptor.id] }
                  : {}),
                onPopup: (value) => {
                  popup.current = value;
                },
                onStarted: (value) =>
                  setData((current) => ({
                    ...current,
                    connections: [
                      value,
                      ...current.connections.filter((row) => row.id !== value.id),
                    ],
                  })),
                onWaiting: hooks.onWaiting,
                signal: hooks.signal,
              });
            } catch (caught) {
              setError(errorDataCode(caught) === MCP_INVALID_TOKEN_CODE ? "token" : "failed");
              return null;
            }
          }}
          onConnected={() => {
            setError(null);
            return refresh();
          }}
          onWaitingChange={setFindWaiting}
        />
      ) : null}
      <OtherIntegrations />
      <CustomizeToolbar
        tab={tab}
        onTab={setTab}
        query={query}
        onQuery={setQuery}
        searchLabel={t`Search integrations`}
      />
      {oauthWait ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{t`Waiting for sign-in in the other window.`}</p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              userCancelled.current = true;
              void oauthWait.cancel();
            }}
          >{t`Cancel sign-in`}</Button>
        </div>
      ) : null}
      {notice ? (
        <p className="text-sm text-destructive" role="alert">
          {notice}
        </p>
      ) : null}
      {problem}
      <IntegrationTable
        rows={rows}
        waiting={loaded ? undefined : unread ? "failed" : "loading"}
        busy={busy}
        onConnect={(row) => {
          const entry = data.catalog.find((item) => item.id === row.catalogId);
          if (entry)
            void connect(
              entry,
              data.connections.find((item) => item.id === row.id),
            );
        }}
        renderType={(row) => {
          const entry = data.catalog.find((item) => item.id === row.catalogId);
          return entry?.hostCli && (entry.endpoint || entry.id === "azure") ? (
            <span>
              {t`Desktop`} / {t`Web`}
            </span>
          ) : (
            <span>{row.type === "desktop" ? t`Desktop` : t`Web`}</span>
          );
        }}
        renderActions={(row) => {
          const entry = data.catalog.find((item) => item.id === row.catalogId);
          if (!entry) {
            const server = remoteServers.find((item) => item.id === row.id);
            if (!server) return null;
            const state = customServers.find((item) => item.id === server.id)?.connectionState;
            const unchecked = state === "not-connected";
            const statusText = unchecked
              ? t`Not checked yet`
              : state === "connected"
                ? null
                : (mcpFailureSentence(server.lastError) ??
                  (state === "needs-sign-in" ? t`Needs sign-in` : null));
            // A new token or header is entered in MCP settings, so it needs that page.
            const reconnect =
              row.status === "reconnect" &&
              (onOpenMcp !== undefined || !mcpSignIn(server.lastError)?.credential);
            return (
              <div className="mt-2 flex flex-wrap gap-2">
                {statusText ? (
                  <p className="w-full text-sm text-muted-foreground">{statusText}</p>
                ) : null}
                {unchecked ? (
                  <Button
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void checkCustom(server)}
                  >{t`Check`}</Button>
                ) : reconnect ? (
                  <Button
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void reconnectCustom(server)}
                  >{t`Reconnect`}</Button>
                ) : null}
                {onOpenMcp ? (
                  <Button
                    variant="outline"
                    onClick={() => onOpenMcp(server.id)}
                  >{t`Manage`}</Button>
                ) : null}
                <Button
                  variant={confirmingDelete === server.id ? "destructive" : "outline"}
                  disabled={busy !== null}
                  onClick={() => void removeCustom(server)}
                >
                  {confirmingDelete === server.id ? t`Confirm delete` : t`Delete`}
                </Button>
              </div>
            );
          }
          const remote = remoteConnection(data.connections, entry.id);
          const local = data.connections.find(
            (row) => row.catalogId === entry.id && row.transport === "host-cli",
          );
          const hostIdentity = data.hostSignIns?.find((row) => row.id === entry.id);
          const identity = hostIdentity?.identity;
          const manage = (row: IntegrationConnection) => (
            <Button
              variant="outline"
              disabled={changingApis}
              onClick={() => setSelected(row.id)}
            >{t`Manage`}</Button>
          );
          // Its program runs on the server's own computer, which only the owner's bots can use.
          const onlyForOwner = !owner && !local && Boolean(entry.hostCli);
          const hasRemote = Boolean(entry.endpoint || remote || entry.id === "azure");
          return (
            <div className="mt-2 space-y-3">
              {onlyForOwner && !hasRemote ? (
                <p className="text-sm text-muted-foreground">
                  {t`Only the owner of this server can use this.`}
                </p>
              ) : null}
              {entry.hostCli && !onlyForOwner ? (
                <div className="space-y-2">
                  <p className="text-sm text-muted-foreground">
                    {identity && hostIdentity?.state === "signed-in"
                      ? t`Signed in on this computer as ${identity}`
                      : hostIdentity?.state === "not-found"
                        ? t`Not found on this computer`
                        : hostIdentity?.state === "needs-sign-in"
                          ? t`Needs sign-in on this computer`
                          : hostIdentity?.state === "unavailable"
                            ? t`Could not check this computer.`
                            : t`Open the desktop app to check this computer.`}
                  </p>
                  {local?.state === "connected" || local?.state === "needs-sign-in" ? (
                    manage(local)
                  ) : hostIdentity?.state === "signed-in" ? (
                    <Button
                      disabled={busy !== null}
                      onClick={() => void connect(entry, local, "host")}
                    >{t`Use for bots on this computer`}</Button>
                  ) : (
                    <Button
                      nativeButton={false}
                      role="link"
                      variant="outline"
                      render={
                        <a href={entry.hostCli.installUrl} target="_blank" rel="noreferrer" />
                      }
                    >{t`Open documentation`}</Button>
                  )}
                </div>
              ) : null}
              {hasRemote ? (
                <div className="space-y-2">
                  {status(remote) ? (
                    <p className="text-sm text-muted-foreground">{status(remote)}</p>
                  ) : null}
                  {remote?.state === "awaiting-consent" ? (
                    <Button
                      variant="outline"
                      onClick={() => void cancel(remote)}
                    >{t`Cancel`}</Button>
                  ) : (remote?.state === "connected" || remote?.state === "needs-sign-in") &&
                    tokenFor !== entry.id ? (
                    manage(remote)
                  ) : (
                    <>
                      {entry.authKind === "oauth" && entry.endpoint ? (
                        <Button
                          disabled={busy !== null}
                          onClick={() => void connect(entry, remote)}
                        >
                          {entry.hostCli ? t`Connect remote account` : t`Connect`}
                        </Button>
                      ) : null}
                      {entry.oauthAvailable ? (
                        <Button
                          variant="outline"
                          disabled={busy !== null}
                          onClick={() => void connect(entry, remote, "oauth")}
                        >{t`Connect remote account`}</Button>
                      ) : null}
                      {entry.authKind === "token" ? (
                        tokenFor === entry.id ? (
                          <form
                            className="space-y-2"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void connect(entry, remote, "token");
                            }}
                          >
                            <Input
                              type="password"
                              autoComplete="off"
                              aria-label={t`Fine-grained token`}
                              value={token}
                              onChange={(event) => setToken(event.target.value)}
                            />
                            <Button
                              type="submit"
                              disabled={busy !== null || !token.trim()}
                            >{t`Connect`}</Button>
                            <Button
                              type="button"
                              variant="ghost"
                              onClick={() => {
                                setToken("");
                                setTokenFor(null);
                              }}
                            >{t`Cancel`}</Button>
                          </form>
                        ) : (
                          <Button
                            variant="outline"
                            onClick={() => setTokenFor(entry.id)}
                          >{t`Use a token`}</Button>
                        )
                      ) : null}
                    </>
                  )}
                  {["github", "gitlab", "azure"].includes(entry.id) ? (
                    <details>
                      <summary className="cursor-pointer text-xs text-muted-foreground">{t`Advanced`}</summary>
                      {entry.id !== "github" ? (
                        <Input
                          aria-label={entry.id === "gitlab" ? t`GitLab host` : t`Remote MCP URL`}
                          placeholder={entry.id === "gitlab" ? t`GitLab host` : t`Remote MCP URL`}
                          value={hosts[entry.id] ?? ""}
                          onChange={(event) =>
                            setHosts((current) => ({
                              ...current,
                              [entry.id]: event.target.value,
                            }))
                          }
                        />
                      ) : null}
                      {entry.id !== "gitlab" ? (
                        <>
                          <Input
                            aria-label={t`Client ID`}
                            placeholder={t`Client ID`}
                            value={clients[entry.id]?.clientId ?? ""}
                            onChange={(event) =>
                              setClients((current) => ({
                                ...current,
                                [entry.id]: {
                                  ...current[entry.id],
                                  clientId: event.target.value,
                                },
                              }))
                            }
                          />
                          <Input
                            aria-label={t`Client secret`}
                            placeholder={t`Client secret`}
                            type="password"
                            autoComplete="off"
                            value={clients[entry.id]?.clientSecret ?? ""}
                            onChange={(event) =>
                              setClients((current) => ({
                                ...current,
                                [entry.id]: {
                                  clientId: current[entry.id]?.clientId ?? "",
                                  clientSecret: event.target.value || undefined,
                                },
                              }))
                            }
                          />
                        </>
                      ) : null}
                      {entry.id === "azure" ||
                      (entry.id === "github" && clients[entry.id]?.clientId) ? (
                        <Button
                          disabled={busy !== null || (entry.id === "azure" && !hosts[entry.id])}
                          onClick={() => void connect(entry, remote, "oauth")}
                        >{t`Connect remote account`}</Button>
                      ) : null}
                    </details>
                  ) : null}
                </div>
              ) : null}
              {entry.remoteDocsUrl ? (
                <a
                  className="text-sm underline"
                  href={entry.remoteDocsUrl}
                  target="_blank"
                  rel="noreferrer"
                >{t`Remote setup`}</a>
              ) : null}
            </div>
          );
        }}
      />
      <OwnApis onBusyChange={setChangingApis} />
    </div>
  );
}

type PageRequests = { generation: number; inFlight: number };

/** Resolves null when a newer read started before this one finished. */
async function readLatestIntegrationPage(requests: PageRequests) {
  const generation = ++requests.generation;
  requests.inFlight += 1;
  try {
    const [catalog, servers] = await Promise.all([
      refreshIntegrationCatalog(),
      rpc.mcp.servers.list(),
    ]);
    return generation === requests.generation ? { catalog, servers } : null;
  } catch (error) {
    if (generation === requests.generation) throw error;
    return null;
  } finally {
    requests.inFlight -= 1;
  }
}

/**
 * integrations.list omits remote servers that have no catalog id. Only servers that match no
 * built-in app get a row here: a built-in app keeps its own row and connect flow, because its
 * access controls live on catalog connections, not on a raw server at the same address.
 */
function customServerRows(data: IntegrationCatalogList, servers: McpServer[]): McpServer[] {
  const known = new Set(data.connections.map((row) => row.id));
  return servers.flatMap((server) => {
    const endpoint = server.endpoint;
    const builtIn = endpoint
      ? data.catalog.some(
          (entry) => !!entry.endpoint && matchesCatalogEndpoint(endpoint, entry.endpoint),
        )
      : false;
    if (known.has(server.id) || server.catalogId || builtIn) return [];
    const state = liveRemoteState(server);
    if (!state) return [];
    return [
      {
        ...server,
        enabled: true,
        oauthStatus:
          state === "connected" ? "connected" : state === "not-connected" ? "none" : "reconnect",
        connectionState: state,
      },
    ];
  });
}

function liveRemoteState(server: McpServer): IntegrationConnection["state"] | null {
  if (server.managedBy) return null;
  if (server.transport !== "streamable_http" && server.transport !== "sse") return null;
  if (!server.enabled) return null;
  if (server.connectionState === "connected") return "connected";
  if (
    server.oauthStatus === "reconnect" ||
    server.connectionState === "needs-sign-in" ||
    server.connectionState === "cancelled"
  )
    return "needs-sign-in";
  // Nothing has checked this server yet.
  if (server.connectionState === "not-connected") return "not-connected";
  if (server.connectionState === "discovery-failed") return "discovery-failed";
  return null;
}
