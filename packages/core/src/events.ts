import type { MessageBlock, ThreadMessage } from "@ardurbot/contracts";
import { cloudAgentBlockFromPayload } from "./cloud-agent.js";

export function projectMessages(
  events: Array<{
    seq: number;
    type: string;
    payload: unknown;
    runId?: string | null;
    createdAt: Date | string;
    id: string;
    threadId: string;
    botId?: string | null;
  }>,
): ThreadMessage[] {
  const messages: ThreadMessage[] = [];
  type LiveProjection = {
    blocks: MessageBlock[];
    meta: {
      id: string;
      threadId: string;
      seq: number;
      botId?: string;
      runId?: string;
      createdAt: string;
    };
  };
  const liveById = new Map<string, LiveProjection>();
  const liveSubagents = new Map<string, ThreadMessage>();
  const durableSubagents = new Set<string>();
  const liveProjection = (event: (typeof events)[number], createdAt: string): LiveProjection => {
    const id = progressMessageId(event);
    const existing = liveById.get(id);
    if (existing) return existing;
    const projection: LiveProjection = {
      blocks: [],
      meta: {
        id,
        threadId: event.threadId,
        seq: event.seq,
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        createdAt,
      },
    };
    liveById.set(id, projection);
    return projection;
  };
  const clearLive = (event: (typeof events)[number]) => {
    if (event.runId) liveById.delete(progressMessageId(event));
    else liveById.clear();
  };
  for (const event of events) {
    const payload = asRecord(event.payload);
    const createdAt =
      typeof event.createdAt === "string" ? event.createdAt : event.createdAt.toISOString();
    if (event.type === "thread.message.created") {
      clearLive(event);
      const role = (payload.role as ThreadMessage["role"]) ?? "bot";
      const blocks = (payload.blocks as MessageBlock[]) ?? [];
      for (const block of blocks) {
        if (block.kind === "subagent") {
          durableSubagents.add(block.agentId);
          liveSubagents.delete(block.agentId);
        }
      }
      messages.push({
        id: (payload.messageId as string) ?? event.id,
        threadId: event.threadId,
        seq: event.seq,
        role,
        blocks,
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        ...(payload.fromEvent === true ? { fromEvent: true as const } : {}),
        createdAt,
      });
      continue;
    }
    if (event.type === "thread.cloud_agent") {
      const block = cloudAgentBlockFromPayload(payload);
      for (const message of messages) {
        if (message.id === payload.messageId)
          message.blocks = message.blocks.map((old) =>
            old.kind === "cloud_agent" && old.agentId === block.agentId ? block : old,
          );
      }
      continue;
    }
    if (event.type === "thread.progress") {
      const live = liveProjection(event, createdAt);
      live.blocks = reduceLiveMessageBlocks(live.blocks, { type: "progress", payload });
      live.meta = {
        ...live.meta,
        seq: event.seq,
        botId: event.botId ?? undefined,
        createdAt,
      };
      continue;
    }
    if (event.type === "agent.tool.called") {
      const live = liveProjection(event, createdAt);
      live.blocks = reduceLiveMessageBlocks(live.blocks, {
        type: "tool",
        name: String(payload.name ?? ""),
      });
      live.meta = {
        ...live.meta,
        seq: event.seq,
        botId: event.botId ?? undefined,
        createdAt,
      };
      continue;
    }
    if (event.type === "run.waiting_input") {
      // The question is saved together with everything the run did before it.
      clearLive(event);
      continue;
    }
    if (event.type === "thread.cleared") {
      messages.length = 0;
      liveById.clear();
      liveSubagents.clear();
      durableSubagents.clear();
      continue;
    }
    if (event.type === "thread.subagent") {
      const block = subagentBlockFromPayload(payload);
      if (durableSubagents.has(block.agentId)) continue;
      liveSubagents.set(block.agentId, {
        id: `subagent:${block.agentId}`,
        threadId: event.threadId,
        seq: event.seq,
        role: "bot",
        blocks: [block],
        botId: event.botId ?? undefined,
        runId: event.runId ?? undefined,
        createdAt,
      });
      continue;
    }
    if (
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.cancelled"
    ) {
      clearLive(event);
    }
  }
  for (const live of liveSubagents.values()) messages.push(live);
  for (const live of liveById.values()) {
    if (live.blocks.length > 0) {
      messages.push({
        id: live.meta.id,
        threadId: live.meta.threadId,
        seq: live.meta.seq,
        role: "bot",
        blocks: live.blocks,
        botId: live.meta.botId,
        runId: live.meta.runId,
        createdAt: live.meta.createdAt,
      });
    }
  }
  return messages;
}

