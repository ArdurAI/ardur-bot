import { useSyncExternalStore } from "react";

export type LogOutState = "idle" | "running" | "failed";
type AccountMenu = { menuOpen: boolean; logOutState: LogOutState };

/**
 * The menu with the person's name. Its state lives outside the pages, because logging out can fail
 * after the person has opened another one. Whoever leaves a shared computer must learn that.
 */
const closed: AccountMenu = { menuOpen: false, logOutState: "idle" };
let state = closed;
const listeners = new Set<() => void>();
const read = () => state;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function set(next: AccountMenu) {
  state = next;
  for (const listener of listeners) listener();
}

export function useAccountMenu(
  /** Rejects when this browser is still signed in. */
  signOut: () => Promise<void>,
  showDashboard: () => void,
) {
  return {
    ...useSyncExternalStore(subscribe, read),
    onMenuOpenChange(menuOpen: boolean) {
      const dismissed = !menuOpen && state.logOutState === "failed";
      set({ menuOpen, logOutState: dismissed ? "idle" : state.logOutState });
    },
    async onLogOut() {
      set({ ...state, logOutState: "running" });
      try {
        await signOut();
        set(closed);
      } catch {
        set({ menuOpen: true, logOutState: "failed" });
        showDashboard();
      }
    },
  };
}
