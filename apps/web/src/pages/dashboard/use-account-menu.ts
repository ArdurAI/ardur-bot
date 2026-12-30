import { useState } from "react";

export type LogOutState = "idle" | "running" | "failed";

/**
 * The menu with the person's name. It outlives the dashboard, because logging out can fail after
 * the person has opened something else. Whoever leaves a shared computer must learn that.
 */
export function useAccountMenu(
  /** Rejects when this browser is still signed in. */
  signOut: () => Promise<void>,
  showDashboard: () => void,
) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [logOutState, setLogOutState] = useState<LogOutState>("idle");
  return {
    menuOpen,
    logOutState,
    onMenuOpenChange(open: boolean) {
      setMenuOpen(open);
      if (!open) setLogOutState((state) => (state === "failed" ? "idle" : state));
    },
    async onLogOut() {
      setLogOutState("running");
      try {
        await signOut();
        setLogOutState("idle");
      } catch {
        setLogOutState("failed");
        setMenuOpen(true);
        showDashboard();
      }
    },
  };
}
