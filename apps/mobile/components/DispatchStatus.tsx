import { useLayoutEffect, useState, useSyncExternalStore } from "react";
import { Button, Text, View } from "react-native";
import {
  dispatchClient,
  dispatchStatus,
  hasPairedDevice,
  subscribeDispatchStatus,
} from "../lib/dispatch";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { errorMessage } from "../lib/rpc-error";

export function DispatchStatus() {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const status = useSyncExternalStore(subscribeDispatchStatus, dispatchStatus, dispatchStatus);
  const [paired, setPaired] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useLayoutEffect(() => {
    let cancelled = false;
    setWaiting(false);
    void Promise.all([hasPairedDevice(), dispatchClient.pending()]).then(([paired, pending]) => {
      if (cancelled) return;
      setPaired(paired);
      setWaiting(Boolean(pending));
    });
    return () => {
      cancelled = true;
    };
  }, [status]);
  if (!paired || (!status && !waiting)) return null;
  return (
    <View>
      <Text accessibilityLiveRegion="polite" style={{ color: tokens.mutedForeground }}>
        {waiting ? t("Waiting for home") : status ? t(status) : null}
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
          {error}
        </Text>
      ) : null}
      {waiting ? (
        <View style={{ flexDirection: "row" }}>
          <Button
            title={t("Retry")}
            onPress={() =>
              void dispatchClient
                .retry()
                .catch((e) => setError(errorMessage(e, t("Home is unreachable."))))
            }
          />
          <Button
            title={t("Discard")}
            onPress={() => void dispatchClient.discard().then(() => setWaiting(false))}
          />
        </View>
      ) : null}
    </View>
  );
}
