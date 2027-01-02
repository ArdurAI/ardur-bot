import { lazy as reactLazy } from "react";
import { announce, noteServer, serverLost } from "./server-reach";
import { sessionRetryDelayMs } from "./session-gate";

const PRELOAD_RECOVERY_KEY = "rk:preload-recovery";
const PRELOAD_RECOVERY_COOLDOWN_MS = 30_000;
const SERVER_ANSWER_TIMEOUT_MS = 5_000;
const RELOAD_PATIENCE_MS = 5_000;
const REFRESH_TIMEOUT_MS = 20_000;

type PreloadRecoveryWindow = Pick<
  Window,
  | "addEventListener"
  | "clearTimeout"
  | "location"
  | "removeEventListener"
  | "sessionStorage"
  | "setTimeout"
>;

async function serverAnswers(): Promise<boolean> {
  const answered = await fetch("/", {
    method: "HEAD",
    cache: "no-store",
    redirect: "manual",
    signal: AbortSignal.timeout(SERVER_ANSWER_TIMEOUT_MS),
  }).then(
    (answer) => answer.status < 500,
    () => false,
  );
  noteServer(answered);
  return answered;
}

/** What a reload would lose. The part of the app that holds it says whether there is any. */
export const unsent = { any: () => false };

let reloading = false;
let reloadRefused = false;
/** Parts that were still missing after a reload. Another one would not bring them back. */
let stillMissing = 0;
/** Whether the page is being reloaded. Once in a while only, or a missing file would never end. */
function reloadOnce(target: PreloadRecoveryWindow): boolean {
  if (reloading) return true;
  if (
    reloadRefused ||
    stillMissing ||
    unsent.any() ||
    target.sessionStorage.getItem(PRELOAD_RECOVERY_KEY)
  )
    return false;
  reloading = true;
  target.sessionStorage.setItem(PRELOAD_RECOVERY_KEY, "1");
  target.location.reload();
  return true;
}

let serverReturn: Promise<void> | undefined;

/**
 * For a button: loads this page or another one anew. Without a server the browser's own error
 * page would replace the app.
 */
export async function reload(address?: string) {
  if (!(await serverAnswers())) return;
  if (address) window.location.assign(address);
  else window.location.reload();
}

/**
 * What a part of the app waits for before it can open: the server, or a file that the server does
 * not have. An update removes the old files, and only a reload brings the new ones.
 */
export const waitsFor = (): "server" | "file" | null => {
  if (stillMissing && !serverLost()) return "file";
  return serverReturn ? "server" : null;
};

const failedFiles = new Set<string>();
const onFileError = ({ target }: Event) => {
  if (target instanceof HTMLLinkElement && target.rel === "modulepreload")
    failedFiles.add(target.href);
};

async function untilServerAnswers(attempt: number) {
  do {
    await new Promise<void>((resolve) => {
      const go = () => {
        clearTimeout(timer);
        window.removeEventListener("online", go);
        resolve();
      };
      const timer = setTimeout(go, sessionRetryDelayMs(attempt++));
      window.addEventListener("online", go);
    });
  } while (!(await serverAnswers()));
  await refreshFailedFiles();
}

/** Has a time limit, because every part of the app that waits for the server waits for this. */
async function refreshFailedFiles() {
  const limit = new AbortController();
  const outOfTime = new Promise<void>((resolve) => {
    setTimeout(() => {
      limit.abort();
      resolve();
    }, REFRESH_TIMEOUT_MS);
  });
  // A stylesheet that failed is not asked for again with its page.
  const styles = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
    .filter((link) => !link.sheet)
    .map(
      (link) =>
        new Promise((resolve) => {
          const again = link.cloneNode() as HTMLLinkElement;
          again.onload = again.onerror = resolve;
          link.replaceWith(again);
        }),
    );
  // WebKit keeps the failed answer for a file and would use it again, also after a reload.
  const files = [...failedFiles].map(async (file) => {
    const response = await fetch(file, { cache: "reload", signal: limit.signal });
    await response.arrayBuffer();
    failedFiles.delete(file);
  });
  await Promise.race([Promise.allSettled([...styles, ...files]), outOfTime]);
}

function serverReturns(attempt = 0): Promise<void> {
  if (!serverReturn) {
    serverReturn = untilServerAnswers(attempt).finally(() => {
      serverReturn = undefined;
      announce();
    });
    announce();
  }
  return serverReturn;
}

/**
 * React's `lazy` for a part of the app that is loaded when somebody opens it. While the server
 * cannot be reached it waits, because a reload would lose the app and everything unsent. It never
 * fails: an error here would leave an empty page.
 */
export const lazy: typeof reactLazy = (load) =>
  reactLazy(async () => {
    // Chromium before 156 never asks again for a file that failed, so do not even try without a
    // connection. A server on this computer answers without one.
    if ((serverLost() || !navigator.onLine) && !(await serverAnswers())) await serverReturns();
    let missing = false;
    for (let attempt = 1; ; attempt++) {
      try {
        const part = await load();
        if (missing) {
          stillMissing--;
          announce();
        }
        return part;
      } catch {
        if (!(await serverAnswers())) await serverReturns();
        else if (reloadOnce(window)) {
          await new Promise((resolve) => setTimeout(resolve, RELOAD_PATIENCE_MS));
          // Still here: the browser asked about unsaved changes, and the person stayed.
          reloading = false;
          reloadRefused = true;
        } else {
          if (!missing) stillMissing++;
          missing = true;
          // Another part may have started the wait, and then nobody else says so.
          announce();
          await serverReturns(attempt);
        }
      }
    }
  });

/**
 * Vite emits this event when a lazy chunk from an older deployment no longer
 * exists. Reload once so the browser receives the current asset manifest.
 */
export function installPreloadRecovery(target: PreloadRecoveryWindow = window): () => void {
  const clearRecovery = target.setTimeout(
    () => target.sessionStorage.removeItem(PRELOAD_RECOVERY_KEY),
    PRELOAD_RECOVERY_COOLDOWN_MS,
  );
  const onPreloadError = async () => {
    if (await serverAnswers()) reloadOnce(target);
  };

  target.addEventListener("vite:preloadError", onPreloadError);
  // An error of a link does not bubble.
  document.addEventListener("error", onFileError, true);
  return () => {
    target.clearTimeout(clearRecovery);
    target.removeEventListener("vite:preloadError", onPreloadError);
    document.removeEventListener("error", onFileError, true);
  };
}
