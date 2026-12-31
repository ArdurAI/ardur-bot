// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHasBoard } from "./has-board";

let root: ReturnType<typeof createRoot>;
let shown: boolean[];
function Probe({ userId, owner }: { userId?: string; owner?: boolean }) {
  shown.push(useHasBoard(userId, owner));
  return null;
}
const render = (props: Parameters<typeof Probe>[0]) =>
  act(async () => root.render(<Probe {...props} />));
const reload = async () => {
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  shown = [];
};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  shown = [];
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("starts the next visit with the last answer of the same person", async () => {
  await render({ userId: "second" });
  await render({ userId: "second", owner: false });
  expect(shown).toEqual([true, false]);

  await reload();
  await render({ userId: "second" });
  await render({ userId: "second", owner: false });
  expect(shown).toEqual([false, false]);

  await reload();
  await render({ userId: "owner" });
  expect(shown).toEqual([true]);

  await reload();
  await render({ userId: "second", owner: true });
  await reload();
  await render({ userId: "second" });
  expect(shown).toEqual([true]);
});
