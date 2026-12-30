// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  transcriptFollowsAfterPress,
  transcriptPress,
  useTranscriptFollowSnap,
} from "./transcript-scroll";

function Harness({
  messages,
  quoteOpen,
  snapToEnd,
  sends = 0,
  follows = true,
  press = { current: null },
}: {
  messages: string;
  quoteOpen: boolean;
  snapToEnd: () => void;
  sends?: number;
  follows?: boolean;
  press?: { current: ReturnType<typeof transcriptPress> | null };
}) {
  const following = useRef(follows);
  const scrollRef = useRef<HTMLDivElement>(null);
  const size = useRef<string | null>(null);
  useTranscriptFollowSnap({
    messages,
    running: true,
    quoteOpen,
    following,
    snapToEnd,
    scrollRef,
    size,
    sends,
    press,
  });
  return <div ref={scrollRef} />;
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let resize: () => void;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {
        resize();
      }
      disconnect() {}
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("holds the transcript while a quote is open and follows again when the quote closes", async () => {
  const snapToEnd = vi.fn();
  await act(async () =>
    root.render(<Harness messages="a" quoteOpen={false} snapToEnd={snapToEnd} />),
  );
  expect(snapToEnd).toHaveBeenCalledTimes(1);

  await act(async () =>
    root.render(<Harness messages="b" quoteOpen={true} snapToEnd={snapToEnd} />),
  );
  expect(snapToEnd).toHaveBeenCalledTimes(1);

  await act(async () =>
    root.render(<Harness messages="b" quoteOpen={false} snapToEnd={snapToEnd} />),
  );
  expect(snapToEnd).toHaveBeenCalledTimes(2);
});

it("keeps the latest message in view when the transcript changes its size", async () => {
  const snapToEnd = vi.fn();
  await act(async () =>
    root.render(<Harness messages="a" quoteOpen={false} snapToEnd={snapToEnd} />),
  );
  expect(snapToEnd).toHaveBeenCalledTimes(1);
  resize();
  expect(snapToEnd).toHaveBeenCalledTimes(2);

  await act(async () => root.render(<Harness messages="a" quoteOpen snapToEnd={snapToEnd} />));
  resize();
  expect(snapToEnd).toHaveBeenCalledTimes(2);
});

it("leaves a reader of older messages alone until they send one", async () => {
  const snapToEnd = vi.fn();
  const props = { quoteOpen: false, follows: false, snapToEnd };
  await act(async () => root.render(<Harness messages="a" {...props} />));
  resize();
  await act(async () => root.render(<Harness messages="b" {...props} />));
  expect(snapToEnd).not.toHaveBeenCalled();

  await act(async () => root.render(<Harness messages="b" sends={1} {...props} />));
  expect(snapToEnd).toHaveBeenCalledTimes(1);
});

it("does not take an answer that arrives during a press for something the reader opened", async () => {
  const props = { quoteOpen: false, follows: false, snapToEnd: vi.fn() };
  const press: { current: ReturnType<typeof transcriptPress> | null } = { current: null };
  await act(async () => root.render(<Harness messages="a" press={press} {...props} />));
  const element = container.firstElementChild as HTMLDivElement;
  let height = 1_000;
  Object.defineProperty(element, "scrollHeight", { get: () => height });
  press.current = transcriptPress(element, true);

  height = 1_300;
  await act(async () => root.render(<Harness messages="b" press={press} {...props} />));
  expect(press.current.grewMeanwhile).toBe(true);
  expect(transcriptFollowsAfterPress(press.current, element, false)).toBe(true);
  // The browser may move the position down together with the height. The reader moves it up.
  const { scrollTop } = press.current;
  element.scrollTop = scrollTop + 18;
  expect(transcriptFollowsAfterPress(press.current, element, false)).toBe(true);
  press.current.scrollTop = scrollTop + 19;
  expect(transcriptFollowsAfterPress(press.current, element, false)).toBe(false);
  press.current.scrollTop = scrollTop;

  // What the click itself opened still counts, also when a message arrives right after it.
  press.current.released = true;
  height = 1_600;
  await act(async () => root.render(<Harness messages="c" press={press} {...props} />));
  expect(transcriptFollowsAfterPress(press.current, element, false)).toBe(false);
});
