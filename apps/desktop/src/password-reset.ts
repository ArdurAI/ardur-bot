import type { PasswordResetQuestion } from "@ardurbot/contracts/password-reset-channel";
import type { BrowserWindow } from "electron";
import { dialog, ipcMain } from "electron";
import { systemSenderAllowed } from "./system/sender.js";

const ANSWER_MS = 5_000;
const TOKEN = /^[a-f0-9]{48}$/;
const FAILED = "Could not reset password";

/** The server that this app runs itself. Null while the app shows another server. */
export interface OwnServer {
  origin: string;
  ask(question: PasswordResetQuestion): Promise<string | null>;
}

/**
 * "Forgot password?" in the app that runs the server itself. There is no email and nobody else to
 * ask, so the person at this computer sets a new password for the owner's account.
 */
export function installPasswordReset(options: {
  window(): BrowserWindow | null;
  server(): OwnServer | null;
}): void {
  const allowed = (event: Parameters<typeof systemSenderAllowed>[0]) => {
    const window = options.window();
    const server = options.server();
    return window && server && systemSenderAllowed(event, window, server.origin)
      ? { window, server }
      : null;
  };
  ipcMain.handle("desktop.passwordReset.available", (event) => allowed(event) !== null);
  let asking = false;
  ipcMain.handle("desktop.passwordReset.start", async (event) => {
    const here = allowed(event);
    if (!here) throw new Error(FAILED);
    if (asking) return;
    asking = true;
    try {
      await start(here.window, here.server, () => options.server()?.origin);
    } finally {
      asking = false;
    }
  });
}

async function start(window: BrowserWindow, server: OwnServer, origin: () => string | undefined) {
  if (await signedIn(window, server.origin)) throw new Error(FAILED);
  const email = await server.ask("account");
  if (!email) throw new Error(FAILED);
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    message: "Choose a new password?",
    detail: `This is for ${email}. All sign-ins of this account end.`,
    buttons: ["Cancel", "Continue"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response !== 1) return;
  const token = await server.ask("token");
  if (!token || !TOKEN.test(token)) throw new Error(FAILED);
  // The app can show another server by now.
  if (window.isDestroyed() || origin() !== server.origin) return;
  await window.loadURL(new URL(`/reset-password?token=${token}`, server.origin).href);
}

/** Somebody who is signed in changes the password in the settings. */
async function signedIn(window: BrowserWindow, origin: string): Promise<boolean> {
  const response = await window.webContents.session.fetch(`${origin}/api/auth/get-session`, {
    credentials: "include",
    redirect: "error",
    signal: AbortSignal.timeout(ANSWER_MS),
  });
  if (!response.ok) throw new Error(FAILED);
  return (await response.json()) !== null;
}
