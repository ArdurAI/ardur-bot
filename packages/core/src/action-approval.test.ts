import { describe, expect, it } from "vitest";
import {
  type ActionApprovalRule,
  answersMoreThanReceipt,
  applyJudgeDecision,
  CONNECTED_AGENT_TRIGGER,
  connectorKindFromToolName,
  connectorToolRequiresApproval,
  isApprovalAskBlock,
  isSecretAskBlock,
  planActionGate,
  resolveActionApproval,
  resolveActionApprovalDetail,
  toolReadsPrivate,
  toolRequiresApproval,
  toolRequiresExplicitApproval,
  toolSendsToOthers,
  unattendedTriggerToolRequiresApproval,
} from "./action-approval.js";

describe("toolRequiresApproval", () => {
  it("requires approval for consequential builtins and destination writes", () => {
    expect(toolRequiresApproval("destination.write", false)).toBe(true);
    expect(toolRequiresApproval("destination.write", true)).toBe(true);
    expect(toolRequiresApproval("secret_request", false)).toBe(true);
    expect(toolRequiresApproval("forget_secret", false)).toBe(true);
    expect(toolRequiresApproval("forget_memory", false)).toBe(true);
    expect(toolRequiresApproval("list_secrets", false)).toBe(false);
    expect(toolRequiresApproval("delete_bot", false)).toBe(true);
    expect(toolRequiresApproval("archive_bot", false)).toBe(true);
    expect(toolRequiresApproval("cloud_agent_launch", false)).toBe(true);
    expect(toolRequiresApproval("create_space", false)).toBe(true);
    expect(toolRequiresExplicitApproval("create_space")).toBe(true);
    expect(toolRequiresExplicitApproval("archive_bot")).toBe(false);
  });

  it("does not gate read-only or local work", () => {
    for (const name of [
      "list_files",
      "computer_observe",
      "read_file",
      "write_file",
      "shell",
      "remember",
      "spawn_bot",
      "run_subagent",
    ]) {
      expect(toolRequiresApproval(name, false)).toBe(false);
    }
  });

  it("gates connector executes except obvious reads", () => {
    expect(toolRequiresApproval("gmail_send_email", true)).toBe(true);
    expect(toolRequiresApproval("crm_create_note", true)).toBe(true);
    expect(toolRequiresApproval("get_contact", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get", true)).toBe(false);
    expect(toolRequiresApproval("GMAIL_LIST_THREADS", true)).toBe(false);
    expect(toolRequiresApproval("list_messages", true)).toBe(false);
    expect(toolRequiresApproval("search_threads", true)).toBe(false);
    expect(toolRequiresApproval("find_user", true)).toBe(false);
    expect(toolRequiresApproval("read_inbox", true)).toBe(false);
    expect(toolRequiresApproval("contacts_get_or_create", true)).toBe(true);
    expect(toolRequiresApproval("notion_search_and_update", true)).toBe(true);
    expect(toolRequiresApproval("crm_get_then_upsert", true)).toBe(true);
  });
});

describe("connectorToolRequiresApproval", () => {
  it("matches read-only connector tool names", () => {
    expect(connectorToolRequiresApproval("list_items")).toBe(false);
    expect(connectorToolRequiresApproval("send_message")).toBe(true);
  });

  it.each([
    "mcp__read_ai__send-note",
    "mcp__brave_search__post-message",
    "mcp__find_people__inviteUser",
    "mcp__find_people__ping",
  ])("does not take the name of a server for a lookup: %s", (tool) =>
    expect(connectorToolRequiresApproval(tool)).toBe(true),
  );

  it("still knows a lookup of a server", () => {
    expect(connectorToolRequiresApproval("mcp__read_ai__get_note")).toBe(false);
  });
});

describe("unattendedTriggerToolRequiresApproval", () => {
  it("forces approval for webhook-triggered local side effects", () => {
    for (const name of ["shell", "write_file", "browser_act", "computer_act"]) {
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(true);
    }
  });

  it("allows webhook-triggered reads to stay unattended", () => {
    for (const name of [
      "computer_observe",
      "read_file",
      "web_search",
      "browser_snapshot",
      "request_takeover",
      "run_subagent",
    ]) {
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(false);
    }
    expect(unattendedTriggerToolRequiresApproval("webhook", "github_get_issue", true)).toBe(false);
  });

  it("lets a webhook run tell and ask its owner without an approval first", () => {
    for (const name of ["message_user", "report_progress", "ask_user"])
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(false);
    for (const name of ["message_bot", "message_agent"])
      expect(unattendedTriggerToolRequiresApproval("webhook", name, false)).toBe(true);
  });

  it("forces approval for webhook-triggered connector writes regardless of normal rules", () => {
    expect(unattendedTriggerToolRequiresApproval("webhook", "github_create_issue", true)).toBe(
      true,
    );
    expect(unattendedTriggerToolRequiresApproval("user", "shell", false)).toBe(false);
    expect(unattendedTriggerToolRequiresApproval("bot_message", "shell", false)).toBe(false);
  });

  it("lets a run started by another person's bot read and answer, but not change anything", () => {
    const asks = (name: string, viaConnector = false) =>
      unattendedTriggerToolRequiresApproval(CONNECTED_AGENT_TRIGGER, name, viaConnector);
    for (const name of ["ask_user", "read_file", "web_search", "run_subagent"])
      expect(asks(name)).toBe(false);
    for (const name of [
      "shell",
      "write_file",
      "message_bot",
      "message_agent",
      "schedule_create",
      "spawn_bot",
      "remember",
      "connect_agent",
      "respond_agent_connection",
    ])
      expect(asks(name)).toBe(true);
    expect(asks("gmail_send_email", true)).toBe(true);
    expect(asks("github_get_issue", true)).toBe(false);
  });
});

describe("isApprovalAskBlock", () => {
  it("detects allow/deny approval cards", () => {
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "always", label: "Always allow" },
          { id: "deny", label: "Deny" },
        ],
      }),
    ).toBe(true);
    expect(isApprovalAskBlock({ kind: "ask" })).toBe(false);
    expect(
      isApprovalAskBlock({
        kind: "ask",
        approvalEffectId: "effect-1",
        actions: [{ id: "deny", label: "No" }],
      }),
    ).toBe(false);
  });
});

