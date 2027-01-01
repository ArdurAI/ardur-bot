import { homedir } from "node:os";
import path from "node:path";
import { resolveEncryptionKey } from "@ardurbot/core";
import { secretEnvironment } from "@ardurbot/core/node/service-secrets";
import { FLEET_DATA_DIR_CHILD } from "@ardurbot/host-runtime/fleet/location";
import { FleetService } from "@ardurbot/host-runtime/fleet/service";

let service: FleetService | undefined;
/**
 * Keys of added computers live in the data folder: the API saves them and the worker uses them,
 * in containers that share nothing else and are replaced by every update.
 */
export function localFleetService() {
  const earlierRoot = path.join(homedir(), ".ardurbot", "host");
  const dataDir = process.env.DATA_DIR?.trim();
  service ??= new FleetService(
    dataDir ? path.resolve(dataDir, FLEET_DATA_DIR_CHILD) : earlierRoot,
    resolveEncryptionKey(secretEnvironment()),
    dataDir ? earlierRoot : undefined,
  );
  return service;
}
export { hostCapacity } from "@ardurbot/host-runtime/fleet/capacity";
export { discoverFleet, withoutEngines } from "@ardurbot/host-runtime/fleet/discovery";
export { SshSandboxProvider } from "@ardurbot/host-runtime/fleet/ssh-sandbox";
