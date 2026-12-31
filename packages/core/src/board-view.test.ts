import type { BoardProblem, BoardView, WorkItem } from "@ardurbot/contracts/board";
import { expect, it } from "vitest";
import { boardViewAfter } from "./board-view.js";

const tea = { id: "tea-1" } as WorkItem;
const problem = (code: BoardProblem["code"]): BoardProblem => ({ code, message: code });
const shown: BoardView = {
  workspaces: [],
  workspaceId: "board",
  snapshot: { items: [tea], readyIds: ["tea-1"], blockedIds: [] },
  selected: tea,
  selectionProblem: null,
  followingIds: ["tea-1"],
  bots: [{ id: "bot", name: "Bot" }],
  problem: null,
};
const empty: BoardView = {
  ...shown,
  snapshot: { items: [], readyIds: [], blockedIds: [] },
  selected: null,
  followingIds: [],
  bots: [],
};

it("keeps what is shown while another program holds the board", () => {
  for (const code of ["busy", "timeout"] as const) {
    const held = { ...empty, problem: problem(code) };
    expect(boardViewAfter(shown, held, "tea-1")).toEqual({ ...shown, problem: problem(code) });
    // Only the item could not be read: the board itself is new.
    const item = { ...empty, selectionProblem: problem(code) };
    expect(boardViewAfter(shown, item, "tea-1")).toEqual({ ...item, selected: tea });
  }
});

it("takes the answer in every other case", () => {
  const busy = { ...empty, problem: problem("busy") };
  expect(boardViewAfter(null, busy, "tea-1")).toBe(busy);
  // Another board, or another item, was chosen meanwhile.
  const other = { ...busy, workspaceId: "other" };
  expect(boardViewAfter(shown, other, "tea-1")).toBe(other);
  expect(boardViewAfter(shown, busy, "tea-2").selected).toBeNull();
  expect(boardViewAfter(shown, busy, undefined).selected).toBeNull();
  for (const lost of [
    { ...empty, problem: problem("access_lost") },
    { ...empty, selectionProblem: problem("item_not_found") },
    { ...shown, selected: { ...tea, title: "New" } },
  ])
    expect(boardViewAfter(shown, lost, "tea-1")).toBe(lost);
});
