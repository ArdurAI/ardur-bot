import type { ActionApprovalRule as StoredActionApprovalRule } from "@ardurbot/contracts";

const APPROVAL_EXEMPT_TOOLS = new Set([
  "computer_observe",
  "computer_act",
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "list_files",
  "read_file",
  "write_file",
  "shell",
  "open_path",
  "launch_app",
  "remember",
  "request_takeover",
  "request_secret",
  "run_subagent",
  "spawn_bot",
  "schedule_create",
  "schedule_list",
  "schedule_cancel",
]);

const APPROVAL_REQUIRED_BUILTIN_TOOLS = new Set([
  "destination.write",
  "delete_bot",
  "archive_bot",
  "secret_request",
  "forget_secret",
  "forget_memory",
  "cloud_agent_launch",
  "cloud_agent_reply",
  "cloud_agent_cancel",
]);
const EXPLICIT_APPROVAL_BUILTIN_TOOLS = new Set(["create_space"]);

/** Progress and questions stay in the bot's own chat, where its answer arrives without asking too. */
const UNATTENDED_SAFE_BUILTIN_TOOLS = new Set([
  "ask_user",
  "board_ready",
  "board_show",
  "browser_snapshot",
  "cloud_agent_status",
  "computer_observe",
  "delegation_status",
  "list_bots",
  "list_files",
  "list_secrets",
  "message_user",
  "read_file",
  "recall_memory",
  "report_progress",
  "request_takeover",
  "run_subagent",
  "schedule_list",
  "scratchpad_list",
  "skill_read",
  "web_fetch",
  "web_search",
]);

const READ_ONLY_CONNECTOR_PATTERN = /(^|_)(get|list|search|find|read)(_|$)/i;
const MUTATING_CONNECTOR_PATTERN =
  /(^|_)(accept|add|approve|archive|assign|buy|cancel|charge|checkout|close|commit|copy|create|delete|deploy|disable|enable|execute|forward|grant|invite|link|mark|merge|modify|move|patch|pay|post|publish|purchase|put|register|reject|remove|rename|replace|reply|reset|revoke|run|schedule|send|set|share|start|stop|submit|subscribe|trigger|unassign|unlink|unsubscribe|update|upload|upsert|write)(_|$)/i;
const COMPOUND_CONNECTOR_ACTION_PATTERN = /_(and|or|then)_/i;

const EMAIL_CONNECTOR_SLUGS = new Set(["gmail", "outlook", "microsoft_outlook"]);
const PURCHASE_CONNECTOR_SLUGS = new Set(["stripe", "shopify", "paypal", "square"]);

export type ActionApprovalRule = Pick<
  StoredActionApprovalRule,
  "effect" | "matchKind" | "matchValue" | "botId"
> &
  Partial<Pick<StoredActionApprovalRule, "scopeKey" | "id">>;

export function connectorKindFromToolName(toolName: string, connectorKinds: string[] = []): string {
  const normalizedTool = toolName.toLowerCase();
  const matched = connectorKinds
    .map((kind) => kind.toLowerCase())
    .filter((kind) => normalizedTool === kind || normalizedTool.startsWith(`${kind}_`))
    .sort((left, right) => right.length - left.length)[0];
  if (matched) return matched;
  const [segment] = toolName.split("_");
  return (segment ?? toolName).toLowerCase();
}

/** The name a server gave its tool, in words: `mcp__read_ai__send-note` becomes `send_note`. */
function ownToolName(toolName: string): string {
  const own = /^mcp__.+?__(.+)$/.exec(toolName)?.[1] ?? toolName;
  return own.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_");
}

export function connectorToolRequiresApproval(toolName: string): boolean {
  // The words of a server's name say nothing about what its tool does.
  return [toolName, ownToolName(toolName)].some(
    (name) =>
      MUTATING_CONNECTOR_PATTERN.test(name) ||
      COMPOUND_CONNECTOR_ACTION_PATTERN.test(name) ||
      !READ_ONLY_CONNECTOR_PATTERN.test(name),
  );
}

export function toolRequiresApproval(toolName: string, viaConnector: boolean): boolean {
  if (APPROVAL_EXEMPT_TOOLS.has(toolName)) return false;
  if (toolRequiresExplicitApproval(toolName)) return true;
  if (APPROVAL_REQUIRED_BUILTIN_TOOLS.has(toolName)) return true;
  if (viaConnector) return connectorToolRequiresApproval(toolName);
  return false;
}

