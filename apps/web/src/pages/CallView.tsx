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
  const spokenMessage = useRef<string | null>(null);
  const narrated = useRef(new Set<string>());
  /** True from the moment something is given to the voice until it has been said. */
  const voiceBusy = useRef(false);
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
    if (phaseRef.current === "speaking") void withSpeaker((speaker) => speaker.stop());
    else dictation.stop("cancel");
    void listen();
  }

  function say(text: string, messageId: string) {
    voiceBusy.current = true;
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

  function afterSpeech() {
    voiceBusy.current = false;
    setCaption("");
    // What was said may only have been a step. The answer still follows while the bot works.
    if (runActive(snapshotRef.current)) setCallPhase("thinking");
    else void listen();
  }

  async function listen() {
    if (closing.current) return;
    voiceBusy.current = false;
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
    if (closing.current || !text.trim()) {
      void listen();
      return;
    }
    dictation.stop("submit");
    setError(null);
    const current = snapshotRef.current;
    // Only what the bot says from now on is an answer. The chat may hold older replies.
    spokenMessage.current = lastReply(current)?.id ?? null;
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
    spokenMessage.current = null;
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
    if (closing.current || phaseRef.current === "listening") return;
    const messages = snapshot?.messages ?? [];
    const lastBot = lastReply(snapshot);
    const active = runActive(snapshot);
    if (active) sawRun.current = true;
    if (lastBot && lastBot.id !== spokenMessage.current) {
      const text = speechFromBlocks(lastBot.blocks);
      const ask = lastBot.blocks.find(
        (block) => block.kind === "ask" && block.status !== "answered",
      );
      const secretAsk = ask && isSecretAskBlock(ask);
      if (text) {
        spokenMessage.current = lastBot.id;
        dictation.stop("cancel");
        const prompt = secretAsk ? secretPromptRef.current : ask ? askPromptRef.current : null;
        say(prompt ? `${text}. ${prompt}` : text, lastBot.id);
        return;
      }
      if (!active) {
        spokenMessage.current = lastBot.id;
        void listen();
        return;
      }
    }
    const run = snapshot?.run;
    if (!active) {
      // The run ended without a word, for example because it failed.
      const ended = sawRun.current || (run && run.id !== runBefore.current);
      // A waiting run has a question, which comes as a message of its own.
      const asks = run?.status === "waiting_input";
      if (ended && !asks && !voiceBusy.current) void listen();
      return;
    }
    // A step is never worth cutting off what is being said.
    if (run && !voiceBusy.current) {
      const phrases: string[] = [];
      let lastKey = "";
      for (const message of messages) {
        if (message.runId !== run.id) continue;
        for (const block of message.blocks) {
          // Other progress is the reply itself while it is being written.
          const step = block.kind === "progress" && block.activity === true;
          if (!step && block.kind !== "subagent") continue;
          const key = `${message.id}:${block.kind}:${block.kind === "subagent" ? block.status : block.text}`;
          if (narrated.current.has(key)) continue;
          const phrase =
            block.kind === "subagent"
              ? narrateTool("run_subagent")
              : speakableProgress(block.text);
          if (!phrase) continue;
          narrated.current.add(key);
          phrases.push(phrase);
          lastKey = key;
        }
      }
      if (phrases.length) {
        say(phrases.join(". "), `narrate:${lastKey}`);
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

/** The bot's last finished message. A reply that is still being written is not one yet. */
function lastReply(snapshot: ThreadSnapshot | null): ThreadMessage | undefined {
  return snapshot?.messages.findLast(
    (message) => message.role === "bot" && isDurableMessage(message),
  );
}

function speakableProgress(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return null;
  // One word is the name of a tool.
  return /\s/.test(trimmed) ? trimmed : narrateTool(trimmed);
}
