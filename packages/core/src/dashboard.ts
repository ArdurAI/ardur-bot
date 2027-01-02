import type {
  ConnectionOverview,
  DashboardNow,
  DeviceGrantView,
  IntegrationCatalogList,
  McpServer,
  MessagingChannelMembership,
  TeamRow,
} from "@ardurbot/contracts";

import { integrationToolsNeedReview } from "@ardurbot/contracts";

export type OverviewNow = DashboardNow;

const SIGN_IN_STATES = ["needs-sign-in", "awaiting-consent", "needs-client-registration"];

type OverviewServer = Pick<
  McpServer,
  | "id"
  | "name"
  | "enabled"
  | "oauthStatus"
  | "needsReview"
  | "spaceAllowedTools"
  | "connectionState"
> & { unfinishedSignIn?: boolean };

/** A server that was only added has not answered yet. Switched on does not mean connected. */
function serverState(row: OverviewServer): ConnectionOverview["state"] {
  if (!row.enabled) return "not-connected";
  // Tools reviewed before stay stored, so a sign-in closed half-way must be asked for first.
  if (
    row.oauthStatus === "reconnect" ||
    row.unfinishedSignIn ||
    row.connectionState === "cancelled" ||
    SIGN_IN_STATES.includes(row.connectionState ?? "")
  )
    return "needs-sign-in";
  if (row.connectionState === "discovery-failed") return "error";
  // Tools can be reviewed only after the server has listed them, and a sign-in needs its answer.
  return row.connectionState === "connected" ||
    row.oauthStatus === "connected" ||
    !integrationToolsNeedReview(row)
    ? "connected"
    : "not-connected";
}

export function connectionOverview(input: {
  integrations: IntegrationCatalogList;
  servers: OverviewServer[];
  devices: Pick<DeviceGrantView, "id" | "deviceName" | "kind" | "revokedAt">[];
  channels: MessagingChannelMembership[];
}): ConnectionOverview[] {
  const connected = new Set(input.integrations.connections.map((row) => row.catalogId));
  const integrationIds = new Set(input.integrations.connections.map((row) => row.id));
  const servers = new Map(input.servers.map((row) => [row.id, row]));
  return [
    ...input.integrations.connections.map(
      (row): ConnectionOverview => ({
        id: row.id,
        kind: "integration",
        toolsNeedReview: integrationToolsNeedReview(row),
        name:
          input.integrations.catalog.find((entry) => entry.id === row.catalogId)?.name ??
          row.catalogId,
        state:
          servers.get(row.id)?.enabled === false
            ? "not-connected"
            : servers.get(row.id)?.oauthStatus === "reconnect" ||
                servers.get(row.id)?.unfinishedSignIn ||
                SIGN_IN_STATES.includes(row.state)
              ? "needs-sign-in"
              : row.state === "discovery-failed"
                ? "error"
                : row.state === "connected"
                  ? "connected"
                  : "not-connected",
      }),
    ),
    ...input.integrations.catalog
      .filter((row) => row.available && !connected.has(row.id))
      .map(
        (row): ConnectionOverview => ({
          id: row.id,
          name: row.name,
          kind: "integration",
          state: "not-connected",
        }),
      ),
    ...input.servers
      .filter((row) => !integrationIds.has(row.id))
      .map(
        (row): ConnectionOverview => ({
          id: row.id,
          name: row.name,
          kind: "mcp",
          toolsNeedReview: integrationToolsNeedReview(row),
          state: serverState(row),
        }),
      ),
    ...input.devices.map(
      (row): ConnectionOverview => ({
        id: row.id,
        name: row.deviceName,
        kind: "device",
        state: row.revokedAt ? "not-connected" : "connected",
      }),
    ),
    ...input.channels.map(
      (row): ConnectionOverview => ({
        id: row.id,
        name: row.name ?? row.provider,
        kind: "channel",
        state:
          row.status === "approved"
            ? "connected"
            : row.status === "invited"
              ? "needs-sign-in"
              : "not-connected",
      }),
    ),
  ];
}

export function activeDelegations(rows: TeamRow[]) {
  const seen = new Set<string>();
  return rows.flatMap((row) =>
    row.delegations.flatMap((delegation) => {
      if (
        seen.has(delegation.id) ||
        !["queued", "running", "cancel-requested"].includes(delegation.status)
      )
        return [];
      seen.add(delegation.id);
      return [delegation];
    }),
  );
}

export function sparklinePoints(values: number[]): string {
  const ceiling = Math.max(1, ...values);
  return values
    .map(
      (value, index) =>
        `${2 + (index * 116) / Math.max(1, values.length - 1)},${30 - (Math.max(0, value) / ceiling) * 28}`,
    )
    .join(" ");
}