export function progressMessageId(event: { runId?: string | null; id?: string }): string {
  return `progress:${event.runId ?? event.id ?? "live"}`;
}

export function isRunTerminalEvent(event: { type: string }): boolean {
  return (
    event.type === "run.completed" || event.type === "run.failed" || event.type === "run.cancelled"
  );
}

const RUN_FAILURE_ERROR_MAX = 300;

/** Reason a run failed, clamped for display, or null when there is no usable error to show. */
export function runFailureError(event: {
  type: string;
  payload?: Record<string, unknown>;
}): string | null {
  if (event.type !== "run.failed") return null;
  const error = event.payload?.error;
  if (typeof error !== "string" || !error.trim()) return null;
  const message = error.trim();
  // A provider can fail with a stack or a whole response body; the run record keeps the full
  // text while the UI shows a bounded first line.
  return message.length > RUN_FAILURE_ERROR_MAX
    ? `${message.slice(0, RUN_FAILURE_ERROR_MAX)}…`
    : message;
}

export type LiveMessageUpdate =
  | { type: "progress"; payload: Record<string, unknown> | undefined }
  | { type: "tool"; name: string };

type LiveBlockCategory = "activity" | "reasoning" | "narration";

function progressCategory(block: { activity?: true; reasoning?: true }): LiveBlockCategory {
  if (block.activity === true) return "activity";
  if (block.reasoning === true) return "reasoning";
  return "narration";
}

/** The sealed tail's held names moved to the new block; drop the stale queue and cursor. */
function dropPendingToolNames(
  block: Extract<MessageBlock, { kind: "progress" }>,
): Extract<MessageBlock, { kind: "progress" }> {
  const { pendingToolNames: _moved, streaming: _stopped, ...rest } = block;
  return rest;
}

/** The reply's streamed text so far; a reasoning summary is a thought, not the reply. */
function replyText(blocks: readonly MessageBlock[]): string {
  let text = "";
  for (const block of blocks) {
    if (
      block.kind === "text" ||
      (block.kind === "progress" && block.activity !== true && block.reasoning !== true)
    ) {
      text += block.text;
    }
  }
  return text;
}

