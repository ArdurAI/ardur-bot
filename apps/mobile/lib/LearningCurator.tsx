import type { CuratorReport, SpaceLearningConfig } from "@ardurbot/contracts";
import { CuratorReportSchema } from "@ardurbot/contracts";
import type { RequestedLearningCheck } from "@ardurbot/core";
import { learningCheckEndsSoon } from "@ardurbot/core";
import { useEffect, useState } from "react";
import { Button, Switch, Text, View } from "react-native";
import { rpc } from "./api";
import { dateLocaleForUi, useI18n } from "./i18n";
import { native } from "./native";

export function LearningCurator({
  settings,
  busy,
  change,
}: {
  settings: SpaceLearningConfig;
  busy: boolean;
  change: (action: () => Promise<unknown>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState<CuratorReport | null>(null);
  const [error, setError] = useState(false);
  const [requested, setRequested] = useState<RequestedLearningCheck | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    let issued = 0;
    let received = 0;
    let soon: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const request = ++issued;
      void rpc("learning/curator", {})
        .then((data) => CuratorReportSchema.array().parse((data as { reports: unknown }).reports))
        .catch(() => null)
        .then((reports) => {
          if (!active || request < received) return;
          received = request;
          setError(!reports);
          if (!reports) return;
          setLast(reports[0] ?? null);
          if (learningCheckEndsSoon(reports[0], requested)) {
            clearTimeout(soon);
            soon = setTimeout(load, 2000);
          }
        });
    };
    load();
    const timer = setInterval(load, 15000);
    return () => {
      active = false;
      clearInterval(timer);
      clearTimeout(soon);
    };
  }, [open, requested]);
  const status = { running: t("Running"), completed: t("Completed"), failed: t("Failed") };
  return (
    <View>
      <Button title={t("Curator")} onPress={() => setOpen(!open)} />
      {open ? (
        <View>
          <Button
            title={t("Run now")}
            disabled={busy}
            onPress={() =>
              void change(async () => {
                const check = { at: Date.now(), after: last?.id };
                await rpc("learning/curate", {});
                setRequested(check);
              })
            }
          />
          <Text style={{ color: native.label }}>{t("Propose consolidation")}</Text>
          <Switch
            accessibilityLabel={t("Propose consolidation")}
            disabled={busy}
            value={settings.consolidationEnabled}
            onValueChange={(consolidationEnabled) =>
              void change(() =>
                rpc("learning/configure", {
                  enabled: settings.enabled,
                  consolidationEnabled,
                  reviewerPin: settings.reviewerPin ?? settings.destination,
                  budgets: settings.budgets,
                }),
              )
            }
          />
          {settings.destination?.modelId ? (
            <Text style={{ color: native.secondaryLabel }}>
              {settings.destination.provider} · {settings.destination.modelId} ·{" "}
              {settings.destination.effort}
            </Text>
          ) : null}
          <Text style={{ color: native.secondaryLabel }}>
            {t(
              "Consolidation uses the review connection and may incur model charges. Approval is required.",
            )}
          </Text>
          <Text style={{ color: native.label }}>{t("Last check")}</Text>
          {error ? (
            <Text style={{ color: native.label }}>{t("Could not load the last check.")}</Text>
          ) : last ? (
            <View>
              <Text style={{ color: native.label }}>
                {new Date(last.startedAt).toLocaleString(dateLocaleForUi())} · {status[last.status]}
              </Text>
              <Text style={{ color: native.label }}>
                {t("Checked")}: {last.checked}; {t("Stale")}: {last.staleIds.length}; {t("Flags")}:{" "}
                {last.flaggedIds.length}; {t("Proposals")}: {last.proposalIds.length}
              </Text>
              <Text style={{ color: native.label }}>
                {last.durationMs} ms · {last.tokens ?? t("Unknown")} {t("tokens")}
              </Text>
            </View>
          ) : (
            <Text style={{ color: native.label }}>{t("No checks yet.")}</Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
