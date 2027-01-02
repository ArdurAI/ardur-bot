import type { ComputerStatus } from "@ardurbot/contracts";
import { useLingui } from "@lingui/react/macro";
import { ServerGuideLink } from "./ServerGuideLink";

/** For a server that runs without computers. What switches them on depends on its installation. */
export function ComputersUnavailableHint() {
  const { t } = useLingui();
  return (
    <p data-testid="computers-unavailable-hint" className="text-center text-muted-foreground">
      {t`Computers are switched off on this server.`}{" "}
      <ServerGuideLink section="choosing-a-computer-provider">
        {t`How to switch them on`}
      </ServerGuideLink>
    </p>
  );
}

/** Only for a bot that has none: an older computer or an added one works on such a server too. */
export function botHasNoComputer(
  sandboxProvider: string | null | undefined,
  computer: Pick<ComputerStatus, "computerId" | "connectionId" | "kind"> | null,
) {
  if (sandboxProvider !== "none" && sandboxProvider !== "") return false;
  if (!computer) return false;
  // A chosen connection keeps the kind "none" until its computer has started.
  return !computer.computerId || (computer.kind === "none" && computer.connectionId == null);
}
