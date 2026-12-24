import type { IntegrationCatalogList } from "@ardurbot/contracts";
import { integrationToolsNeedReview, McpServerSchema } from "@ardurbot/contracts";
import type { ConnectorRow } from "@ardurbot/core";
import { connectorRows } from "@ardurbot/core";
import { useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { integrationCardMessage, loadIntegrationCatalog } from "../lib/integration-catalog";
import { native, useThemedStyles } from "../lib/native";

export function IntegrationCatalog() {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const [data, setData] = useState<IntegrationCatalogList>();
  const [rows, setRows] = useState<ConnectorRow[]>([]);
  const [error, setError] = useState(false);
  const revision = useRef(0);
  async function load() {
    const current = ++revision.current;
    try {
      const [catalog, servers] = await Promise.all([
        loadIntegrationCatalog(rpc),
        rpc("mcp/servers/list"),
      ]);
      if (current !== revision.current) return;
      setRows(
        connectorRows({
          ...catalog,
          servers: McpServerSchema.array().parse(servers),
          catalogTab: true,
        }),
      );
      setData(catalog);
      setError(false);
    } catch {
      if (current === revision.current) setError(true);
    }
  }
  useEffect(() => {
    void load();
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") void load();
    });
    return () => {
      revision.current++;
      listener.remove();
    };
  }, []);
  return (
    <View style={styles.list}>
      {error ? (
        <View style={styles.card}>
          <Text style={styles.secondary}>{t("Could not load integrations.")}</Text>
          <Pressable accessibilityRole="button" onPress={() => void load()} style={styles.button}>
            <Text style={styles.label}>{t("Try again")}</Text>
          </Pressable>
        </View>
      ) : null}
      {data?.catalog.map((descriptor) => {
        const connection = data.connections.find((entry) => entry.catalogId === descriptor.id);
        const host = data.hostSignIns?.find((entry) => entry.id === descriptor.id);
        const row = rows.find((entry) => entry.catalogId === descriptor.id);
        const url =
          connection?.state === "needs-client-registration" && descriptor.authKind !== "token"
            ? descriptor.docsUrl
            : data.webUrl;
        return (
          <View key={descriptor.id} testID={`integration-${descriptor.id}`} style={styles.card}>
            <Text style={styles.title}>{descriptor.name}</Text>
            <View style={styles.metadata}>
              <Text style={styles.secondary}>{t(row?.type === "desktop" ? "Desktop" : "Web")}</Text>
              <Text style={styles.secondary}>{t("Included")}</Text>
              <Text style={styles.secondary}>
                {row?.status === "connected"
                  ? `✓ ${t(connection && integrationToolsNeedReview(connection) ? "Connected · tools need review" : "Connected")}`
                  : row?.status === "reconnect"
                    ? `⚠ ${t("Needs reconnection")}`
                    : t("Disconnected")}
              </Text>
            </View>
            <Text style={styles.secondary}>
              {t(integrationCardMessage(descriptor, connection))}
            </Text>
            {host ? (
              <Text style={styles.secondary}>
                {host.state === "signed-in"
                  ? t("Signed in on this computer as {identity}", { identity: host.identity ?? "" })
                  : host.state === "not-found"
                    ? t("Not found on this computer")
                    : host.state === "unavailable"
                      ? t("Could not check this computer.")
                      : t("Needs sign-in on this computer")}
              </Text>
            ) : null}
            {connection?.manifest?.account ? (
              <Text style={styles.secondary}>{connection.manifest.account}</Text>
            ) : null}
            {connection?.lastSuccessAt ? (
              <Text style={styles.secondary}>
                {t("Last successful call")}: {new Date(connection.lastSuccessAt).toLocaleString()}
              </Text>
            ) : null}
            {descriptor.available && url ? (
              <Pressable
                accessibilityRole="link"
                style={styles.button}
                onPress={() => void Linking.openURL(url).catch(() => setError(true))}
              >
                <Text style={styles.label}>
                  {t(
                    url === descriptor.docsUrl
                      ? "Open documentation"
                      : row?.status === "connected"
                        ? "Manage on web"
                        : "Connect on web",
                  )}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function createStyles() {
  return StyleSheet.create({
    list: { gap: 12 },
    card: { padding: 16, gap: 12, borderRadius: 16, backgroundColor: native.fill },
    title: { color: native.label, fontSize: 16, fontWeight: "600" },
    secondary: { color: native.secondaryLabel, fontSize: 14 },
    metadata: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
    button: {
      minHeight: 44,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: native.fillPressed,
      borderRadius: 12,
    },
    label: { color: native.label, fontSize: 14, fontWeight: "600" },
  });
}
