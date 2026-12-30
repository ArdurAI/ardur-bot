import type { ComputerUpdate, ComputerWorkspaceSaveFailureReason } from "@ardurbot/contracts";
import {
  COMPUTER_UPDATE_STAGES,
  computerWorkspaceSaveFailureReason,
  ENGINE_MISSING_CODE,
  errorDataCode,
  HOST_MOVE_UNAVAILABLE_CODE,
} from "@ardurbot/contracts";

/** Shared polling and local presentation state; the server owns operation lifetime. */
export function createComputerUpdates(client: {
  list: () => Promise<ComputerUpdate[]>;
  start: (botId: string, action: "update" | "recover") => Promise<ComputerUpdate>;
  dismiss: (id: string) => Promise<unknown>;
  releaseInterrupted: (id: string) => Promise<unknown>;
}) {
  let state: { updates: ComputerUpdate[]; openId: string | null } = { updates: [], openId: null };
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let revision = 0;
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const poll = async (epoch: number) => {
    const stamp = revision;
    try {
      const updates = await client.list();
      if (epoch !== generation || stamp !== revision) return;
      if (JSON.stringify(state.updates) === JSON.stringify(updates)) return;
      state = {
        updates,
        openId: updates.some((item) => item.id === state.openId) ? state.openId : null,
      };
      emit();
    } catch {
      /* Keep the last known operation through transient connection failures. */
    } finally {
      if (epoch === generation) {
        clearTimeout(timer);
        timer = setTimeout(() => void poll(epoch), state.updates.length ? 1500 : 15000);
      }
    }
  };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    watch() {
      const epoch = ++generation;
      void poll(epoch);
      return () => {
        generation++;
        clearTimeout(timer);
        state = { updates: [], openId: null };
      };
    },
    open(id: string | null) {
      state = { ...state, openId: id };
      emit();
    },
    async start(botId: string, action: "update" | "recover" = "update") {
      const epoch = generation;
      const update = await client.start(botId, action);
      if (epoch !== generation) return;
      revision++;
      state = {
        updates: [update, ...state.updates.filter((item) => item.id !== update.id)],
        openId: update.id,
      };
      emit();
      clearTimeout(timer);
      timer = setTimeout(() => void poll(epoch), 1500);
    },
    async releaseInterrupted(id: string) {
      const epoch = generation;
      await client.releaseInterrupted(id);
      if (epoch !== generation) return;
      revision++;
      await poll(epoch);
    },
    async dismiss(id: string) {
      const epoch = generation;
      await client.dismiss(id);
      if (epoch !== generation) return;
      revision++;
      state = {
        updates: state.updates.filter((item) => item.id !== id),
        openId: state.openId === id ? null : state.openId,
      };
      emit();
    },
  };
}

export function computerUpdateStages(
  action: ComputerUpdate["action"],
): readonly ComputerUpdate["stage"][] {
  return action === "recover"
    ? COMPUTER_UPDATE_STAGES.filter((stage) => stage !== "saving")
    : COMPUTER_UPDATE_STAGES;
}

export function computerUpdateNeedsAttention(update: ComputerUpdate): boolean {
  return update.status === "failed" || update.status === "interrupted";
}

/** A missing-engine failure's sentence already carries the fix, so Recover — which would only
 * hit the same missing engine again — is not offered for it. A workspace that is too large to copy
 * leaves a working computer behind, which recovery would replace with an older copy. The other
 * typed workspace save failures still offer recovery from the last saved workspace. */
export function computerUpdateOffersRecover(
  update: Pick<ComputerUpdate, "status" | "failureReason">,
): boolean {
  if (update.status !== "failed") return false;
  if (!update.failureReason) return true;
  const reason = computerWorkspaceSaveFailureReason(update.failureReason);
  return reason !== null && reason !== "too-large";
}

/** The sentence to show while a failed or interrupted update waits for the user's decision.
 * One source of truth for web and mobile; each supplies its own translated copy. */
export function computerUpdateAttentionMessage(
  update: Pick<ComputerUpdate, "status" | "failureReason"> &
    Partial<Pick<ComputerUpdate, "action">>,
  copy: {
    interrupted: string;
    generic: string;
    workspaceSave: Record<ComputerWorkspaceSaveFailureReason, string>;
  },
): string {
  if (update.status === "interrupted") return copy.interrupted;
  const reason = computerWorkspaceSaveFailureReason(update.failureReason);
  if (reason) {
    // Say what recovery costs wherever it is offered, except after a move that had saved the
    // workspace a moment before.
    const justSaved = reason === "destination-unreachable" && update.action !== "recover";
    return computerUpdateOffersRecover(update) && !justSaved
      ? `${copy.workspaceSave[reason]} ${copy.generic}`
      : copy.workspaceSave[reason];
  }
  return update.failureReason ?? copy.generic;
}

/** The server's own refusal sentence, when its error names a missing engine or a refused host
 * move — both already say what to do — or the caller's fallback for any other failure. Decided
 * by the error's `data.code`, never by comparing English text. One source of truth for the
 * Capabilities and Computer profile screens, on web and mobile alike. */
export function computerRefusalMessage(caught: unknown, fallback: string): string {
  const code = errorDataCode(caught);
  return (code === ENGINE_MISSING_CODE || code === HOST_MOVE_UNAVAILABLE_CODE) &&
    caught instanceof Error
    ? caught.message
    : fallback;
}
