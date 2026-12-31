import type { AiRecipient } from "@ardurbot/contracts";
import { AI_DATA_DISCLOSURES, AI_PRIVACY_URL } from "@ardurbot/contracts";
import { Alert, Linking } from "react-native";
import { t } from "./i18n";

export function promptAiConsent(
  recipient: AiRecipient,
  privacyUrl = AI_PRIVACY_URL,
): Promise<boolean> {
  return new Promise((resolve) => {
    const show = () =>
      Alert.alert(
        t("Share data with {name}?", { name: recipient.name }),
        [
          recipient.detail,
          t(AI_DATA_DISCLOSURES[recipient.use]),
          t("You can withdraw permission for new mobile actions in Account → AI data sharing."),
        ]
          .filter(Boolean)
          .join("\n\n"),
        [
          { text: t("Not now"), style: "cancel", onPress: () => resolve(false) },
          {
            text: t("Privacy policy"),
            onPress: () => {
              void Linking.openURL(privacyUrl).finally(show);
            },
          },
          { text: t("Allow"), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    show();
  });
}
