/**
 * Signals for a page's long-lived connections. A browser keeps a page that was left for its Back
 * button, with its connections open, and over plain HTTP it allows only six to one address.
 * Leaving the page ends the connection; a page that comes back asks for a new signal.
 */
export function pageConnectionSignal(signal: AbortSignal): () => AbortSignal {
  let visit = new AbortController();
  window.addEventListener(
    "pagehide",
    () => {
      visit.abort();
      visit = new AbortController();
    },
    { signal },
  );
  return () => AbortSignal.any([signal, visit.signal]);
}
