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

export function computersAreUnavailable(sandboxProvider: string | null | undefined) {
  return sandboxProvider === "none" || sandboxProvider === "";
}