export function reduceLiveMessageBlocks(
  blocks: readonly MessageBlock[],
  update: LiveMessageUpdate,
): MessageBlock[] {
  // A later reply segment sends its own text, not a suffix of the narration already sealed.
  // Slicing that text by the sealed length would drop it. Steps from the earlier segment stay,
  // and so do any tool names the replaced tail was still holding: they land as steps here.
  if (
    update.type === "progress" &&
    typeof update.payload?.delta !== "string" &&
    update.payload?.streaming === true &&
    update.payload?.activity !== true &&
    update.payload?.reasoning !== true
  ) {
    const incoming = String(update.payload.text ?? "");
    const soFar = replyText(blocks);
    if (soFar.length > 0 && !incoming.startsWith(soFar)) {
      let kept: MessageBlock[] = [];
      for (const block of blocks) {
        if (block.kind === "text") continue;
        if (block.kind === "progress") {
          for (const name of block.pendingToolNames ?? []) kept = appendToolCallSegment(kept, name);
          if (block.reasoning === true) {
            const { pendingToolNames, ...rest } = block as Extract<
              MessageBlock,
              { kind: "progress" }
            >;
            kept.push(rest);
          }
        } else {
          kept.push(block);
        }
      }
      if (!incoming) return kept;
      return [...kept, { kind: "progress", text: incoming, streaming: true as const }];
    }
  }

  const tail = blocks.at(-1);
  const tailProgress = tail?.kind === "progress" ? tail : null;
  const updateCategory =
    update.type === "progress"
      ? progressCategory({
          activity: update.payload?.activity === true ? true : undefined,
          reasoning: update.payload?.reasoning === true ? true : undefined,
        })
      : null;
  // A progress update whose category differs from the tail's starts a new
  // block; reasoning and narration never merge into one block.
  const sealed =
    tailProgress !== null &&
    updateCategory !== null &&
    progressCategory(tailProgress) !== updateCategory;
  const textPayload =
    update.type === "progress" && typeof update.payload?.delta !== "string"
      ? String(update.payload?.text ?? "")
      : null;
  // An empty title must not take held names off a sentence that is still open.
  if (
    textPayload !== null &&
    !textPayload.trim() &&
    (tailProgress?.pendingToolNames?.length ?? 0) > 0
  ) {
    // A same-category activity update with an empty title clears the transient
    // activity line instead (the Pi runtime sends one before the reply
    // resumes): the stale title goes away while its held tool names still
    // land once as steps.
    if (
      updateCategory === "activity" &&
      tailProgress !== null &&
      progressCategory(tailProgress) === "activity"
    ) {
      let cleared: MessageBlock[] = [...blocks.slice(0, -1)];
      for (const name of tailProgress.pendingToolNames ?? []) {
        cleared = appendToolCallSegment(cleared, name);
      }
      return cleared;
    }
    return [...blocks];
  }
  // Held tool names ride across the seal onto the new block, so the sealed
  // tail gives the queue up: its text is final and the names materialize as
  // steps at the new block's first sentence end, exactly once, never dropped.
  // Held tool names flush into steps *before* a reasoning summary starts, so
  // live order equals saved order (where executor flushes them first).
  // Likewise, flush them before new narration starts so trailing replies
  // follow the steps instead of preceding them.
  const flushEarly =
    sealed &&
    (updateCategory === "reasoning" || updateCategory === "narration") &&
    (tailProgress?.pendingToolNames?.length ?? 0) > 0;
  const carriedNames = sealed && !flushEarly ? (tailProgress?.pendingToolNames ?? []) : [];
  // Freshly streamed reply text that an activity line interrupts becomes
  // durable text: the first visible reply reserves the reply's thread position.
  // A reasoning summary is never reply text, and plain narration beats stay
  // progress blocks so they fold into the work record.
  const reservedReplyText =
    sealed &&
    updateCategory === "activity" &&
    tailProgress !== null &&
    progressCategory(tailProgress) === "narration" &&
    tailProgress.streaming === true;
  const sealedTail = carriedNames.length > 0 || flushEarly ? tailProgress : null;
  let segments = reservedReplyText
    ? appendTextSegment(blocks.slice(0, -1), tailProgress?.text ?? "")
    : sealedTail
      ? [...blocks.slice(0, -1), dropPendingToolNames(sealedTail)]
      : tailProgress && !sealed
        ? blocks.slice(0, -1)
        : [...blocks];
  if (!reservedReplyText && sealed && tailProgress && !sealedTail) {
    // The sealed tail's streamed text stopped growing; kept as an interim
    // block it must not keep the cursor.
    const { streaming: _stopped, ...closedTail } = tailProgress;
    segments = [...blocks.slice(0, -1), closedTail];
  }
  if (flushEarly && tailProgress?.pendingToolNames) {
    for (const name of tailProgress.pendingToolNames) {
      segments = appendToolCallSegment(segments, name);
    }
  }
  const openTail = tailProgress && !sealed ? tailProgress : null;
  const category = updateCategory ?? (openTail ? progressCategory(openTail) : "narration");
  // Narration `text` is the new chunk. Activity and reasoning `text` replace
  // the title. A delta continues the open tail, and across a seal it is only
  // the new block's text.
  let tailText: string;
  if (update.type === "tool") {
    tailText = openTail?.text ?? "";
  } else if (typeof update.payload?.delta === "string") {
    const delta = update.payload.delta;
    tailText = openTail ? openTail.text + delta : delta;
  } else if (category === "narration" && openTail) {
    tailText = openTail.text + (textPayload ?? "");
  } else {
    tailText = textPayload ?? "";
  }
  const pendingToolNames = [
    ...(openTail?.pendingToolNames ?? []),
    ...carriedNames,
    ...(update.type === "tool" ? [update.name] : []),
  ];
  // A reasoning title is a finished summary even with no sentence ending, so a
  // tool landing on it shows its step. Names carried in from the previous block
  // do not belong to a new activity title, so that title stays and the steps follow.
  const reasoningClosed =
    update.type === "tool" && category === "reasoning" && tailText.trim() !== "";
  const namesAreCarried = carriedNames.length > 0;
  // The cursor follows the reply's text, not the run: only freshly streamed
  // narration marks the draft as still growing. Tool calls, activity lines and
  // reasoning summaries all leave it off.
  const streaming =
    update.type === "progress" && update.payload?.streaming === true && category === "narration";

  if (pendingToolNames.length > 0 && (endsSentence(tailText) || reasoningClosed)) {
    let next: MessageBlock[];
    if (category === "narration") next = appendTextSegment(segments, tailText);
    else if (category === "reasoning" && tailText.trim())
      next = [...segments, { kind: "progress", text: tailText, reasoning: true }];
    else if (category === "activity" && namesAreCarried && tailText.trim())
      next = [...segments, { kind: "progress", text: tailText, activity: true }];
    else next = [...segments];
    for (const name of pendingToolNames) next = appendToolCallSegment(next, name);
    return next;
  }
  if (!tailText) return segments;
  return [
    ...segments,
    {
      kind: "progress",
      text: tailText,
      ...(category === "activity" ? { activity: true as const } : {}),
      ...(category === "reasoning" ? { reasoning: true as const } : {}),
      ...(streaming ? { streaming: true as const } : {}),
      ...(pendingToolNames.length > 0 ? { pendingToolNames } : {}),
    },
  ];
}

