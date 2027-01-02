/** Longer than any clean stop: a command of a bot may take a minute to end. */
const LAST_MOMENT_MS = 90_000;

interface Child {
  connected?: boolean;
  on(event: "disconnect", listener: () => void): unknown;
  exit(code: number): void;
}

/**
 * For a service that an app started with a channel. When the app is gone, also after a crash, the
 * service stops, and a stop that hangs ends after a while: no app is left to end it, and it would
 * keep its port from the next one.
 */
export function stopWhenParentIsGone(stop: () => void, child: Child = process): void {
  const gone = () => {
    setTimeout(() => child.exit(1), LAST_MOMENT_MS).unref();
    stop();
  };
  child.on("disconnect", gone);
  // The app can be gone before this service listens.
  if (child.connected === false) gone();
}
