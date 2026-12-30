import { useRouter } from "expo-router";
import { useEffect } from "react";
import { Alert } from "react-native";
import { watchSessionEnd } from "./api";
import { useI18n } from "./i18n";
import { clearSessionToken } from "./session";

/** Says that the sign-in has ended, for example on another device, and leads to the sign-in page. */
export function useSessionEndAlert() {
  const router = useRouter();
  const { t } = useI18n();
  useEffect(
    () =>
      watchSessionEnd(() =>
        Alert.alert(t("You are signed out"), t("Sign in again to go on."), [
          { text: t("Not now"), style: "cancel" },
          {
            text: t("Sign in"),
            onPress: () =>
              void clearSessionToken().then(() => {
                if (router.canDismiss()) router.dismissAll();
                router.replace("/sign-in");
              }),
          },
        ]),
      ),
    [router, t],
  );
}