export type ToolStep = { label: string; count: number; failed?: number };

export function appendToolStep(steps: readonly ToolStep[], toolName: string): ToolStep[] {
  const label = humanizeToolName(toolName);
  const last = steps.at(-1);
  if (last && last.label === label) {
    return [...steps.slice(0, -1), { ...last, count: last.count + 1 }];
  }
  return [...steps, { label, count: 1 }];
}

export type ToolCallStreak = { key: string | undefined; count: number };

export function trackToolCallStreak(
  streak: ToolCallStreak,
  name: string,
  args: unknown,
): ToolCallStreak {
  const key = `${name}:${JSON.stringify(args)}`;
  return key === streak.key ? { key, count: streak.count + 1 } : { key, count: 1 };
}

export type ToolNameStreak = { name: string | undefined; count: number };

export function trackToolNameStreak(streak: ToolNameStreak, name: string): ToolNameStreak {
  return name === streak.name ? { name, count: streak.count + 1 } : { name, count: 1 };
}

const SENTENCE_END_RE = /[.!?]["'”’)\]]*\s*$/;

/** True once `text` ends at a sentence boundary (or is empty) — safe to flush without cutting a clause. */
export function endsSentence(text: string): boolean {
  return text.trim() === "" || SENTENCE_END_RE.test(text);
}

export function appendTextSegment(segments: readonly MessageBlock[], text: string): MessageBlock[] {
  if (!text) return [...segments];
  const last = segments.at(-1);
  if (last?.kind === "text") {
    return [...segments.slice(0, -1), { kind: "text", text: last.text + text }];
  }
  return [...segments, { kind: "text", text }];
}

export function appendToolCallSegment(
  segments: readonly MessageBlock[],
  toolName: string,
): MessageBlock[] {
  const last = segments.at(-1);
  const priorSteps = last?.kind === "steps" ? last.steps : [];
  const steps = appendToolStep(priorSteps, toolName);
  if (last?.kind === "steps") {
    return [...segments.slice(0, -1), { kind: "steps", steps }];
  }
  return [...segments, { kind: "steps", steps }];
}

/**
 * Marks the steps whose calls came back with an error. `calls` holds every tool call of the
 * turn in order; a step takes the next calls with its own label, so steps that were dropped
 * from the message do not shift the others.
 */
export function markFailedToolSteps(
  blocks: readonly MessageBlock[],
  calls: readonly { name: string; failed: boolean }[],
): MessageBlock[] {
  if (!calls.some((call) => call.failed)) return [...blocks];
  const waiting = new Map<string, boolean[]>();
  for (const call of calls) {
    const label = humanizeToolName(call.name);
    waiting.set(label, [...(waiting.get(label) ?? []), call.failed]);
  }
  return blocks.map((block) => {
    if (block.kind !== "steps") return block;
    return {
      ...block,
      steps: block.steps.map(({ label, count }) => {
        const failed = (waiting.get(label)?.splice(0, count) ?? []).filter(Boolean).length;
        return failed > 0 ? { label, count, failed } : { label, count };
      }),
    };
  });
}

/**
 * The same without the calls that have no result yet: a tool that waits for permission has not
 * run, so the message must not list it among the finished ones.
 */
export function withoutUnfinishedToolSteps(
  blocks: readonly MessageBlock[],
  calls: readonly { name: string; failed: boolean; finished: boolean }[],
): MessageBlock[] {
  const queues = new Map<string, { failed: boolean; finished: boolean }[]>();
  for (const call of calls) {
    const label = humanizeToolName(call.name);
    queues.set(label, [...(queues.get(label) ?? []), call]);
  }
  return blocks.flatMap((block): MessageBlock[] => {
    if (block.kind !== "steps") return [block];
    const steps = block.steps.flatMap(({ label, count }) => {
      const taken = queues.get(label)?.splice(0, count) ?? [];
      const left = count - taken.filter((call) => !call.finished).length;
      const failed = taken.filter((call) => call.finished && call.failed).length;
      return left > 0 ? [{ label, count: left, ...(failed > 0 ? { failed } : {}) }] : [];
    });
    return steps.length > 0 ? [{ ...block, steps }] : [];
  });
}

export function humanizeToolName(name: string): string {
  const spaced = name.replace(/_/g, " ").trim();
  if (!spaced) return name;
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function progressMessageText(
  payload: Record<string, unknown> | undefined,
  previousText = "",
): string {
  return typeof payload?.delta === "string"
    ? previousText + payload.delta
    : String(payload?.text ?? "");
}

export function subagentBlockFromPayload(
  payload: Record<string, unknown>,
): Extract<MessageBlock, { kind: "subagent" }> {
  const status = payload.status;
  return {
    kind: "subagent",
    agentId: String(payload.agentId ?? ""),
    name: String(payload.name ?? "subagent"),
    task: String(payload.task ?? ""),
    status: status === "completed" || status === "failed" ? status : "running",
    progress: payload.progress ? String(payload.progress) : undefined,
    result: payload.result ? String(payload.result) : undefined,
  };
}

function secretAt(value: string, secret: string, index: number): boolean {
  return value.startsWith(secret, index);
}

function hasSecret(value: string, secrets: string[]): boolean {
  return secrets.some((secret) => secret.length > 0 && value.includes(secret));
}

export function redactSecrets(value: string, secrets: string[]): string {
  const active = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  let output = "";
  for (let index = 0; index < value.length; ) {
    const secret = active.find((candidate) => secretAt(value, candidate, index));
    if (secret) {
      output += "[redacted]";
      index += secret.length;
    } else {
      output += value[index]!;
      index++;
    }
  }
  return output;
}

export function containsSecret(value: unknown, secrets: string[]): boolean {
  const active = secrets.filter(Boolean);
  if (active.length === 0) return false;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return false;
  const pending: unknown[] = [JSON.parse(serialized)];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (hasSecret(current, active)) return true;
      continue;
    }
    if (current === null || typeof current === "number" || typeof current === "boolean") {
      const primitive = String(current);
      if (hasSecret(primitive, active)) return true;
      continue;
    }
    if (Array.isArray(current)) {
      pending.push(...current);
      continue;
    }
    if (current && typeof current === "object") {
      for (const [key, nested] of Object.entries(current)) {
        if (hasSecret(key, active)) return true;
        pending.push(nested);
      }
    }
  }
  return false;
}

