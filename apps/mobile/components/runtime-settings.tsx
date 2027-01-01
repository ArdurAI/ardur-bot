import type { ModelOAuthBegin, RuntimeAvailability, RuntimeKind } from "@ardurbot/contracts";
import { nativeRuntimeProviders, runtimeLabels } from "@ardurbot/contracts";
import { modelPinOptionKey, parseModelPinOptionKey, refusedByServer } from "@ardurbot/core";
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, Switch, Text, View } from "react-native";
import { rpc } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { useServerOwner } from "../lib/server-owner";

function cancelConnect(loginId: string) {
  void rpc("runtimes/cancelConnect", { loginId }).catch(() => undefined);
}

export function RuntimeSettings({
  kind,
  botId,
  onKind,
  modelKey,
  onModel,
  effort,
  onEffort,
  experimental,
  onExperimental,
  setupOnly = false,
  allowConnect = true,
}: {
  experimental: boolean;
  onExperimental: (enabled: boolean) => void;
  setupOnly?: boolean;
  allowConnect?: boolean;
  kind: RuntimeKind;
  botId?: string;
  onKind: (kind: RuntimeKind) => void;
  modelKey: string;
  onModel: (key: string) => void;
  effort: string;
  onEffort: (effort: string) => void;
}) {
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { t } = useI18n();
  const sheet = { colorScheme, cancel: t("Cancel"), more: t("More") };
  const [availability, setAvailability] = useState<RuntimeAvailability | null>(null);
  const [login, setLogin] = useState<ModelOAuthBegin | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [experimentalAdjusted, setExperimentalAdjusted] = useState(false);
  const connectRequest = useRef(0);
  const owner = useServerOwner();
  // The others run on the server's own computer, which only its owner can use.
  const choices = (Object.keys(runtimeLabels) as RuntimeKind[]).filter(
    (value) => owner || value === "pi" || value === kind,
  );
  useEffect(() => {
    setLogin(null);
    return () => {
      connectRequest.current++;
    };
  }, [kind, botId, allowConnect]);
  useEffect(() => {
    setAvailability(null);
    setError(null);
    if (kind === "pi") return;
    let active = true;
    void rpc<RuntimeAvailability>("runtimes/availability", {
      runtimeKind: kind,
      botId,
      refresh: refresh > 0,
    })
      .then((value) => {
        if (!active) return;
        setAvailability(value);
        if (value.signedIn) {
          setLogin(null);
          setError(null);
        }
      })
      .catch(() => {
        if (active) setError(t("Runtime availability could not be checked."));
      });
    return () => {
      active = false;
    };
  }, [kind, botId, refresh]);
  useEffect(() => {
    if (!login) return;
    let active = true;
    let issued = 0;
    let received = 0;
    const timer = setInterval(() => {
      const check = ++issued;
      void rpc<{ status: string; error?: string }>("runtimes/connectStatus", {
        loginId: login.loginId,
      })
        .then((result) => {
          if (!active || check < received) return;
          received = check;
          if (result.status === "ready") {
            setLogin(null);
            setRefresh((value) => value + 1);
          }
          if (result.status === "error") {
            setError(result.error ?? t("Codex sign-in did not finish."));
            setLogin(null);
          }
        })
        .catch((error: unknown) => {
          // A lost check must not end the sign-in: ending it here also cancels it on the server.
          if (!active || check < received || !refusedByServer(error)) return;
          received = check;
          setError(t("Sign-in expired. Connect Codex again."));
          setLogin(null);
        });
    }, 1_000);
    return () => {
      clearInterval(timer);
      active = false;
      cancelConnect(login.loginId);
    };
  }, [login]);
  const model = availability?.models.find(
    (entry) => entry.id === parseModelPinOptionKey(modelKey)?.modelId,
  );
  const button = { borderWidth: 1, borderColor: tokens.border, borderRadius: 11, padding: 12 };
  return (
    <View style={{ gap: 8, marginTop: 16 }}>
      {!setupOnly && choices.length > 1 ? (
        <>
          <Text style={{ color: tokens.mutedForeground }}>{t("Runs on")}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Runs on")}
            style={button}
            onPress={() =>
              presentMessageActionSheet({
                ...sheet,
                title: t("Runs on"),
                actions: choices.map((value) => ({
                  text: t(runtimeLabels[value]),
                  onPress: () => {
                    onKind(value);
                    const enable = value !== "pi" && !experimental;
                    if (enable) onExperimental(true);
                    setExperimentalAdjusted(enable);
                    if (!["pi", "hermes"].includes(kind) || !["pi", "hermes"].includes(value)) {
                      onModel("");
                      onEffort("");
                    }
                    setLogin(null);
                    setError(null);
                  },
                })),
              })
            }
          >
            <Text style={{ color: tokens.foreground }}>{t(runtimeLabels[kind])}</Text>
          </Pressable>
        </>
      ) : null}
      {kind !== "pi" ? (
        <>
          {!setupOnly ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Text style={{ color: tokens.foreground }}>{t("Experimental")}</Text>
              <Switch
                accessibilityLabel={t("Experimental")}
                value={experimental}
                onValueChange={onExperimental}
              />
            </View>
          ) : null}
          {experimentalAdjusted && experimental ? (
            <Text accessibilityLiveRegion="polite" style={{ color: tokens.mutedForeground }}>
              {t("Experimental turned on for this runtime")}
            </Text>
          ) : null}
          {availability && kind !== "hermes" ? (
            <Text style={{ color: tokens.mutedForeground }}>
              {[
                kind === "antigravity" && availability.version
                  ? t("Antigravity is installed (version {version})", {
                      version: availability.version,
                    })
                  : availability.version,
                kind === "antigravity" &&
                availability.available &&
                availability.signInStatus === "unknown"
                  ? t("Sign-in unknown until the first run")
                  : null,
                availability.signedIn === true
                  ? t("Signed in")
                  : availability.available
                    ? t("Available")
                    : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
          {availability?.reason ? (
            <Text accessibilityRole="text" style={{ color: tokens.mutedForeground }}>
              {kind === "antigravity" &&
              availability.reason.startsWith("Antigravity is not installed")
                ? t(
                    "Antigravity is not installed on this computer. Install it and sign in there, then check again.",
                  )
                : kind === "hermes" &&
                    availability.reason ===
                      "The Hermes install on this computer failed its safety check."
                  ? t("The Hermes install on this computer failed its safety check.")
                  : kind === "hermes" &&
                      availability.reason === "Hermes isn't available on Windows yet."
                    ? t("Hermes isn't available on Windows yet.")
                    : kind === "hermes" && availability.reason.includes("not installed")
                      ? t("Hermes is not installed on this computer.")
                      : kind === "antigravity" && availability.signInStatus === "signed-out"
                        ? t("Sign in to Antigravity on this computer, then check again.")
                        : availability.reason ===
                            "Bots on this server cannot work on your computer."
                          ? t("Bots on this server cannot work on your computer.")
                          : availability.reason}
            </Text>
          ) : null}
          {error ? (
            <Text accessibilityRole="alert" style={{ color: tokens.destructive }}>
              {error}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              connectRequest.current++;
              setRefresh((value) => value + 1);
            }}
          >
            <Text style={{ color: tokens.foreground }}>{t("Check again")}</Text>
          </Pressable>
          {allowConnect &&
          !login &&
          kind === "codex-app-server" &&
          availability?.signedIn === false ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const request = ++connectRequest.current;
                void rpc<ModelOAuthBegin>("runtimes/connectCodex")
                  .then((result) => {
                    if (request !== connectRequest.current) cancelConnect(result.loginId);
                    else setLogin(result);
                  })
                  .catch(() => {
                    if (request === connectRequest.current)
                      setError(t("Codex app-server unavailable"));
                  });
              }}
            >
              <Text style={{ color: tokens.foreground }}>{t("Connect")}</Text>
            </Pressable>
          ) : null}
          {login ? (
            <Pressable
              accessibilityRole="link"
              style={button}
              onPress={() => void Linking.openURL(login.verificationUri)}
            >
              <Text style={{ color: tokens.foreground }}>{t("Continue with ChatGPT")}</Text>
            </Pressable>
          ) : null}
          {setupOnly ? (
            availability?.models.map((entry) => (
              <Text key={entry.id} style={{ color: tokens.mutedForeground }}>
                {entry.label}
              </Text>
            ))
          ) : kind !== "hermes" ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("Model")}
                style={button}
                onPress={() =>
                  presentMessageActionSheet({
                    ...sheet,
                    title: t("Model"),
                    actions: (availability?.models ?? []).map((entry) => ({
                      text: entry.label,
                      onPress: () => {
                        onModel(
                          modelPinOptionKey(
                            nativeRuntimeProviders[kind as keyof typeof nativeRuntimeProviders],
                            entry.id,
                            `native:${kind}`,
                          ),
                        );
                        onEffort(kind === "antigravity" ? (entry.efforts[0] ?? "") : "");
                      },
                    })),
                  })
                }
              >
                <Text style={{ color: tokens.foreground }}>
                  {model?.label ?? parseModelPinOptionKey(modelKey)?.modelId ?? t("Choose a model")}
                </Text>
              </Pressable>
              {kind !== "antigravity" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Thinking")}
                  style={button}
                  onPress={() =>
                    presentMessageActionSheet({
                      ...sheet,
                      title: t("Thinking"),
                      actions: (model?.efforts ?? []).map((value) => ({
                        text: value,
                        onPress: () => onEffort(value),
                      })),
                    })
                  }
                >
                  <Text style={{ color: tokens.foreground }}>{effort || t("Choose effort")}</Text>
                </Pressable>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
