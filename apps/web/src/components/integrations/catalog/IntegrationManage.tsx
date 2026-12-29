import type {
  Bot,
  IntegrationConnection,
  IntegrationDescriptor,
  IntegrationGrant,
  IntegrationResourceConstraints,
  McpCredentialFlags,
  McpServer,
  SpaceToolPolicies,
} from "@ardurbot/contracts";
import {
  IntegrationResourceConstraintsSchema,
  integrationToolsNeedReview,
  notionResourceId,
} from "@ardurbot/contracts";
import { Button, Checkbox, Input } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState } from "react";
import { errorMessage } from "../../../lib/orpc-action-message";
import { rpc } from "../../../lib/rpc";
import { changedMcpCredentialFlags, McpCredentialFields } from "../McpCredentialFields";
import { ToolPermissions as ToolPicker } from "../manage/ToolPermissions";
import { BotToolReview } from "./BotToolReview";
import { ResourcePicker } from "./ResourcePicker";

export function IntegrationManage({
  descriptor,
  connection,
  onBack,
  onChanged,
}: {
  descriptor: IntegrationDescriptor;
  connection: IntegrationConnection;
  onBack: () => void;
  onChanged: () => Promise<void>;
}) {
  const { t } = useLingui();
  const controlId = useId();
  const [bots, setBots] = useState<Bot[]>([]);
  const [grants, setGrants] = useState<IntegrationGrant[]>([]);
  const [overrides, setOverrides] = useState<IntegrationGrant[]>([]);
  const [toolIds, setToolIds] = useState<string[]>(connection.spaceAllowedTools ?? []);
  /** The revision that the choices in this window belong to. */
  const [toolRevision, setToolRevision] = useState(connection.revision);
  const [spaceToolPolicies, setSpaceToolPolicies] = useState<SpaceToolPolicies>(
    connection.spaceToolPolicies,
  );
  const [parent, setParent] = useState(connection.resourceConstraints?.notion?.parentId ?? "");
  const [parentKind, setParentKind] = useState<"page" | "database">(
    connection.resourceConstraints?.notion?.kind ?? "page",
  );
  const [projects, setProjects] = useState(
    connection.resourceConstraints?.jiraProjects?.join(", ") ?? "",
  );
  const [spaces, setSpaces] = useState(
    connection.resourceConstraints?.confluenceSpaces?.join(", ") ?? "",
  );
  const [scopeError, setScopeError] = useState(false);
  const [credentialServer, setCredentialServer] = useState<McpServer | null>(null);
  const [credentialBusy, setCredentialBusy] = useState(false);
  const [credentialError, setCredentialError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [reviewBotId, setReviewBotId] = useState<string>();
  const [reviewSpace, setReviewSpace] = useState(false);
  const loadRevision = useRef(0);
  const load = async () => {
    const revision = ++loadRevision.current;
    setError(null);
    setLoading(true);
    try {
      const [bots, grants, computers, servers] = await Promise.all([
        rpc.bots.list(),
        rpc.integrations.grants({ connectionId: connection.id }),
        connection.transport === "host-cli" ? rpc.computer.list() : Promise.resolve([]),
        rpc.mcp.servers.list().catch(() => []),
      ]);
      if (revision !== loadRevision.current) return;
      setCredentialServer(servers.find((server) => server.id === connection.id) ?? null);
      const localBots = new Set(
        computers
          .filter((computer) => computer.status.runsOnHost === true)
          .map((computer) => computer.botId),
      );
      const editableBots = bots.filter(
        (bot) => !bot.archivedAt && (connection.transport !== "host-cli" || localBots.has(bot.id)),
      );
      setBots(editableBots);
      setGrants(grants);
      const editableBotIds = new Set(editableBots.map((bot) => bot.id));
      setOverrides(grants.filter((grant) => editableBotIds.has(grant.botId)));
      setSpaceToolPolicies(connection.spaceToolPolicies);
      setToolIds(
        servers.find((server) => server.id === connection.id)?.spaceAllowedTools ??
          connection.spaceAllowedTools ??
          [],
      );
      setToolRevision(connection.revision);
    } catch {
      if (revision === loadRevision.current) setError(t`Could not save or load access.`);
    } finally {
      if (revision === loadRevision.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    return () => {
      loadRevision.current++;
    };
    // A new revision means other tools or choices: show those, not the ones from before.
  }, [connection.id, connection.revision]);

  async function setEntrySecret(
    server: McpServer,
    kind: keyof McpCredentialFlags,
    key: string,
    secret: boolean,
  ) {
    setCredentialError(false);
    setCredentialBusy(true);
    try {
      await rpc.mcp.servers.update({
        id: server.id,
        credentialFlags: changedMcpCredentialFlags(server, kind, key, secret),
      });
      const servers = await rpc.mcp.servers.list();
      setCredentialServer(servers.find((entry) => entry.id === server.id) ?? null);
      await onChanged();
    } catch {
      setCredentialError(true);
    } finally {
      setCredentialBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const resourceConstraints: IntegrationResourceConstraints = {};
      if (descriptor.id === "notion" && parent.trim()) {
        const parentId = notionResourceId(parent);
        if (!parentId) {
          setScopeError(true);
          return;
        }
        resourceConstraints.notion = { parentId, kind: parentKind };
      }
      const keys = (text: string) => [...new Set(text.split(/[\s,]+/).filter(Boolean))];
      if (descriptor.id === "atlassian") {
        resourceConstraints.jiraProjects = keys(projects);
        resourceConstraints.confluenceSpaces = keys(spaces);
      }
      if (!IntegrationResourceConstraintsSchema.safeParse(resourceConstraints).success) {
        setScopeError(true);
        return;
      }
      setScopeError(false);
      const updated = await rpc.integrations.assign({
        connectionId: connection.id,
        revision: toolRevision,
        overrides: overrides
          .filter((override) => bots.some((bot) => bot.id === override.botId))
          .map((override) => ({
            botId: override.botId,
            access: override.access,
            toolIds:
              override.access === "custom"
                ? override.toolIds.filter((id) => toolIds.includes(id))
                : [],
          })),
        toolIds,
        ...(["notion", "atlassian"].includes(descriptor.id) ? { resourceConstraints } : {}),
        ...(JSON.stringify(spaceToolPolicies) === JSON.stringify(connection.spaceToolPolicies)
          ? {}
          : { spaceToolPolicies }),
      });
      setGrants(updated);
      setOverrides(updated.filter((grant) => bots.some((bot) => bot.id === grant.botId)));
      setSaved(true);
      await onChanged();
    } catch (cause) {
      setError(errorMessage(cause, t`Could not save or load access.`));
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    setBusy(true);
    setError(null);
    try {
      await rpc.integrations.revoke({ connectionId: connection.id });
      await onChanged();
      onBack();
    } catch {
      setError(t`Could not save or load access.`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-5" data-testid="integration-manage">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-medium">{descriptor.name}</h2>
        <Button variant="ghost" disabled={busy} onClick={onBack}>{t`Back`}</Button>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted-foreground">{t`Account`}</dt>
        <dd>{connection.manifest?.account ?? t`Account details are unavailable.`}</dd>
        <dt className="text-muted-foreground">{t`Runs on`}</dt>
        <dd>{connection.transport === "host-cli" ? t`This computer` : t`Server`}</dd>
      </dl>
      {reviewSpace || reviewBotId ? (
        <BotToolReview
          connectionId={connection.id}
          botId={reviewSpace ? undefined : reviewBotId}
          onClose={() => {
            setReviewSpace(false);
            setReviewBotId(undefined);
          }}
          onSaved={() => {
            void load();
            void onChanged();
          }}
        />
      ) : null}
      {connection.state === "connected" ? (
        <Button variant="outline" onClick={() => setReviewSpace(true)}>{t`Review tools`}</Button>
      ) : null}
      <a
        href={descriptor.docsUrl}
        target="_blank"
        rel="noreferrer"
        className="text-sm underline underline-offset-4"
      >{t`Documentation`}</a>
      {credentialServer ? (
        <McpCredentialFields
          server={credentialServer}
          disabled={credentialBusy}
          onChange={(kind, key, secret) => void setEntrySecret(credentialServer, kind, key, secret)}
        />
      ) : null}
      {credentialError ? (
        <p role="alert" className="text-sm text-destructive">
          {t`Could not update this field. Retry.`}
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="space-y-2">
          <p className="text-sm text-destructive">{error}</p>
          <Button
            variant="outline"
            onClick={() => {
              void load();
              void onChanged();
            }}
          >{t`Try again`}</Button>
        </div>
      ) : null}
      {loading ? (
        <p className="text-sm text-muted-foreground">{t`Loading your tools.`}</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {saved
              ? t`Your bots can use the selected tools.`
              : connection.needsReview || grants.some((grant) => grant.needsReview)
                ? t`Review tools before your bots can use this account.`
                : connection.transport === "host-cli"
                  ? t`All desktop bots have access (including ones you create later).`
                  : t`All bots have access (bots you create later too).`}
          </p>
          <fieldset disabled={busy} className="space-y-2">
            <legend className="mb-2 text-sm font-medium">{t`Bots`}</legend>
            {bots.map((bot) => {
              const override = overrides.find((entry) => entry.botId === bot.id);
              const removed = override?.access === "none";
              return (
                <div key={bot.id} className="space-y-2">
                  <label
                    htmlFor={`${controlId}-${bot.id}`}
                    className="flex items-center gap-3 text-sm"
                  >
                    <Checkbox
                      id={`${controlId}-${bot.id}`}
                      aria-label={bot.name}
                      checked={!removed}
                      onCheckedChange={(checked) => {
                        setSaved(false);
                        setOverrides((current) => [
                          ...current.filter((entry) => entry.botId !== bot.id),
                          {
                            botId: bot.id,
                            access: checked ? "inherit" : "none",
                            toolIds: [],
                            needsReview: false,
                          },
                        ]);
                      }}
                    />
                    {bot.name}
                    {!removed && connection.state === "connected" ? (
                      <span className="text-muted-foreground">
                        {integrationToolsNeedReview(connection, override)
                          ? t`Connected · tools need review`
                          : t`Connected`}
                      </span>
                    ) : null}
                    {removed ? <span className="text-muted-foreground">{t`Removed`}</span> : null}
                  </label>
                  {!removed && integrationToolsNeedReview(connection, override) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setReviewBotId(bot.id)}
                    >{t`Review tools`}</Button>
                  ) : null}
                  {!removed && connection.manifest ? (
                    <details className="ml-7 text-sm">
                      <summary className="cursor-pointer">{t`Limit tools`}</summary>
                      <p className="text-muted-foreground">{t`Use all selected tools, or choose a subset for this bot.`}</p>
                      <Button
                        variant="ghost"
                        onClick={() =>
                          setOverrides((current) => [
                            ...current.filter((entry) => entry.botId !== bot.id),
                            { botId: bot.id, access: "inherit", toolIds: [], needsReview: false },
                          ])
                        }
                      >{t`Use all selected tools`}</Button>
                      {connection.manifest.tools
                        .filter((tool) => toolIds.includes(tool.id))
                        .map((tool) => (
                          <div key={tool.id} className="flex items-center gap-2">
                            <Checkbox
                              aria-label={`${bot.name}: ${tool.id}`}
                              checked={
                                override?.access !== "custom" || override.toolIds.includes(tool.id)
                              }
                              onCheckedChange={(checked) => {
                                setSaved(false);
                                const currentTools =
                                  override?.access === "custom" ? override.toolIds : toolIds;
                                const next = checked
                                  ? [...new Set([...currentTools, tool.id])]
                                  : currentTools.filter((id) => id !== tool.id);
                                setOverrides((current) => [
                                  ...current.filter((entry) => entry.botId !== bot.id),
                                  {
                                    botId: bot.id,
                                    access: "custom",
                                    toolIds: next,
                                    needsReview: false,
                                  },
                                ]);
                              }}
                            />
                            {tool.id}
                          </div>
                        ))}
                    </details>
                  ) : null}
                </div>
              );
            })}
          </fieldset>
          {descriptor.id === "notion" ? (
            <fieldset disabled={busy} className="space-y-2">
              <legend className="text-sm font-medium">{t`Allowed destination`}</legend>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  aria-pressed={parentKind === "page"}
                  onClick={() => setParentKind("page")}
                >{t`Parent page`}</Button>
                <Button
                  variant="outline"
                  aria-pressed={parentKind === "database"}
                  onClick={() => setParentKind("database")}
                >{t`Database`}</Button>
              </div>
              <Input
                aria-label={t`Notion page URL or ID`}
                value={parent}
                onChange={(event) => {
                  setParent(event.target.value);
                  setSaved(false);
                }}
              />
              <ResourcePicker
                connectionId={connection.id}
                kind="notion"
                onSelect={(choice) => {
                  setParent(choice.id);
                  setParentKind(choice.kind === "database" ? "database" : "page");
                  setSaved(false);
                }}
              />
            </fieldset>
          ) : null}
          {descriptor.id === "atlassian" ? (
            <fieldset disabled={busy} className="space-y-2">
              <legend className="text-sm font-medium">{t`Allowed destinations`}</legend>
              <label htmlFor={`${controlId}-projects`} className="block text-sm">
                {t`Jira project keys`}
                <Input
                  id={`${controlId}-projects`}
                  aria-label={t`Jira project keys`}
                  value={projects}
                  onChange={(event) => {
                    setProjects(event.target.value);
                    setSaved(false);
                  }}
                />
              </label>
              <ResourcePicker
                connectionId={connection.id}
                kind="jira"
                onSelect={(choice) => {
                  setProjects((current) => [current, choice.id].filter(Boolean).join(", "));
                  setSaved(false);
                }}
              />
              <label htmlFor={`${controlId}-spaces`} className="block text-sm">
                {t`Confluence space keys or IDs`}
                <Input
                  id={`${controlId}-spaces`}
                  aria-label={t`Confluence space keys or IDs`}
                  value={spaces}
                  onChange={(event) => {
                    setSpaces(event.target.value);
                    setSaved(false);
                  }}
                />
              </label>
              <ResourcePicker
                connectionId={connection.id}
                kind="confluence"
                onSelect={(choice) => {
                  setSpaces((current) => [current, choice.id].filter(Boolean).join(", "));
                  setSaved(false);
                }}
              />
            </fieldset>
          ) : null}
          {scopeError ? (
            <p
              role="alert"
              className="text-sm text-destructive"
            >{t`Enter a valid destination and save again.`}</p>
          ) : null}
          {connection.manifest ? (
            <ToolPicker
              descriptor={descriptor}
              manifest={connection.manifest}
              selected={toolIds}
              disabled={busy}
              spaceToolPolicies={spaceToolPolicies}
              onPolicyChange={(policies) => {
                setSaved(false);
                setSpaceToolPolicies(policies);
              }}
              onChange={(ids) => {
                setSaved(false);
                setToolIds(ids);
              }}
            />
          ) : null}
          <div className="flex gap-2">
            <Button disabled={busy || connection.state !== "connected"} onClick={() => void save()}>
              {connection.needsReview ? t`Review tools` : t`Save`}
            </Button>
            <Button
              disabled={busy}
              variant="outline"
              onClick={() => void revoke()}
            >{t`Disconnect`}</Button>
          </div>
        </>
      )}
    </div>
  );
}
