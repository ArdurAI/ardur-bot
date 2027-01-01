import type { ComputerMode, RuntimeKind, ThinkingLevel } from "@ardurbot/contracts";
import {
  BOT_COLORS,
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TITLE_MAX_LENGTH,
  editableBotDescription,
  normalizeCreateBotProfile,
} from "@ardurbot/contracts";
import type { HermesRuntimeConfigV2 } from "@ardurbot/contracts/runtime-config";
import {
  hermesConnectionRefusal,
  modelPinOptionKey as modelOptionKey,
  parseModelPinOptionKey as parseModelOptionKey,
  spaceDefaultEffort,
} from "@ardurbot/core";
import { effectiveHermesRuntimeConfigV2 } from "@ardurbot/core/runtime-config";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { BotAvatar } from "../components/bot-avatar";
import { ComputerModePicker } from "../components/computer-mode-picker";
import { ContextSection } from "../components/context-section";
import { RuntimeConfigPanel } from "../components/runtime-config-panel";
import { RuntimeSettings } from "../components/runtime-settings";
import { BotRuntimeSettings } from "../components/runtime-summary";
import type { MobileBot, MobileMe, MobileModel, MobileModelCredential } from "../lib/api";
import { rpc } from "../lib/api";
import { COMPUTER_LIFECYCLE_TIMEOUT_MS } from "../lib/computer";
import { hermesRefusalMessage } from "../lib/hermes-refusal";
import { useI18n } from "../lib/i18n";
import { loadLearning } from "../lib/learning";
import { presentMessageActionSheet } from "../lib/message-action-sheet";
import { useMobileTokens, useResolvedAppearance } from "../lib/native";
import { errorMessage, RpcError } from "../lib/rpc-error";
import { useCanRun } from "../lib/use-can-run";

type BotSettingsRecord = MobileBot & {
  description?: string;
  instructions?: string;
};

type ModelOption = {
  key: string;
  provider: string;
  modelId: string;
  label: string;
};

type PickerChoice = {
  key: string;
  label: string;
};

export default function BotSettingsScreen() {
  const { botId, focus } = useLocalSearchParams<{ botId: string; focus?: string }>();
  return <BotSettings key={botId} botId={botId} focus={focus} />;
}

