import type { NotificationActivity, NotificationTarget } from "@ardurbot/contracts";
import { NotificationActivityTracker, notify } from "@ardurbot/core";
import { useEffect, useRef } from "react";
import { usePreferences } from "../components/PreferencesProvider";
import { boardCloseFailedTitle, boardCloseTriedBody } from "./board-close-copy";
import { desktopBridge } from "./desktop";
import { i18n } from "./i18n";
import { rpc } from "./rpc";

/** The page that a click on the notification opens. */
function targetOf({ chat, board }: NotificationActivity): NotificationTarget | undefined {
  if (board) {
    const item = new URLSearchParams({ workspace: board.workspaceId, item: board.itemId });
    return { spaceId: board.spaceId, path: `/app/board?${item}` };
  }
  if (!chat) return undefined;
  const path = chat.groupId ? `/app/g/${chat.groupId}` : `/app/${chat.botId}`;
  return { spaceId: chat.spaceId, path };
}

/** Covers all account threads, even when another bot or space is open. */
export function useNotifications(onOpen: (target: NotificationTarget) => void) {
  const { ready } = usePreferences();
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => desktopBridge()?.notifications?.onOpen?.((target) => open.current(target)), []);
  useEffect(() => {
    const desktop = desktopBridge()?.notifications;
    if (!ready || (!desktop && typeof Notification === "undefined")) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    let tracker = new NotificationActivityTracker();
    let userId: string | null = null;
    async function poll() {
      try {
        const snapshot = await rpc.notifications.activity();
        if (!active) return;
        if (userId !== snapshot.userId) {
          tracker = new NotificationActivityTracker();
          userId = snapshot.userId;
        }
        for (const row of tracker.accept(snapshot.activities)) {
          if (
            row.category === "dispatchMessages" ||
            (!desktop && Notification.permission !== "granted") ||
            (document.visibilityState === "visible" && document.hasFocus())
          )
            continue;
          const closeFailed = row.status === "board_changed" && row.board?.closeFailed === true;
          const title = closeFailed
            ? i18n._(boardCloseFailedTitle)
            : row.status === "board_changed"
              ? row.name.slice(0, 200)
              : row.status === "completed"
                ? i18n._({
                    id: "{name} finished",
                    message: "{name} finished",
                    values: { name: row.name },
                  })
                : row.status === "failed"
                  ? i18n._({
                      id: "{name} failed",
                      message: "{name} failed",
                      values: { name: row.name },
                    })
                  : i18n._({
                      id: "{name} needs your input",
                      message: "{name} needs your input",
                      values: { name: row.name },
                    });
          const target = targetOf(row);
          const body = closeFailed ? i18n._(boardCloseTriedBody) : "";
          await notify(
            { id: row.id, category: row.category, title, body, threadId: row.threadId },
            snapshot.preferences.notifications,
            async (event) => {
              if (desktop) {
                await desktop.show({ ...event, ...(target ? { target } : {}) });
                return;
              }
              const shown = new Notification(event.title, {
                tag: event.threadId,
                ...(event.body ? { body: event.body } : {}),
              });
              shown.onclick = () => {
                window.focus();
                shown.close();
                if (target) open.current(target);
              };
            },
          );
        }
      } catch {
        /* A later poll retries transport failures without replaying history. */
      } finally {
        if (active) timer = setTimeout(() => void poll(), 5000);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [ready]);
}
