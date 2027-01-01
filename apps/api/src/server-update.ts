import { access } from "node:fs/promises";
import path from "node:path";
import type {
  ServerUpdateCheck,
  ServerUpdateRequest,
  ServerUpdateRun,
  ServerUpdateSource,
  ServerUpdateStatus,
} from "@ardurbot/contracts";
import { ServerUpdateRunSchema } from "@ardurbot/contracts";
import {
  DEFAULT_UPDATE_BRANCH,
  detectRestartSupervisor,
  isOfficialRepoUrl,
  manualUpgradeCommands,
  OFFICIAL_REPO_URL,
  OFFICIAL_SERVER_IMAGE,
  readBoundedResponseBytes,
  resolveInstallKind,
  restartSupervisorAdvice,
} from "@ardurbot/core";
import { outgoingCorrelationHeaders } from "@ardurbot/logging";

const PRODUCT_VERSION = "0.1.0";
const STATE_TIMEOUT_MS = 15_000;
const PLAN_TIMEOUT_MS = 180_000;
const APPLY_TIMEOUT_MS = 2_100_000;
export const MAX_UPDATER_RESPONSE_BYTES = 1024 * 1024;

export interface UpdaterProxyConfig {
  url: string | null;
  token: string | null;
  gitSha: string | undefined;
  /** Current `ARDURBOT_IMAGE_TAG` when known; selects compose pull vs rebuild commands. */
  imageTag?: string | null;
  disabled?: boolean;
  /** Override for tests; defaults to process.cwd(). */
  checkoutRoot?: string;
  fetch?: typeof fetch;
}

export class UpdaterProxyError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = "UpdaterProxyError";
  }
}

/** True only when the API can authenticate to the sidecar. The token never leaves this process. */
export function isUpdaterConfigured(config: UpdaterProxyConfig): boolean {
  return Boolean(config.url?.trim() && config.token?.trim());
}

export async function hasGitCheckout(root: string): Promise<boolean> {
  try {
    await access(path.join(root, ".git"));
    return true;
  } catch {
    return false;
  }
}

interface SidecarState {
  image?: string;
  imageRef?: string;
  currentTag?: string;
  previousTag?: string | null;
  running?: boolean;
  lastRun?: unknown;
  checkout?: SidecarCheckout;
}