/** Security-boundary changes cannot be auto-reviewed or permanently allowed. */
export function toolRequiresExplicitApproval(toolName: string): boolean {
  return EXPLICIT_APPROVAL_BUILTIN_TOOLS.has(toolName);
}

/** Stands in for the trigger of a run that another person's bot started with a message. */
export const CONNECTED_AGENT_TRIGGER = "agent_connection";

/**
 * Runs that somebody else can start, through a webhook or a connected bot, may inspect state
 * unattended, but side effects always need the owner.
 */
export function unattendedTriggerToolRequiresApproval(
  trigger: string,
  toolName: string,
  viaConnector: boolean,
): boolean {
  if (trigger !== "webhook" && trigger !== CONNECTED_AGENT_TRIGGER) return false;
  return viaConnector
    ? connectorToolRequiresApproval(toolName)
    : !UNATTENDED_SAFE_BUILTIN_TOOLS.has(toolName);
}

/** In the owner's own chats, only these tools of Ardur count: most work looks something up. */
const PRIVATE_READ_TOOLS = new Set([
  "open_path",
  "read_file",
  "recall_memory",
  "secret_request",
  "shell",
]);

/** What tells a bot nothing about its owner. Everything else counts when somebody else asked. */
const NOTHING_PRIVATE_TOOLS = new Set([
  "connect_agent",
  "message_agent",
  "message_user",
  "remember",
  "report_progress",
  "respond_agent_connection",
  "run_subagent",
  "save_memory",
  "skill_read",
  "web_fetch",
  "web_search",
  "write_file",
]);

/**
 * Whether the result of a tool may hold something from the owner's notes or files. `forOthers`:
 * somebody else started the work or reads the answer, so whatever the bot looks up counts.
 */
export function toolReadsPrivate(
  toolName: string,
  viaConnector: boolean,
  forOthers: boolean,
  args: { file?: unknown } = {},
): boolean {
  // The recipe of a skill tells nothing. A file beside it can be a list of customers.
  if (!viaConnector && toolName === "skill_read" && args.file) return true;
  if (forOthers) return viaConnector || !NOTHING_PRIVATE_TOOLS.has(toolName);
  if (!viaConnector) return PRIVATE_READ_TOOLS.has(toolName);
  // Names do not tell whose notes an app holds, so all it answers counts. Only a call that makes
  // something new answers with what the bot itself wrote.
  const name = ownToolName(toolName);
  const rest = name.replace(/(^|_)(create|send|write)(?=_|$)/gi, "$1");
  return (
    rest === name ||
    CONTENT_NOUN_PATTERN.test(rest) ||
    READ_ONLY_CONNECTOR_PATTERN.test(rest) ||
    connectorToolChanges(rest)
  );
}

/** What a call can make whose answer is more than a receipt, such as the rows of a query. */
const CONTENT_NOUN_PATTERN =
  /(^|_)((answer|backup|clone|code|command|completion|download|duplicate|execution|export|job|prompt|report|request|response|result|run|session|snapshot|sql|template|transcript|view)s?|cop(y|ies)|quer(y|ies)|summar(y|ies))(_|$)/i;