/** UTF-16 high surrogates (0xD800–0xDBFF) must be paired with a low surrogate for valid JSON. */
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END;
}

function endsWithHighSurrogate(value: string): boolean {
  return value.length > 0 && isHighSurrogate(value.charCodeAt(value.length - 1));
}

/**
 * Replace unpaired UTF-16 surrogates so the string is safe for JSON (Postgres rejects them).
 */
export function sanitizeUtf16ForJson(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (isHighSurrogate(code)) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (isLowSurrogate(next)) {
        result += value[i]! + value[i + 1]!;
        i += 1;
      } else {
        result += "\uFFFD";
      }
    } else if (isLowSurrogate(code)) {
      result += "\uFFFD";
    } else {
      result += value[i]!;
    }
  }
  return result;
}

/** Deep-sanitize string leaves so event payloads never carry unpaired surrogates into JSON. */
export function sanitizeJsonValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeUtf16ForJson(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const used = new Map<string, number>();
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      let safeKey = sanitizeUtf16ForJson(key);
      const seen = used.get(safeKey) ?? 0;
      used.set(safeKey, seen + 1);
      // Deterministic collision handling when sanitizing collapses distinct keys.
      if (seen > 0) safeKey = `${safeKey}#${seen + 1}`;
      out[safeKey] = sanitizeJsonValue(nested);
    }
    return out as T;
  }
  return value;
}

