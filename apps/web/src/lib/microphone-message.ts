import { t } from "@lingui/core/macro";

/** What a person can do when the microphone or the browser's speech recognition fails. */
export function microphoneMessage(error: unknown): string {
  // Browsers leave the microphone out of pages opened over plain http from another computer.
  if (typeof window !== "undefined" && window.isSecureContext === false)
    return t`The microphone only works when the server is opened over https.`;
  // Speech recognition reports a code, the recorder throws an error with a name.
  const reason = typeof error === "string" ? error : (error as { name?: unknown } | null)?.name;
  switch (reason) {
    case "not-allowed":
    case "NotAllowedError":
      return t`The microphone is blocked. Allow it for this page, then try again.`;
    case "audio-capture":
    case "NotFoundError":
      return t`No microphone was found. Connect one, then try again.`;
    case "network":
    case "service-not-allowed":
      return t`Speech recognition is not available here. Connect a voice provider that can transcribe.`;
    default:
      return t`Microphone failed`;
  }
}
