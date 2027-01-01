import type { LocalityPolicy } from "@ardurbot/contracts";
import { failureCategoryFromText } from "@ardurbot/contracts";
import { allowedModelHost, rpcErrorMessage } from "@ardurbot/core";
import { Button, Input, NativeSelect, NativeSelectOption } from "@ardurbot/ui-web";
import { i18n } from "@lingui/core";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useId, useState } from "react";
import { rpc } from "../lib/rpc";
import { runSettingsMessage } from "../lib/use-can-run";

export function ModelDestinations({ botId }: { botId?: string }) {
  const id = useId();
  const { t } = useLingui();
  const [policy, setPolicy] = useState<LocalityPolicy | null>(null);
  const [hosts, setHosts] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [blockedNames, setBlockedNames] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    setError(null);
    void rpc.delegations
      .policy({ botId })
      .then((value) => {
        if (live) {
          setPolicy(value);
          setHosts(value.mode === "hosts" ? value.hosts.join(", ") : "");
        }
      })
      .catch(() => {
        if (live) setError(t`Could not load destinations.`);
      });
    return () => {
      live = false;
    };
  }, [botId, attempt]);
  const save = async (next: LocalityPolicy) => {
    try {
      await rpc.delegations.setPolicy({ botId, policy: next });
      setPolicy(next);
      setError(null);
      setBlockedNames([]);
    } catch (cause) {
      const fallback = t`Could not save destinations; try again.`;
      const safe =
        cause &&
        typeof cause === "object" &&
        "message" in cause &&
        typeof cause.message === "string"
          ? {
              message: cause.message,
              code: "code" in cause && typeof cause.code === "string" ? cause.code : undefined,
            }
          : { message: fallback };
      const sentence = rpcErrorMessage(safe, fallback);
      setError(
        botId && failureCategoryFromText(sentence)?.id === "destinations-bot"
          ? t`Change this bot's model first.`
          : runSettingsMessage(sentence),
      );
      const data = cause && typeof cause === "object" && "data" in cause ? cause.data : null;
      const bots =
        data && typeof data === "object" && "blockedBots" in data && Array.isArray(data.blockedBots)
          ? data.blockedBots
          : [];
      setBlockedNames(
        botId || safe.code !== "BAD_REQUEST"
          ? []
          : bots.flatMap((bot: unknown) =>
              bot && typeof bot === "object" && "name" in bot && typeof bot.name === "string"
                ? [bot.name]
                : [],
            ),
      );
    }
  };
  const saveHosts = () => {
    const entries = hosts.split(",").filter((entry) => entry.trim());
    const names = entries.flatMap((entry) => allowedModelHost(entry) ?? []);
    if (!names.length || names.length < entries.length) {
      setBlockedNames([]);
      setError(t`Enter hosts such as localhost or models.example.com, separated by commas.`);
      return;
    }
    const unique = [...new Set(names)];
    setHosts(unique.join(", "));
    void save({ mode: "hosts", hosts: unique });
  };
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="text-sm">
        <Trans>Allowed model destinations</Trans>
      </label>
      <NativeSelect
        id={id}
        value={policy?.mode ?? ""}
        disabled={!policy}
        onChange={(event) => {
          const mode = event.target.value as LocalityPolicy["mode"];
          if (mode === "hosts") setPolicy({ mode, hosts: [] });
          else void save({ mode });
        }}
      >
        {policy ? null : (
          <NativeSelectOption value="">{error ? "—" : t`Loading…`}</NativeSelectOption>
        )}
        <NativeSelectOption value="any">
          <Trans>Any</Trans>
        </NativeSelectOption>
        <NativeSelectOption value="local">
          <Trans>Local only</Trans>
        </NativeSelectOption>
        <NativeSelectOption value="hosts">
          <Trans>Listed hosts</Trans>
        </NativeSelectOption>
      </NativeSelect>
      {policy?.mode === "hosts" ? (
        <div className="flex gap-2">
          <Input
            aria-label={t`Allowed hosts`}
            value={hosts}
            onChange={(event) => setHosts(event.target.value)}
          />
          <Button variant="outline" onClick={saveHosts}>
            <Trans>Save</Trans>
          </Button>
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="text-xs text-destructive">
          <div>{error}</div>
          {blockedNames.length ? (
            <div>
              <Trans>
                Change these bots' models first:{" "}
                {new Intl.ListFormat(i18n.locale, { style: "short", type: "unit" }).format(
                  blockedNames,
                )}
              </Trans>
            </div>
          ) : null}
        </div>
      ) : null}
      {error && !policy ? (
        <Button size="sm" variant="outline" onClick={() => setAttempt((count) => count + 1)}>
          <Trans>Retry</Trans>
        </Button>
      ) : null}
    </div>
  );
}