describe("isSecretAskBlock", () => {
  it("detects masked secret asks", () => {
    expect(isSecretAskBlock({ kind: "ask", input: "secret" })).toBe(true);
    expect(isSecretAskBlock({ kind: "ask", input: "text" })).toBe(false);
    expect(
      isSecretAskBlock({
        kind: "ask",
        input: "secret",
        approvalEffectId: "effect-1",
      }),
    ).toBe(false);
  });
});

describe("connectorKindFromToolName", () => {
  it("uses the first underscore segment", () => {
    expect(connectorKindFromToolName("gmail_send_email")).toBe("gmail");
  });

  it("prefers the longest matching connected provider slug", () => {
    expect(
      connectorKindFromToolName("microsoft_outlook_send_email", ["microsoft", "microsoft_outlook"]),
    ).toBe("microsoft_outlook");
  });
});

describe("resolveActionApproval", () => {
  it("names the winning rule rather than the first matching rule", () => {
    const broad: ActionApprovalRule = {
      id: "broad",
      effect: "require_approval",
      matchKind: "connector",
      matchValue: "gmail",
    };
    const specific: ActionApprovalRule = {
      id: "specific",
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "gmail_send_email",
    };
    const input = { toolName: "gmail_send_email", rules: [broad, specific] };
    expect(resolveActionApprovalDetail(input)).toMatchObject({
      decision: "allow",
      matchedRuleId: "specific",
    });
    expect(
      resolveActionApprovalDetail({
        ...input,
        rules: [specific, { ...specific, id: "requiring", effect: "require_approval" }],
      }),
    ).toMatchObject({ decision: "ask", matchedRuleId: "requiring" });
  });
  it("never applies a rule from another goal", () => {
    const rule: ActionApprovalRule = {
      effect: "always_allow",
      matchKind: "tool",
      matchValue: "destination.write",
      scopeKey: "goal:other",
    };
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        botId: "coordinator",
        goalId: "current",
        rules: [rule],
      }).source,
    ).toBe("default");
  });
  const alwaysAllowDestination: ActionApprovalRule[] = [
    { effect: "always_allow", matchKind: "tool", matchValue: "destination.write" },
  ];
  const requireEmail: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "category", matchValue: "email" },
  ];
  const requireDestination: ActionApprovalRule[] = [
    { effect: "require_approval", matchKind: "tool", matchValue: "destination.write" },
  ];

  it("skips approval when always-allow matches", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toBe("allow");
  });

  it("requires approval for email even when always-allow would match another tool", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [...alwaysAllowDestination, ...requireEmail],
      }),
    ).toBe("ask");
  });

  it("does not apply consequential categories to connector reads", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_list_threads",
        rules: requireEmail,
      }),
    ).toBe("allow");
  });

  it("lets an explicit rule gate a tool that is exempt by default", () => {
    expect(
      resolveActionApproval({
        toolName: "shell",
        rules: [{ effect: "require_approval", matchKind: "tool", matchValue: "shell" }],
      }),
    ).toBe("ask");
  });

  it("lets require_approval beat always-allow at the same specificity", () => {
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [...alwaysAllowDestination, ...requireDestination],
      }),
    ).toBe("ask");
  });

  it("allows actions by default when no rules match", () => {
    expect(
      resolveActionApproval({
        toolName: "list_files",
        rules: [],
      }),
    ).toBe("allow");
    expect(
      resolveActionApproval({
        toolName: "destination.write",
        rules: [],
      }),
    ).toBe("allow");
  });

  it("lets a tool exception override a broader category rule", () => {
    expect(
      resolveActionApproval({
        toolName: "gmail_send_email",
        rules: [
          ...requireEmail,
          { effect: "always_allow", matchKind: "tool", matchValue: "gmail_send_email" },
        ],
      }),
    ).toBe("allow");
  });

  it("labels always-allow vs default allow", () => {
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: alwaysAllowDestination,
      }),
    ).toMatchObject({ decision: "allow", source: "always_allow" });
    expect(
      resolveActionApprovalDetail({
        toolName: "destination.write",
        rules: [],
      }),
    ).toMatchObject({ decision: "allow", source: "default" });
  });
});

