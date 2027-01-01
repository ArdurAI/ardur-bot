import type { ThreadMessage, ThreadSnapshot } from "@ardurbot/contracts";
import {
  isDurableMessage,
  isSecretAskBlock,
  narrateTool,
  speechFromBlocks,
  spokenDecision,
} from "@ardurbot/core";
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle } from "@ardurbot/ui-web";
import { Trans, useLingui } from "@lingui/react/macro";
import { useEffect, useRef, useState } from "react";
import { dictation } from "../lib/dictation";
import { errorMessage } from "../lib/orpc-action-message";
import { withSpeaker } from "../lib/tts-lazy";

type Phase = "listening" | "thinking" | "speaking";

export function CallView({
  botId,
  botName,
  transcribe,
  snapshot,
  onSend,
  onFollowUp,
  onAnswer,
  onClose,
}: {
  botId: string;
  botName: string;
  transcribe: boolean;
  snapshot: ThreadSnapshot | null;
  onSend: (text: string) => Promise<void>;
  onFollowUp: (text: string) => Promise<void>;
  onAnswer: (message: ThreadMessage, text: string) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [phase, setPhase] = useState<Phase>("listening");
  const [caption, setCaption] = useState("");
  const [heard, setHeard] = useState("");
  const [error, setError] = useState<string | null>(null);
  const phaseRef = useRef<Phase>("listening");
  /** The bot's messages that were there when the person spoke, and those read since. */
  const known = useRef<Set<string> | null>(null);
  const firstKnown = useRef<string | undefined>(undefined);
  const narrated = useRef(new Set<string>());
  /** What was given to the voice and is not said yet. */
  const voice = useRef<"step" | "answer" | null>(null);
  /** The run before the person spoke, and whether a run was seen at work since. */
  const runBefore = useRef<string | undefined>(undefined);
  const sawRun = useRef(false);
  const closing = useRef(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const askPromptRef = useRef(t`Say yes or no, or answer in a sentence.`);
  askPromptRef.current = t`Say yes or no, or answer in a sentence.`;
  const secretPromptRef = useRef(t`Hang up first, then enter the code on screen.`);
  secretPromptRef.current = t`Hang up first, then enter the code on screen.`;

  function setCallPhase(next: Phase) {
    phaseRef.current = next;
    setPhase(next);
  }

  function hangUp() {
    closing.current = true;
    dictation.stop("cancel");
    void withSpeaker((speaker) => speaker.stop());
    onClose();
  }

  function interrupt() {
    setCaption("");
    // The person does not want to hear what is here. What comes later is still read.
    skipToNow();
    if (phaseRef.current === "speaking") void withSpeaker((speaker) => speaker.stop());
    else dictation.stop("cancel");
    void listen();
  }

  function say(kind: "step" | "answer", text: string, messageId: string) {
    voice.current = kind;
    void withSpeaker(
      (speaker) => speaker.speak(text, { botId, messageId }),
      (error) => {
        if (closing.current) return;
        console.error(error);
        setError(t`Voice failed`);
        afterSpeech();
      },
    );
  }

  /** From now on only what the bot says next is news. The chat may hold older replies. */
  function skipToNow() {
    const current = snapshotRef.current;
    if (!current) return;
    const ids = replies(current).map(({ id }) => id);
    known.current = new Set(ids);
    firstKnown.current = ids[0];
  }

  /**
   * Reads the next message that came after the person spoke. It need not be the last one: a
   * reply keeps the place where its text began, above a card that was saved later.
   */
  function readNext(): boolean {
    if (!known.current) skipToNow();
    if (!known.current || voice.current === "answer" || dictation.hearsSpeech) return false;
    const messages = replies(snapshotRef.current);
    // An older page of the chat may have been loaded above it since.
    const start = messages.findIndex(({ id }) => id === firstKnown.current);
    for (const message of messages.slice(Math.max(start, 0))) {
      if (known.current.has(message.id)) continue;
      known.current.add(message.id);
      const text = speechFromBlocks(message.blocks);
      if (!text) continue;
      const ask = message.blocks.find(
        (block) => block.kind === "ask" && block.status !== "answered",
      );
      const secret = ask && isSecretAskBlock(ask);
      const prompt = secret ? secretPromptRef.current : ask ? askPromptRef.current : null;
      dictation.stop("cancel");
      setCallPhase("thinking");
      say("answer", prompt ? `${text}. ${prompt}` : text, message.id);
      return true;
    }
    return false;
  }

  function afterSpeech() {
    if (closing.current) return;
    voice.current = null;
    setCaption("");
    if (readNext()) return;
    // What was said may only have been a step. The answer still follows while the bot works.
    if (runActive(snapshotRef.current)) setCallPhase("thinking");
    else void listen();
  }

  async function listen() {
    if (closing.current) return;
    voice.current = null;
    if (pendingSecretAsk(snapshotRef.current)) {
      dictation.stop("cancel");
      setCallPhase("listening");
      setHeard("");
      return;
    }
    setCallPhase("listening");
    void withSpeaker((speaker) => speaker.stop());
    setHeard("");
    try {
      await dictation.listen({
        mode: "endpoint",
        transcribe,
        onFinal: (text) => void handleTranscript(text),
      });
    } catch (err) {
      setError(errorMessage(err, t`Microphone failed`));
    }
  }

  async function handleTranscript(text: string) {
    if (closing.current) return;
    if (!text.trim()) {
      // A reply may have come while the microphone heard only noise.
      if (!readNext()) void listen();
      return;
    }
    dictation.stop("submit");
    setError(null);
    const current = snapshotRef.current;
    skipToNow();
    runBefore.current = current?.run?.id;
    sawRun.current = false;
    if (pendingSecretAsk(current)) {
      setHeard("");
      setCaption("");
      setError(t`Hang up, then enter the code on screen.`);
      return;
    }
    setHeard(text);
    setCallPhase("thinking");
    const askId = latestAskId(current);
    const askMessage = current?.messages.find((message) => message.id === askId);
    try {
      if (askMessage) {
        const decision = spokenDecision(text);
        await onAnswer(askMessage, decision ?? text);
      } else if (runActive(current)) {
        await onFollowUp(text);
      } else {
        await onSend(text);
      }
    } catch (err) {
      setError(errorMessage(err, t`Could not send that`));
      void listen();
    }
  }

  useEffect(() => {
    closing.current = false;
    known.current = null;
    narrated.current.clear();
    let unsubSpeech: (() => void) | undefined;
    let cancelled = false;
    // A call needs voice immediately, so the speaker module loads here on first use.
    void withSpeaker(
      (speaker) => {
        if (cancelled) return;
        unsubSpeech = speaker.subscribe((state) => {
          if (state.status === "speaking") {
            setCallPhase("speaking");
            setCaption(state.caption ?? "");
          } else if (state.status === "idle" && phaseRef.current !== "listening") {
            afterSpeech();
          }
          if (state.error) setError(state.error);
        });
      },
      (error) => {
        if (cancelled) return;
        console.error(error);
        setError(t`Voice failed`);
      },
    );
    const unsubDictation = dictation.subscribe((state) => {
      if (state.status === "listening") {
        setHeard(pendingSecretAsk(snapshotRef.current) ? "" : state.transcript);
      }
      if (state.error) setError(state.error);
    });
    void listen();
    return () => {
      closing.current = true;
      cancelled = true;
      unsubSpeech?.();
      unsubDictation();
      dictation.stop("cancel");
      void withSpeaker((speaker) => speaker.stop());
    };
  }, [botId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        hangUp();
      }
      if (event.key === " " && phaseRef.current !== "listening") {
        event.preventDefault();
        interrupt();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (closing.current) return;
    const active = runActive(snapshot);
    if (active) sawRun.current = true;
    if (readNext() || phaseRef.current === "listening") return;
    const run = snapshot?.run;
    if (!active) {
      // The run ended without a word, for example because it failed.
      const ended = sawRun.current || (run && run.id !== runBefore.current);
      if (ended && !voice.current) void listen();
      return;
    }
    // A step is never worth cutting off what is being said.
    if (run && !voice.current) {
      const phrases: string[] = [];
      let lastKey = "";
      for (const message of snapshot?.messages ?? []) {
        if (message.runId !== run.id) continue;
        for (const block of message.blocks) {
          // Other progress is the reply itself while it is being written.
          const step = block.kind === "progress" && block.activity === true;
          if (!step && block.kind !== "subagent") continue;
          const key = `${message.id}:${block.kind}:${block.kind === "subagent" ? block.status : block.text}`;
          if (narrated.current.has(key)) continue;
          const phrase =
            block.kind === "subagent" ? narrateTool("run_subagent") : speakableProgress(block.text);
          if (!phrase) continue;
          narrated.current.add(key);
          phrases.push(phrase);
          lastKey = key;
        }
      }
      if (phrases.length) {
        say("step", phrases.join(". "), `narrate:${lastKey}`);
      }
    }
  }, [snapshot, botId]);

  useEffect(() => {
    if (!pendingSecretAsk(snapshot)) return;
    dictation.stop("cancel");
    setHeard("");
  }, [snapshot]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) hangUp();
      }}
    >
      <DialogContent
        data-testid="call-view"
        showCloseButton={false}
        className="max-w-[420px] rounded-3xl p-6 text-center sm:max-w-[420px]"
      >
        <DialogHeader className="items-center gap-2">
          <div className="text-[13px] uppercase tracking-[0.12em] text-muted-foreground">
            <Trans>Call</Trans>
          </div>
          <DialogTitle className="text-[22px]">{botName}</DialogTitle>
        </DialogHeader>
        <div className="mt-1 text-[15px] text-foreground/75">
          {phase === "listening" ? (
            <Trans>Listening…</Trans>
          ) : phase === "speaking" ? (
            <Trans>Speaking…</Trans>
          ) : (
            <Trans>Working…</Trans>
          )}
        </div>
        <p className="min-h-[3.2em] text-[14.5px] leading-[1.5] text-muted-foreground">
          {phase === "listening" ? heard || t`Say something. Silence sends it.` : caption}
        </p>
        {error ? (
          <p role="alert" className="text-[13px] text-destructive">
            {error}
          </p>
        ) : null}
        <div className="mt-2 flex justify-center gap-3">
          <Button variant="outline" className="rounded-full" onClick={interrupt}>
            <Trans>Interrupt</Trans>
          </Button>
          <Button variant="destructive" className="rounded-full" onClick={hangUp}>
            <Trans>Hang up</Trans>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          <Trans>Space interrupts · Esc hangs up</Trans>
        </p>
      </DialogContent>
    </Dialog>
  );
}

