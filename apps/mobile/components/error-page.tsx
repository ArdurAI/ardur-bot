import type { ErrorBoundaryProps } from "expo-router";
import { Pressable, Text, View } from "react-native";
import { useI18n } from "../lib/i18n";
import { native } from "../lib/native";

/** Shown instead of a screen that failed. Without it, the phone closes the app. */
export function ErrorPage({ retry }: ErrorBoundaryProps) {
  const { t } = useI18n();
  return (
    <View
      accessibilityRole="alert"
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        padding: 24,
        backgroundColor: String(native.page),
      }}
    >
      <Text accessibilityRole="header" style={{ color: native.label, fontSize: 22 }}>
        {t("Something went wrong")}
      </Text>
      <Text style={{ color: native.secondaryLabel, fontSize: 16, textAlign: "center" }}>
        {t(
          "This page stopped working. Your bots keep running. Text that you did not send or save may be lost.",
        )}
      </Text>
      <Pressable accessibilityRole="button" hitSlop={10} onPress={() => void retry()}>
        <Text style={{ color: native.label, fontSize: 17, fontWeight: "600" }}>
          {t("Try again")}
        </Text>
      </Pressable>
    </View>
  );
}
