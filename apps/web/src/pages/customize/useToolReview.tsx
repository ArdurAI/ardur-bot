import type { Bot, McpServer } from "@ardurbot/contracts";
import { useState } from "react";
import { McpToolReview } from "../../components/integrations/catalog/McpToolReview";
import { rpc } from "../../lib/rpc";

/** Bots get the tools of an extension or plugin once they were read here for the first time.
 * A plugin can bring several tool servers; they are shown one after the other. */
export function useToolReview(onSaved: () => Promise<void>) {
  const [open, setOpen] = useState<{ servers: McpServer[]; bots: Bot[] }>();
  const server = open?.servers[0];
  return {
    async reviewTools(managedBy: "extension" | "plugin", id: string) {
      const [all, bots] = await Promise.all([rpc.mcp.servers.list(), rpc.bots.list()]);
      const servers = all.filter(
        (row) =>
          row.managedBy === managedBy &&
          (row.managedId === id || (managedBy === "plugin" && row.managedId?.startsWith(`${id}:`))),
      );
      if (servers.length) setOpen({ servers, bots });
    },
    toolReview:
      open && server ? (
        <McpToolReview
          key={server.id}
          server={server}
          bots={open.bots}
          assignments={{}}
          onClose={() =>
            setOpen(
              (current) =>
                current && {
                  ...current,
                  servers: current.servers.filter((row) => row.id !== server.id),
                },
            )
          }
          onSaved={onSaved}
        />
      ) : null,
  };
}