function pendingSecretAsk(snapshot: ThreadSnapshot | null) {
  const askId = latestAskId(snapshot);
  const askMessage = snapshot?.messages.find((message) => message.id === askId);
  return askMessage?.blocks.some(
    (block) => block.kind === "ask" && isSecretAskBlock(block) && block.status !== "answered",
  );
}

function latestAskId(snapshot: ThreadSnapshot | null): string | null {
  if (snapshot?.run?.status !== "waiting_input") return null;
  for (let index = snapshot.messages.length - 1; index >= 0; index -= 1) {
    const message = snapshot.messages[index];
    if (message?.runId !== snapshot.run.id) continue;
    if (message.blocks.some((block) => block.kind === "ask" && block.status !== "answered")) {
      return message.id;
    }
  }
  return null;
}

function runActive(snapshot: ThreadSnapshot | null): boolean {
  const status = snapshot?.run?.status;
  return status === "running" || status === "queued" || status === "leased";
}

/** The bot's finished messages. A reply that is still being written is not one yet. */
function replies(snapshot: ThreadSnapshot | null): ThreadMessage[] {
  const messages = snapshot?.messages ?? [];
  return messages.filter((message) => message.role === "bot" && isDurableMessage(message));
}

function speakableProgress(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return null;
  // One word is the name of a tool.
  return /\s/.test(trimmed) ? trimmed : narrateTool(trimmed);
}
