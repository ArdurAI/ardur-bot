import { clearSpaceSelection, rpc, selectedSpaceId } from "./rpc";

/**
 * The space chosen in this browser can be deleted on another device. The server then refuses every
 * request for it, so start again without it. Only for a page that could not load at all: what
 * somebody typed there was for a chat that they can no longer open.
 */
export async function forgetDeletedSpace(startAt = "/app") {
  const chosen = selectedSpaceId();
  if (!chosen) return;
  const list = await rpc.spaces.list({}, { context: { spaceId: null } }).catch(() => null);
  if (!list || list.spaces.some((space) => space.id === chosen)) return;
  if (selectedSpaceId() !== chosen) return;
  clearSpaceSelection();
  if (!selectedSpaceId()) window.location.replace(startAt);
}
