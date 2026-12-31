import { COMPUTER_STATES } from "@ardurbot/contracts";
import { Button } from "@ardurbot/ui-web";
import { useLingui } from "@lingui/react/macro";
import type { ReactNode } from "react";
import { useComputerStateLabels } from "../../lib/computer-state-labels";
import { rpc } from "../../lib/rpc";
import { useServerOwner } from "../../lib/server-owner";
import type { PanelActions, PanelContext } from "./panels";

export async function load(context: PanelContext) {
  const options = { signal: context.signal, context: { spaceId: context.spaceId } };
  const [host, computers, connections, local] = await Promise.all([
    rpc.host.status({}, options),
    rpc.computer.list(undefined, options),
    rpc.computer.connections(undefined, options),
    window.ardurbotDesktop?.host?.state(),
  ]);
  return {
    host: { ...host, roots: local?.configured ? local.roots : host.roots },
    computers,
    engines: connections,
  };
}
export default function ComputersPanel({
  data,
  openSettings,
}: { data: Awaited<ReturnType<typeof load>> } & PanelActions) {
  const { t } = useLingui();
  const states = useComputerStateLabels();
  const count = data.host.roots.length;
  const seen = new Set<string>();
  const owner = useServerOwner();
  // The page behind these rows is the owner's. Everybody else only sees how their computers do.
  const row = (key: string, name: ReactNode, state: ReactNode) =>
    owner ? (
      <Button
        key={key}
        variant="ghost"
        className="h-auto w-full justify-between whitespace-normal text-start"
        onClick={() => openSettings("computer")}
      >
        <span>{name}</span>
        <span className="text-muted-foreground">{state}</span>
      </Button>
    ) : (
      <p key={key} className="flex justify-between gap-2 px-2.5 py-1 font-medium">
        <span>{name}</span>
        <span className="text-muted-foreground">{state}</span>
      </p>
    );
  return (
    <div className="space-y-2 text-sm">
      {owner
        ? row(
            "host",
            t`This computer`,
            <>
              {data.host.connected ? t`Connected` : t`Not connected`}
              {" · "}
              {t`${count} folders`}
            </>,
          )
        : null}
      {data.computers
        .filter((computer) => {
          const id = computer.status.computerId ?? computer.botId;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        })
        .map((computer) =>
          row(
            computer.status.computerId ?? computer.botId,
            // The list names the first bot it finds, but this computer belongs to all of them.
            computer.status.mode === "team" ? t`Team Computer` : computer.name,
            states[COMPUTER_STATES[computer.status.state]],
          ),
        )}
      {data.engines.map((engine) =>
        row(
          engine.id,
          engine.name,
          engine.status === "connected"
            ? t`Connected`
            : engine.status === "error"
              ? t`Error`
              : t`Not connected`,
        ),
      )}
    </div>
  );
}