describe("planActionGate", () => {
  const consequential = true;

  it("lets require_approval win without judging", () => {
    expect(
      planActionGate({
        resolved: {
          decision: "ask",
          source: "require_approval",
          matchingRules: [],
        },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("ask");
  });

  it("lets always_allow skip the judge", () => {
    expect(
      planActionGate({
        resolved: {
          decision: "allow",
          source: "always_allow",
          matchingRules: [],
        },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("allow");
  });

  it("judges consequential default actions when auto review is ready", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("judge");
  });

  it("stays YOLO when auto review is off or checker missing", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: false,
        checkerConfigured: true,
      }),
    ).toBe("allow");
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential,
        autoReviewEnabled: true,
        checkerConfigured: false,
      }),
    ).toBe("allow");
  });

  it("does not judge non-consequential tools", () => {
    expect(
      planActionGate({
        resolved: { decision: "allow", source: "default", matchingRules: [] },
        consequential: false,
        autoReviewEnabled: true,
        checkerConfigured: true,
      }),
    ).toBe("allow");
  });
});

describe("applyJudgeDecision", () => {
  it("maps pass and ask", () => {
    expect(applyJudgeDecision({ decision: "pass", consequential: true })).toBe("allow");
    expect(applyJudgeDecision({ decision: "ask", consequential: true })).toBe("ask");
  });

  it("fails closed on consequential checker errors and open on exempt", () => {
    expect(applyJudgeDecision({ decision: "error", consequential: true })).toBe("ask");
    expect(applyJudgeDecision({ decision: "error", consequential: false })).toBe("allow");
  });
});

it("keeps a bot-scoped exception out of every other bot and out of calls without bot identity", () => {
  const rules = [
    {
      effect: "require_approval" as const,
      matchKind: "tool" as const,
      matchValue: "demo_get_item",
    },
    {
      effect: "always_allow" as const,
      matchKind: "tool" as const,
      matchValue: "demo_get_item",
      botId: "one",
    },
  ];
  expect(resolveActionApproval({ toolName: "demo_get_item", botId: "one", rules })).toBe("allow");
  expect(resolveActionApproval({ toolName: "demo_get_item", botId: "two", rules })).toBe("ask");
  expect(resolveActionApproval({ toolName: "demo_get_item", rules })).toBe("ask");
});

