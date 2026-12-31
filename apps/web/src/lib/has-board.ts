import { useEffect } from "react";

const KEY = "ardurbot:no-board";

function rememberedWithout(userId: string | undefined) {
  try {
    return userId !== undefined && window.localStorage.getItem(KEY) === userId;
  } catch {
    return false;
  }
}

/**
 * Boards belong to the owner of the server. `owner` is unknown until the first answer arrives;
 * until then the last answer for this person counts, so that the page does not move while it loads.
 */
export function useHasBoard(userId: string | undefined, owner: boolean | undefined) {
  useEffect(() => {
    if (!userId || owner === undefined) return;
    try {
      if (!owner) window.localStorage.setItem(KEY, userId);
      else if (rememberedWithout(userId)) window.localStorage.removeItem(KEY);
    } catch {
      // Without storage the page may move once while it loads.
    }
  }, [userId, owner]);
  return owner ?? !rememberedWithout(userId);
}
