import type { SpaceLearningConfig } from "@ardurbot/contracts";
import type { RequestedLearningCheck } from "@ardurbot/core";
import { learningCheckEndsSoon } from "@ardurbot/core";
import { Button, Switch } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { rpc } from "../lib/rpc";

export function LearningCurator({
  settings,
  busy,
  change,
}: {
  settings: SpaceLearningConfig;
  busy: boolean;
  change: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useLingui();
  const [data, setData] = useState<Awaited<ReturnType<typeof rpc.learning.curator>> | null>(null);
  const [error, setError] = useState(false);
  const [requested, setRequested] = useState<RequestedLearningCheck | null>(null);
  useEffect(() => {
    let active = true;
    let soon: number | undefined;
    const load = () =>
      void rpc.learning
        .curator()
        .then((v) => {
          if (active) {
            setData(v);
            setError(false);
            if (learningCheckEndsSoon(v.reports[0], requested)) {
              window.clearTimeout(soon);
              soon = window.setTimeout(load, 2000);
            }
          }
        })
        .catch(() => {
          if (active) setError(true);
        });
    load();
    const timer = window.setInterval(load, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.clearTimeout(soon);
    };
  }, [requested]);
  const last = data?.reports[0];
  const status = { running: t`Running`, completed: t`Completed`, failed: t`Failed` };
  return (
    <details className="space-y-2 text-sm">
      <summary>
        <Trans>Curator</Trans>
      </summary>
      <Button
        disabled={busy}
        onClick={() =>
          void change(async () => {
            const check = { at: Date.now(), after: last?.id };
            await rpc.learning.curate({});
            setRequested(check);
          })
        }
      >
        <Trans>Run now</Trans>
      </Button>
      <div className="flex items-center gap-2">
        <Switch
          aria-label={t`Propose consolidation`}
          checked={settings.consolidationEnabled}
          disabled={busy}
          onCheckedChange={(consolidationEnabled) =>
            void change(() =>
              rpc.learning.configure({
                enabled: settings.enabled,
                consolidationEnabled,
                reviewerPin: settings.reviewerPin ?? settings.destination,
                budgets: settings.budgets,
              }),
            )
          }
        />
        <span>
          <Trans>Propose consolidation</Trans>
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        <Trans>
          Consolidation uses the review connection and may incur model charges. Approval is
          required.
        </Trans>
      </p>
      {settings.destination?.modelId ? (
        <p className="text-xs">
          {settings.destination.provider} · {settings.destination.modelId} ·{" "}
          {settings.destination.effort}
        </p>
      ) : null}
      <details>
        <summary>
          <Trans>Last check</Trans>
        </summary>
        {error ? (
          <p role="alert">
            <Trans>Could not load the last check.</Trans>
          </p>
        ) : last ? (
          <div className="text-xs">
            <p>
              {new Date(last.startedAt).toLocaleString()} · {status[last.status]}
            </p>
            <p>
              <Trans>Checked</Trans>: {last.checked}; <Trans>Stale</Trans>: {last.staleIds.length};{" "}
              <Trans>Flags</Trans>: {last.flaggedIds.length}; <Trans>Proposals</Trans>:{" "}
              {last.proposalIds.length}
            </p>
            <p>
              {last.durationMs} ms · {last.tokens ?? t`Unknown`} <Trans>tokens</Trans>
            </p>
          </div>
        ) : (
          <p>{data ? <Trans>No checks yet.</Trans> : <Trans>Loading…</Trans>}</p>
        )}
      </details>
      {data?.skills.map((skill) => (
        <div key={skill.id} className="flex items-center gap-2">
          <span>
            {skill.name}
            {skill.staleAt ? ` · ${t`Stale`}` : ""}
          </span>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void change(async () => {
                await rpc.learning.skillCare({
                  skillId: skill.id,
                  lifecycleTag: skill.lifecycleTag === "normal" ? "recovery" : "normal",
                });
                setData(await rpc.learning.curator());
              })
            }
          >
            {skill.lifecycleTag === "normal" ? t`Keep for recovery` : t`Recovery skill`}
          </Button>
        </div>
      ))}
    </details>
  );
}
