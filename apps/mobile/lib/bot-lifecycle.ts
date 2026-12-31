import { deletedOrGone } from "@ardurbot/core";
import { Alert } from "react-native";
import { rpc } from "./api";
import { t } from "./i18n";
import { errorMessage } from "./rpc-error";

export function confirmDeleteBot(bot: { id: string; name: string }, onDeleted: () => void) {
  const remove = async (deleteMemories: boolean) => {
    try {
      await deletedOrGone(rpc("bots/remove", { botId: bot.id, deleteMemories }));
      onDeleted();
    } catch (error) {
      Alert.alert(t("Could not delete bot"), errorMessage(error, t("Try again.")));
    }
  };

  Alert.alert(
    t("Delete {name}?", { name: bot.name }),
    `${t(
      "Its conversation, files, and routines will be permanently deleted. What should happen to its memories?",
    )} ${t("Skills it learned go the same way; kept skills are switched off.")} ${t("Skills you taught it are deleted.")}`,
    [
      { text: t("Cancel"), style: "cancel" },
      { text: t("Keep memories"), onPress: () => void remove(false) },
      {
        text: t("Delete memories too"),
        style: "destructive",
        onPress: () => void remove(true),
      },
    ],
  );
}
