import { rpc } from "./api";
import { hasPairedDevice } from "./dispatch";

/**
 * Boards belong to the owner of the server. A paired phone acts for the owner; for a signed-in one
 * the server says who it is. When that cannot be read, the board stays.
 */
export async function hasBoard(): Promise<boolean> {
  try {
    if (await hasPairedDevice()) return true;
    return (await rpc<{ isDeploymentOwner: boolean }>("me")).isDeploymentOwner;
  } catch {
    return true;
  }
}
