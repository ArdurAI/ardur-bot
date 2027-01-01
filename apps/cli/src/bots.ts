import type { DeviceClient } from "./commands.js";
import { safeText } from "./text.js";
import { CliError } from "./transport.js";

export type Bot = { id: string; name: string };

export async function listBots(client: DeviceClient): Promise<Bot[]> {
  const result = await client.request<Bot[]>("rpc", { procedure: "bots/list", input: {} });
  if (
    !Array.isArray(result) ||
    result.some((bot) => !bot || typeof bot.id !== "string" || typeof bot.name !== "string")
  )
    throw new CliError("Home returned an incomplete bot list.");
  return result.map(({ id, name }) => ({ id, name }));
}

/** The bot with this id or exact name. Otherwise the error lists the ones to choose from. */
export function pickBot(bots: Bot[], wanted: string): Bot {
  const exact = bots.find((bot) => bot.id === wanted);
  if (exact) return exact;
  const named = bots.filter((bot) => bot.name === wanted);
  if (named.length === 1) return named[0]!;
  const reason = named.length
    ? "More than one bot has this name. Use an id:"
    : "No bot has this name or id. Your bots:";
  const choices = (named.length ? named : bots).map((bot) => `${bot.id}\t${bot.name}`);
  throw new CliError(
    choices.length ? safeText(`${reason}\n${choices.join("\n")}`) : "You have no bots yet.",
    3,
  );
}
