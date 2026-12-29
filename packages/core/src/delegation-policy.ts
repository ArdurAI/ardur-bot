import type {
  DelegationAuthority,
  DelegationSnapshot,
  LocalityPolicy,
  ModelDestination,
} from "@ardurbot/contracts";
import { DEFAULT_MODEL_CONTEXT_WINDOW, resolveCompletionMaxTokens } from "@ardurbot/contracts";

/**
 * The smallest reservation that lets a worker finish one realistic request for its
 * pinned model: one full context plus one output at the worker's effective output cap.
 * The cap comes from the same resolver the runtime uses (`resolveCompletionMaxTokens`),
 * including limits configured on the connection, so a reasoning model's thinking budget
 * is part of the floor. Models with a smaller known context need less; unknown or larger
 * contexts use the standard window, which keeps the floor inside what a goal or task
 * budget can actually carry.
 */
export function minimumDelegationReservation(limits?: {
  /** The model's context window, from the registry or the connection. */
  contextWindow?: number;
  /** The model card's own output ceiling, when the registry knows it. */
  modelMaxTokens?: number;
  /** The output cap configured on the worker's connection, when one is set. */
  configuredMaxTokens?: number;
  /** Whether the model bills thinking against its output ceiling. */
  reasoning?: boolean;
}): number {
  const contextWindow = limits?.contextWindow;
  const context =
    contextWindow !== undefined && Number.isSafeInteger(contextWindow) && contextWindow > 0
      ? Math.min(contextWindow, DEFAULT_MODEL_CONTEXT_WINDOW)
      : DEFAULT_MODEL_CONTEXT_WINDOW;
  return (
    context +
    resolveCompletionMaxTokens(
      limits?.modelMaxTokens,
      limits?.configuredMaxTokens,
      undefined,
      limits?.reasoning,
    )
  );
}

export function intersectDelegationAuthority(
  ...layers: readonly DelegationAuthority[]
): DelegationAuthority {
  const intersect = (key: keyof DelegationAuthority) =>
    [...new Set(layers[0]?.[key] ?? [])].filter((value) =>
      layers.every((layer) => layer[key].includes(value)),
    );
  return { scopes: intersect("scopes"), connectors: intersect("connectors") };
}
export function allowsModelDestination(
  policy: LocalityPolicy,
  destination: ModelDestination,
): boolean {
  if (policy.mode === "any") return true;
  if (policy.mode === "local") return destination.local && destination.host !== null;
  return (
    destination.host !== null &&
    policy.hosts.some((host) => host.toLowerCase() === destination.host!.toLowerCase())
  );
}
/** Only loopback endpoints are local; a provider's display name is not evidence. */
export function modelDestination(endpoint?: string): ModelDestination {
  try {
    const url = new URL(endpoint ?? "");
    if (!["http:", "https:"].includes(url.protocol)) return { host: null, local: false };
    const host = url.hostname.toLowerCase();
    return {
      host,
      local: host === "localhost" || host === "[::1]" || /^127\.(\d{1,3}\.){2}\d{1,3}$/.test(host),
    };
  } catch {
    return { host: null, local: false };
  }
}
/** The host of a typed entry, which may be a whole address; null when it names no host. */
export function allowedModelHost(entry: string): string | null {
  const text = entry.trim();
  // Rules match one exact host. A wildcard would open nothing, and "good@other" opens "other".
  if (/[*@]/.test(text)) return null;
  return modelDestination(text.includes("://") ? text : `http://${text}`).host || null;
}
export function delegationDifferences(
  parent: DelegationSnapshot,
  target: DelegationSnapshot,
  name: string,
): string[] {
  const changed = ["provider", "modelId", "effort", "credentialId", "runtimeKind"].some(
    (key) =>
      parent.pin[key as keyof typeof parent.pin] !== target.pin[key as keyof typeof target.pin],
  );
  const computer =
    parent.computer.id !== target.computer.id ||
    parent.computer.mode !== target.computer.mode ||
    parent.computer.kind !== target.computer.kind;
  if (!changed && !computer) return [];
  return [
    `${name} runs on ${target.pin.modelId} (${target.pin.provider}) at ${target.pin.effort}, on ${target.computer.mode === "dedicated" ? "a dedicated" : "a team"} computer${parent.pin.credentialId !== target.pin.credentialId ? ", using a different connection" : ""}${parent.pin.runtimeKind !== target.pin.runtimeKind ? `, with ${target.pin.runtimeKind ?? "pi"}` : ""}.`,
  ];
}
