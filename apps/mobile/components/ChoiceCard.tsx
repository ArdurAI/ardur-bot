import { useState } from "react";
import { Pressable, Text, View, type ViewProps } from "react-native";
import { rpc } from "../lib/api";
import { type ChoiceBlock, choicePresentation } from "../lib/choice";
import { useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { errorMessage } from "../lib/rpc-error";

/** A question with answers to tap, such as the first question of a new bot. */
export function ChoiceCard({
  botId,
  block,
  accessibilityActions,
  onAccessibilityAction,
}: {
  botId: string;
  block: ChoiceBlock;
  accessibilityActions?: ViewProps["accessibilityActions"];
  onAccessibilityAction?: ViewProps["onAccessibilityAction"];
}) {
  const { t } = useI18n();
  const tokens = useMobileTokens();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const view = choicePresentation(block);
  if (!view) return null;

  // The server sends the message again with the answer in it, which redraws the card.
  async function send(path: string, input: Record<string, string>, failure: string) {
    setBusy(true);
    setError(null);
    try {
      await rpc(path, { botId, ...input });
    } catch (reason) {
      setError(errorMessage(reason, failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <View
      style={{
        width: "90%",
        borderRadius: 18,
        borderWidth: 1,
        borderColor: tokens.border,
        backgroundColor: tokens.card,
        paddingHorizontal: 16,
        paddingVertical: 14,
        gap: 10,
      }}
    >
      <Text
        accessibilityActions={accessibilityActions}
        onAccessibilityAction={onAccessibilityAction}
        style={{ color: tokens.foreground, fontSize: 15, fontWeight: "600" }}
      >
        {view.question}
      </Text>
      {view.subtitle ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 13.5 }}>{view.subtitle}</Text>
      ) : null}
      {view.options.map((option) => (
        <Pressable
          key={option.id}
          accessibilityRole="button"
          accessibilityState={{ disabled: busy || view.answered, selected: view.answered }}
          disabled={busy || view.answered}
          onPress={() =>
            void send("onboarding/choose", { optionId: option.id }, t("Could not save this choice"))
          }
          style={{
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            borderRadius: 12,
            backgroundColor: tokens.secondary,
            paddingHorizontal: 14,
            paddingVertical: 10,
            opacity: busy ? 0.6 : 1,
          }}
        >
          <Text style={{ flex: 1, color: tokens.secondaryForeground, fontSize: 15 }}>
            {option.label}
          </Text>
          {view.answered ? (
            <Text style={{ color: tokens.secondaryForeground, fontSize: 15 }}>✓</Text>
          ) : null}
        </Pressable>
      ))}
      {view.answered ? null : (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void send("onboarding/dismissFocus", {}, t("Could not dismiss"))}
          style={{ minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t("Dismiss")}</Text>
        </Pressable>
      )}
      {error ? <Text style={{ color: tokens.destructive, fontSize: 13 }}>{error}</Text> : null}
    </View>
  );
}
