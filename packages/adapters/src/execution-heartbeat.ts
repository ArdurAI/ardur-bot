import { isLostDatabaseQuery } from "@ardurbot/db";

/** Stop latency is bounded by this interval plus the database round trip. */
export const EXECUTION_TICK_MS = 5_000;
export const LEASE_RENEWAL_MS = 60_000;
/** A turn survives a database that is away for less than this. The hold itself lasts 5 minutes. */
export const LEASE_WITHOUT_RENEWAL_MS = 4 * 60_000;

/** One non-overlapping timer per active run; no timer exists once execution ends. */
export function startExecutionHeartbeat({
  checkStop,
  renew,
  onFailure,
}: {
  checkStop: () => Promise<void>;
  renew: () => Promise<void>;
  onFailure: (failure: { databaseLost: boolean }) => void;
}): () => void {
  let lastRenewal = Date.now();
  let pending = false;
  let stopped = false;
  const fail = (databaseLost: boolean) => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    onFailure({ databaseLost });
  };
  const holdEnds = () => Date.now() - lastRenewal >= LEASE_WITHOUT_RENEWAL_MS;
  const timer = setInterval(() => {
    // A query to a database that vanished can hang instead of fail.
    if (holdEnds() && pending) return fail(true);
    if (pending || stopped) return;
    pending = true;
    const renewalDue = Date.now() - lastRenewal >= LEASE_RENEWAL_MS;
    void Promise.all([checkStop(), ...(renewalDue ? [renew()] : [])])
      .then(() => {
        if (renewalDue) lastRenewal = Date.now();
      })
      .catch((error: unknown) => {
        const databaseLost = isLostDatabaseQuery(error);
        if (holdEnds() || !databaseLost) fail(databaseLost);
      })
      .finally(() => {
        pending = false;
      });
  }, EXECUTION_TICK_MS);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
