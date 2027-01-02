import type { IntegrationCatalogList } from "@ardurbot/contracts";
import { describe, expect, it } from "vitest";
import { connectionOverview, sparklinePoints } from "./dashboard.js";

describe("overview projections", () => {
  it("keeps sign-in, discovery errors, disabled servers and revoked devices distinct", () => {
    const integrations = {
      catalog: [],
      connections: [
        { id: "ready", catalogId: "ready", state: "connected" },
        { id: "signin", catalogId: "signin", state: "awaiting-consent" },
        { id: "failed", catalogId: "failed", state: "discovery-failed" },
      ],
    } as unknown as IntegrationCatalogList;
    const rows = connectionOverview({
      integrations,
      servers: [
        { id: "mcp", name: "Tools", enabled: true, oauthStatus: "reconnect" },
        { id: "off", name: "Off", enabled: false, oauthStatus: "none" },
      ],
      devices: [{ id: "phone", deviceName: "Phone", revokedAt: "2026-09-24T00:00:00Z" }],
      channels: [],
    });
    expect(rows.map((row) => row.state)).toEqual([
      "connected",
      "needs-sign-in",
      "error",
      "needs-sign-in",
      "not-connected",
      "not-connected",
    ]);
    expect(
      rows.every((row) =>
        Object.keys(row).every((key) =>
          ["id", "kind", "name", "state", "toolsNeedReview"].includes(key),
        ),
      ),
    ).toBe(true);
  });
  it("draws finite sparklines for empty, zero, flat and changing series", () => {
    expect(sparklinePoints([])).toBe("");
    expect(sparklinePoints([0])).toBe("2,30");
    expect(sparklinePoints([0, 10, 0])).toBe("2,30 60,2 118,30");
    expect(sparklinePoints([10, 10])).toBe("2,2 118,2");
  });
  it("shows catalog-backed servers once and uses their current sign-in state", () => {
    const rows = connectionOverview({
      integrations: {
        catalog: [],
        connections: [{ id: "calendar", catalogId: "calendar", state: "connected" }],
      } as unknown as IntegrationCatalogList,
      servers: [{ id: "calendar", name: "Calendar", enabled: true, oauthStatus: "reconnect" }],
      devices: [{ id: "paired", deviceName: "Paired channel", kind: "channel", revokedAt: null }],
      channels: [],
    });
    expect(rows).toEqual([
      {
        id: "calendar",
        name: "calendar",
        kind: "integration",
        toolsNeedReview: true,
        state: "needs-sign-in",
      },
      { id: "paired", name: "Paired channel", kind: "device", state: "connected" },
    ]);
  });
});

it.each([
  ["needs-sign-in", "none", true, "needs-sign-in"],
  ["not-connected", "reconnect", true, "needs-sign-in"],
  ["connected", "reconnect", true, "needs-sign-in"],
  ["connected", "reconnect", false, "not-connected"],
  ["discovery-failed", "none", true, "error"],
])("projects integration %s / %s / enabled %s as %s", (state, oauthStatus, enabled, expected) => {
  const result = connectionOverview({
    integrations: {
      catalog: [],
      connections: [{ id: "connection", catalogId: "calendar", state }],
    } as unknown as IntegrationCatalogList,
    servers: [
      {
        id: "connection",
        name: "Calendar",
        enabled,
        oauthStatus: oauthStatus as "none" | "reconnect",
      },
    ],
    devices: [],
    channels: [],
  });
  expect(result).toEqual([
    {
      id: "connection",
      kind: "integration",
      name: "calendar",
      toolsNeedReview: true,
      state: expected,
    },
  ]);
});

it("keeps connection health while flagging space tools awaiting review", () => {
  for (const [spaceAllowedTools, needsReview, expected] of [
    [["read_item"], false, false],
    [[], false, true],
    [["read_item"], true, true],
  ] as const) {
    const rows = connectionOverview({
      integrations: {
        catalog: [],
        connections: [
          {
            id: "notes",
            catalogId: "notes",
            state: "connected",
            revision: 1,
            spaceAllowedTools: [...spaceAllowedTools],
            needsReview,
            manifest: null,
            spaceToolPolicies: {},
          },
        ],
      },
      servers: [],
      channels: [],
      devices: [],
    });
    expect(rows[0]).toMatchObject({ state: "connected", toolsNeedReview: expected });
  }
});

it.each([
  ["not-connected", "none", [], true, "not-connected"],
  ["connected", "none", [], true, "connected"],
  ["connected", "none", [], false, "not-connected"],
  ["not-connected", "none", ["pour_tea"], true, "connected"],
  ["not-connected", "connected", [], true, "connected"],
  ["discovery-failed", "none", ["pour_tea"], true, "error"],
  ["needs-sign-in", "none", ["pour_tea"], true, "needs-sign-in"],
  ["cancelled", "none", ["pour_tea"], true, "needs-sign-in"],
] as const)(
  "shows an added tool server in state %s, sign-in %s, tools %j, enabled %s as %s",
  (connectionState, oauthStatus, spaceAllowedTools, enabled, expected) => {
    const rows = connectionOverview({
      integrations: { catalog: [], connections: [] },
      servers: [
        {
          id: "tea",
          name: "Tea",
          enabled,
          oauthStatus,
          connectionState,
          needsReview: false,
          spaceAllowedTools: [...spaceAllowedTools],
        },
      ],
      devices: [],
      channels: [],
    });
    expect(rows[0]?.state).toBe(expected);
  },
);

it("asks for a sign-in that was closed half-way, although the tools were reviewed before", () => {
  const server = { id: "tea", name: "Tea", enabled: true, needsReview: false };
  const rows = connectionOverview({
    integrations: { catalog: [], connections: [] },
    servers: [
      {
        ...server,
        oauthStatus: "none",
        unfinishedSignIn: true,
        connectionState: "not-connected",
        spaceAllowedTools: ["pour_tea"],
      },
    ],
    devices: [],
    channels: [],
  });
  expect(rows[0]?.state).toBe("needs-sign-in");
});
