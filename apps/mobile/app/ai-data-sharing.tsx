import type { AiConsentStatus } from "@ardurbot/contracts";
import { AI_DATA_DISCLOSURES, AI_PRIVACY_URL } from "@ardurbot/contracts";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import { promptAiConsent } from "../lib/ai-consent";
import { rpc } from "../lib/api";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { errorMessage } from "../lib/rpc-error";

export default function AiDataSharing() {
  const { t } = useI18n();
  const [status, setStatus] = useState<AiConsentStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [unread, setUnread] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const initialLoad = useRef<AbortController | null>(null);
  const tokens = mobileTokens();
  const error = (cause: unknown) =>
    Alert.alert(t("AI data sharing"), errorMessage(cause, t("Could not load permissions.")));
  useEffect(() => {
    const controller = new AbortController();
    initialLoad.current = controller;
    const { signal } = controller;
    setUnread(false);
    void rpc<AiConsentStatus>("aiConsent/status", {}, { signal })
      .then((value) => {
        if (!signal.aborted) setStatus(value);
      })
      .catch(() => {
        if (!signal.aborted) setUnread(true);
      });
    return () => controller.abort();
  }, [attempt]);
  return (
    <ScrollView contentContainerStyle={styles.container}>
      {unread && !status ? (
        <View style={styles.recipient}>
          <Text style={{ color: tokens.destructive }}>{t("Could not load permissions.")}</Text>
          <Button
            color={tokens.primary}
            title={t("Retry")}
            onPress={() => setAttempt((count) => count + 1)}
          />
        </View>
      ) : null}
      {status?.recipients.map((recipient) => (
        <View key={recipient.key} style={styles.recipient}>
          <Text style={[styles.title, { color: tokens.foreground }]}>{recipient.name}</Text>
          {recipient.detail ? (
            <Text style={{ color: tokens.mutedForeground }}>{recipient.detail}</Text>
          ) : null}
          <Text style={{ color: tokens.foreground }}>{t(AI_DATA_DISCLOSURES[recipient.use])}</Text>
          {recipient.privacyUrl ? (
            <Button
              color={tokens.primary}
              title={t("Provider privacy policy")}
              onPress={() => void Linking.openURL(recipient.privacyUrl!)}
            />
          ) : null}
          <Button
            color={tokens.primary}
            title={t(recipient.allowed ? "Withdraw mobile permission" : "Allow on mobile")}
            disabled={pending}
            onPress={() => {
              setPending(true);
              void (async () => {
                if (recipient.allowed)
                  setStatus(await rpc("aiConsent/revoke", { key: recipient.key }));
                else if (await promptAiConsent(recipient, status.privacyUrl))
                  setStatus(
                    await rpc("aiConsent/allow", {
                      scope: status.scope,
                      version: status.version,
                      keys: [recipient.key],
                    }),
                  );
              })()
                .catch(error)
                .finally(() => setPending(false));
            }}
          />
        </View>
      ))}
      {status?.recipients.length === 0 ? (
        <Text style={{ color: tokens.foreground }}>{t("No AI services configured.")}</Text>
      ) : null}
      <Text style={{ color: tokens.mutedForeground }}>
        {t(
          "Withdrawal applies to new mobile actions. Stop existing runs and disable routines separately.",
        )}
      </Text>
      <Button
        color={tokens.primary}
        title={t("Withdraw all mobile permissions")}
        disabled={pending}
        onPress={() => {
          setPending(true);
          void rpc<AiConsentStatus>("aiConsent/revoke", { key: null })
            .then((value) => {
              initialLoad.current?.abort();
              setStatus(value);
            })
            .catch(error)
            .finally(() => setPending(false));
        }}
      />
      <Button
        color={tokens.primary}
        title={t("Privacy policy")}
        onPress={() => void Linking.openURL(status?.privacyUrl ?? AI_PRIVACY_URL)}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 20, gap: 24 },
  recipient: { gap: 10 },
  title: { fontSize: 18, fontWeight: "600" },
});
