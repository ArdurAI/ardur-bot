import type { BoardProblem, BoardView } from "@ardurbot/contracts/board";

type Shown = Pick<BoardView, "workspaceId" | "snapshot" | "selected" | "followingIds" | "bots">;

/**
 * What to show after a board was read again. Another program, such as a bot at work, can hold
 * the board for a moment, and that answer is empty. What is shown then stays until the next
 * answer, or an item that is being edited would close with the text typed into it.
 */
export function boardViewAfter(
  shown: Shown | null | undefined,
  answer: BoardView,
  itemId: string | undefined,
): BoardView {
  if (!shown || shown.workspaceId !== answer.workspaceId) return answer;
  const selected = shown.selected?.id === itemId ? shown.selected : null;
  if (passes(answer.problem))
    return {
      ...answer,
      snapshot: shown.snapshot,
      selected,
      followingIds: shown.followingIds,
      bots: shown.bots,
    };
  return passes(answer.selectionProblem) ? { ...answer, selected } : answer;
}

function passes(problem: BoardProblem | null | undefined): boolean {
  return problem?.code === "busy" || problem?.code === "timeout";
}