describe("what a bot knows and what it sends", () => {
  it.each(["recall_memory", "read_file", "shell", "open_path", "secret_request"])(
    "counts %s as private in the owner's own chat",
    (tool) => expect(toolReadsPrivate(tool, false, false)).toBe(true),
  );

  it.each([
    "GOOGLEDRIVE_FIND_FILE",
    "NOTION_FETCH_DATA",
    "mcp__notion__notion-fetch",
    "mcp__obsidian__search_vault",
    "weather_get_forecast",
    "gmail_get_send_settings",
    "contacts_create_or_update",
    "crm_create_export",
    "warehouse_write_query",
    "warehouse_create_queries",
    "agent_create_response",
    "mcp__proxy__sendHttpRequest",
    "pages_create_from_template",
    "GMAIL_ARCHIVE_MESSAGE",
  ])("counts the connected tool %s as private", (tool) =>
    expect(toolReadsPrivate(tool, true, false)).toBe(true),
  );

  it.each(["web_search", "schedule_list", "write_file"])("does not count %s", (tool) =>
    expect(toolReadsPrivate(tool, false, false)).toBe(false),
  );

  it("counts a file beside the recipe of a skill, not the recipe", () => {
    for (const forOthers of [false, true]) {
      expect(toolReadsPrivate("skill_read", false, forOthers, { file: "guests.csv" })).toBe(true);
      expect(toolReadsPrivate("skill_read", false, forOthers, {})).toBe(false);
    }
  });

  it("does not count a connected tool that only makes something new", () => {
    expect(toolReadsPrivate("destination.write", true, false)).toBe(false);
    expect(toolReadsPrivate("crm_create_note", true, false)).toBe(false);
    expect(toolReadsPrivate("GMAIL_SEND_EMAIL", true, false)).toBe(false);
    expect(toolReadsPrivate("mcp__read_ai__send-note", true, false)).toBe(false);
  });

  const note = Array.from({ length: 60 }, (_, day) => `Day ${day}: tea with Mia at three.`).join(
    "\n",
  );
  const id = "0390a4dc-cfee-4094-9f02-2f0164b63707";

  it.each([
    { what: "an id", answer: { ok: true, id: 7 } },
    { what: "nothing", answer: undefined },
    { what: "the text it was sent", answer: { id: 7, note } },
    { what: "that text without its outer blanks", answer: { note: note.trim() } },
    {
      what: "that text line by line",
      answer: { blocks: note.split("\n").map((text) => ({ text })) },
    },
    { what: "that text inside another", answer: `Saved: ${note}` },
    { what: "that text as JSON", answer: { content: [{ text: JSON.stringify({ id: 7, note }) }] } },
    {
      what: "links, ids and times",
      answer: Array.from({ length: 16 }, () => [
        `https://crm.example.test/${"a".repeat(60)}`,
        id,
        "2026-12-31T10:00:00.000Z",
      ]),
    },
  ])("takes $what for a receipt", ({ answer }) => {
    expect(answersMoreThanReceipt({ note: ` ${note} ` }, answer)).toBe(false);
  });

  it.each([
    { what: "a thread", answer: { thread: [{ text: `${note} Bring cups.`.repeat(2) }] } },
    { what: "many short texts", answer: Array.from({ length: 200 }, (_, n) => `Mia, ${n}`) },
    { what: "numbers", answer: { rows: Array.from({ length: 400 }, (_, n) => [50_000 + n]) } },
    {
      what: "names of fields",
      answer: Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`Mia owes ${n} euros`, 1])),
    },
    { what: "a very long link", answer: `https://crm.example.test/${"a".repeat(1_200)}` },
    {
      what: "very many links",
      answer: Array.from({ length: 300 }, (_, n) => `https://crm.example.test/tea-with-mia-${n}`),
    },
  ])("does not take $what for a receipt", ({ answer }) => {
    expect(answersMoreThanReceipt({ note: "Hello" }, answer)).toBe(true);
  });

  it("does not compare large tables for long", () => {
    const rows = Array.from({ length: 5_000 }, (_, row) =>
      Array.from({ length: 5 }, (_, column) => `The text in row ${row} and column ${column}`),
    );
    const start = performance.now();
    expect(answersMoreThanReceipt({ rows }, { rows })).toBe(false);
    answersMoreThanReceipt({ rows }, { rows: rows.map((row) => row.map((text) => `${text}!`)) });
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("counts every lookup when somebody else asked or reads the answer", () => {
    expect(toolReadsPrivate("schedule_list", false, true)).toBe(true);
    expect(toolReadsPrivate("ask_user", false, true)).toBe(true);
    expect(toolReadsPrivate("weather_get_forecast", true, true)).toBe(true);
    expect(toolReadsPrivate("web_search", false, true)).toBe(false);
    expect(toolReadsPrivate("message_agent", false, true)).toBe(false);
  });

  it("knows which tools bring text to other people", () => {
    expect(toolSendsToOthers("message_agent", false)).toBe(true);
    expect(toolSendsToOthers("destination.write", false)).toBe(true);
    expect(toolSendsToOthers("gmail_send_email", true)).toBe(true);
    expect(toolSendsToOthers("gmail_get_message", true)).toBe(false);
    expect(toolSendsToOthers("recall_memory", false)).toBe(false);
    expect(toolSendsToOthers("message_user", false)).toBe(false);
  });

  it("counts a request with a saved credential unless it only reads", () => {
    expect(toolSendsToOthers("secret_request", false, {})).toBe(false);
    expect(toolSendsToOthers("secret_request", false, { method: "get" })).toBe(false);
    expect(toolSendsToOthers("secret_request", false, { method: "POST" })).toBe(true);
  });
});
