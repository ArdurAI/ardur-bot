import * as Notifications from "expo-notifications";
import { useRouter } from "expo-router";
import { useEffect } from "react";
import { selectSpace } from "./api";

export function boardNotificationTarget(data: Record<string, unknown>) {
  const target = data.board;
  if (
    !target ||
    typeof target !== "object" ||
    !("spaceId" in target) ||
    !("workspaceId" in target) ||
    !("itemId" in target)
  )
    return null;
  if (
    typeof target.spaceId !== "string" ||
    typeof target.workspaceId !== "string" ||
    typeof target.itemId !== "string"
  )
    return null;
  return { spaceId: target.spaceId, workspace: target.workspaceId, item: target.itemId };
}

/** The page of the chat that a message about a bot's task belongs to. It selects the space itself. */
export function chatNotificationRoute(data: Record<string, unknown>) {
  const { spaceId, botId, groupId } = data;
  if (typeof spaceId !== "string" || !spaceId) return null;
  if (typeof groupId === "string" && groupId)
    return { pathname: "/group-thread" as const, params: { groupId, spaceId } };
  if (typeof botId !== "string" || !botId) return null;
  return { pathname: "/thread" as const, params: { botId, spaceId } };
}

/** The phone keeps the last tap, so a layout that starts again must not open it once more. */
let lastOpened = "";

/** Opens what a tapped notification is about: the board item, or the chat. */
export function useNotificationTaps(ready: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!ready) return;
    let active = true;
    let lastId = "";
    let revision = 0;
    let selection = Promise.resolve();
    const open = (response: Notifications.NotificationResponse | null) => {
      if (!response || !active || lastId === response.notification.request.identifier) return;
      const id = response.notification.request.identifier;
      lastId = id;
      const data = response.notification.request.content.data ?? {};
      const target = boardNotificationTarget(data);
      const chat = target ? null : chatNotificationRoute(data);
      const current = ++revision;
      if (!target && !chat) return;
      // Space selection persists asynchronously. Only the latest tap may open a page.
      selection = selection
        .then(async () => {
          if (!active || current !== revision) return;
          // Unlike push, this does not put a chat that is already open on top of itself.
          if (chat) {
            router.navigate(chat);
            lastOpened = id;
          }
          if (!target) return;
          if ((await selectSpace(target.spaceId)) && active && current === revision) {
            router.push({
              pathname: "/overview",
              params: { view: "board", workspace: target.workspace, item: target.item },
            });
            lastOpened = id;
          }
        })
        .catch(() => undefined);
    };
    void Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        if (!lastId && response?.notification.request.identifier !== lastOpened) open(response);
      })
      .catch(() => undefined);
    const subscription = Notifications.addNotificationResponseReceivedListener(open);
    return () => {
      active = false;
      subscription.remove();
    };
  }, [ready, router]);
}
