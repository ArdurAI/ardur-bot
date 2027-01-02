import type { DesktopCustomization } from "./desktop-extensions.js";
import type { GuidedSetupBridge, SetupSnapshot } from "./desktop-setup.js";
import type { UserPreferences } from "./preferences.js";

/**
 * `unsupported` covers an unpackaged build and a repository with no published releases, which is
 * the normal state for a fork. It is not an error the user needs to act on. Automatic checks stay
 * frozen after an empty feed; a manual check may retry when the install itself supports updates.
 */
export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "unsupported"
  | "error";

export interface DesktopUpdateState {
  /** Unsigned preview installs offer a browser download instead of in-place installation. */
  downloadOnly?: boolean;
  phase: DesktopUpdatePhase;
  /** The installed desktop release, which can drift from the server this app points at. */
  currentVersion: string;
  availableVersion: string | null;
  /** Download progress 0-100, only while `downloading`. */
  percent: number | null;
  message: string | null;
  checkedAt: string | null;
}

export interface ArdurBotDesktopUpdate {
  state: () => Promise<DesktopUpdateState>;
  check: () => Promise<DesktopUpdateState>;
  download: () => Promise<DesktopUpdateState>;
  /** Quits and relaunches into the downloaded release; only useful once `phase` is `ready`. */
  install: () => Promise<DesktopUpdateState>;
}

export interface ArdurBotDesktopOAuthCallback {
  code: string;
  state?: string;
}

export interface DesktopDeviceListenerState {
  enabled: boolean;
  hints: string[];
  mode?: DesktopInstanceMode;
  available?: boolean;
  reason?: string;
}

/**
 * What the desktop app keeps so a new window paints in the right colours before its page loads.
 * Only this value, never anything else from the account.
 */
export interface DesktopBootSnapshot {
  theme: UserPreferences["theme"];
}

/** The page of the app that a notification is about. */
export type NotificationTarget = { spaceId: string; path: string };

export interface ArdurBotDesktop {
  /** Older desktop apps lack this; the page then keeps its own cache only. */
  boot?: { save(snapshot: DesktopBootSnapshot): Promise<void> };
  system?: { runSetupAgain?(): Promise<void> };
  guidedSetup?: {
    returnToSetup(): Promise<void>;
    refreshAccount(): Promise<void>;
    onChange(listener: (snapshot: SetupSnapshot) => void): () => void;
  };
  customization?: DesktopCustomization;
  notifications?: {
    supported(): Promise<boolean>;
    show(message: {
      title: string;
      body: string;
      threadId: string;
      target?: NotificationTarget;
    }): Promise<boolean>;
    /** The person clicked a notification. Older desktop apps only bring the window forward. */
    onOpen?(listener: (target: NotificationTarget) => void): () => void;
  };
  /** macOS Dock badge. Missing on older desktops and in the browser. */
  dock?: {
    setWaitingCount(count: number): Promise<void>;
  };
  host?: {
    state(): Promise<{
      configured: boolean;
      /** Local mode: `roots` are the folders this app granted to its own bots. */
      local?: boolean;
      roots: string[];
      /** Folders in `roots` that are not there now (a removed drive, a renamed folder). */
      unavailable?: string[];
      registrationId?: string;
      keepRunning?: boolean;
    }>;
    setKeepRunning?(enabled: boolean): Promise<void>;
    setup(): Promise<void>;
    addRoot(): Promise<string | null>;
    /** Opens the same native picker, initially showing a dropped directory. */
    addDroppedRoot?(file: File): Promise<string | null>;
    removeRoot(root: string): Promise<void>;
    clear(): Promise<void>;
  };
  devices?: {
    state: () => Promise<DesktopDeviceListenerState>;
    setEnabled: (enabled: boolean) => Promise<DesktopDeviceListenerState>;
  };
  memoryFolders?: {
    available: () => Promise<boolean>;
    select: (spaceId: string) => Promise<{ path: string } | null>;
  };
  /** A new password for the owner of the server that this app runs itself. */
  passwordReset?: {
    available: () => Promise<boolean>;
    start: () => Promise<void>;
  };
  /** Only the isolated local settings window is authorized to call this bridge. */
  localSettings?: {
    request: (pathname: string, body: string) => Promise<{ status: number; body: string }>;
  };
  platform: string;
  window: {
    setUnsavedChanges?: (dirty: boolean) => Promise<void>;
    close: () => Promise<void>;
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<void>;
    state: () => Promise<{ minimized: boolean; maximized: boolean; fullScreen: boolean }>;
  };
  update: ArdurBotDesktopUpdate;
  integrations?: {
    open(url: string): Promise<void>;
    focus(): Promise<void>;
    onReturn(listener: (id: string) => void): () => void;
  };
  /** Desktop menu items run the app shortcut with this id, as its keys would. */
  shortcuts?: {
    onRun(listener: (id: string) => void): () => void;
  };
  oauth: {
    /**
     * Open system-browser auth. A redirect_uri must be HTTP loopback with state;
     * URLs without a redirect use backend polling. Optional for older desktops.
     */
    open?: (authorizationUrl: string) => Promise<void>;
    cancel?: (authorizationUrl: string) => Promise<void>;
    /**
     * Authorization codes captured from the system browser or a legacy popup.
     * Returns an unsubscribe function.
     */
    onCallback: (listener: (callback: ArdurBotDesktopOAuthCallback) => void) => () => void;
  };
}

