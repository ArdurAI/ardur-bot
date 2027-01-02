import { featureDocsForMobileEntry, featureDocsLink, featureDocsLinks } from "@ardurbot/core";
import type { ErrorBoundaryProps } from "expo-router";
import { DarkTheme, Stack, ThemeProvider } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { AvatarStyleProvider } from "../components/avatar-style";
import { ComputerUpdateProgress } from "../components/computer-update-progress";
import { currentApiBase, loadApiBase, loadSessionToken, selectedSpaceId } from "../lib/api";
import { loadAppearancePreference, mobileTokens } from "../lib/appearance";
import { useNotificationTaps } from "../lib/board-notifications";
import { bootstrapI18n, useI18n } from "../lib/i18n";
import {
  configureForegroundNotifications,
  resumeLiveNotifications,
} from "../lib/live-notifications";
import { native, openDocumentationUrl, useResolvedAppearance } from "../lib/native";
import { useSessionEndAlert } from "../lib/session-end-alert";

configureForegroundNotifications();

/** Without it, the phone closes the app when one part of a page fails. */
export function ErrorBoundary({ retry }: ErrorBoundaryProps) {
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

export default function Layout() {
  const { t } = useI18n();
  const [ready, setReady] = useState(false);
  useNotificationTaps(ready);
  useSessionEndAlert();
  const resolved = useResolvedAppearance();
  const navigationTheme = useMemo(() => {
    const tokens = mobileTokens();
    return {
      ...DarkTheme,
      dark: resolved === "dark",
      colors: {
        ...DarkTheme.colors,
        background: tokens.background,
        card: tokens.background,
        text: tokens.foreground,
        border: tokens.border,
        primary: tokens.primary,
        notification: tokens.foreground,
      },
    };
  }, [resolved]);

  useEffect(() => {
    void Promise.all([
      Promise.all([loadApiBase(), loadAppearancePreference()])
        .then(async () =>
          resumeLiveNotifications(
            currentApiBase(),
            await loadSessionToken(),
            selectedSpaceId() ?? "",
          ),
        )
        .catch(() => undefined),
      bootstrapI18n(),
    ]).finally(() => setReady(true));
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        {ready ? (
          <AvatarStyleProvider>
            <ThemeProvider value={navigationTheme}>
              <StatusBar style={resolved === "light" ? "dark" : "light"} />
              <Stack
                screenOptions={({ route }) => ({
                  headerStyle: { backgroundColor: navigationTheme.colors.background },
                  headerTintColor: navigationTheme.colors.text,
                  headerShadowVisible: false,
                  headerBackButtonDisplayMode: "minimal",
                  contentStyle: { backgroundColor: String(native.page) },
                  headerRight: () => {
                    const featureId = featureDocsForMobileEntry(route.name);
                    const url = featureId ? featureDocsLink(featureId) : null;
                    if (!url) return null;
                    const title =
                      featureDocsLinks.features[featureId as keyof typeof featureDocsLinks.features]
                        .title;
                    return (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("Learn more about {title}", { title: t(title) })}
                        hitSlop={10}
                        onPress={() =>
                          void openDocumentationUrl(url).catch(() =>
                            Alert.alert(t("Could not open help. Try again.")),
                          )
                        }
                      >
                        <Text style={{ color: navigationTheme.colors.text, fontSize: 20 }}>ⓘ</Text>
                      </Pressable>
                    );
                  },
                })}
              >
                <Stack.Screen name="index" options={{ headerShown: false, title: "Ardur" }} />
                <Stack.Screen name="sign-in" options={{ title: t("Sign in") }} />
                <Stack.Screen
                  name="integration-setup"
                  options={{ title: t("Server integrations") }}
                />
                <Stack.Screen name="ai-data-sharing" options={{ title: t("AI data sharing") }} />
                <Stack.Screen name="account" options={{ title: t("Account") }} />
                <Stack.Screen
                  name="change-password"
                  options={{
                    title: t("Change password"),
                    presentation: "formSheet",
                    sheetAllowedDetents: [0.6, 1],
                    sheetGrabberVisible: true,
                  }}
                />
                <Stack.Screen name="learning" options={{ title: t("Learning") }} />
                <Stack.Screen name="capabilities" options={{ title: t("Capabilities") }} />
                <Stack.Screen name="memory" options={{ title: t("Memory") }} />
                <Stack.Screen name="import" options={{ title: t("Import") }} />
                <Stack.Screen name="models" options={{ title: t("Models") }} />
                <Stack.Screen name="voice" options={{ title: t("Voice") }} />
                <Stack.Screen name="integrations" options={{ title: t("Integrations") }} />
                <Stack.Screen
                  name="new"
                  options={{
                    title: t("New bot"),
                    presentation: "modal",
                    gestureEnabled: true,
                    headerBackVisible: false,
                  }}
                />
                <Stack.Screen
                  name="new-group"
                  options={{
                    title: t("New group"),
                    presentation: "modal",
                    gestureEnabled: true,
                  }}
                />
                <Stack.Screen
                  name="new-space"
                  options={{
                    title: t("New space"),
                    presentation: "modal",
                    gestureEnabled: true,
                    headerBackVisible: false,
                  }}
                />
                <Stack.Screen name="group-thread" options={{ title: t("Group") }} />
                <Stack.Screen name="group-settings" options={{ title: t("Group settings") }} />
                <Stack.Screen name="bot-settings" options={{ title: t("Chat settings") }} />
                <Stack.Screen name="thread" options={{ title: t("Thread") }} />
                <Stack.Screen
                  name="peer-conversation"
                  options={{ title: t("Conversation"), presentation: "modal" }}
                />
                <Stack.Screen name="routine" options={{ title: t("Routine") }} />
                <Stack.Screen name="computer" options={{ title: t("Computer") }} />
                <Stack.Screen name="workspace-tasks" options={{ title: t("Tasks") }} />
                <Stack.Screen name="git-changes" options={{ title: t("Git changes") }} />
              </Stack>
              <ComputerUpdateProgress />
            </ThemeProvider>
          </AvatarStyleProvider>
        ) : (
          <View style={{ flex: 1, backgroundColor: String(native.page) }} />
        )}
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