/** The sidecar's state, or null when it does not answer or refuses the token. */
async function probeSidecar(
  config: UpdaterProxyConfig,
  fetchImpl: typeof fetch,
): Promise<SidecarState | null> {
  if (!isUpdaterConfigured(config) || !config.url || !config.token) return null;
  try {
    const response = await fetchImpl(new URL("/health", ensureTrailingSlash(config.url)), {
      method: "GET",
      headers: outgoingCorrelationHeaders(),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    // Confirm the bearer works: /health is open, so a wrong token would still look "up".
    // Reading a checkout from a cold disk takes seconds, so this gets the longer limit.
    return await sidecarJson<SidecarState>(
      config,
      fetchImpl,
      "GET",
      "/state",
      undefined,
      STATE_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

interface SidecarCheckout {
  present?: boolean;
  commit?: string | null;
  branch?: string | null;
  remoteUrl?: string | null;
  dirty?: boolean;
  dirtyPaths?: string[];
}

/** Where this deployment's updates come from: its checkout's own remote, or the official one. */
function updateSource(checkout: SidecarCheckout | undefined): ServerUpdateSource {
  const remoteUrl = checkout?.remoteUrl ?? null;
  const official = remoteUrl === null || isOfficialRepoUrl(remoteUrl);
  // Git answers "HEAD" for a checkout that is on no branch.
  const branch = checkout?.branch && checkout.branch !== "HEAD" ? checkout.branch : null;
  return {
    repoUrl: official ? OFFICIAL_REPO_URL : remoteUrl,
    branch: branch ?? DEFAULT_UPDATE_BRANCH,
    official,
  };
}

export async function readServerUpdateStatus(
  config: UpdaterProxyConfig,
): Promise<ServerUpdateStatus> {
  const fetchImpl = config.fetch ?? fetch;
  const checkoutRoot = config.checkoutRoot ?? process.cwd();
  const hasCheckout = await hasGitCheckout(checkoutRoot);
  const urlConfigured = Boolean(config.url?.trim());
  const state = await probeSidecar(config, fetchImpl);
  const install = resolveInstallKind({
    updaterUrlConfigured: urlConfigured,
    updaterReachable: state !== null,
    hasCheckout,
    disabled: config.disabled === true,
  });
  const supervisor = detectRestartSupervisor(process.env);
  const imageTagHint = config.imageTag?.trim() || process.env.ARDURBOT_IMAGE_TAG?.trim() || null;
  const base: ServerUpdateStatus = {
    supported: install.kind === "sidecar",
    unsupportedReason: install.kind === "sidecar" ? null : install.reason,
    installKind: install.kind,
    manualCommands: [...manualUpgradeCommands(install.kind, { imageTag: imageTagHint })],
    mode: install.mode,
    strategy: null,
    strategyNote: null,
    version: PRODUCT_VERSION,
    revision: config.gitSha ?? null,
    commit: config.gitSha ?? null,
    branch: null,
    remoteUrl: null,
    dirty: false,
    dirtyPaths: [],
    image: null,
    imageTag: imageTagHint,
    previousImageTag: null,
    canRollback: false,
    source: {
      repoUrl: OFFICIAL_REPO_URL,
      branch: DEFAULT_UPDATE_BRANCH,
      official: true,
    },
    officialRepoUrl: OFFICIAL_REPO_URL,
    restartSupervisor: supervisor.kind,
    restartAdvice: restartSupervisorAdvice(supervisor),
    running: false,
    lastRun: null,
  };

  if (install.kind !== "sidecar" || !state) return base;

  const source = updateSource(state.checkout);
  const parsedLastRun = ServerUpdateRunSchema.safeParse(shortenedSteps(state.lastRun));
  return {
    ...base,
    supported: true,
    unsupportedReason: null,
    strategy: source.official ? "pull" : "build",
    strategyNote: source.official
      ? "Official releases pull the published image."
      : "This fork builds on the server.",
    commit: state.checkout?.commit ?? base.commit,
    branch: state.checkout?.branch ?? null,
    remoteUrl: state.checkout?.remoteUrl ?? null,
    dirty: state.checkout?.dirty === true,
    dirtyPaths: state.checkout?.dirtyPaths ?? [],
    image: state.image ?? OFFICIAL_SERVER_IMAGE,
    imageTag: state.currentTag ?? null,
    previousImageTag: state.previousTag ?? null,
    canRollback: Boolean(state.previousTag),
    source,
    running: state.running === true,
    lastRun: parsedLastRun.success ? parsedLastRun.data : null,
  };
}

export async function checkServerUpdate(
  config: UpdaterProxyConfig,
  input: ServerUpdateRequest = {},
): Promise<ServerUpdateCheck> {
  const body = requestBody(await requireSidecar(config), input);
  const fetchImpl = config.fetch ?? fetch;
  const plan = await sidecarJson<{
    strategy?: string;
    upToDate?: boolean;
    reason?: string;
    targetCommit?: string | null;
    targetTag?: string | null;
    checkout?: { commit?: string | null; dirty?: boolean; dirtyPaths?: string[] };
  }>(config, fetchImpl, "POST", "/plan", body, PLAN_TIMEOUT_MS);

  // Only a build uses the checkout; published images are downloaded, whatever it holds.
  if (plan.checkout?.dirty === true && plan.strategy !== "pull") {
    return {
      status: "dirty",
      reason: "The deployment checkout has local changes.",
      changed: plan.checkout.dirtyPaths ?? [],
      commit: plan.checkout.commit ?? null,
      targetCommit: plan.targetCommit ?? null,
      targetTag: plan.targetTag ?? null,
      behindBy: 0,
    };
  }
  if (plan.upToDate === true) {
    return {
      status: "up-to-date",
      reason: plan.reason ?? null,
      changed: [],
      commit: plan.checkout?.commit ?? null,
      targetCommit: plan.targetCommit ?? null,
      targetTag: plan.targetTag ?? null,
      behindBy: 0,
    };
  }
  return {
    status: "available",
    reason: plan.reason ?? null,
    changed: [],
    commit: plan.checkout?.commit ?? null,
    targetCommit: plan.targetCommit ?? null,
    targetTag: plan.targetTag ?? null,
    behindBy:
      plan.targetCommit && plan.checkout?.commit && plan.targetCommit !== plan.checkout.commit
        ? 1
        : 0,
  };
}

/**
 * Proxies `/apply` to the sidecar.
 *
 * A successful recreate replaces this API container while the request is still open, so the
 * JSON body often never reaches the browser. Clients must treat a mid-flight transport failure
 * as "recreate in progress" and re-fetch `status` once the API is healthy again.
 */
export async function applyServerUpdate(
  config: UpdaterProxyConfig,
  input: ServerUpdateRequest = {},
): Promise<ServerUpdateRun> {
  const body = requestBody(await requireSidecar(config), input);
  const fetchImpl = config.fetch ?? fetch;
  const run = await sidecarJson<ServerUpdateRun>(
    config,
    fetchImpl,
    "POST",
    "/apply",
    body,
    APPLY_TIMEOUT_MS,
  );
  return shortenedSteps(run);
}

/** An updater from before this limit was kept sends longer output; the end holds the reason. */
function shortenedSteps<T>(run: T): T {
  const steps = (run as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(steps)) return run;
  return {
    ...run,
    steps: steps.map((step: { output?: unknown }) =>
      typeof step?.output === "string" ? { ...step, output: step.output.slice(-8_000) } : step,
    ),
  };
}

/**
 * Hard gate: Settings apply/check never run git (or anything else) inside the API.
 * Sidecar `/rollback` remains for ops only and is not exposed on the owner RPC surface.
 * Only the updater sidecar holds the Docker socket and outlives a recreate.
 */
async function requireSidecar(config: UpdaterProxyConfig): Promise<SidecarState> {
  if (config.disabled === true) {
    throw new UpdaterProxyError("Self-update is switched off for this deployment.");
  }
  if (!isUpdaterConfigured(config)) {
    throw new UpdaterProxyError(
      "The updater sidecar is not configured. Use the host Compose commands, or enable the updater profile.",
    );
  }
  const fetchImpl = config.fetch ?? fetch;
  const state = await probeSidecar(config, fetchImpl);
  if (!state) {
    throw new UpdaterProxyError(
      "The updater sidecar is not reachable. Start the opt-in updater profile, or upgrade from the host.",
    );
  }
  return state;
}

/** The sidecar takes no default, so a request that names no repository gets the one status shows. */
function requestBody(
  state: SidecarState,
  input: ServerUpdateRequest,
): { repoUrl: string; branch: string } {
  const repoUrl = input.repoUrl?.trim();
  const branch = input.branch?.trim();
  if (repoUrl) return { repoUrl, branch: branch || DEFAULT_UPDATE_BRANCH };
  const source = updateSource(state.checkout);
  return { repoUrl: source.repoUrl, branch: branch || source.branch };
}

async function sidecarJson<T>(
  config: UpdaterProxyConfig,
  fetchImpl: typeof fetch,
  method: string,
  route: string,
  body: unknown | undefined,
  timeoutMs: number,
): Promise<T> {
  if (!config.url || !config.token) {
    throw new UpdaterProxyError("The updater sidecar is not configured.");
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await withAbort(
      fetchImpl(new URL(route.replace(/^\//, ""), ensureTrailingSlash(config.url)), {
        method,
        headers: {
          authorization: `Bearer ${config.token}`,
          ...outgoingCorrelationHeaders(),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      }),
      signal,
    );
  } catch (error) {
    throw new UpdaterProxyError(
      error instanceof Error ? error.message : "The updater sidecar did not respond.",
      502,
    );
  }
  if (response.status === 401) {
    cancelResponseBody(response);
    throw new UpdaterProxyError("The updater sidecar rejected the deployment credential.", 502);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_UPDATER_RESPONSE_BYTES) {
    cancelResponseBody(response);
    throw new UpdaterProxyError("The updater sidecar response is too large.", 502);
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedResponseBytes(response, {
      maxBytes: MAX_UPDATER_RESPONSE_BYTES,
      tooLargeMessage: "Response is too large",
      read: (operation) => withAbort(operation(), signal),
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Response is too large") {
      throw new UpdaterProxyError("The updater sidecar response is too large.", 502);
    }
    throw new UpdaterProxyError(
      error instanceof Error ? error.message : "The updater sidecar response could not be read.",
      502,
    );
  }
  let payload = {} as T & { error?: string };
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes)) as T & { error?: string };
  } catch {
    // Keep the existing generic status handling for empty or malformed sidecar responses.
  }
  if (!response.ok) {
    throw new UpdaterProxyError(
      typeof payload.error === "string" && payload.error
        ? payload.error
        : `Updater sidecar returned ${response.status}.`,
      response.status >= 400 && response.status < 500 ? 400 : 502,
    );
  }
  return payload;
}

function cancelResponseBody(response: Response): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => undefined);
  } catch {
    // Best-effort release only; an untrusted cancellation must not delay the error.
  }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Request timed out"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("Request timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Exported for tests that assert the API never treats a source tree as applyable. */
export function assertNoGitApplyPath(installKind: string): void {
  if (installKind === "source" || installKind === "compose") {
    throw new UpdaterProxyError(
      "Settings cannot apply updates without the updater sidecar. Use the documented host commands.",
    );
  }
}
