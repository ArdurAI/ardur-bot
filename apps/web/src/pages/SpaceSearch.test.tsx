// @vitest-environment jsdom
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("../lib/rpc", () => ({ rpc: { search: { query } } }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@ardurbot/ui-web", () => ({
  Button: ({ children, onClick }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

import { SpaceSearchResults, useSpaceSearch } from "./SpaceSearch";

const onRetry = vi.fn();
function Search({ text }: { text: string }) {
  const search = useSpaceSearch(text);
  return <SpaceSearchResults search={search} onRetry={onRetry} onSelect={() => undefined} />;
}

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  query.mockReset();
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
});
afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const type = (text: string) => act(async () => root.render(<Search text={text} />));
const wait = () => act(async () => vi.advanceTimersByTimeAsync(200));

it("says that the search failed instead of No results, and searches again on Retry", async () => {
  query.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await type("tea");
  expect(node.textContent).toBe("Searching…");
  await wait();
  expect(node.querySelector("[role=alert]")?.textContent).toContain("Could not search");
  expect(node.textContent).not.toContain("No results");
  query.mockResolvedValueOnce({ hits: [] });
  await act(async () => node.querySelector("button")!.click());
  expect(onRetry).toHaveBeenCalledOnce();
  expect(node.textContent).toBe("Searching…");
  await wait();
  expect(query).toHaveBeenCalledTimes(2);
  expect(node.textContent).toBe("No results");
});

it("shows nothing of an older search that fails late", async () => {
  let refuse!: (error: Error) => void;
  const late = new Promise((_resolve, reject) => {
    refuse = reject;
  });
  query.mockReturnValueOnce(late).mockResolvedValueOnce({ hits: [] });
  await type("te");
  await wait();
  await type("tea");
  await wait();
  await act(async () => refuse(new TypeError("Failed to fetch")));
  expect(node.textContent).toBe("No results");
});
