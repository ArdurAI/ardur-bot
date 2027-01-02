import { COMPUTER_NOT_CONNECTED_MESSAGE, COMPUTER_UNREACHABLE_MESSAGE } from "@ardurbot/contracts";
import { t } from "@lingui/core/macro";

/** What the server says about a computer elsewhere, translated; null for any other message. */
export function computerFailureText(message: string): string | null {
  switch (message) {
    case COMPUTER_UNREACHABLE_MESSAGE:
      return t`Could not reach this bot's computer. Check that it is on and connected, then retry.`;
    case COMPUTER_NOT_CONNECTED_MESSAGE:
      return t`Could not connect to this bot's computer. To see why, the owner of this server can test it in Settings → Computers.`;
    default:
      return null;
  }
}
