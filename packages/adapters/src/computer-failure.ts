import {
  COMPUTER_BOOT_FAILED_MESSAGE,
  COMPUTER_NOT_CONNECTED_MESSAGE,
  COMPUTER_UNREACHABLE_MESSAGE,
} from "@ardurbot/contracts";
import { FleetReachabilityReasonSchema } from "@ardurbot/contracts/fleet";
import { engineFailureReason } from "@ardurbot/host-runtime/fleet/probe";

/** A failed start whose cleanup failed too gives both errors. The first one is the cause. */
function causeOf(error: unknown): unknown {
  return error instanceof AggregateError ? error.errors[0] : error;
}

/** The connection to a computer elsewhere gives only the short name of what went wrong. */
export function isComputerConnectionError(error: unknown): boolean {
  const cause = causeOf(error);
  return cause instanceof Error && FleetReachabilityReasonSchema.safeParse(cause.message).success;
}

/** What to say when the connection to a computer elsewhere failed; null for any other error. */
export function computerConnectionMessage(error: unknown): string | null {
  switch (engineFailureReason(causeOf(error))) {
    case "not-reachable":
    case "timed-out":
      return COMPUTER_UNREACHABLE_MESSAGE;
    case "sign-in-refused":
    case "host-key-unknown":
    case "host-key-changed":
    case "credentials-missing":
      return COMPUTER_NOT_CONNECTED_MESSAGE;
    // An engine that is not running can be on this computer.
    default:
      return null;
  }
}

/** What the chat says when a computer did not start. The error is from a computer elsewhere. */
export function computerFailureMessage(error: unknown): string {
  return (error ? computerConnectionMessage(error) : null) ?? COMPUTER_BOOT_FAILED_MESSAGE;
}

/** What the chat says when a computer elsewhere is lost in a turn; null for any other error. */
export function lostComputerMessage(error: unknown): string | null {
  return isComputerConnectionError(error) ? computerFailureMessage(error) : null;
}
