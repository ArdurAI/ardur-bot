// @vitest-environment jsdom
import type { ThreadSnapshot } from "@ardurbot/contracts";
import { RESTART_ACTION_MESSAGE } from "@ardurbot/core";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakeDictation = vi.hoisted(() => ({
  hearsSpeech: false,
  listen: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn(),
  subscribe: vi
    .fn()
    .mockImplementation(
      (fn: (state: { status: string; transcript: string; error?: string }) => void) => {
        fn({ status: "listening", transcript: "" });
        return () => {};
      },
    ),
}));

const fakeTtsLazy = vi.hoisted(() => ({
  withSpeaker: vi.fn(),
}));

vi.mock("../lib/dictation", () => ({
  dictation: fakeDictation,
}));

vi.mock("../lib/tts-lazy", () => ({
  withSpeaker: fakeTtsLazy.withSpeaker,
}));

vi.mock("@lingui/core/macro", () => ({
  t: (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
}));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@ardurbot/ui-web", () => ({
  Button: (props: any) => <button {...props} />,
  Dialog: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children, showCloseButton: _showCloseButton, ...props }: any) => (
    <div {...props}>{children}</div>
  ),
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}));

import { CallView } from "./CallView";

describe("CallView", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("returns to listening and reports error when TTS chunk loader fails", async () => {
    let shouldFail = false;
    fakeTtsLazy.withSpeaker.mockImplementation(
      (action: (speaker: any) => void, onError?: (error: unknown) => void) => {
        if (shouldFail) {
          onError?.(new Error("Failed to load chunk for voice playback"));
        } else {
          action({
            subscribe: vi.fn().mockReturnValue(() => {}),
            speak: vi.fn().mockResolvedValue(undefined),
            stop: vi.fn(),
          });
        }
      },
    );

    const onSend = vi.fn().mockResolvedValue(undefined);
    const initialSnapshot: ThreadSnapshot = {
      messages: [],
      run: null,
    } as unknown as ThreadSnapshot;

    await act(async () => {
      root.render(
        <CallView
          botId="bot-1"
          botName="Test Bot"
          transcribe={false}
          snapshot={initialSnapshot}
          onSend={onSend}
          onFollowUp={vi.fn()}
          onAnswer={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Listening…");
    expect(fakeDictation.listen).toHaveBeenCalledOnce();

    // User speaks, transitioning call phase from listening to thinking.
    const listenOptions = fakeDictation.listen.mock.calls[0]?.[0];
    await act(async () => {
      listenOptions.onFinal("What is the capital of France?");
    });

    expect(container.textContent).toContain("Working…");
    expect(onSend).toHaveBeenCalledWith("What is the capital of France?");

    // Now bot response arrives while in thinking, and voice chunk loader fails.
    shouldFail = true;
    fakeDictation.listen.mockClear();

    const botSnapshot: ThreadSnapshot = {
      messages: [
        {
          id: "bot-msg-1",
          role: "bot",
          blocks: [{ kind: "text", text: "The capital of France is Paris." }],
          createdAt: new Date().toISOString(),
        },
      ],
      run: null,
    } as unknown as ThreadSnapshot;

    await act(async () => {
      root.render(
        <CallView
          botId="bot-1"
          botName="Test Bot"
          transcribe={false}
          snapshot={botSnapshot}
          onSend={onSend}
          onFollowUp={vi.fn()}
          onAnswer={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    // The call must leave the speaking/thinking path and return to listening.
    expect(container.textContent).toContain("Listening…");
    expect(fakeDictation.listen).toHaveBeenCalledOnce();

    // It must report the failure with a plain sentence instead of raw error details.
    expect(container.textContent).toContain("Voice failed");
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Failed to load chunk for voice playback" }),
    );
  });

  it("lets Space press the button that has the focus", async () => {
    const stop = vi.fn();
    fakeTtsLazy.withSpeaker.mockImplementation((action: (speaker: any) => void) =>
      action({ subscribe: () => () => {}, speak: vi.fn().mockResolvedValue(undefined), stop }),
    );
    await act(async () => {
      root.render(
        <CallView
          botId="bot-1"
          botName="Test Bot"
          transcribe={false}
          snapshot={{ messages: [], run: null } as unknown as ThreadSnapshot}
          onSend={() => new Promise(() => {})}
          onFollowUp={vi.fn()}
          onAnswer={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    await act(async () => fakeDictation.listen.mock.calls[0]?.[0].onFinal("Make tea"));
    expect(container.textContent).toContain("Working…");
    const space = async (target: Element) => {
      const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      await act(async () => target.dispatchEvent(event));
      return event.defaultPrevented;
    };
    const hangUp = [...container.querySelectorAll("button")].at(-1)!;
    expect(hangUp.textContent).toBe("Hang up");
    expect(await space(hangUp)).toBe(false);
    expect(container.textContent).toContain("Working…");
    expect(await space(container)).toBe(true);
    expect(container.textContent).toContain("Listening…");
  });

  it("clears an interrupted spoken caption before the next request is working", async () => {
    let onSpeech: ((state: { status: string; caption?: string }) => void) | undefined;
    const speaker = {
      subscribe: vi.fn((callback: typeof onSpeech) => {
        onSpeech = callback;
        return () => {};
      }),
      stop: vi.fn(() => onSpeech?.({ status: "idle" })),
    };
    fakeTtsLazy.withSpeaker.mockImplementation((action: (speaker: any) => void) =>
      Promise.resolve().then(() => action(speaker)),
    );
    await act(async () =>
      root.render(
        <CallView
          botId="bot-1"
          botName="Test Bot"
          transcribe={false}
          snapshot={{ messages: [], run: null } as unknown as ThreadSnapshot}
          onSend={vi.fn(async () => {})}
          onFollowUp={vi.fn(async () => {})}
          onAnswer={vi.fn(async () => {})}
          onClose={vi.fn()}
        />,
      ),
    );
    await act(async () => onSpeech?.({ status: "speaking", caption: "Interrupted sentence" }));
    expect(container.textContent).toContain("Interrupted sentence");
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click();
    });
    const latestListen = fakeDictation.listen.mock.calls.at(-1)?.[0];
    await act(async () => latestListen.onFinal("New request"));
    expect(container.textContent).toContain("Working…");
    expect(container.textContent).not.toContain("Interrupted sentence");
  });

  describe("in a chat that already has a reply", () => {
    const old = { id: "old", role: "bot", runId: "r0", blocks: [{ kind: "text", text: "Old." }] };
    const answer = { ...old, id: "new", runId: "r1", blocks: [{ kind: "text", text: "New." }] };
    const live = (block: object) => ({ ...old, id: "progress:r1", runId: "r1", blocks: [block] });
    const before = { messages: [old], run: { id: "r0", status: "completed" } };
    const working = (...messages: object[]) => ({
      messages: [old, ...messages],
      run: { id: "r1", status: "running" },
    });

    async function startCall() {
      let onSpeech: (state: { status: string; caption?: string }) => void = () => {};
      const spoken: string[] = [];
      const answers: string[] = [];
      const sent: string[] = [];
      const speaker = {
        subscribe: (callback: typeof onSpeech) => {
          onSpeech = callback;
          return () => {};
        },
        stop: () => onSpeech({ status: "idle" }),
        speak: (text: string) => {
          spoken.push(text);
          onSpeech({ status: "preparing" });
          onSpeech({ status: "speaking", caption: text });
        },
      };
      fakeTtsLazy.withSpeaker.mockImplementation(async (action: (speaker: any) => void) =>
        action(speaker),
      );
      const show = (snapshot: object) =>
        act(async () =>
          root.render(
            <CallView
              botId="bot-1"
              botName="Test Bot"
              transcribe={false}
              snapshot={snapshot as ThreadSnapshot}
              onSend={async (text) => {
                sent.push(text);
              }}
              onFollowUp={async () => {}}
              onAnswer={async (_message, text) => {
                answers.push(text);
              }}
              onClose={() => {}}
            />,
          ),
        );
      await show(before);
      await act(async () => fakeDictation.listen.mock.calls.at(-1)?.[0].onFinal("Hello"));
      fakeDictation.listen.mockClear();
      const press = (label: string) =>
        act(async () => {
          const buttons = [...container.querySelectorAll("button")];
          buttons.find((button) => button.textContent === label)!.click();
        });
      const finishSpeaking = () => act(async () => onSpeech({ status: "idle" }));
      const say = (text: string) =>
        act(async () => fakeDictation.listen.mock.calls.at(-1)?.[0].onFinal(text));
      return { show, spoken, answers, sent, press, say, finishSpeaking };
    }

    it("reads the steps and then the new answer, never the old one or a half-written one", async () => {
      const call = await startCall();
      await call.show({ ...before, messages: [old, { id: "me", role: "user", blocks: [] }] });
      await call.show(working(live({ kind: "progress", text: "Ne", streaming: true })));
      expect(call.spoken).toEqual([]);

      await call.show(working(live({ kind: "progress", text: "Opening a page", activity: true })));
      expect(call.spoken).toEqual(["Opening a page"]);
      await call.finishSpeaking();
      expect(container.textContent).toContain("Working…");
      expect(fakeDictation.listen).not.toHaveBeenCalled();

      await call.show(working(answer));
      await call.show({ messages: [old, answer], run: { id: "r1", status: "completed" } });
      expect(call.spoken).toEqual(["Opening a page", "New."]);
      expect(fakeDictation.listen).not.toHaveBeenCalled();
      await call.finishSpeaking();
      expect(container.textContent).toContain("Listening…");
      expect(fakeDictation.listen).toHaveBeenCalledOnce();
    });

    it.each([
      ["an answer", answer, "New."],
      [
        "a question",
        { ...answer, blocks: [{ kind: "ask", askId: "a", text: "Which tea?" }] },
        "Which tea? Say yes or no, or answer in a sentence.",
      ],
    ])("reads %s that lands above a card", async (_name, message, words) => {
      const call = await startCall();
      const card = { ...answer, id: "card", blocks: [{ kind: "chart", title: "Tea", series: [] }] };
      await call.show(working(card));
      await call.show(working(message, card));
      const status = message === answer ? "completed" : "waiting_input";
      await call.show({ messages: [old, message, card], run: { id: "r1", status } });
      expect(call.spoken).toEqual([words]);
      await call.finishSpeaking();
      expect(call.spoken).toEqual([words]);
      expect(container.textContent).toContain("Listening…");
    });

    it("reads two messages one after the other, and one that comes while it listens", async () => {
      const call = await startCall();
      const second = { ...answer, id: "second", blocks: [{ kind: "text", text: "Two." }] };
      await call.show({ messages: [old, answer, second], run: null });
      expect(call.spoken).toEqual(["New."]);
      await call.finishSpeaking();
      expect(call.spoken).toEqual(["New.", "Two."]);
      await call.finishSpeaking();
      expect(container.textContent).toContain("Listening…");

      const late = { ...answer, id: "late", blocks: [{ kind: "text", text: "Late." }] };
      const all = { messages: [old, answer, second, late], run: null };
      fakeDictation.hearsSpeech = true;
      await call.show(all);
      expect(call.spoken).toHaveLength(2);
      // It was only a noise.
      fakeDictation.hearsSpeech = false;
      await act(async () => fakeDictation.listen.mock.calls.at(-1)?.[0].onFinal(""));
      expect(call.spoken).toEqual(["New.", "Two.", "Late."]);
    });

    it("still reads an answer that comes after Interrupt, and nothing from an older page", async () => {
      const call = await startCall();
      await call.show(working());
      await call.press("Interrupt");
      expect(container.textContent).toContain("Listening…");
      const older = { ...old, id: "older", blocks: [{ kind: "text", text: "Older." }] };
      await call.show({ messages: [older, old, answer], run: null });
      expect(call.spoken).toEqual(["New."]);
    });

    const asks = (ask: object) => ({
      messages: [old, { ...answer, blocks: [{ kind: "ask", askId: "a", ...ask }] }],
      run: { id: "r1", status: "waiting_input" },
    });

    it("sends the whole answer to a question, and the choice that was named", async () => {
      const call = await startCall();
      await call.show(asks({ text: "Delete both?" }));
      await call.finishSpeaking();
      await call.say("Yes, but not the second one");
      expect(call.answers).toEqual(["Yes, but not the second one"]);

      const actions = [
        { id: "1", label: "Green" },
        { id: "2", label: "Black" },
      ];
      const choice = asks({ text: "Which tea?", actions });
      choice.messages[1] = { ...choice.messages[1]!, id: "choice" };
      await call.show(choice);
      expect(call.spoken.at(-1)).toBe("Which tea? Green, Black");
      await call.finishSpeaking();
      await call.say("Black.");
      expect(call.answers.at(-1)).toBe("2");
    });

    const approval = {
      text: "Run it?",
      approvalEffectId: "effect",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
    };

    it.each([
      ["an approval", approval],
      ["a task to confirm", { text: "Run it?", actions: [{ id: "remote-retry", label: "Go" }] }],
      ["an action that may have happened", { text: RESTART_ACTION_MESSAGE }],
    ])("leaves %s to the screen and does not listen for it", async (_name, ask) => {
      const call = await startCall();
      await call.show(asks(ask));
      expect(call.spoken).toEqual([`${ask.text} Hang up first, then answer on screen.`]);
      await call.finishSpeaking();
      expect(fakeDictation.listen).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Needs you");
      expect(container.textContent).toContain("Hang up first, then answer on screen.");
    });

    it("reads an approval that came while the person spoke, and sends no word to it", async () => {
      const call = await startCall();
      await call.show(working());
      await call.press("Interrupt");
      fakeDictation.hearsSpeech = true;
      fakeDictation.stop.mockImplementationOnce(() => {
        fakeDictation.hearsSpeech = false;
      });
      await call.show(asks(approval));
      expect(call.spoken).toEqual(["Run it? Hang up first, then answer on screen."]);
      await call.finishSpeaking();
      await call.say("Yes");
      expect(call.answers).toEqual([]);
      expect(container.querySelector("[role=alert]")?.textContent).toContain("Hang up first");
    });

    it("goes on when the approval was given somewhere else", async () => {
      const call = await startCall();
      await call.press("Interrupt");
      await call.show(asks(approval));
      await call.finishSpeaking();
      await call.say("Yes");
      expect(container.querySelector("[role=alert]")).not.toBeNull();
      fakeDictation.listen.mockClear();
      const given = asks({ ...approval, status: "answered" });
      await call.show({ ...given, run: { id: "r1", status: "running" } });
      expect(container.textContent).toContain("Working…");
      expect(container.querySelector("[role=alert]")).toBeNull();
      await call.show({ ...given, run: { id: "r1", status: "completed" } });
      expect(container.textContent).toContain("Listening…");
      expect(fakeDictation.listen).toHaveBeenCalledOnce();
    });

    it("says once that the bot needs the person to choose a computer", async () => {
      const call = await startCall();
      await call.show(working());
      const run = { id: "r1", status: "waiting_input", placement: { status: "pending" } };
      await call.show({ messages: [old], run });
      expect(call.spoken).toEqual(["Hang up first, then answer on screen."]);
      await call.finishSpeaking();
      await call.show({ messages: [old], run });
      expect(call.spoken).toHaveLength(1);
      expect(container.textContent).toContain("Needs you");
      expect(fakeDictation.listen).not.toHaveBeenCalled();
    });

    it("still listens while the bot waits for the person at its screen", async () => {
      const call = await startCall();
      const block = { kind: "computer", state: "Needs you", text: "Please sign in." };
      const needed = { ...answer, blocks: [block] };
      await call.show(working(needed));
      await call.show({ messages: [old, needed], run: { id: "r1", status: "waiting_takeover" } });
      const hint = "Hang up first to use its screen, or say what to do instead.";
      expect(call.spoken).toEqual([`Please sign in. ${hint}`]);
      await call.finishSpeaking();
      expect(container.textContent).toContain("Listening…");
      await call.say("Skip that");
      expect(call.sent.at(-1)).toBe("Skip that");
    });

    it("says nothing more after hanging up", async () => {
      const call = await startCall();
      await call.show({ messages: [old, answer, { ...answer, id: "second" }], run: null });
      await call.press("Hang up");
      expect(call.spoken).toEqual(["New."]);
    });

    it("listens again when the bot stops without an answer", async () => {
      const call = await startCall();
      await call.show(working());
      expect(container.textContent).toContain("Working…");
      await call.show({ messages: [old], run: null });
      expect(call.spoken).toEqual([]);
      expect(container.textContent).toContain("Listening…");
      expect(fakeDictation.listen).toHaveBeenCalledOnce();
    });
  });

  it("does not restart dictation when a pending request fails after unmount", async () => {
    let rejectSend: ((error: Error) => void) | undefined;
    fakeTtsLazy.withSpeaker.mockImplementation(async () => {});
    await act(async () =>
      root.render(
        <CallView
          botId="bot-1"
          botName="Test Bot"
          transcribe={false}
          snapshot={{ messages: [], run: { status: "running" } } as unknown as ThreadSnapshot}
          onSend={vi.fn(async () => {})}
          onFollowUp={vi.fn(() => new Promise<void>((_, reject) => (rejectSend = reject)))}
          onAnswer={vi.fn(async () => {})}
          onClose={vi.fn()}
        />,
      ),
    );
    const firstListen = fakeDictation.listen.mock.calls[0]?.[0];
    await act(async () => firstListen.onFinal("Follow up"));
    await act(async () => root.render(null));
    const countAfterUnmount = fakeDictation.listen.mock.calls.length;
    await act(async () => rejectSend?.(new Error("Send failed")));
    expect(fakeDictation.listen).toHaveBeenCalledTimes(countAfterUnmount);
  });
});