export function createStreamingRedactor(secrets: string[]) {
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const maxLength = values[0]?.length ?? 0;
  let buffer = "";

  const drain = (final: boolean) => {
    let output: string;
    if (values.length === 0) {
      output = buffer;
      buffer = "";
    } else {
      const safeStartLimit = final ? buffer.length : Math.max(0, buffer.length - maxLength);
      let offset = 0;
      output = "";
      while (offset < safeStartLimit) {
        const secret = values.find((value) => {
          return secretAt(buffer, value, offset);
        });
        if (secret) {
          output += "[redacted]";
          offset += secret.length;
          continue;
        }
        const code = buffer.charCodeAt(offset);
        if (isHighSurrogate(code)) {
          const hasNext = offset + 1 < buffer.length;
          const next = hasNext ? buffer.charCodeAt(offset + 1) : -1;
          if (hasNext && isLowSurrogate(next)) {
            // Keep the pair together; hold both if the low unit is outside this drain window.
            if (!final && offset + 1 >= safeStartLimit) break;
            output += buffer[offset]! + buffer[offset + 1]!;
            offset += 2;
            continue;
          }
          if (!final && !hasNext) break; // trailing high surrogate — wait for the next chunk
        }
        output += buffer[offset];
        offset += 1;
      }
      buffer = buffer.slice(offset);
    }
    // No-secret path emits the whole buffer; hold a trailing high until the next chunk.
    if (!final && endsWithHighSurrogate(output)) {
      buffer = output.slice(-1) + buffer;
      output = output.slice(0, -1);
    }
    return sanitizeUtf16ForJson(output);
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      return drain(false);
    },
    finish() {
      return drain(true);
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
