import type {
  Bot,
  BotMcpServer,
  McpCredentialFlags,
  McpServer,
  McpTransport,
} from "@ardurbot/contracts";
import { mcpEntryIsSecret } from "@ardurbot/contracts";
import { LOCAL_IMPORT_TOOL_NAMES } from "@ardurbot/contracts/local-import";
import { deriveMcpSlug } from "@ardurbot/core";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Field,
  FieldGroup,
  FieldLabel,
  Input,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@ardurbot/ui-web";
import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { Check, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { McpToolReview } from "../components/integrations/catalog/McpToolReview";
import {
  changedMcpCredentialFlags,
  McpCredentialFields,
} from "../components/integrations/McpCredentialFields";
import { desktopBridge } from "../lib/desktop";
import { connectMcpOauth, MCP_OAUTH_CHANNEL } from "../lib/mcp-connect";
import { mcpFailureSentence, mcpOutcomeSentence, mcpSignIn } from "../lib/mcp-sign-in";
import { errorMessage } from "../lib/orpc-action-message";
import { rpc } from "../lib/rpc";
import { McpConfigEditor } from "./customize/McpConfigEditor";
import { McpCredentialFix } from "./customize/McpCredentialFix";
import { McpDefaults } from "./customize/McpDefaults";
import { McpDiagnostics } from "./customize/McpDiagnostics";
import { ImportedServerCredentials } from "./import/ImportedServerCredentials";

function oauthStatusText(server: McpServer): string | null {
  if (server.connectionState === "discovery-failed") return null;
  if (server.oauthStatus === "connected") return t`signed in`;
  if (server.oauthStatus === "reconnect") return t`sign-in expired`;
  // A local program always has a stored start command, which is not a credential.
  if (
    server.transport === "stdio" &&
    !server.envKeys.some((key) => mcpEntryIsSecret(server.credentialFlags, "env", key))
  )
    return null;
  return server.hasSecret ? t`credential saved` : null;
}

function oauthActionLabel(server: McpServer, pending: boolean): string {
  if (pending) return t`Connecting…`;
  return server.oauthStatus === "none" ? t`Sign in` : t`Sign in again`;
}

export function McpServersOverlay({
  onClose,
  embedded = false,
  onBusyChange,
  focusServerId,
  focusRequest = 0,
}: {
  onClose: () => void;
  embedded?: boolean;
  onBusyChange?(busy: boolean): void;
  focusServerId?: string;
  focusRequest?: number;
}) {
  const { t } = useLingui();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  // Bots get a server's tools once they were read, so new servers are reviewed one by one.
  const [reviewing, setReviewing] = useState<McpServer[]>([]);
  const refreshes = useRef({ asked: 0, shown: 0 });
  const [servers, setServers] = useState<McpServer[]>([]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [botAssignments, setBotAssignments] = useState<Record<string, BotMcpServer[]>>({});
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [transport, setTransport] = useState<McpTransport>("streamable_http");
  const [name, setName] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [secret, setSecret] = useState("");
  const [headerName, setHeaderName] = useState("Authorization");
  const [headerValue, setHeaderValue] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [defaultsBusy, setDefaultsBusy] = useState(false);
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const [oauthWait, setOauthWait] = useState<{
    serverId: string;
    cancel: () => Promise<void>;
  } | null>(null);
  const [credentialFor, setCredentialFor] = useState<string | null>(null);
  const userCancelled = useRef(false);
  const oauthAttempt = useRef(0);
  const oauthAbort = useRef<AbortController | null>(null);
  const appliedFocus = useRef<number | undefined>(undefined);

  useEffect(() => {
    onBusyChange?.(
      saving || defaultsBusy || editing || oauthPending !== null || oauthWait !== null,
    );
    return () => onBusyChange?.(false);
  }, [saving, defaultsBusy, editing, oauthPending, oauthWait, onBusyChange]);
  // Leaving the page stops its polling. The sign-in finishes through its callback.
  useEffect(
    () => () => {
      oauthAttempt.current += 1;
      oauthAbort.current?.abort();
    },
    [],
  );

  const [loaded, setLoaded] = useState(false);
  async function refresh(signal?: AbortSignal): Promise<McpServer[]> {
    const request = ++refreshes.current.asked;
    const [nextServers, nextBots, assignments] = await Promise.all([
      rpc.mcp.servers.list(undefined, { signal }),
      rpc.bots.list(undefined, { signal }),
      rpc.mcp.assignments.all(undefined, { signal }),
    ]);
    // A slow earlier list must not replace a newer one.
    if (signal?.aborted || request < refreshes.current.shown) return nextServers;
    refreshes.current.shown = request;
    setLoaded(true);
    const activeBots = nextBots.filter((bot) => !bot.archivedAt);
    setServers(nextServers.filter((server) => !server.catalogId));
    setBots(activeBots);
    setBotAssignments(
      Object.fromEntries(
        activeBots.map((bot) => [
          bot.id,
          assignments.filter((assignment) => assignment.botId === bot.id),
        ]),
      ),
    );
    return nextServers;
  }

  /** Reads the list after a saved change. A failed read is not a failed change. */
  async function readAgain(): Promise<McpServer[]> {
    try {
      return await refresh();
    } catch (err) {
      setError(errorMessage(err, t`Could not load MCP servers`));
      return [];
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      setError(errorMessage(err, t`Could not load MCP servers`));
    });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!focusRequest || appliedFocus.current === focusRequest) return;
    const server = servers.find((item) => item.id === focusServerId);
    if (!server) return;
    const card = document.getElementById(`mcp-server-${server.id}`);
    if (!card) return;
    appliedFocus.current = focusRequest;
    card.scrollIntoView({ block: "center" });
    card.focus();
    if (mcpSignIn(server.lastError)?.credential) setCredentialFor(server.id);
  }, [focusRequest, focusServerId, servers]);

  useEffect(() => {
    // BroadcastChannel instead of window.opener messaging: provider login
    // pages with COOP sever the opener link, but the channel is origin-scoped
    // and unaffected.
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    channel.onmessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type !== "mcp-oauth-complete") return;
      setOauthPending(null);
      void refresh().catch(() => undefined);
    };
    return () => channel.close();
  }, []);

  async function addServer() {
    setError(null);
    if (!name.trim()) {
      setError(t`Add a server name.`);
      return;
    }
    if (transport !== "stdio" && !endpoint.trim()) {
      setError(t`Add an HTTPS server URL.`);
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setError(t`Add a stdio command.`);
      return;
    }
    if (transport !== "stdio" && secret.trim() && headerValue.trim()) {
      setError(t`Choose one credential: a token or a header.`);
      return;
    }
    setSaving(true);
    let stored = false;
    try {
      const slug = deriveMcpSlug(name);
      const headers = headerValue.trim()
        ? { [headerName.trim() || "Authorization"]: headerValue.trim() }
        : {};
      const created =
        transport === "stdio"
          ? await rpc.mcp.servers.create({
              slug,
              name: name.trim(),
              transport,
              command: command.trim(),
              args: args.split(/\s+/).filter(Boolean),
              env: {},
              enabled: true,
            })
          : await rpc.mcp.servers.create({
              slug,
              name: name.trim(),
              transport,
              endpoint: endpoint.trim(),
              headers,
              secret: secret || undefined,
              enabled: true,
            });
      // Bots get no tools before they were read once. It also says whether a credential works.
      const checked = await rpc.mcp.servers.tools({ serverId: created.id }).then(
        () => true,
        () => false,
      );
      // The server is saved: a list that cannot be read must not ask for it a second time.
      stored = true;
      setName("");
      setEndpoint("");
      setSecret("");
      setHeaderValue("");
      setCommand("");
      setArgs("");
      setAdding(false);
      const listed = await refresh();
      const added = listed.find((item) => item.id === created.id);
      if (checked) {
        if (added) setReviewing([added]);
        return;
      }
      // A server that wants a browser sign-in offers it on its card.
      const givenCredential = secret.trim() || headerValue.trim();
      if (givenCredential || mcpSignIn(added?.lastError)?.credential !== false)
        setError(mcpFailureSentence(added?.lastError) ?? t`Could not load this account’s tools.`);
    } catch (err) {
      setError(
        errorMessage(err, stored ? t`Could not load MCP servers` : t`Could not add MCP server`),
      );
    } finally {
      setSaving(false);
    }
  }

  async function connectOAuth(server: McpServer) {
    const mine = ++oauthAttempt.current;
    oauthAbort.current?.abort();
    const abort = new AbortController();
    oauthAbort.current = abort;
    setError(null);
    setOauthPending(server.id);
    setOauthWait(null);
    userCancelled.current = false;
    try {
      const result = await connectMcpOauth(server.id, {
        signal: abort.signal,
        onWaiting: (waiting) => {
          if (mine !== oauthAttempt.current) return;
          setOauthPending(null);
          setOauthWait({ serverId: server.id, cancel: waiting.cancel });
        },
      });
      if (mine !== oauthAttempt.current) return;
      setOauthWait(null);
      setOauthPending(null);
      const listed = await readAgain();
      if (result === "connected") return;
      setError(
        result === "already_connected"
          ? t`You are already signed in. To sign in again, sign out first.`
          : result === "authorization_not_requested"
            ? t`This server does not ask you to sign in. You can use its tools as they are.`
            : mcpOutcomeSentence(
                result,
                userCancelled.current,
                listed.find((item) => item.id === server.id)?.lastError,
              ),
      );
    } catch (err) {
      if (mine !== oauthAttempt.current) return;
      const listed = await refresh().catch(() => []);
      const recorded = listed.find((item) => item.id === server.id)?.lastError;
      setError(mcpSignIn(recorded)?.sentence ?? errorMessage(err, t`Could not start the sign-in`));
      setOauthWait(null);
      setOauthPending(null);
    }
  }

  async function toggleAssignment(server: McpServer, botId: string) {
    setError(null);
    const current = botAssignments[botId] ?? [];
    const assigned = current.find((entry) => entry.serverId === server.id)?.access !== "none";
    try {
      const updated = await rpc.mcp.assignments.set({
        botId,
        serverId: server.id,
        enabled: !assigned,
      });
      setBotAssignments((map) => ({ ...map, [botId]: updated }));
    } catch (err) {
      setError(errorMessage(err, t`Could not update agent access`));
    }
  }

  async function deleteServer(server: McpServer) {
    if (confirmingDelete !== server.id) {
      setConfirmingDelete(server.id);
      return;
    }
    setConfirmingDelete(null);
    setError(null);
    try {
      await rpc.mcp.servers.remove({ id: server.id });
      setServers((current) => current.filter((item) => item.id !== server.id));
      await readAgain();
    } catch (err) {
      setError(errorMessage(err, t`Could not delete MCP server`));
    }
  }

  async function disconnectOAuth(server: McpServer) {
    setError(null);
    try {
      setOauthPending(server.id);
      await rpc.mcp.oauth.disconnect({ serverId: server.id });
      await readAgain();
    } catch (err) {
      setError(errorMessage(err, t`Could not sign out`));
    } finally {
      setOauthPending(null);
    }
  }

  async function setEntrySecret(
    server: McpServer,
    kind: keyof McpCredentialFlags,
    name: string,
    secret: boolean,
  ) {
    setError(null);
    setSaving(true);
    const flags = changedMcpCredentialFlags(server, kind, name, secret);
    try {
      await rpc.mcp.servers.update({ id: server.id, credentialFlags: flags });
      await readAgain();
    } catch {
      setError(t`Could not update this field. Retry.`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <McpSettingsFrame embedded={embedded} onClose={onClose}>
      <div className="contents">
        {editing ? (
          <McpConfigEditor
            onClose={() => setEditing(false)}
            onApplied={() => {
              const known = new Set(servers.map((server) => server.id));
              void refresh()
                .then((listed) => {
                  const enabled = listed.filter((server) => server.enabled);
                  // Without a loaded list, nobody can tell which servers are new.
                  const added = enabled.filter(
                    (server) =>
                      loaded && !server.catalogId && !server.managedBy && !known.has(server.id),
                  );
                  // The open review stays first, whatever order the list has.
                  setReviewing((waiting) => {
                    const kept = waiting.flatMap(
                      ({ id }) => enabled.find((server) => server.id === id) ?? [],
                    );
                    return [
                      ...kept,
                      ...added.filter((server) => !kept.some(({ id }) => id === server.id)),
                    ];
                  });
                })
                .catch(() => undefined);
            }}
          />
        ) : null}
        {/* The review waits while somebody edits the configuration. */}
        {reviewing[0] && !editing ? (
          <McpToolReview
            key={reviewing[0].id}
            server={reviewing[0]}
            bots={bots}
            assignments={botAssignments}
            onClose={() => {
              const closed = reviewing[0]?.id;
              setReviewing((current) => current.filter((server) => server.id !== closed));
              // Reading the tools starts a program, so its state may have changed.
              void refresh().catch(() => undefined);
            }}
            onSaved={() => readAgain().then(() => undefined)}
          />
        ) : null}
        {!embedded ? (
          <DialogHeader className="flex-row items-center justify-between border-b border-border px-6 py-5">
            <DialogTitle className="text-xl text-foreground">
              <Trans>MCP servers</Trans>
            </DialogTitle>
            <DialogClose
              render={<Button variant="ghost" size="icon-sm" aria-label={t`Close MCP servers`} />}
            >
              <X />
            </DialogClose>
          </DialogHeader>
        ) : null}
        {error ? (
          <p
            role="alert"
            className="mx-6 mt-5 rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
          >
            {error}
          </p>
        ) : null}
        <div className="rk-scroll min-h-0 space-y-5 overflow-y-auto p-6">
          <McpDefaults
            servers={servers}
            onBusyChange={setDefaultsBusy}
            onEnabled={async (server) => {
              await readAgain();
              setReviewing([server]);
            }}
          />
          <div className="flex flex-wrap gap-2 empty:hidden">
            {desktopBridge()?.customization ? (
              <Button variant="outline" onClick={() => setEditing(true)}>{t`Edit config`}</Button>
            ) : null}
            {!adding ? (
              <Button onClick={() => setAdding(true)}>
                <Trans>Add MCP server</Trans>
              </Button>
            ) : null}
          </div>
          {adding ? (
            <Card className="self-start">
              <CardHeader>
                <CardTitle>
                  <Trans>Add MCP server</Trans>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <FieldGroup className="gap-4">
                  <Field>
                    <FieldLabel htmlFor="mcp-name">
                      <Trans>Server name</Trans>
                    </FieldLabel>
                    <Input
                      id="mcp-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. Docs search"
                    />
                  </Field>
                  <Tabs
                    value={transport}
                    onValueChange={(value) => {
                      if (value === "stdio" && desktopBridge()?.customization) {
                        setAdding(false);
                        setEditing(true);
                      } else setTransport(value as McpTransport);
                    }}
                  >
                    <TabsList className="w-full">
                      <TabsTrigger value="streamable_http">HTTP</TabsTrigger>
                      <TabsTrigger value="sse">SSE</TabsTrigger>
                      <TabsTrigger value="stdio">STDIO</TabsTrigger>
                    </TabsList>
                  </Tabs>
                  {transport === "stdio" ? (
                    <>
                      <Field>
                        <FieldLabel htmlFor="mcp-command">
                          <Trans>Command</Trans>
                        </FieldLabel>
                        <Input
                          id="mcp-command"
                          value={command}
                          onChange={(e) => setCommand(e.target.value)}
                          placeholder="/opt/mcp-server"
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor="mcp-args">
                          <Trans>Arguments</Trans>
                        </FieldLabel>
                        <Input
                          id="mcp-args"
                          value={args}
                          onChange={(e) => setArgs(e.target.value)}
                          placeholder="--stdio"
                        />
                      </Field>
                    </>
                  ) : (
                    <Field>
                      <FieldLabel htmlFor="mcp-endpoint">
                        <Trans>Server URL</Trans>
                      </FieldLabel>
                      <Input
                        id="mcp-endpoint"
                        value={endpoint}
                        onChange={(e) => setEndpoint(e.target.value)}
                        placeholder="https://example.com/mcp"
                      />
                    </Field>
                  )}
                  {/* A local program gets environment entries only, never a token. */}
                  {transport !== "stdio" ? (
                    <details className="group rounded-xl border border-border">
                      <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-sm text-foreground">
                        <span>
                          <Trans>Advanced</Trans>
                        </span>
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground transition-transform group-open:rotate-90"
                        >
                          ›
                        </span>
                      </summary>
                      <div className="space-y-4 border-t border-border p-3">
                        <Field>
                          <FieldLabel htmlFor="mcp-secret">
                            <Trans>Access token (optional)</Trans>
                          </FieldLabel>
                          <Input
                            id="mcp-secret"
                            type="password"
                            value={secret}
                            onChange={(e) => setSecret(e.target.value)}
                            placeholder={t`Stored encrypted`}
                          />
                        </Field>
                        <div className="grid grid-cols-[.7fr_1fr] gap-2">
                          <Input
                            aria-label={t`Header name`}
                            value={headerName}
                            onChange={(e) => setHeaderName(e.target.value)}
                          />
                          <Input
                            aria-label={t`Header value`}
                            type="password"
                            value={headerValue}
                            onChange={(e) => setHeaderValue(e.target.value)}
                            placeholder={t`Optional header value`}
                          />
                        </div>
                      </div>
                    </details>
                  ) : null}
                  <p className="text-sm text-muted-foreground">
                    <Trans>All bots have access (bots you create later too).</Trans>
                  </p>
                </FieldGroup>
                <Button
                  type="button"
                  className="mt-5 w-full"
                  disabled={saving}
                  onClick={() => void addServer()}
                >
                  {saving ? <Trans>Adding…</Trans> : <Trans>Add server</Trans>}
                </Button>
                <Button
                  variant="ghost"
                  className="mt-2 w-full"
                  disabled={saving}
                  onClick={() => setAdding(false)}
                >
                  <Trans>Cancel</Trans>
                </Button>
              </CardContent>
            </Card>
          ) : null}
          <div>
            <h2 className="text-[15px] font-medium text-foreground">
              <Trans>Manage MCP servers</Trans>
            </h2>
            <div className="mt-3 space-y-2">
              {!loaded ? null : servers.length === 0 ? (
                <p className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
                  <Trans>No MCP servers yet.</Trans>
                </p>
              ) : (
                servers.map((server) => {
                  const statusText = oauthStatusText(server);
                  return (
                    <Card key={server.id} id={`mcp-server-${server.id}`} tabIndex={-1} size="sm">
                      <CardContent>
                        <div className="flex items-center justify-between">
                          <span className="font-medium text-foreground">{server.name}</span>
                          <Badge variant="secondary" className="uppercase">
                            {server.transport.replace("_", " ")}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {server.endpoint ?? server.command ?? server.slug}
                        </p>
                        <McpCredentialFix
                          server={server}
                          open={credentialFor === server.id}
                          onOpenChange={(open) => setCredentialFor(open ? server.id : null)}
                          onSaved={() => readAgain().then(() => undefined)}
                        />
                        {server.imported ? (
                          <p className="mt-1 text-xs text-muted-foreground">
                            <Trans>
                              Imported from {LOCAL_IMPORT_TOOL_NAMES[server.imported.tool]}
                            </Trans>
                          </p>
                        ) : null}
                        <ImportedServerCredentials
                          server={server}
                          onSaved={() => readAgain().then(() => undefined)}
                        />
                        <McpCredentialFields
                          server={server}
                          disabled={saving}
                          onChange={(kind, key, checked) =>
                            void setEntrySecret(server, kind, key, checked)
                          }
                        />
                        {statusText ? (
                          <p
                            className={`mt-2 text-[11px] ${server.oauthStatus === "reconnect" ? "text-warning" : "text-muted-foreground"}`}
                          >
                            {statusText}
                          </p>
                        ) : null}
                        {server.managedBy ? (
                          <p className="mt-2 text-xs text-muted-foreground">
                            {server.managedBy === "extension"
                              ? t`This server is managed by an extension`
                              : t`This server is managed by a plugin`}
                          </p>
                        ) : null}
                        {server.transport === "stdio" ? <McpDiagnostics server={server} /> : null}
                        <div className="mt-3 flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-muted-foreground">
                            <Trans>Bots:</Trans>
                          </span>
                          {bots.map((bot) => {
                            const assigned =
                              (botAssignments[bot.id] ?? []).find(
                                (entry) => entry.serverId === server.id,
                              )?.access !== "none";
                            return (
                              <Button
                                key={bot.id}
                                type="button"
                                variant={assigned ? "default" : "outline"}
                                size="xs"
                                className="rounded-full"
                                aria-pressed={assigned}
                                onClick={() => void toggleAssignment(server, bot.id)}
                              >
                                {assigned ? <Check aria-hidden="true" /> : null}
                                {bot.name}
                              </Button>
                            );
                          })}
                        </div>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setReviewing([server])}
                          >
                            <Trans>Review tools</Trans>
                          </Button>
                          {server.transport !== "stdio" &&
                          server.transport !== "host-cli" &&
                          !server.managedBy ? (
                            <>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  void rpc.mcp.servers
                                    .update({ id: server.id, enabled: !server.enabled })
                                    .then(() => readAgain())
                                    .catch(() => setError(t`Could not update MCP server.`));
                                }}
                              >
                                {server.enabled ? t`Disable` : t`Enable`}
                              </Button>
                              {oauthWait?.serverId === server.id ? (
                                <p className="w-full text-sm text-muted-foreground">
                                  {t`Waiting for sign-in in the other window.`}
                                </p>
                              ) : null}
                              <Button
                                type="button"
                                size="sm"
                                variant={
                                  server.connectionState === "connected" &&
                                  server.oauthStatus === "none"
                                    ? "outline"
                                    : "default"
                                }
                                disabled={oauthPending === server.id}
                                onClick={() => void connectOAuth(server)}
                              >
                                {oauthActionLabel(server, oauthPending === server.id)}
                              </Button>
                              {oauthWait?.serverId === server.id ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    userCancelled.current = true;
                                    void oauthWait.cancel();
                                  }}
                                >
                                  {t`Cancel sign-in`}
                                </Button>
                              ) : null}
                              {server.oauthStatus !== "none" ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={oauthPending === server.id}
                                  onClick={() => void disconnectOAuth(server)}
                                >
                                  <Trans>Sign out</Trans>
                                </Button>
                              ) : null}
                            </>
                          ) : null}
                          {!server.managedBy ? (
                            <Button
                              type="button"
                              variant={confirmingDelete === server.id ? "destructive" : "outline"}
                              size="sm"
                              className="ml-auto"
                              onClick={() => void deleteServer(server)}
                            >
                              {confirmingDelete === server.id ? (
                                <Trans>Confirm delete</Trans>
                              ) : (
                                <Trans>Delete</Trans>
                              )}
                            </Button>
                          ) : null}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </McpSettingsFrame>
  );
}

function McpSettingsFrame({
  embedded,
  onClose,
  children,
}: {
  embedded: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  if (embedded) return <div className="flex min-h-0 flex-col">{children}</div>;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100%-2rem)] w-[960px] max-w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl bg-card p-0 sm:max-w-[960px]"
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}
