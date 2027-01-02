import type { DeviceScope } from "@ardurbot/contracts";
import { ALL_DEVICE_SCOPES } from "@ardurbot/contracts";

export type RemoteAuthority = Readonly<
  Record<"home" | "space" | "bot" | "user" | "device", readonly string[]>
>;
export const REMOTE_PRESENCE_MAX_AGE_MS = 10 * 60_000;

export function effectiveRemoteAuthority(authority: RemoteAuthority): DeviceScope[] {
  return ALL_DEVICE_SCOPES.filter((scope) =>
    Object.values(authority).every((layer) => layer.includes(scope)),
  );
}

// Positive allowlist: connector naming, model hints and approval exemptions are not risk evidence.
const ORDINARY_TOOLS = new Set([
  "board_ready",
  "board_show",
  "computer_observe",
  "browser_snapshot",
  "list_files",
  "read_file",
  "read_comparison_artifact",
  "web_search",
  "web_fetch",
  "recall_memory",
  "scratchpad_list",
  "skill_read",
  "schedule_list",
  "cloud_agent_status",
  "ask_user",
  "request_takeover",
  "message_user",
  "report_progress",
  "attach_artifact",
  "complete_task",
  "run_subagent",
  "message_bot",
  "spawn_bot",
  "handoff_to_bot",
  "ask_members",
]);
const DELEGATION_TOOLS = new Set([
  "run_subagent",
  "message_bot",
  "spawn_bot",
  "handoff_to_bot",
  "ask_members",
  "assign",
]);
const FORBIDDEN_TOOLS = new Set([
  "add_mcp_server",
  "cloud_agent_launch",
  "cloud_agent_reply",
  "create_space",
  "connect_agent",
  "respond_agent_connection",
  "message_agent",
  "schedule_create",
  "secret_request",
  "request_secret",
  "forget_secret",
  "enrol_connector",
  "pair_device",
  "set_tool_policy",
  "always_allow",
  "update_bot",
]);
export function remotePermissionExpansion(tool: string): boolean {
  return (
    FORBIDDEN_TOOLS.has(tool) ||
    /(?:^|[._-])(?:pairing|enroll?|polic(?:y|ies)|permissions?|credentials?|always_allow)(?:[._-]|$)/i.test(
      tool,
    )
  );
}
export function classifyRemoteTool(tool: string): "ordinary" | "consequential" {
  return ORDINARY_TOOLS.has(tool) ? "ordinary" : "consequential";
}
export type RemoteDenialKind = "authority" | "presence";
export type RemotePolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: string;
      kind: RemoteDenialKind;
      /** The owner may still allow this one action at home. The device itself gains nothing. */
      askAtHome: boolean;
    };
export function checkRemoteTool(input: {
  tool: string;
  authority: RemoteAuthority;
  revoked: boolean;
  lastPresenceAt: number | null;
  now: number;
}): RemotePolicyDecision {
  const refuse = (reason: string): RemotePolicyDecision => ({
    allowed: false,
    reason,
    kind: "authority",
    askAtHome: false,
  });
  if (input.revoked) return refuse("This device is no longer allowed to run work.");
  if (remotePermissionExpansion(input.tool))
    return refuse("Change permissions or connections at home.");
  const scopes = effectiveRemoteAuthority(input.authority);
  if (!scopes.includes("dispatch")) return refuse("This device may not start work.");
  // The other bot would work under the same device's limits, so a yes at home could not help.
  if (DELEGATION_TOOLS.has(input.tool) && !scopes.includes("delegate"))
    return refuse("A task from this device may not give work to others. Do it yourself.");
  if (!scopes.includes(classifyRemoteTool(input.tool))) {
    return {
      allowed: false,
      reason: "This action needs approval at home.",
      kind: "authority",
      askAtHome: true,
    };
  }
  if (
    classifyRemoteTool(input.tool) === "consequential" &&
    (input.lastPresenceAt === null ||
      input.lastPresenceAt > input.now ||
      input.now - input.lastPresenceAt >= REMOTE_PRESENCE_MAX_AGE_MS)
  ) {
    return {
      allowed: false,
      reason: "Confirm your presence before this action runs.",
      kind: "presence",
      askAtHome: true,
    };
  }
  return { allowed: true };
}
