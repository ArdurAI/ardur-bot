import type { HostStatus } from "@ardurbot/contracts";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";

/** Mobile can inspect the host; local grants are managed on desktop. */
export function HostComputerStatus() {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [status, setStatus] = useState<HostStatus | null>(null);
  useEffect(() => {
    let active = true;
    let issued = 0;
    let received = 0;
    const refresh = () => {
      const request = ++issued;
      void rpc<HostStatus>("host/status", {})
        .catch(() => null)
        .then((value) => {
          if (!active || request < received) return;
          received = request;
          if (value) setStatus(value);
        });
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  if (!status) return null;
  const versions = [
    status.health?.claude.version ? `claude ${status.health.claude.version}` : "",
    status.health?.codex.version ? `codex ${status.health.codex.version}` : "",
    status.health?.antigravity?.version ? `Antigravity ${status.health.antigravity.version}` : "",
  ].filter(Boolean);
  return (
    <View accessibilityLabel={t("This computer")} style={{ gap: 8, padding: 16 }}>
      <Text style={{ color: tokens.foreground }}>{t("This computer")}</Text>
      <Text style={{ color: tokens.mutedForeground }}>
        {t("Host service:")}{" "}
        {status.connected
          ? t("Connected")
          : status.configured
            ? t("Not running — open the desktop app")
            : t("Not set up")}
        {status.connected && versions.length ? ` · ${versions.join(" · ")}` : ""}
      </Text>
      {status.connected && status.health?.environment ? (
        <>
          <Text style={{ color: tokens.mutedForeground }}>
            {t("Tools:")}{" "}
            {status.health.environment.tools.map((tool) => tool.name).join(", ") ||
              t("None detected")}
          </Text>
          {status.health.environment.diagnostic ? (
            <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
              {status.health.environment.diagnostic}
            </Text>
          ) : null}
        </>
      ) : null}
      {status.roots.map((root) => (
        <Text key={root} style={{ color: tokens.mutedForeground }}>
          {root}
        </Text>
      ))}
    </View>
  );
}
