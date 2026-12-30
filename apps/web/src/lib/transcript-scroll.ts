import type { RefObject } from "react";
import { useEffect, useLayoutEffect, useRef } from "react";

export function transcriptIsNearEnd(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

export function transcriptCanSnapAfterFrame(
  element: Pick<HTMLElement, "scrollTop"> | null,
  queuedElement: Pick<HTMLElement, "scrollTop">,
  queuedScrollTop: number,
): boolean {
  return element === queuedElement && queuedElement.scrollTop === queuedScrollTop;
}

export function transcriptMovedDown(previousScrollTop: number | null, scrollTop: number): boolean {
  return previousScrollTop !== null && scrollTop >= previousScrollTop;
}

export function transcriptSize(element: Pick<HTMLElement, "clientWidth" | "clientHeight">): string {
  return `${element.clientWidth}x${element.clientHeight}`;
}

type PressedTranscript = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientWidth">;

/** A press at the very end counts as following: the last one may have stopped it by selecting text. */
export function transcriptPress(
  element: PressedTranscript & Pick<HTMLElement, "clientHeight">,
  following: boolean,
) {
  const { scrollTop, scrollHeight, clientWidth, clientHeight } = element;
  const atEnd = scrollHeight - scrollTop - clientHeight < 3;
  return {
    scrollTop,
    scrollHeight,
    clientWidth,
    following: following || atEnd,
    /** Whether the messages grew since then. */
    grewMeanwhile: false,
    /** Whether the button is up again. What grows from then on may be what the click opened. */
    released: false,
  };
}

/**
 * A press pauses follow-to-end, because it can be the start of a drag. A plain click gives it
 * back, unless it opened something long that the reader now wants to look at. A press that
 * selected text does not, because the next message would move that text away. An answer that
 * arrives during the press is not something the reader opened: `useTranscriptFollowSnap` takes
 * its height out of the comparison.
 */
export function transcriptFollowsAfterPress(
  press: ReturnType<typeof transcriptPress>,
  element: PressedTranscript,
  selectedText: boolean,
): boolean {
  return (
    press.following &&
    !selectedText &&
    // The browser itself moves the position down when something above it grows.
    element.scrollTop >= press.scrollTop &&
    (element.clientWidth !== press.clientWidth || element.scrollHeight - press.scrollHeight < 80)
  );
}

/**
 * Follow-to-end yields while a quote selection is open: snapping would drag
 * the selected text (and the floating Quote action) away from the reader.
 */
export function transcriptSnapFollows(following: boolean, quoteSelectionOpen: boolean): boolean {
  return following && !quoteSelectionOpen;
}

/**
 * Follow-to-end while the reader is at the latest message, except while a
 * quote selection is open. `quoteOpen` is a dependency so closing the quote
 * snaps again even when the messages have not changed. A panel, a taller
 * composer or a phone keyboard changes the size of the transcript, which must
 * not hide the latest message either. `sends` counts the reader's own
 * messages: sending one always goes to the end.
 */
export function useTranscriptFollowSnap({
  messages,
  running,
  quoteOpen,
  following,
  snapToEnd,
  scrollRef,
  size,
  sends,
  press,
}: {
  messages: unknown;
  running: boolean;
  quoteOpen: boolean;
  following: { readonly current: boolean };
  snapToEnd: () => void;
  scrollRef: RefObject<HTMLElement | null>;
  /** The size that the last scroll position belongs to. */
  size: { current: string | null };
  sends: number;
  /** The last press on the transcript, which pauses following until it is over. */
  press: { readonly current: ReturnType<typeof transcriptPress> | null };
}): void {
  const seenSends = useRef(sends);
  useLayoutEffect(() => {
    if (transcriptSnapFollows(following.current, quoteOpen)) snapToEnd();
  }, [messages, running, quoteOpen, following, snapToEnd]);
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!press.current || press.current.released || !element) return;
    press.current.grewMeanwhile ||= element.scrollHeight > press.current.scrollHeight;
    press.current.scrollHeight = element.scrollHeight;
  }, [messages, running, press, scrollRef]);
  useLayoutEffect(() => {
    if (seenSends.current === sends) return;
    seenSends.current = sends;
    snapToEnd();
  }, [sends, snapToEnd]);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    let measured = false;
    const observer = new ResizeObserver(() => {
      size.current = transcriptSize(element);
      // The first call only reports the size that is already there.
      if (measured && transcriptSnapFollows(following.current, quoteOpen)) snapToEnd();
      measured = true;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, size, quoteOpen, following, snapToEnd]);
}
