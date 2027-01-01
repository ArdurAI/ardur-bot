import { refusedByServer } from "@ardurbot/core";

const READ_AGAIN_MS = 5_000;

/**
 * For what a page reads only once: a lost answer is asked for again every few seconds while the
 * page is visible. What the server refused is not asked for again. Returns a function to stop.
 */
export function readUntilAnswered<T>(
  read: () => Promise<T>,
  take: (answer: T) => void,
  lost?: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ask = () => {
    void read()
      .then((answer) => {
        if (!stopped) take(answer);
      })
      .catch((error) => {
        if (stopped) return;
        lost?.();
        if (!refusedByServer(error)) askLater();
      });
  };
  const askLater = () => {
    timer = setTimeout(
      () => (document.visibilityState === "visible" ? ask() : askLater()),
      READ_AGAIN_MS,
    );
  };
  ask();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
