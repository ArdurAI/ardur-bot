import { errorMessage } from "./orpc-action-message";

export interface ComputerScreenResult {
  url: string | null;
  error: string | null;
}

const LOST_REQUEST_RETRY_MS = 1_000;

/** Only the latest request for the visible computer may replace its screen or error. */
export async function loadComputerScreen(options: {
  load: () => Promise<{ url: string | null }>;
  isCurrent: () => boolean;
  /** Report superseded results so pending user retries can still resolve. */
  observe?: (result: ComputerScreenResult) => void;
  commit: (result: ComputerScreenResult) => void;
  fallbackError: string;
}): Promise<string | null> {
  let result: ComputerScreenResult;
  try {
    const screen = await options.load().catch(async (error: unknown) => {
      // The request got no answer. On an older Docker engine the first look at a screen cuts the
      // connection to the server for a moment.
      if (!(error instanceof TypeError) || !options.isCurrent()) throw error;
      await new Promise((resolve) => setTimeout(resolve, LOST_REQUEST_RETRY_MS));
      return options.load();
    });
    result = { url: screen.url, error: null };
  } catch (error) {
    result = {
      url: null,
      error: errorMessage(error, options.fallbackError),
    };
  }
  options.observe?.(result);
  if (!options.isCurrent()) return null;
  options.commit(result);
  return result.url;
}

export function embeddableScreenUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, window.location.href);
    const page = new URL(window.location.href);
    const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
    const pagePort = page.port || (page.protocol === "https:" ? "443" : "80");
    if (local && parsed.port && parsed.port !== pagePort) {
      return null;
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

export function screenIframeSandbox(url: string | null) {
  if (!url) return undefined;
  try {
    return new URL(url, window.location.href).pathname.startsWith("/novnc/")
      ? "allow-scripts allow-pointer-lock"
      : undefined;
  } catch {
    return undefined;
  }
}
