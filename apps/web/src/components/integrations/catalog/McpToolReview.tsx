import type {
  Bot,
  BotMcpServer,
  IntegrationManifest,
  McpServer,
  SpaceToolPolicies,
} from "@ardurbot/contracts";
import { integrationToolsNeedReview } from "@ardurbot/contracts";
import { Button, Checkbox, Dialog, DialogContent, DialogTitle } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useId, useRef, useState } from "react";
import { mcpSignIn } from "../../../lib/mcp-sign-in";
import { actionMessage, errorMessage } from "../../../lib/orpc-action-message";
import { rpc } from "../../../lib/rpc";
import { ToolPermissions } from "../manage/ToolPermissions";
import { BotToolReview } from "./BotToolReview";
import { changedBotAccess, restoredBotAccess } from "./bot-access";

/** Existing custom servers use the same explicit picker, without a trusted catalog policy. */
export function McpToolReview({
  server,
  bots,
  onClose,
  onSaved,
}: {
  server: McpServer;
  bots: Bot[];
  assignments: Record<string, BotMcpServer[]>;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useLingui();
  const controlId = useId();
  // The caller's copy can be from before the server was connected.
  const [current, setCurrent] = useState(server);
  const [manifest, setManifest] = useState<IntegrationManifest | null>(null);
  type BotAccess = {
    botId: string;
    access: "inherit" | "custom" | "none";
    toolIds: string[];
    needsReview?: boolean;
  };
  const [overrides, setOverrides] = useState<BotAccess[]>([]);
  const [loadedOverrides, setLoadedOverrides] = useState<BotAccess[]>([]);
  const [toolIds, setToolIds] = useState<string[]>([]);
  const [spaceToolPolicies, setSpaceToolPolicies] = useState<SpaceToolPolicies>(
    server.spaceToolPolicies ?? {},
  );
  const [savedPolicies, setSavedPolicies] = useState<SpaceToolPolicies>(
    server.spaceToolPolicies ?? {},
  );
  const [reviewBotId, setReviewBotId] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [toolRevision, setToolRevision] = useState(server.revision);
  const [busy, setBusy] = useState(false);
  const loadRevision = useRef(0);
  const load = async () => {
    const revision = ++loadRevision.current;
    setError(null);
    setManifest(null);
    try {
      await rpc.mcp.servers.tools({ serverId: server.id });
      if (revision !== loadRevision.current) return;
      // The tools shown and their revision must belong together.
      const review = await rpc.integrations.toolReview({ connectionId: server.id });
      if (revision !== loadRevision.current) return;
      const assigned = (await rpc.mcp.assignments.all()).filter(
        (entry) => entry.serverId === server.id,
      );
      if (revision !== loadRevision.current) return;
      const access = assigned.map((entry) => ({
        botId: entry.botId,
        access: entry.access,
        toolIds: entry.allowedTools,
        needsReview: entry.needsReview,
      }));
      setOverrides(access);
      setLoadedOverrides(access);
      const latest = (await rpc.mcp.servers.list()).find((entry) => entry.id === server.id);
      if (revision !== loadRevision.current) return;
      if (latest) setCurrent(latest);
      setToolIds(review.spaceAllowedTools);
      setToolRevision(review.revision);
      setSpaceToolPolicies(latest?.spaceToolPolicies ?? {});
      setSavedPolicies(latest?.spaceToolPolicies ?? {});
      setManifest(review.manifest);
    } catch (cause) {
      const servers = await rpc.mcp.servers.list().catch(() => []);
      if (revision !== loadRevision.current) return;
      const recorded = servers.find((entry) => entry.id === server.id)?.lastError;
      setError(
        mcpSignIn(recorded)?.sentence ?? actionMessage(cause, t`Could not load or save tools.`),
      );
    }
  };
  useEffect(() => {
    void load();
    return () => {
      loadRevision.current += 1;
    };
  }, [server.id]);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await rpc.mcp.servers.permissions({
        serverId: server.id,
        revision: toolRevision,
        overrides: changedBotAccess(overrides, loadedOverrides, toolIds),
        toolIds,
        ...(JSON.stringify(spaceToolPolicies) === JSON.stringify(savedPolicies)
          ? {}
          : { spaceToolPolicies }),
      });
      await onSaved();
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, t`Could not load or save tools.`));
    } finally {
      setBusy(false);
    }
  }
  if (reviewBotId)
    return (
      <BotToolReview
        connectionId={server.id}
        botId={reviewBotId}
        onClose={() => setReviewBotId(undefined)}
        onSaved={() => {
          void load();
          void onSaved();
        }}
      />
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[80vh] overflow-y-auto">
        <DialogTitle>{t`Review tools`}</DialogTitle>
        <p className="text-sm text-muted-foreground">{current.name}</p>
        {error ? (
          <div role="alert">
            <p>{error}</p>
            <Button onClick={() => void load()}>{t`Try again`}</Button>
          </div>
        ) : null}
        <fieldset disabled={busy} className="space-y-2">
          <legend className="mb-2 text-sm font-medium">{t`Bots`}</legend>
          <p className="text-sm text-muted-foreground">
            {server.transport === "host-cli"
              ? t`All desktop bots have access (including ones you create later).`
              : t`All bots have access (bots you create later too).`}
          </p>
          {bots.map((bot) => {
            const override = overrides.find((entry) => entry.botId === bot.id);
            const removed = override?.access === "none";
            const needsReview = integrationToolsNeedReview(current, override);
            return (
              <div key={bot.id} className="space-y-2">
                <label
                  htmlFor={`${controlId}-${bot.id}`}
                  className="flex items-center gap-3 text-sm"
                >
                  <Checkbox
                    id={`${controlId}-${bot.id}`}
                    checked={!removed}
                    onCheckedChange={(checked) =>
                      setOverrides((current) => [
                        ...current.filter((entry) => entry.botId !== bot.id),
                        checked
                          ? restoredBotAccess(bot.id, loadedOverrides)
                          : { botId: bot.id, access: "none", toolIds: [] },
                      ])
                    }
                  />
                  {bot.name}
                  {!removed && manifest && current.connectionState === "connected" ? (
                    <span>{needsReview ? t`Connected · tools need review` : t`Connected`}</span>
                  ) : null}
                  {removed ? <span className="text-muted-foreground">{t`Removed`}</span> : null}
                </label>
                {!removed && manifest && needsReview ? (
                  <Button onClick={() => setReviewBotId(bot.id)}>{t`Review tools`}</Button>
                ) : null}
                {!removed && manifest ? (
                  <details className="ml-7 text-sm">
                    <summary className="cursor-pointer">{t`Limit tools`}</summary>
                    <Button
                      variant="ghost"
                      onClick={() =>
                        setOverrides((current) => [
                          ...current.filter((entry) => entry.botId !== bot.id),
                          { botId: bot.id, access: "inherit", toolIds: [] },
                        ])
                      }
                    >{t`Use all selected tools`}</Button>
                    {manifest.tools
                      .filter((tool) => toolIds.includes(tool.id))
                      .map((tool) => (
                        <div key={tool.id} className="flex items-center gap-2">
                          <Checkbox
                            aria-label={`${bot.name}: ${tool.id}`}
                            checked={
                              override?.access !== "custom" || override.toolIds.includes(tool.id)
                            }
                            onCheckedChange={(checked) => {
                              const currentTools =
                                override?.access === "custom" ? override.toolIds : toolIds;
                              setOverrides((current) => [
                                ...current.filter((entry) => entry.botId !== bot.id),
                                {
                                  botId: bot.id,
                                  access: "custom",
                                  toolIds: checked
                                    ? [...new Set([...currentTools, tool.id])]
                                    : currentTools.filter((id) => id !== tool.id),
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
        {manifest ? (
          <ToolPermissions
            manifest={manifest}
            selected={toolIds}
            onChange={setToolIds}
            disabled={busy}
            spaceToolPolicies={spaceToolPolicies}
            onPolicyChange={setSpaceToolPolicies}
          />
        ) : null}
        <Button disabled={busy || !manifest} onClick={() => void save()}>{t`Save`}</Button>
      </DialogContent>
    </Dialog>
  );
}
