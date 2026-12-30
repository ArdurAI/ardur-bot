import type { MessageBlock, RunStatus } from "@ardurbot/contracts";

export const ACTIVE_RUN_STATUSES = [
  "queued",
  "leased",
  "running",
  "waiting_input",
  "waiting_takeover",
] as const satisfies readonly RunStatus[];
const TERMINAL: RunStatus[] = ["completed", "failed", "cancelled"];

const allowed: Record<RunStatus, RunStatus[]> = {
  queued: ["leased", "cancelled"],
  leased: ["running", "queued", "cancelled"],
  running: ["waiting_input", "waiting_takeover", "completed", "failed", "cancelled", "leased"],
  waiting_input: ["queued", "leased", "cancelled"],
  waiting_takeover: ["queued", "leased", "cancelled"],
  completed: [],
  failed: ["queued"],
  cancelled: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return allowed[from]?.includes(to) ?? false;
}

export function assertTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal run transition ${from} -> ${to}`);
  }
}

export function isActive(status: RunStatus): boolean {
  return (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(status);
}

type RunSource = {
  trigger: string;
  /** What the run inherited from the run that led to it. Required, so that no reader forgets it. */
  outsideSource: unknown;
  sourceMessage?: { blocks: unknown } | null;
};

/** Who asked for the work of a run when it was not the owner. */
export type OutsideSource =
  | { kind: "event" }
  | { kind: "agent"; name: string }
  | { kind: "group"; name: string };

/**
 * Who outside asked for the work of a run: directly, or through another run of the same owner. A
 * bot that passes such a request on does not make it a request of the owner.
 */
export function outsideSource(run: RunSource): OutsideSource | undefined {
  if (run.trigger === "webhook") return { kind: "event" };
  const block = sourceBlocks(run).find(
    (item) => item.kind === "bot_message_received" && item.fromAnotherPerson === true,
  );
  if (block?.kind === "bot_message_received") return { kind: "agent", name: block.fromBotName };
  const post = sourceBlocks(run).find((item) => item.kind === "channel_message");
  if (post?.kind === "channel_message" && post.fromOwner !== true)
    return { kind: "group", name: post.fromLabel };
  const inherited = run.outsideSource as { kind?: unknown; name?: unknown } | null | undefined;
  if (inherited?.kind === "event") return { kind: "event" };
  if (inherited?.kind === "agent" || inherited?.kind === "group")
    return { kind: inherited.kind, name: String(inherited.name ?? "") };
  return undefined;
}

/** Whether a run answers something from outside: a webhook, a group chat or another person's bot. */
export function startedOutside(run: RunSource): boolean {
  return (
    outsideSource(run) !== undefined ||
    sourceBlocks(run).some((block) => block.kind === "channel_message")
  );
}

function sourceBlocks(run: RunSource): MessageBlock[] {
  const blocks = run.sourceMessage?.blocks;
  return Array.isArray(blocks) ? (blocks as MessageBlock[]) : [];
}

/**
 * The runs that what the owner writes may join or answer. A run from outside is other work: its
 * card must not hold up the owner, and the owner's words must not end up in its answer.
 */
export function ownRuns<T extends RunSource>(runs: readonly T[]): T[] {
  return runs.filter((run) => !startedOutside(run));
}

/** The run the owner's message joins, from a bot's active runs, oldest first. */
export function runToJoin<T extends RunSource & { status: string }>(
  runs: readonly T[],
): T | undefined {
  const own = ownRuns(runs);
  return own.find((run) => run.status === "running" || run.status === "leased") ?? own[0];
}

/**
 * Whether a run cannot start because an earlier run of the same bot has asked a person to use the
 * bot's screen. The chat says so: the way on is that request, not patience.
 */
export function waitsForScreenRequest(
  run: { botId?: string; status: string },
  runs: readonly { botId?: string; status: string }[],
): boolean {
  return (
    // A worker takes such a run again and again and puts it back, so "leased" is no start either.
    (run.status === "queued" || run.status === "leased") &&
    runs.some((other) => other.botId === run.botId && other.status === "waiting_takeover")
  );
}

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL.includes(status);
}

export function nextFence(current: number): number {
  return current + 1;
}
