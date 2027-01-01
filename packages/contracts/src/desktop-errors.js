/** Safe folder failure sentences shared by the renderer and packaged main process. */
export const DESKTOP_FOLDER_ERRORS = [
  "Restart the desktop app to update it.",
  "Folders require this computer.",
  "Host service is unavailable here.",
  "Set up this computer first.",
  "Remove a folder before adding another.",
  "Unlock this computer's password store, then quit and reopen the app.",
  // Sent by desktop apps up to 0.1.0-alpha.2.
  "Unlock secure storage, then try again.",
  "Choose a folder.",
];

/**
 * The name of an error whose text is the server's own reason for a refusal. Electron passes an
 * error on to the page as text, "Name: message", so the name is all that survives as a mark.
 */
export const SERVER_REFUSAL = "ServerRefusal";

/**
 * The name of the desktop app's error for extension settings that this computer's password store
 * cannot open, such as after a move to another computer. The page offers to start over.
 */
export const SETTINGS_UNREADABLE = "SettingsUnreadable";
