/**
 * The Compose stack the desktop app runs for the person who installed it. It never asks where
 * bots run: pairing its host service with Set up chooses that computer.
 */
export function isDesktopComposeStack(env: Record<string, string | undefined> = process.env) {
  return env.ARDURBOT_HOST_BRIDGE === "api" && env.ARDURBOT_DESKTOP_STACK === "1";
}

/**
 * Whether bots can work on the owner's own computer. Services that run in a container reach it
 * only through the paired desktop app; without that, "the host" would be the container itself.
 */
export function reachesHostComputer(env: Record<string, string | undefined> = process.env) {
  return env.ARDURBOT_HOST_BRIDGE === "api" || env.ARDURBOT_CONTAINER !== "1";
}

/**
 * The kind a new computer gets: the host on a desktop deployment, or on Docker once the owner
 * chose the host and the server can reach it. Existing computers keep the kind they were created
 * with.
 */
export function sandboxKindForBot(
  envKind: string,
  computerHost: string | null | undefined,
  env?: Record<string, string | undefined>,
) {
  return envKind === "docker" && computerHost === "this-mac" && reachesHostComputer(env)
    ? "desktop"
    : envKind;
}
