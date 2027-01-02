// @vitest-environment jsdom
import type { IdeEntry } from "@ardurbot/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileTree } from "./file-tree";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const folders = ["a", "b", "c", "d", "e", "f"];
const top = folders.map((path) => ({ path, kind: "dir", size: 0 }) as IdeEntry);
const inside = (path: string) => [{ path: `${path}/tea.txt`, kind: "file", size: 1 } as IdeEntry];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let list: (path: string) => Promise<IdeEntry[]>;
let asked: string[];
let answers: Map<string, () => void>;
let fail: (path: string) => void;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  asked = [];
  answers = new Map();
  const failures = new Map<string, () => void>();
  fail = (path) => failures.get(path)!();
  list = (path) => {
    asked.push(path);
    if (!path) return Promise.resolve(top);
    return new Promise((resolve, reject) => {
      answers.set(path, () => resolve(inside(path)));
      failures.set(path, () => reject(new Error("unreadable")));
    });
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const onError = vi.fn();
const show = (openFolders: Set<string>) =>
  act(async () =>
    root.render(
      <FileTree list={list} onOpen={() => {}} onError={onError} openFolders={openFolders} />,
    ),
  );

it("reads four open folders at a time until all are read, also after one that fails", async () => {
  await show(new Set(folders));
  expect(asked).toEqual(["", "a", "b", "c", "d"]);
  await act(async () => answers.get("b")!());
  expect(asked.slice(5)).toEqual(["e"]);
  await act(async () => fail("a"));
  expect(onError).toHaveBeenCalledOnce();
  expect(asked.slice(5)).toEqual(["e", "f"]);
  for (const path of ["c", "d", "e", "f"]) await act(async () => answers.get(path)!());
  expect(
    [...host.querySelectorAll('[aria-level="2"]')].map((row) => row.getAttribute("aria-label")),
  ).toHaveLength(5);
});

it("does not read a folder that was closed before its turn came", async () => {
  await show(new Set(folders));
  const row = host.querySelector<HTMLButtonElement>('button[title="e"]')!;
  await act(async () => row.click());
  await act(async () => answers.get("a")!());
  expect(asked).toEqual(["", "a", "b", "c", "d", "f"]);
});
