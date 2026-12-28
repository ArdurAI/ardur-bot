/** The part of the usage summary the account screen shows. */
export type MobileUsage = {
  /** Deprecated on the server: a count of usage records, kept for older homes. */
  runs: number;
  /** Runs, as the label says. Missing from a home that predates it. */
  runCount?: number;
  inputTokens: number;
  outputTokens: number;
};

/** The number to show as "runs": real runs when the home reports them. */
export function usageRunCount(usage: MobileUsage): number {
  return usage.runCount ?? usage.runs;
}
