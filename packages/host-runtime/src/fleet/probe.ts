import type { FleetReachabilityReason, FleetTarget } from "@ardurbot/contracts/fleet";
import { unreachableStatus } from "@ardurbot/contracts/fleet";
import type { FleetProcess } from "./process.js";

/** Only stable connection failures become user-facing results; never return raw CLI stderr. */
export function engineFailureReason(error: unknown): FleetReachabilityReason | null {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message === "permission-denied" ||
    message === "timed-out" ||
    message === "socket-missing" ||
    message === "engine-not-running" ||
    message === "not-reachable" ||
    message === "program-missing" ||
    message === "sign-in-refused" ||
    message === "host-key-unknown" ||
    message === "host-key-changed" ||
    message === "credentials-missing"
  )
    return message;
  // The engine's own program, or ssh for an engine behind it, is absent where Ardur runs.
  if (/^install (docker|podman|ssh) on this computer/i.test(message)) return "program-missing";
  // OpenSSH's own refusals, before the general rules that would blame a socket or the engine.
  // A changed key ends with the same refusal as an unknown one, but may be another computer.
  if (/remote host identification has changed/i.test(message)) return "host-key-changed";
  if (/host key verification failed/i.test(message)) return "host-key-unknown";
  if (/permission denied \([a-z,-]+\)|too many authentication failures/i.test(message))
    return "sign-in-refused";
  if (
    /could not resolve hostname|ssh: connect to host .*(refused|no route|unreachable)/i.test(
      message,
    ) ||
    // An SSH server turns an address away for a while after several broken-off sign-ins.
    /(kex|ssh)_exchange_identification|connection (closed|reset) by .* port \d+/i.test(message)
  )
    return "not-reachable";
  if (/permission denied|eacces|eperm|access is denied/i.test(message)) return "permission-denied";
  if (/timed? out|timeout|aborted|operation stopped/i.test(message)) return "timed-out";
  if (/enoent|no such file|does not exist/i.test(message)) return "socket-missing";
  if (
    /computer command could not start|certificates are unavailable|choose client tls certificates/i.test(
      message,
    )
  )
    return "not-reachable";
  if (
    /engine-not-running|engine not running|is not running or not reachable|refused|cannot connect|connection failed|unavailable|unreachable|no route|dial unix|error during connect/i.test(
      message,
    )
  )
    return "engine-not-running";
  return null;
}

/** Podman reports no id. */
function engineIdOf(info: string) {
  try {
    const { ID } = JSON.parse(info) as { ID?: unknown };
    return typeof ID === "string" && ID ? ID : undefined;
  } catch {
    return undefined;
  }
}

export async function probeEngineEndpoint(
  target: Pick<FleetTarget, "kind" | "endpoint" | "context">,
  processes: FleetProcess,
): Promise<Pick<FleetTarget, "reachability" | "engineId">> {
  const checkedAt = new Date().toISOString();
  const remote = target.endpoint?.startsWith("ssh://") || target.endpoint?.startsWith("tcp://");
  const name = target.kind === "podman" ? "podman" : "docker";
  const argv = [
    ...(target.context && name === "docker"
      ? ["--context", target.context]
      : target.endpoint
        ? [name === "podman" ? "--url" : "--host", target.endpoint]
        : []),
    "info",
    "--format",
    "{{json .}}",
  ];
  try {
    const result = await processes.run(
      name,
      argv,
      AbortSignal.timeout(3000),
      undefined,
      512 * 1024,
    );
    if (result.code === 0) {
      const engineId = engineIdOf(result.stdout.toString());
      return { reachability: { status: "running", checkedAt }, ...(engineId ? { engineId } : {}) };
    }
    const reason =
      engineFailureReason(result.stderr.toString()) ??
      (remote ? "not-reachable" : "engine-not-running");
    return { reachability: { status: unreachableStatus(target, reason), reason, checkedAt } };
  } catch (error) {
    const reason = engineFailureReason(error) ?? (remote ? "not-reachable" : "engine-not-running");
    return { reachability: { status: unreachableStatus(target, reason), reason, checkedAt } };
  }
}