const RECEIPT_LENGTH = 1_000;
/** Links, ids and times belong to a receipt, up to this many and up to this length each. */
const RECEIPT_DETAILS = 50;
const RECEIPT_DETAIL_LENGTH = 100;
const RECEIPT_DETAIL_PATTERN =
  /https?:\/\/[^\s"'<>]+|\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:?\d\d)?/gi;
/** Comparing more letters than this would hold up everything else the program does. */
const COMPARED_LENGTH = 50_000_000;

/**
 * Whether the answer to a call holds much that the bot did not send itself. A receipt does not. A
 * thread or a table does, whatever the call is named.
 */
export function answersMoreThanReceipt(args: unknown, answer: unknown): boolean {
  const sent = new Set(contentOf(args));
  const allSent = [...sent].join("\n");
  const longSent = [...sent]
    .filter((text) => text.length >= 20)
    .sort((one, two) => two.length - one.length);
  let compared = 0;
  let details = 0;
  let length = 0;
  for (const text of contentOf(answer)) {
    if (sent.has(text)) continue;
    compared += allSent.length + text.length * longSent.length;
    if (compared > COMPARED_LENGTH) return true;
    // A service can cut a text into pieces, or put it into a longer one.
    if (allSent.includes(text)) continue;
    let rest = text;
    for (const own of longSent) if (own.length <= rest.length) rest = rest.replaceAll(own, "");
    rest = rest.replace(RECEIPT_DETAIL_PATTERN, (detail) => {
      details += 1;
      return details > RECEIPT_DETAILS ? detail : detail.slice(RECEIPT_DETAIL_LENGTH);
    });
    length += rest.length;
    if (length > RECEIPT_LENGTH) return true;
  }
  return false;
}

/** The texts and numbers in a value, and names of fields that are texts themselves. */
function* contentOf(value: unknown): Generator<string> {
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (typeof next === "number" || typeof next === "bigint") yield String(next);
    else if (typeof next === "string") {
      const text = next.trim();
      const inside = /^[[{]/.test(text) ? parsedJson(text) : undefined;
      if (inside) open.push(inside);
      else if (text) yield text;
    } else if (next && typeof next === "object") {
      for (const [name, item] of Object.entries(next)) {
        if (/\s/.test(name)) yield name.trim();
        open.push(item);
      }
    }
  }
}

function parsedJson(text: string): object | undefined {
  try {
    return JSON.parse(text) as object;
  } catch {
    return undefined;
  }
}

function connectorToolChanges(toolName: string): boolean {
  return (
    MUTATING_CONNECTOR_PATTERN.test(toolName) || COMPOUND_CONNECTOR_ACTION_PATTERN.test(toolName)
  );
}

/** Whether a tool can bring text to other people. After a private read each such call asks. */
export function toolSendsToOthers(
  toolName: string,
  viaConnector: boolean,
  args: Record<string, unknown> = {},
): boolean {
  if (toolName === "message_agent" || toolName === "destination.write") return true;
  if (toolName === "secret_request")
    return !["GET", "HEAD"].includes(String(args.method ?? "GET").toUpperCase());
  return viaConnector && connectorToolRequiresApproval(toolName);
}

function categoryMatches(category: string, toolName: string, connectorKind: string): boolean {
  const normalized = category.toLowerCase();
  const consequential = connectorToolRequiresApproval(toolName);
  if (normalized === "email") {
    if (EMAIL_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /send.*mail|gmail_send|outlook_send/i.test(toolName);
  }
  if (normalized === "purchase") {
    if (PURCHASE_CONNECTOR_SLUGS.has(connectorKind.toLowerCase())) return consequential;
    return consequential && /purchase|pay_|charge|checkout|buy_/i.test(toolName);
  }
  return false;
}

function ruleMatches(rule: ActionApprovalRule, toolName: string, connectorKind: string): boolean {
  const value = rule.matchValue.toLowerCase();
  switch (rule.matchKind) {
    case "tool":
      return toolName.toLowerCase() === value;
    case "connector":
      return connectorKind.toLowerCase() === value;
    case "category":
      return categoryMatches(rule.matchValue, toolName, connectorKind);
    default:
      return false;
  }
}

function ruleSpecificity(rule: ActionApprovalRule): number {
  switch (rule.matchKind) {
    case "tool":
      return 3 + (rule.botId ? 3 : 0);
    case "connector":
      return 2 + (rule.botId ? 3 : 0);
    case "category":
      return 1 + (rule.botId ? 3 : 0);
    default:
      return 0;
  }
}

export type ActionApprovalSource = "require_approval" | "always_allow" | "default" | "space_policy";

export type ActionApprovalResolved = {
  decision: "ask" | "allow";
  source: ActionApprovalSource;
  matchingRules: ActionApprovalRule[];
  matchedRuleId?: string;
};

/** Deterministic rule resolution. Always-allow and require-approval both beat the default. */
export function resolveActionApprovalDetail(input: {
  toolName: string;
  botId?: string;
  goalId?: string | null;
  connectorKind?: string;
  rules: ActionApprovalRule[];
  integrationApproval?: "ask-first" | "allow";
}): ActionApprovalResolved {
  if (input.integrationApproval === "ask-first")
    return { decision: "ask", source: "space_policy", matchingRules: [] };
  const connectorKind = input.connectorKind ?? connectorKindFromToolName(input.toolName);
  const matchingRules = input.rules.filter(
    (rule) =>
      (!rule.scopeKey ||
        rule.scopeKey === "all" ||
        (input.botId !== undefined && rule.scopeKey === `bot:${input.botId}`) ||
        (input.goalId !== undefined &&
          input.goalId !== null &&
          rule.scopeKey === `goal:${input.goalId}`)) &&
      (!rule.botId || rule.botId === input.botId) &&
      ruleMatches(rule, input.toolName, connectorKind),
  );
  if (matchingRules.length === 0) {
    return {
      decision: "allow",
      source: input.integrationApproval === "allow" ? "space_policy" : "default",
      matchingRules,
    };
  }

  const highestSpecificity = Math.max(...matchingRules.map(ruleSpecificity));
  const winners = matchingRules.filter((rule) => ruleSpecificity(rule) === highestSpecificity);
  const requiringRule = winners.find((rule) => rule.effect === "require_approval");
  if (requiringRule) {
    return {
      decision: "ask",
      source: "require_approval",
      matchingRules,
      ...(requiringRule.id ? { matchedRuleId: requiringRule.id } : {}),
    };
  }
  return {
    decision: "allow",
    source: "always_allow",
    matchingRules,
    ...(winners[0]?.id ? { matchedRuleId: winners[0].id } : {}),
  };
}

export function resolveActionApproval(input: {
  toolName: string;
  botId?: string;
  goalId?: string | null;
  connectorKind?: string;
  rules: ActionApprovalRule[];
}): "ask" | "allow" {
  return resolveActionApprovalDetail(input).decision;
}

export type AutoReviewJudgeDecision = "pass" | "ask" | "error";

/**
 * Pure combiner for Auto Review after rule resolution.
 * Rules win: require_approval asks, always_allow runs. Only the default path may call a judge.
 * The judge only escalates to ask; it never silent-denies.
 */
export function planActionGate(input: {
  resolved: ActionApprovalResolved;
  consequential: boolean;
  autoReviewEnabled: boolean;
  checkerConfigured: boolean;
}): "ask" | "allow" | "judge" {
  if (input.resolved.decision === "ask") return "ask";
  if (input.resolved.source === "always_allow") return "allow";
  if (
    input.consequential &&
    input.autoReviewEnabled &&
    input.checkerConfigured &&
    input.resolved.source === "default"
  ) {
    return "judge";
  }
  return "allow";
}

/** Map a judge outcome onto ask/allow. Errors fail closed on consequential tools. */
export function applyJudgeDecision(input: {
  decision: AutoReviewJudgeDecision;
  consequential: boolean;
}): "ask" | "allow" {
  if (input.decision === "pass") return "allow";
  if (input.decision === "ask") return "ask";
  return input.consequential ? "ask" : "allow";
}

export function isSecretAskBlock(block: {
  kind: string;
  input?: string;
  approvalEffectId?: string;
}): boolean {
  return block.kind === "ask" && block.input === "secret" && !block.approvalEffectId;
}

export function isApprovalAskBlock(block: {
  kind: string;
  approvalEffectId?: string;
  actions?: Array<{ id: string; label: string }>;
}): boolean {
  if (block.kind !== "ask" || !block.approvalEffectId || !block.actions?.length) return false;
  const actionIds = new Set(block.actions.map((action) => action.id));
  return (
    actionIds.has("allow") &&
    actionIds.has("deny") &&
    [...actionIds].every((id) => id === "allow" || id === "always" || id === "deny")
  );
}

/** Suggestions only use the same conservative read classifier as unattended execution. */
export function isReadPolicyTool(toolName: string): boolean {
  if (toolRequiresExplicitApproval(toolName)) return false;
  if (UNATTENDED_SAFE_BUILTIN_TOOLS.has(toolName))
    return !["request_takeover", "run_subagent"].includes(toolName);
  return (
    !APPROVAL_EXEMPT_TOOLS.has(toolName) &&
    !APPROVAL_REQUIRED_BUILTIN_TOOLS.has(toolName) &&
    !connectorToolRequiresApproval(toolName)
  );
}