/**
 * How the desktop app was pointed at an Ardur server during first-run setup.
 * `new` is the Docker Compose stack this app installs and runs on the same computer.
 */
export type DesktopInstanceMode = "new" | "existing";

export interface DesktopSetup {
  mode: DesktopInstanceMode;
  serverUrl: string;
}

export interface DesktopSetupState {
  defaultLocalUrl: string;
  saved: DesktopSetup | null;
  /** A connected app waits behind setup, so it can be left without choosing anything. */
  canGoBack?: boolean;
  /** Present when a saved or newly selected server could not be reopened. */
  error?: string;
}

export interface DesktopReachability {
  ok: boolean;
  /** HTTP status when the server answered, absent when it could not be reached. */
  status?: number;
  /** Normalized URL that was probed, absent when the input was not a usable URL. */
  url?: string;
  error?: string;
}

export interface DesktopStackProbeResponse {
  ok: true;
  imageTag: string;
}

/**
 * Lifecycle of the services the desktop app manages for mode `new`.
 * `database`, `migrations`, and `services` are the embedded Postgres path.
 * The docker phases remain for a setup that already has a Compose env file.
 * `docker-missing` and `docker-not-running` wait for the person to act; `ready` and
 * `failed` are terminal until the next start.
 */
export type DesktopLocalStackPhase =
  | "idle"
  | "checking-docker"
  | "docker-missing"
  | "docker-not-running"
  | "preparing"
  | "pulling"
  | "starting"
  | "waiting-healthy"
  | "database"
  | "migrations"
  | "services"
  | "ready"
  | "failed";

export interface DesktopLocalStackState {
  phase: DesktopLocalStackPhase;
  /** One actionable sentence; null while the stack is progressing normally. */
  message: string | null;
  /** Bounded tail of docker output for the current attempt. */
  output: string[];
  /** Bytes pulled per image layer in the current attempt; the sum is the only progress Docker reports. */
  layerBytes: Record<string, number>;
  /** Image tag this app launches (`v<app version>` for installed builds, `edge` otherwise). */
  imageTag: string;
  /** Local mode: only resetting local data clears this failure, so the window offers it. */
  offerReset?: boolean;
}

export type DesktopSetupLink = "docker-desktop" | "orbstack" | "docker-engine";

/**
 * Bridge exposed only to the first-run setup window. The app window keeps the
 * narrower `ardurbotDesktop` bridge so a connected server can never re-point the app.
 */
export interface ArdurBotSetup {
  guidedSetup?: GuidedSetupBridge;
  /** Used only to reserve space for native window controls in the local setup UI. */
  platform: string;
  state: () => Promise<DesktopSetupState>;
  test: (url: string) => Promise<DesktopReachability>;
  save: (setup: DesktopSetup) => Promise<{ ok: boolean; error?: string }>;
  /** Closes setup without saving and shows the connected app again. */
  back: () => Promise<void>;
  quit: () => Promise<void>;
  /** Opens one of the Docker install pages in the system browser. */
  openLink: (link: DesktopSetupLink) => Promise<void>;
  /** The Docker Compose stack this app installs and runs for mode `new`. */
  stack: {
    state: () => Promise<DesktopLocalStackState>;
    /** Starts (or retries) the stack; a no-op while a start is already in flight. */
    start: () => Promise<DesktopLocalStackState>;
    /** Asks to confirm, then moves local data aside; true once it has. Local mode only. */
    reset?: () => Promise<boolean>;
    /** Fires on every state change so progress never depends on a renderer timer. */
    onChange: (listener: (state: DesktopLocalStackState) => void) => void;
  };
}
