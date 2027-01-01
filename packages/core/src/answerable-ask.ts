import type { MessageBlock } from "@ardurbot/contracts";
import { isSecretAskBlock } from "./action-approval.js";

type AskSnapshot = {
  messages: readonly {
    id: string;
    runId?: string | null;
    blocks: readonly { kind: string; status?: string }[];
  }[];
  run?: { id: string; status: string } | null;
  activeRuns?: readonly { id: string; status: string }[];
};

/**
 * The questions the person can answer now: for every run that waits for them, its newest
 * unanswered question or its newest request to use the bot's screen. Bots in a room work at the same time, so several can wait at once.
 */
export function answerableAskMessageIds(snapshot: AskSnapshot | null): ReadonlySet<string> {
  const answerable = new Set<string>();
  if (!snapshot) return answerable;
  const waiting = new Map(
    (snapshot.activeRuns ?? (snapshot.run ? [snapshot.run] : []))
      .filter((run) => run.status === "waiting_input" || run.status === "waiting_takeover")
      .map((run) => [run.id, run.status]),
  );
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (!message?.runId) continue;
    const status = waiting.get(message.runId);
    if (!status) continue;
    const asks = message.blocks.some((block) =>
      status === "waiting_takeover"
        ? block.kind === "computer"
        : block.kind === "ask" && block.status !== "answered",
    );
    if (asks) {
      answerable.add(message.id);
      waiting.delete(message.runId);
    }
  }
  return answerable;
}

/** A question's blocks once the server took the answer. What was typed as a secret is left out. */
export function answeredAskBlocks(blocks: readonly MessageBlock[], answer: string): MessageBlock[] {
  const open = blocks.find((block) => block.kind === "ask" && block.status !== "answered");
  return blocks.map((block) =>
    block === open && block.kind === "ask"
      ? {
          ...block,
          status: "answered" as const,
          answer: isSecretAskBlock(block)
            ? ""
            : (resolveAskChoice(answer, block.actions)?.id ?? answer),
        }
      : block,
  );
}

export function selectedAskActionLabel(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): string {
  return resolveAskChoice(answer, actions)?.label ?? answer;
}

export function resolveAskChoice(
  answer: string,
  actions?: readonly { id: string; label: string }[],
): { id: string; label: string } | undefined {
  if (!actions?.length) return undefined;
  const trimmed = answer.trim();
  if (!trimmed) return undefined;
  const byId = actions.find((action) => action.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return actions.find((action) => action.label.trim().toLowerCase() === lower);
}