function BotSettings({ botId, focus }: { botId: string; focus?: string }) {
  const tokens = useMobileTokens();
  const colorScheme = useResolvedAppearance();
  const { t } = useI18n();
  const router = useRouter();
  const scrollRef = useRef<ScrollView>(null);
  const [bot, setBot] = useState<BotSettingsRecord | null>(null);
  const [name, setName] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState<string>(BOT_COLORS[0]);
  const [computerMode, setComputerMode] = useState<ComputerMode>("team");
  const [advancedOpen, setAdvancedOpen] = useState(focus === "model");
  const [runtimeExperimental, setRuntimeExperimental] = useState(false);
  const [runtimeKind, setRuntimeKind] = useState<RuntimeKind>("pi");
  const [runtimeConfig, setRuntimeConfig] = useState<HermesRuntimeConfigV2>(() =>
    effectiveHermesRuntimeConfigV2(null),
  );
  const [modelKey, setModelKey] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("");
  const [credentials, setCredentials] = useState<MobileModelCredential[]>([]);
  const [catalog, setCatalog] = useState<MobileModel[]>([]);
  const [me, setMe] = useState<MobileMe | null>(null);
  const [modelMetaReady, setModelMetaReady] = useState(false);
  const [modelMetaError, setModelMetaError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [pending, setPending] = useState(false);
  const [runtimeConfigError, setRuntimeConfigError] = useState<string | null>(null);
  const [learningCounts, setLearningCounts] = useState({ pendingCount: 0, appliedThisWeek: 0 });
  useEffect(() => {
    if (!botId) return;
    let active = true;
    void loadLearning(botId)
      .then((value) => {
        if (active) setLearningCounts(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [botId]);

  useEffect(() => {
    if (!botId) return;
    let active = true;
    void rpc<BotSettingsRecord>("bots/get", { botId })
      .then((next) => {
        if (!active) return;
        setBot(next);
        setRuntimeKind(next.runtimeKind ?? "pi");
        setRuntimeConfig(effectiveHermesRuntimeConfigV2(next.runtimeConfig));
        if (next.runtimeKind === "hermes") setAdvancedOpen(true);
        setRuntimeExperimental(next.runtimeExperimental ?? false);
        setName(next.name);
        setTitle(next.title);
        setDescription(editableBotDescription(next));
        setColor(next.color);
        setComputerMode(next.computerMode);
        setModelKey(
          next.modelProvider && next.modelId
            ? modelOptionKey(next.modelProvider, next.modelId, next.modelCredentialId)
            : "",
        );
        setThinkingLevel(next.thinkingLevel ?? "");
      })
      .catch((err) => {
        if (active) setError(errorMessage(err, t("Could not load bot")));
      });
    return () => {
      active = false;
    };
  }, [botId]);

  useEffect(() => {
    let active = true;
    void Promise.all([
      rpc<MobileMe>("me"),
      rpc<MobileModel[]>("models/list"),
      rpc<MobileModelCredential[]>("models/credentials"),
    ])
      .then(([nextMe, nextCatalog, nextCredentials]) => {
        if (!active) return;
        setMe(nextMe);
        setCatalog(nextCatalog);
        setCredentials(nextCredentials);
        setModelMetaError(null);
        setModelMetaReady(true);
      })
      .catch((err) => {
        if (!active) return;
        setModelMetaReady(false);
        setModelMetaError(errorMessage(err, t("Could not load model settings")));
      });
    return () => {
      active = false;
    };
  }, [t]);

  const connectedOptions = useMemo(() => {
    const options: ModelOption[] = [];
    const seen = new Set<string>();
    for (const credential of credentials) {
      // Sign-in connections stay off the Hermes choices; key-based ones are served.
      if (runtimeKind === "hermes" && hermesConnectionRefusal(credential.provider, credential))
        continue;
      const providerModels = catalog.filter(
        (entry) =>
          entry.provider === credential.provider &&
          !entry.placeholder &&
          (!entry.credentialId || entry.credentialId === credential.id),
      );
      const credentialInCatalog = Boolean(
        credential.modelId && providerModels.some((entry) => entry.id === credential.modelId),
      );
      const nextOptions =
        credential.provider !== "ollama" && credential.modelId && !credentialInCatalog
          ? [
              {
                key: modelOptionKey(credential.provider, credential.modelId, credential.id),
                provider: credential.provider,
                modelId: credential.modelId,
                label: `${credential.label} · ${credential.modelId}`,
              },
            ]
          : providerModels.map((entry) => ({
              key: modelOptionKey(entry.provider, entry.id, credential.id),
              provider: entry.provider,
              modelId: entry.id,
              label: `${entry.provider === "ollama" || entry.provider === "local" ? `${t("Local")} · ` : ""}${entry.providerName ?? entry.provider} · ${entry.label}`,
            }));
      for (const option of nextOptions) {
        if (seen.has(option.key)) continue;
        seen.add(option.key);
        options.push(option);
      }
    }
    return options.sort(
      (a, b) =>
        Number(a.provider === "ollama" || a.provider === "local") -
        Number(b.provider === "ollama" || b.provider === "local"),
    );
  }, [catalog, credentials, runtimeKind]);

  const effectiveProvider = modelKey
    ? parseModelOptionKey(modelKey)?.provider
    : (me?.defaultProvider ?? null);
  const effectiveModelId = modelKey
    ? parseModelOptionKey(modelKey)?.modelId
    : (me?.defaultModel ?? null);
  const effectiveEntry =
    effectiveProvider && effectiveModelId
      ? catalog.find(
          (entry) => entry.provider === effectiveProvider && entry.id === effectiveModelId,
        )
      : undefined;
  const effectiveCredential = credentials.find((entry) =>
    parseModelOptionKey(modelKey)?.credentialId
      ? entry.id === parseModelOptionKey(modelKey)?.credentialId
      : entry.provider === effectiveProvider && entry.modelId === effectiveModelId,
  );
  const supportedThinking =
    effectiveCredential?.thinkingLevels ?? effectiveEntry?.thinkingLevels ?? [];
  const hermesRefusal =
    runtimeKind === "hermes"
      ? hermesConnectionRefusal(effectiveProvider, effectiveCredential)
      : undefined;
  const isOllama = effectiveProvider === "ollama";
  const thinkingOptions: ThinkingLevel[] = supportedThinking.filter((level) =>
    isOllama ? level === "off" || level === "medium" : level !== "off",
  );
  const defaultThinkingLevel =
    effectiveCredential?.thinkingLevel ?? spaceDefaultEffort(undefined, supportedThinking);
  const defaultThinkingLabel = isOllama
    ? t("On")
    : `${t("Default")} (${thinkingLevelLabel(defaultThinkingLevel, t)})`;

  const selectedPin = modelKey ? parseModelOptionKey(modelKey) : null;
  const canRun = useCanRun(
    bot
      ? {
          botId: bot.id,
          computerMode,
          runtimeKind,
          runtimeExperimental,
          provider: selectedPin?.provider ?? null,
          modelId: selectedPin?.modelId ?? null,
          credentialId: selectedPin?.credentialId ?? null,
          effort: selectedPin
            ? isOllama
              ? effectiveEntry?.reasoning === false
                ? null
                : thinkingLevel || null
              : thinkingLevel || defaultThinkingLevel
            : thinkingLevel || null,
        }
      : null,
  );
  const activeValidationError =
    canRun.error || (runtimeKind === "hermes" ? runtimeConfigError : null);

  const spaceDefaultLabel = me?.defaultModel
    ? `${t("Space default")} (${catalogLabel(catalog, me.defaultProvider, me.defaultModel) ?? me.defaultModel})`
    : t("Space default");

  const modelChoices: PickerChoice[] = useMemo(() => {
    const choices: PickerChoice[] =
      runtimeKind === "hermes" ? [] : [{ key: "", label: spaceDefaultLabel }];
    if (modelKey && !connectedOptions.some((option) => option.key === modelKey)) {
      choices.push({
        key: modelKey,
        label: parseModelOptionKey(modelKey)?.modelId ?? modelKey,
      });
    }
    for (const option of connectedOptions) {
      choices.push({ key: option.key, label: option.label });
    }
    return choices;
  }, [connectedOptions, modelKey, runtimeKind, spaceDefaultLabel]);

  const thinkingChoices: PickerChoice[] = useMemo(
    () => [
      ...(isOllama ? [] : [{ key: "", label: defaultThinkingLabel }]),
      ...(thinkingLevel &&
      !(isOllama && ["low", "medium", "high"].includes(thinkingLevel)) &&
      !thinkingOptions.includes(thinkingLevel as ThinkingLevel)
        ? [
            {
              key: thinkingLevel,
              label: isOllama
                ? thinkingLevel === "off"
                  ? t("Off")
                  : t("On")
                : thinkingLevelLabel(thinkingLevel as ThinkingLevel, t),
            },
          ]
        : []),
      ...thinkingOptions.map((level) => ({
        key: level,
        label: isOllama ? (level === "off" ? t("Off") : t("On")) : thinkingLevelLabel(level, t),
      })),
    ],
    [t, thinkingOptions, thinkingLevel, defaultThinkingLabel],
  );

  const selectedModelLabel =
    modelChoices.find((choice) => choice.key === modelKey)?.label ??
    (runtimeKind === "hermes" ? t("Choose a model") : spaceDefaultLabel);
  const selectedThinkingLabel =
    thinkingChoices.find((choice) => choice.key === thinkingLevel)?.label ?? defaultThinkingLabel;

  function selectModel(key: string) {
    if (key === modelKey) return;
    setModelKey(key);
    setThinkingLevel("");
  }

  function openModelPicker() {
    presentMessageActionSheet({
      title: t("Model"),
      actions: modelChoices.map((choice) => ({
        text: choice.label,
        onPress: () => selectModel(choice.key),
      })),
      colorScheme,
      cancel: t("Cancel"),
      more: t("More"),
    });
  }

  function openThinkingPicker() {
    presentMessageActionSheet({
      title: t("Thinking"),
      actions: thinkingChoices.map((choice) => ({
        text: choice.label,
        onPress: () => setThinkingLevel(choice.key),
      })),
      colorScheme,
      cancel: t("Cancel"),
      more: t("More"),
    });
  }

  async function save() {
    if (!botId || !bot || pending || canRun.blocked) return;
    if (runtimeKind === "hermes" && runtimeConfigError) return;
    setPending(true);
    setError(null);
    setConflict(false);
    try {
      const profile = normalizeCreateBotProfile({ name, title, description });
      const selected = modelKey ? parseModelOptionKey(modelKey) : null;
      const input: {
        botId: string;
        name?: string;
        title?: string;
        description?: string;
        instructions?: string;
        color?: string;
        modelProvider?: string | null;
        modelId?: string | null;
        modelCredentialId?: string | null;
        runtimeKind?: RuntimeKind;
        runtimeConfig?: HermesRuntimeConfigV2;
        expectedModelPinRevision?: number;
        runtimeExperimental?: boolean;
        thinkingLevel?: ThinkingLevel | null;
      } = { botId };
      if (profile.name !== bot.name) input.name = profile.name;
      if (profile.title !== bot.title) input.title = profile.title;
      if (profile.description !== editableBotDescription(bot)) {
        input.description = profile.description;
        // Keep instructions in sync with description (same as web BotSettings).
        input.instructions = profile.instructions;
      }
      if (color !== bot.color) input.color = color;
      if (runtimeExperimental !== (bot.runtimeExperimental ?? false))
        input.runtimeExperimental = runtimeExperimental;
      if (runtimeKind !== (bot.runtimeKind ?? "pi")) input.runtimeKind = runtimeKind;
      if (runtimeKind === "hermes") input.runtimeConfig = runtimeConfig;
      const modelChanged =
        (selected?.provider ?? null) !== (bot.modelProvider ?? null) ||
        (selected?.modelId ?? null) !== (bot.modelId ?? null) ||
        (selected?.credentialId ?? null) !== (bot.modelCredentialId ?? null);
      const nextEffort = selectedPin
        ? isOllama
          ? effectiveEntry?.reasoning === false
            ? null
            : thinkingLevel || null
          : thinkingLevel || defaultThinkingLevel
        : thinkingLevel || null;
      const thinkingChanged = nextEffort !== (bot.thinkingLevel ?? null);
      if (modelChanged) {
        input.modelProvider = selected?.provider ?? null;
        input.modelId = selected?.modelId ?? null;
        input.modelCredentialId = selected?.credentialId ?? null;
      }
      if ((runtimeKind !== "pi" || modelMetaReady) && (modelChanged || thinkingChanged)) {
        input.thinkingLevel = nextEffort as ThinkingLevel | null;
      }
      if (computerMode !== bot.computerMode) {
        await rpc(
          "bots/setComputer",
          { botId, mode: computerMode },
          { timeoutMs: COMPUTER_LIFECYCLE_TIMEOUT_MS },
        );
      }
      // Use key presence so clearing title/description to "" still persists.
      if (Object.keys(input).length > 1) {
        input.expectedModelPinRevision = bot.modelPinRevision ?? 0;
        await rpc("bots/update", input);
      }
      router.back();
    } catch (err) {
      if (err instanceof RpcError && err.code === "CONFLICT") {
        // Same conflict message and recovery as web: reload the bot before saving again.
        setConflict(true);
        setError(err.message || t("Bot settings changed. Reload before saving."));
        try {
          const next = await rpc<BotSettingsRecord>("bots/get", { botId });
          setBot(next);
          setRuntimeKind(next.runtimeKind ?? "pi");
          setRuntimeConfig(effectiveHermesRuntimeConfigV2(next.runtimeConfig));
          setRuntimeExperimental(next.runtimeExperimental ?? false);
          setName(next.name);
          setTitle(next.title);
          setDescription(editableBotDescription(next));
          setColor(next.color);
          setComputerMode(next.computerMode);
          setModelKey(
            next.modelProvider && next.modelId
              ? modelOptionKey(next.modelProvider, next.modelId, next.modelCredentialId)
              : "",
          );
          setThinkingLevel(next.thinkingLevel ?? "");
        } catch {
          // Keep the conflict message; the owner can retry Save or leave.
        }
      } else {
        setError(errorMessage(err, t("Could not save bot")));
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <Stack.Screen options={{ title: t("Chat settings") }} />
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1, backgroundColor: tokens.background }}
        contentContainerStyle={{ padding: 24 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <Pressable
          accessibilityRole="button"
          onPress={() => router.push({ pathname: "/learning", params: { botId } })}
        >
          <Text style={{ color: tokens.foreground }}>{t("Learning")}</Text>
          {learningCounts.pendingCount > 0 ? (
            <Text style={{ color: tokens.mutedForeground }}>
              {learningCounts.pendingCount} {t("suggestions to review")}
            </Text>
          ) : null}
          {learningCounts.appliedThisWeek > 0 ? (
            <Text style={{ color: tokens.mutedForeground }}>
              {t("learned")} {learningCounts.appliedThisWeek} {t("things this week")}
            </Text>
          ) : null}
        </Pressable>

        {botId ? <ContextSection botId={botId} /> : null}
        {bot ? (
          <View style={{ alignItems: "center", marginBottom: 24 }}>
            <BotAvatar color={color} identity={bot.id} label={name} size={64} status={bot.status} />
          </View>
        ) : null}
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t("Name")}</Text>
        <TextInput
          value={name}
          maxLength={BOT_NAME_MAX_LENGTH}
          onChangeText={setName}
          accessibilityLabel={t("Name")}
          placeholder={t("Name this bot")}
          placeholderTextColor={tokens.mutedForeground}
          style={{
            marginTop: 8,
            backgroundColor: tokens.muted,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Title")}
        </Text>
        <TextInput
          value={title}
          maxLength={BOT_TITLE_MAX_LENGTH}
          onChangeText={setTitle}
          accessibilityLabel={t("Title")}
          placeholder={t("Describe what this bot does")}
          placeholderTextColor={tokens.mutedForeground}
          style={{
            marginTop: 8,
            backgroundColor: tokens.muted,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Description")}
        </Text>
        <TextInput
          value={description}
          maxLength={BOT_DESCRIPTION_MAX_LENGTH}
          onChangeText={setDescription}
          accessibilityLabel={t("Description")}
          placeholder={t("What this bot is for")}
          placeholderTextColor={tokens.mutedForeground}
          multiline
          style={{
            marginTop: 8,
            backgroundColor: tokens.muted,
            borderRadius: 11,
            padding: 16,
            color: tokens.foreground,
            minHeight: 120,
            textAlignVertical: "top",
          }}
        />
        <Text style={{ color: tokens.mutedForeground, marginTop: 16, fontSize: 14 }}>
          {t("Color")}
        </Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 10, marginTop: 8 }}
          accessibilityRole="radiogroup"
        >
          {BOT_COLORS.map((option, index) => (
            <Pressable
              key={option}
              accessibilityRole="radio"
              accessibilityLabel={t("Color {number}", { number: index + 1 })}
              accessibilityState={{ checked: color === option }}
              onPress={() => setColor(option)}
              style={{
                width: 36,
                height: 36,
                borderRadius: 18,
                backgroundColor: option,
                borderWidth: 3,
                borderColor: color === option ? tokens.foreground : "transparent",
              }}
            />
          ))}
        </ScrollView>
        <BotRuntimeSettings botId={botId} mode={computerMode} runtimeKind={runtimeKind}>
          <ComputerModePicker
            value={computerMode}
            onChange={(mode) => {
              setComputerMode(mode);
              canRun.recheck();
            }}
            showConsequence={false}
          />
        </BotRuntimeSettings>
        {runtimeKind === "hermes" ? (
          <Text style={{ color: tokens.mutedForeground, marginTop: 8 }}>
            {t("Hermes runs with this computer's access.")}
          </Text>
        ) : null}
        <View
          onLayout={(event) => {
            if (focus === "runtime")
              scrollRef.current?.scrollTo({ y: event.nativeEvent.layout.y, animated: true });
          }}
        >
          <RuntimeSettings
            botId={botId}
            experimental={runtimeExperimental}
            onExperimental={setRuntimeExperimental}
            kind={runtimeKind}
            onKind={(kind) => {
              setRuntimeKind(kind);
              if (kind === "hermes") setAdvancedOpen(true);
            }}
            modelKey={modelKey}
            onModel={setModelKey}
            effort={thinkingLevel}
            onEffort={setThinkingLevel}
          />
        </View>
        {runtimeKind === "hermes" ? (
          <RuntimeConfigPanel
            value={runtimeConfig}
            checkPin={false}
            onChange={setRuntimeConfig}
            onError={setRuntimeConfigError}
            onOpenLearning={() => router.push({ pathname: "/learning", params: { botId } })}
            pin={{
              runtimeKind: "hermes",
              provider: effectiveProvider,
              modelId: effectiveModelId,
              effort: thinkingLevel || null,
              credentialId: parseModelOptionKey(modelKey)?.credentialId ?? null,
            }}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("Advanced")}
          accessibilityState={{ expanded: advancedOpen }}
          onPress={() => setAdvancedOpen((open) => !open)}
          style={{
            marginTop: 20,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t("Advanced")}</Text>
          <Text style={{ color: tokens.mutedForeground, fontSize: 18 }}>
            {advancedOpen ? "⌃" : "⌄"}
          </Text>
        </Pressable>
        {advancedOpen && (runtimeKind === "pi" || runtimeKind === "hermes") ? (
          <View>
            <Text
              style={{
                color: tokens.mutedForeground,
                marginTop: 8,
                marginBottom: 8,
                fontSize: 14,
              }}
            >
              {t("Model")}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("Model")}
              onPress={openModelPicker}
              style={{
                borderWidth: 1,
                borderColor: tokens.border,
                backgroundColor: tokens.muted,
                borderRadius: 11,
                paddingVertical: 12,
                paddingHorizontal: 16,
              }}
            >
              <Text style={{ color: tokens.foreground }}>{selectedModelLabel}</Text>
            </Pressable>
            {hermesRefusal ? (
              <Text style={{ color: tokens.mutedForeground, marginTop: 8 }}>
                {hermesRefusalMessage(hermesRefusal, t)}
              </Text>
            ) : null}
            {isOllama && effectiveEntry?.reasoning === false ? (
              <Text style={{ color: tokens.mutedForeground }}>{t("Effort: not applicable")}</Text>
            ) : thinkingOptions.length || thinkingLevel ? (
              <>
                <Text
                  style={{
                    color: tokens.mutedForeground,
                    marginTop: 16,
                    marginBottom: 8,
                    fontSize: 14,
                  }}
                >
                  {t("Thinking")}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("Thinking")}
                  onPress={openThinkingPicker}
                  style={{
                    borderWidth: 1,
                    borderColor: tokens.border,
                    backgroundColor: tokens.muted,
                    borderRadius: 11,
                    paddingVertical: 12,
                    paddingHorizontal: 16,
                  }}
                >
                  <Text style={{ color: tokens.foreground }}>{selectedThinkingLabel}</Text>
                </Pressable>
              </>
            ) : null}
            {modelMetaError ? (
              <Text style={{ color: tokens.mutedForeground, marginTop: 12, fontSize: 13 }}>
                {modelMetaError}
              </Text>
            ) : null}
          </View>
        ) : null}
        {activeValidationError ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive, marginTop: 16 }}>
            {activeValidationError}
          </Text>
        ) : null}
        {canRun.error ? (
          <Pressable accessibilityRole="button" onPress={canRun.recheck}>
            <Text style={{ color: tokens.foreground }}>{t("Check again")}</Text>
          </Pressable>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive, marginTop: 16 }}>
            {error}
          </Text>
        ) : null}
        {conflict ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("Reload")}
            onPress={() => {
              setConflict(false);
              setError(null);
              if (!botId) return;
              void rpc<BotSettingsRecord>("bots/get", { botId })
                .then((next) => {
                  setBot(next);
                  setRuntimeKind(next.runtimeKind ?? "pi");
                  setRuntimeConfig(effectiveHermesRuntimeConfigV2(next.runtimeConfig));
                  setRuntimeExperimental(next.runtimeExperimental ?? false);
                  setName(next.name);
                  setTitle(next.title);
                  setDescription(editableBotDescription(next));
                  setColor(next.color);
                  setComputerMode(next.computerMode);
                  setModelKey(
                    next.modelProvider && next.modelId
                      ? modelOptionKey(next.modelProvider, next.modelId, next.modelCredentialId)
                      : "",
                  );
                  setThinkingLevel(next.thinkingLevel ?? "");
                })
                .catch(() => undefined);
            }}
            style={{ marginTop: 8 }}
          >
            <Text style={{ color: tokens.foreground }}>{t("Reload")}</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() => void save()}
          disabled={
            !name.trim() ||
            pending ||
            !bot ||
            canRun.blocked ||
            (runtimeKind === "hermes" && Boolean(runtimeConfigError || hermesRefusal))
          }
          style={{
            marginTop: 24,
            backgroundColor: tokens.primary,
            borderRadius: 11,
            padding: 16,
            alignItems: "center",
            opacity:
              !name.trim() ||
              pending ||
              !bot ||
              canRun.blocked ||
              (runtimeKind === "hermes" && Boolean(runtimeConfigError))
                ? 0.4
                : 1,
          }}
        >
          <Text style={{ color: tokens.primaryForeground, fontSize: 16 }}>
            {pending ? t("Saving…") : t("Save")}
          </Text>
        </Pressable>
      </ScrollView>
    </>
  );
}

function catalogLabel(
  catalog: MobileModel[],
  provider: string | null | undefined,
  modelId: string,
) {
  if (!provider) return undefined;
  return catalog.find((entry) => entry.provider === provider && entry.id === modelId)?.label;
}

function thinkingLevelLabel(level: ThinkingLevel, t: (message: string) => string) {
  if (level === "xhigh") return t("Extra high");
  if (level === "low") return t("Low");
  if (level === "medium") return t("Medium");
  if (level === "high") return t("High");
  if (level === "minimal") return t("Minimal");
  if (level === "max") return t("Max");
  return `${level.slice(0, 1).toUpperCase()}${level.slice(1)}`;
}
