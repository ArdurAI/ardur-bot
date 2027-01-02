import type { HostCommandApproval } from "@ardurbot/contracts";
import { HOST_INTEGRATIONS, hostIntegrationCommand } from "@ardurbot/contracts";
import { describe, expect, it } from "vitest";
import {
  answerTooLong,
  approvalNotice,
  approvalQuestion,
  buildAnswerAskBlock,
  buildApprovalAskBlock,
  privateMessageTooLong,
} from "./approval-ask.js";

function commandAsk(argv: string[], secrets: string[] = []) {
  const hostCommand: HostCommandApproval = {
    id: "github",
    argv,
    identity: "fixture-account",
    workspace: "fixture-workspace",
    cwd: "/workspace",
    computerId: "computer",
  };
  return buildApprovalAskBlock(
    "effect",
    "mcp__fixture__execute_command",
    { args: argv.slice(1) },
    secrets,
    {
      integration: {
        vendorName: "Fixture",
        toolId: "execute_command",
        description: "Execute a command.",
        hostCommand,
      },
    },
  );
}

describe("buildApprovalAskBlock", () => {
  it.each(["", "+", "-", ".", "(", "'", '"', "\n", "\n+", "+.-"])(
    "redacts credentials after prefix %j in commands and array details",
    (prefix) => {
      const token = `eyJ${"x".repeat(24)}.${"y".repeat(16)}.${"z".repeat(30)}`;
      for (const value of [
        "postgres://example:placeholder@example.test/db",
        "https://example:placeholder@example.test/path",
        "API_KEY=placeholder",
        token,
      ]) {
        const argument = `${prefix}${value}`;
        const command = commandAsk(["gh", "issue", "create", "--body", argument]);
        const array = buildApprovalAskBlock("effect", "write_file", { values: [argument] }, []);
        for (const block of [command, array]) {
          expect(JSON.stringify(block)).not.toContain("placeholder");
          expect(JSON.stringify(block)).not.toContain(token);
        }
      }
    },
  );
  it("bounds redaction of repeated JWT prefixes in a large argument", () => {
    const value = "eyJ-".repeat(32 * 1024);
    const start = performance.now();
    const block = commandAsk(["gh", value]);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(block.text).toContain(value);
  });
  it.each(["", "prefix-"])("redacts a JWT with prefix %s", (prefix) => {
    const token = `eyJ${"x".repeat(24)}.${"y".repeat(16)}.${"z".repeat(30)}`;
    expect(commandAsk(["gh", `${prefix}${token}`]).text).not.toContain(token);
  });
  it.each(["command", "array", "file"])(
    "formats a 64 KiB %s argument within one second",
    (kind) => {
      const value = "x".repeat(64 * 1024);
      const start = performance.now();
      const block =
        kind === "command"
          ? commandAsk(["gh", "issue", "create", "--body", value])
          : buildApprovalAskBlock(
              "effect",
              "write_file",
              kind === "array" ? { values: [value] } : { path: "file.txt", content: value },
              [],
            );
      expect(performance.now() - start).toBeLessThan(1000);
      if (kind === "command") expect(block.text).toContain(value);
      if (kind === "array") expect(block.detail).toContain(value);
      if (kind === "file") expect(block.preformatted).toBeUndefined();
    },
  );
  it.each([
    ["github", ["issue", "list"]],
    ["gitlab", ["mr", "list"]],
    ["aws", ["s3", "rm", "s3://example-bucket", "--recursive"]],
    ["google-cloud", ["compute", "instances", "list"]],
    ["azure", ["group", "list"]],
    ["kubernetes", ["delete", "deployment", "example"]],
    ["jenkins", ["build", "example"]],
  ] as const)(
    "shows the fixed %s program and every argument without an always-allow action",
    (id, args) => {
      const argv = hostIntegrationCommand(id, { args });
      const block = commandAsk(argv);
      expect(block).toMatchObject({
        text: [HOST_INTEGRATIONS[id].command, ...args].map((value) => `'${value}'`).join(" "),
        preformatted: true,
        detail:
          "Identity: fixture-account\nWorkspace: fixture-workspace\nWorking directory: '/workspace'",
        actions: [
          { id: "allow", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
      });
    },
  );
  it("quotes whitespace, empty arguments, quotes, Markdown, and shell metacharacters verbatim", () => {
    const block = commandAsk([
      "gh",
      "issue",
      "create",
      "--title",
      "it's $(false); `false` \\ **[label]**",
      "",
    ]);
    expect(block).toMatchObject({
      text: "'gh' 'issue' 'create' '--title' 'it'\"'\"'s $(false); `false` \\ **[label]**' ''",
    });
  });
  it("retains maximum-length argv through the final argument", () => {
    const argv = [
      "gh",
      "issue",
      ...Array.from({ length: 47 }, (_, index) => `${index}-`.padEnd(4096, "x")),
    ];
    const block = commandAsk(argv);
    expect(block.text).toBe(argv.map((arg) => `'${arg}'`).join(" "));
    expect(block.text).not.toContain("…");
  });
  it("redacts known secrets before quoting and masks secret-looking arguments only in the display", () => {
    const argv = [
      "gh",
      "issue",
      "create",
      "--title",
      "known'private",
      "--token",
      "fixture-value",
      "--api-key=fixture-key",
      "ghp_fixturevalue123",
      "Bearer fixture-bearer",
      '{"password":"fixture password"}',
    ];
    const original = [...argv];
    const block = commandAsk(argv, ["known'private"]);
    const display = JSON.stringify(block);
    for (const hidden of [
      "known",
      "fixture-value",
      "fixture-key",
      "ghp_fixturevalue123",
      "fixture-bearer",
      "fixture password",
    ])
      expect(display).not.toContain(hidden);
    expect(block.text).toContain("'[redacted]'");
    expect(block.text).toContain("'--api-key=[redacted]'");
    expect(argv).toEqual(original);
  });
  it.each(["synthetic_write", "graphql_mutation", "cloud_agent_reply"])(
    "retains primitive and nested array payloads for %s",
    (toolName) => {
      const args = {
        ids: ["first", "last"],
        nested: {
          edits: [{ values: [false, 0, "x".repeat(5000), "tail"], password: "fixture-hidden" }],
        },
      };
      const block = buildApprovalAskBlock(
        "effect",
        toolName,
        args,
        [],
        toolName === "synthetic_write"
          ? {
              integration: {
                vendorName: "Fixture",
                toolId: toolName,
                description: "Write content.",
              },
            }
          : undefined,
      );
      if (block.kind !== "ask") throw new Error("Expected an approval");
      expect(block.preformatted).toBe(true);
      expect(block.detail).toContain('"first"');
      expect(block.detail).toContain('"last"');
      expect(block.detail).toContain("x".repeat(5000));
      expect(block.detail).toContain('"tail"');
      expect(block.detail).toContain("false");
      expect(block.detail).toContain("[redacted]");
      expect(block.detail).not.toContain("fixture-hidden");
    },
  );
  it("never falls back to prose when a host command snapshot is missing", () => {
    expect(() =>
      buildApprovalAskBlock(
        "effect",
        "mcp__fixture__execute_command",
        { args: ["issue", "list"] },
        [],
        {
          integration: {
            vendorName: "Fixture",
            toolId: "execute_command",
            description: "Execute a command.",
            hostCommandRequired: true,
          },
        },
      ),
    ).toThrow("command preview is unavailable");
  });
  it("names a vendor and manifest action with a repository target, keeping raw ids in detail", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "mcp__synthetic__synthetic_write",
      {
        owner: "ardurai",
        repo: "ardur-bot",
        issue_number: 12,
      },
      [],
      {
        integration: {
          vendorName: "GitHub",
          toolId: "synthetic_write",
          description: "Create a pull request comment. Extra instructions are not a title.",
        },
        allowAlways: false,
      },
    );
    expect(block).toMatchObject({
      text: "Save this to GitHub?",
      detail:
        "synthetic_write · mcp__synthetic__synthetic_write\nGitHub\nCreate a pull request comment.\nDestination: ardurai/ardur-bot#12",
      actions: [
        { id: "allow", label: "Save" },
        { id: "deny", label: "Cancel", outcome: "cancelled" },
      ],
    });
  });
  it("redacts and bounds integration descriptions and targets without rendering manifest Markdown", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "synthetic_write",
      { repository: "secret-repo" },
      ["secret-repo", "secret-description"],
      {
        integration: {
          vendorName: "Synthetic",
          toolId: "synthetic_write",
          description: `**Create** <b>a</b> [comment] secret-description ${"x".repeat(1000)}`,
        },
      },
    );
    expect(block.kind).toBe("ask");
    if (block.kind !== "ask") throw new Error("expected ask");
    expect(block.text).toBe("Save this to Synthetic?");
    expect(block.detail).toContain("Create a comment");
    expect(block.text.length).toBeLessThanOrEqual(501);
    expect(JSON.stringify(block)).not.toContain("secret-description");
    expect(JSON.stringify(block)).not.toContain("secret-repo");
    expect(block.detail).toContain("synthetic_write");
  });
  it("handles empty descriptions and non-repository targets without inventing a vendor action", () => {
    expect(
      buildApprovalAskBlock("effect", "synthetic_write", { title: "An item" }, [], {
        integration: { vendorName: "Synthetic", toolId: "synthetic_write", description: "" },
      }),
    ).toMatchObject({
      text: "Save this to Synthetic?",
      detail: "synthetic_write\nSynthetic\nWrite content\nAn item",
    });
  });
  it("binds the approval to its effect and redacts secrets", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "gmail_send_email",
      { to: "person@example.test", body: "token-secret" },
      ["token-secret"],
    );

    expect(block).toMatchObject({
      kind: "ask",
      approvalEffectId: "effect-1",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "always", label: "Always allow this tool" },
        { id: "deny", label: "Deny" },
      ],
    });
    expect(JSON.stringify(block)).not.toContain("token-secret");
  });

  it("bounds model-controlled summaries and details", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "destination.write",
      { title: "t".repeat(1_000), body: "b".repeat(10_000) },
      [],
    );

    expect(block.kind).toBe("ask");
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.text.length).toBeLessThanOrEqual(501);
    expect(block.detail?.length).toBeLessThanOrEqual(4_001);
  });

  it("includes an optional review reason as the first detail line", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "gmail_send_email",
      { to: "person@example.test", subject: "Hi" },
      [],
      { reviewReason: "Sends email outside the draft-only task." },
    );

    expect(block.kind).toBe("ask");
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail?.startsWith("Sends email outside the draft-only task.")).toBe(true);
    expect(block.detail).toContain("to: person@example.test");
  });

  it("uses a one-time create or cancel choice for a new security boundary", () => {
    const block = buildApprovalAskBlock(
      "effect-1",
      "create_space",
      { name: "Customer support" },
      [],
    );

    expect(block).toMatchObject({
      kind: "ask",
      text: "Create space “Customer support”?",
      actions: [
        { id: "allow", label: "Create space", outcome: "created" },
        { id: "deny", label: "Cancel", outcome: "cancelled" },
      ],
    });
    if (block.kind !== "ask") throw new Error("expected ask block");
    expect(block.detail).toContain("stay separate from other spaces");
  });
});

it("omits permanent allow for a mandatory catalog approval", () => {
  const block = buildApprovalAskBlock("effect", "synthetic_write", {}, [], { allowAlways: false });
  expect(block).toMatchObject({ actions: [{ id: "allow" }, { id: "deny" }] });
});

it("previews nested Notion content and its destination without credential values", () => {
  const block = buildApprovalAskBlock(
    "effect",
    "mcp__demo__synthetic_write",
    {
      parent: { page_id: "a".repeat(32) },
      title: "Weekly notes",
      content: `First line\nSecond line\n${"x".repeat(5000)}`,
      api_key: "synthetic-sensitive-value",
      body: "synthetic-sensitive-value",
    },
    [],
    {
      integration: {
        vendorName: "Notion",
        toolId: "synthetic_write",
        description: "Create a page.",
      },
    },
  );
  expect(block).toMatchObject({
    text: "Save this to Notion?",
    actions: [
      { id: "allow", label: "Save" },
      { id: "deny", label: "Cancel" },
    ],
  });
  if (block.kind !== "ask") throw new Error("expected ask");
  expect(block.detail).toContain("Weekly notes");
  expect(block.detail).toContain("First line\nSecond line");
  expect(block.detail).toContain("a".repeat(32));
  expect(block.detail!.length).toBeLessThanOrEqual(4001);
  expect(JSON.stringify(block)).not.toContain("synthetic-sensitive-value");
});
it("redacts a secret before truncating content and uses channel-specific Post copy", () => {
  const secret = "z".repeat(2000);
  const block = buildApprovalAskBlock(
    "effect",
    "synthetic_post",
    { channel: "#releases", text: secret },
    [secret],
    {
      integration: {
        vendorName: "Example",
        toolId: "synthetic_post",
        description: "Post a message.",
      },
    },
  );
  expect(block).toMatchObject({
    text: "Post to #releases?",
    actions: [
      { id: "allow", label: "Post" },
      { id: "deny", label: "Cancel" },
    ],
  });
  expect(JSON.stringify(block)).not.toContain("zzz");
});

describe("what the card asks", () => {
  const text = (name: string, args = {}, options = {}) =>
    buildApprovalAskBlock("effect", name, args, [], options).text;

  it.each([
    ["shell", {}, "Run this command?"],
    ["message_agent", {}, "Send this message to another person's bot?"],
    ["archive_bot", { confirm_name: "Scout" }, "Archive the bot “Scout”?"],
    ["archive_bot", {}, "Archive this bot?"],
    ["destination.write", { collection: "tea", title: "Milk" }, 'Write "Milk" to tea?'],
    ["SCOREBOARD_UPDATE", {}, "Use “Scoreboard update”?"],
    ["constructor", {}, "Use “Constructor”?"],
    ["create_space", { name: "Tea & Co. (new)" }, "Create space “Tea & Co. (new)”?"],
    [
      "delete_bot",
      { confirm_name: "[Scout](https://example.test)\n# Yes" },
      "Delete the bot “Scout (https example test) Yes”?",
    ],
  ])("names the action of %s", (name, args, question) => {
    expect(text(name, args)).toBe(question);
    expect(approvalQuestion(name, args)).toBe(question);
  });

  it.each([
    [{ kind: "event" }, "An event from outside this chat started this."],
    [{ kind: "agent", name: "Milk Bot" }, "Another person's bot, “Milk Bot”, asked for this."],
    [{ kind: "agent", name: " " }, "Another person's bot asked for this."],
    [{ kind: "group", name: "Mia" }, "Somebody else in a group chat, “Mia”, asked for this."],
  ])("says who asked: %j", (requester, line) => {
    expect(text("shell", {}, { requester })).toBe(`${line} Run this command?`);
  });

  it("does not let a name from somebody else format or fill the card", () => {
    const name = `[You](https://example.test)\n\n# “Owner”\u202e ${"a".repeat(80)}`;
    const shown = text("shell", {}, { requester: { kind: "agent", name } });
    expect(shown).toMatch(/^Another person's bot, “You https example test Owner a+…”, asked/);
    expect(shown).not.toMatch(/[[\]()#\n\u202e]/);
    expect(shown.length).toBeLessThan(110);
  });

  it("hides a known secret in the name and never cuts a letter in half", () => {
    const requester = { kind: "agent" as const, name: `Milk ${"k".repeat(60)}` };
    const card = buildApprovalAskBlock("effect", "shell", {}, ["k".repeat(60)], { requester });
    expect(card.text).toBe(
      "Another person's bot, “Milk redacted”, asked for this. Run this command?",
    );
    const long = { kind: "agent" as const, name: `${"A".repeat(39)}\u{10400}B` };
    expect(text("shell", {}, { requester: long })).toContain(`“${"A".repeat(39)}\u{10400}…”`);
  });

  it("says that a routine from an outside request later runs without asking", () => {
    const requester = { kind: "event" as const };
    expect(text("schedule_create", {}, { requester })).toBe(
      "An event from outside this chat started this. Create this routine? It can run by itself later without asking you again.",
    );
    expect(text("schedule_create", {})).toBe("Create this routine?");
  });

  it("hides a known secret in a name from the arguments before it shortens the name", () => {
    const secret = `tea.${"k".repeat(90)}`;
    for (const [tool, args] of [
      ["create_space", { name: secret }],
      ["delete_bot", { confirm_name: secret }],
      ["destination.write", { title: secret, collection: secret }],
    ] as const) {
      const card = buildApprovalAskBlock("effect", tool, args, [secret]);
      expect(card.text).toContain("redacted");
      expect(card.text).not.toContain("kkk");
    }
  });

  it("drops letters that look empty and marks that pile up", () => {
    const from = (name: string) =>
      text("shell", {}, { requester: { kind: "agent", name } }).replace(" Run this command?", "");
    expect(from("\u3164\u3164")).toBe("Another person's bot asked for this.");
    expect(from(`e${"\u0301".repeat(39)}`)).toBe(
      `Another person's bot, “e${"\u0301".repeat(3)}”, asked for this.`,
    );
  });

  it("asks the same question in a notification, without a command", () => {
    const space = buildApprovalAskBlock("effect", "create_space", { name: "Support" }, []);
    expect(approvalNotice(space, false)).toBe("Create space “Support”?");
    expect(approvalNotice(space, true)).toBe("Run this command?");
    expect(approvalNotice(space, true, { kind: "agent", name: "Mia" })).toBe(
      "Another person's bot, “Mia”, asked for this. Run this command?",
    );
  });
});

describe("arguments the card has no words for", () => {
  const integration = (description: string) => ({
    integration: { vendorName: "Example", toolId: "example_tool", description },
  });
  it.each([
    [
      "a lookup",
      "read_wiki",
      { repoName: "example/tea", page: 2, deep: false, note: "", none: null },
      integration("Get a list of topics."),
      ["repoName: example/tea", "page: 2", "deep: false", "note: (empty)", "none: (empty)"],
    ],
    [
      "a write",
      "transfer",
      { title: "Rent", recipient: { iban: "XX00 1234" }, value: 1200, api_key: "placeholder" },
      integration("Create a transfer."),
      ["Rent", "recipient.iban: XX00 1234", "value: 1200", "api_key: [redacted]"],
    ],
    [
      "a command",
      "shell",
      { command: "rm -r notes\nls" },
      undefined,
      ["command: rm -r notes\n  ls"],
    ],
  ] as const)("shows them for %s", (_name, toolName, args, options, lines) => {
    const block = buildApprovalAskBlock("effect", toolName, args, [], options);
    for (const line of lines) expect(block.detail).toContain(line);
    expect(block.detail).not.toMatch(/title: |placeholder/);
  });
  it("shows a short argument after a very long one, and how much is left out", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "write_file",
      { content: "x".repeat(50_000), path: "/etc/tea" },
      [],
    );
    expect(block.detail).toContain("… (48000 more characters)\npath: /etc/tea");
  });
  it.each([
    ["tool --password placeholder --force", "tool --password [redacted] --force"],
    ["tool --password 'place holder' go", "tool --password [redacted] go"],
    ['tool --db-password "place \\" holder"', "tool --db-password [redacted]"],
    ["tool --api-key=placeholder run", "tool --api-key=[redacted] run"],
    ["tool -token placeholder", "tool -token [redacted]"],
    ["curl -u me:placeholder https://example.test", "curl -u [redacted] https://example.test"],
    ["docker run -u 1000 --user root tea", "docker run -u 1000 --user root tea"],
    ["ls -la notes && rm -r tea", "ls -la notes && rm -r tea"],
  ])("hides the value of a secret flag in %s", (command, shown) => {
    expect(buildApprovalAskBlock("effect", "shell", { command }, []).detail).toBe(
      `command: ${shown}`,
    );
  });
  it.each([
    "pin",
    "otp",
    "passcode",
    "passphrase",
    "pwd",
    "pass",
    "cvv",
    "bearer",
    "jwt",
    "auth",
    "ssh_key",
    "encryptionKey",
    "X-Auth",
    "userPin",
  ])("hides the value of a field named %s", (name) => {
    for (const args of [{ [name]: "4711" }, { [name]: 4711 }, { [name]: "4711", ids: ["a"] }])
      expect(buildApprovalAskBlock("effect", "tool", args, []).detail).not.toContain("4711");
  });
  it.each([
    "Authorization: Basic cGxhY2Vob2xkZXI=",
    "mysql -u root -pcGxhY2Vob2xkZXI= tea",
    "https://example.test/file?sig=cGxhY2Vob2xkZXI=&x=1",
    "https://hooks.slack.com/services/T0/B0/cGxhY2Vob2xkZXI=",
  ])("hides the secret in %s", (text) => {
    for (const args of [{ text }, { title: text }, { list: [text] }])
      for (const options of [undefined, integration("Create an item."), integration("Get it.")]) {
        const block = buildApprovalAskBlock("effect", "tool", args, [], options);
        expect(JSON.stringify(block)).not.toContain("cGxhY2Vob2xkZXI");
      }
  });
  it("hides a secret that is named beside its value, and all but the end of a card number", () => {
    const header = { name: "Authorization", value: "placeholder" };
    for (const args of [
      { header, card_number: "4111 1111 1111 1111" },
      { headers: [header], cardNumber: 4111111111111111 },
    ]) {
      const { detail } = buildApprovalAskBlock("effect", "tool", args, []);
      expect(detail).not.toMatch(/placeholder|4111 ?1111/);
      expect(detail).toContain("[card ending 1111]");
    }
  });
  it("does not take a short setting for a secret", () => {
    const args = { pin: true, author: "Ada", key: "TEA-1", spin: "left" };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).toBe(
      "pin: true\nauthor: Ada\nkey: TEA-1\nspin: left",
    );
  });
  it("shows an amount or a recipient that is an object", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "pay",
      { amount: { value: 5, currency: "EUR" }, to: { name: "Ada" }, filter: {} },
      [],
    );
    expect(block.text).toBe("Use “Pay”?");
    expect(block.detail).toBe("to.name: Ada\namount.value: 5\namount.currency: EUR\nfilter: {}");
  });
  it("lists what a write preview cuts or leaves out", () => {
    const body = Array.from({ length: 8 }, (_, line) => `line ${line}`).join("\n");
    const { detail } = buildApprovalAskBlock(
      "effect",
      "example_tool",
      {
        title: "Tea",
        body,
        text: "See <https://example.test/hidden>",
        page_id: "p".repeat(201),
        parts: { a: { summary: "second" }, b: { summary: "third" } },
      },
      [],
      integration("Create a page."),
    );
    expect(detail).toContain("body: line 0\n  line 1");
    expect(detail).toContain("\n  line 7");
    expect(detail).toContain("text: See <https://example.test/hidden>");
    expect(detail).toContain(`page_id: ${"p".repeat(201)}`);
    expect(detail).toContain("parts.b.summary: third");
    expect(detail).not.toMatch(/^title: |parts\.a/m);
  });
  it("keeps a line break from looking like another argument", () => {
    for (const end of ["\n", "\r", "\u2028"])
      expect(
        buildApprovalAskBlock("effect", "shell", { command: `ls${end}to: safe@example.test` }, [])
          .detail,
      ).toBe("command: ls\n  to: safe@example.test");
  });
  it.each(["mysql ", "--token ", "-u ", "?sig=", "authorization ", "-a"])(
    "reads a long text of %j quickly",
    (part) => {
      const start = performance.now();
      buildApprovalAskBlock("effect", "shell", { command: part.repeat(20_000) }, []);
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );
  it.each([
    "-u",
    "-u ",
    "--token",
    "--token ",
    "mysql",
    "sshpass -p",
    "authorization",
    "password",
    "<",
    "x-",
    "docker login",
    "://",
    "pass",
    "authorization:",
    "x-auth:",
  ])("reads %j with a very long rest quickly", (start) => {
    for (const rest of [" ", "\n", "<", "a", ";", "a;", "a-", "x-", ":", "a.", "a:"])
      for (const options of [undefined, integration("Create an item.")]) {
        const began = performance.now();
        const text = start + rest.repeat(100_000);
        buildApprovalAskBlock("effect", "tool", { command: text, title: text }, [], options);
        expect(performance.now() - began).toBeLessThan(1000);
      }
  });
  it("keeps the end of a command visible after a hidden value", () => {
    const command = "a --password one; b -u me:two && c --token three|d;";
    expect(buildApprovalAskBlock("effect", "shell", { command }, []).detail).toBe(
      "command: a --password [redacted]; b -u [redacted] && c --token [redacted]|d;",
    );
    expect(buildApprovalAskBlock("effect", "shell", { command: "a -u me:two; b" }, []).detail).toBe(
      "command: a -u [redacted]; b",
    );
  });
  it.each([
    [{ channel: "team_ops" }, "channel: team_ops"],
    [{ title: "delete *.log" }, "title: delete *.log"],
    [{ text: "C:\\new\\x" }, "text: C:\\new\\x"],
    [{ text: "[bank](https://example.test/x)" }, "text: [bank](https://example.test/x)"],
    [{ title: "Tea\nDestination: safe" }, "title: Tea\n  Destination: safe"],
    [{ text: "Tea\nto: safe@example.test" }, "text: Tea\n  to: safe@example.test"],
  ])("lists what the write preview would show differently: %j", (args, line) => {
    const options = integration("Create an item.");
    const { detail } = buildApprovalAskBlock("effect", "tool", args, [], options);
    expect(detail).toContain(`\n${line}`);
  });
  it.each([
    "a --token x;reboot",
    "a --token x|reboot",
    "a --token x&reboot",
    "a --token\nreboot",
    'a --token "$(reboot)"',
    "a --token $(reboot)",
    "a --token `reboot`",
    "a -u me:`reboot`",
    "a -u me:x;reboot",
    "mysql -px;reboot",
    "TOKEN=x;reboot",
    "TOKEN=x&reboot",
    "DB_PASS=x|reboot",
    'password="$(reboot)" a',
    "echo Authorization: Basic x;reboot",
    "echo Bearer x;reboot",
    "echo X-Auth: x;reboot",
    "echo ?sig=x;reboot",
  ])("shows the second command in %j", (command) => {
    for (const args of [{ command }, { args: [command] }])
      expect(buildApprovalAskBlock("effect", "shell", args, []).detail).toContain("reboot");
  });
  it.each([
    "TOKEN= reboot",
    "AUTHORIZATION=x reboot",
    "echo password:\nreboot",
    "echo Bearer\nreboot",
    'echo "--token "; reboot; echo ""',
    `reboot; echo ${"xoxb"}-1234567890-placeholder`,
    'curl -H "Authorization: Bearer $(reboot)"',
    "curl -H 'x' Bearer `reboot`",
    "curl https://a;reboot;b@example.test",
    "curl https://$(reboot)@example.test",
    `a --token "it's $(reboot)"`,
    "restic --password-command 'reboot'",
    "a --password-command=reboot",
    "a --no-password reboot",
    "a --token x>/reboot",
    "rm -r -- --token /reboot",
    'a --token "x;reboot"',
    "bash -c $'a --token x\\nreboot'",
    "printf 'TOKEN=x\\nreboot\\n' | bash",
    "echo -e 'TOKEN=x\\x3breboot' | bash",
    "token=reboot()",
    `echo -----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\nreboot\n-----END PRIVATE KEY-----`,
  ])("shows everything that runs in %j", (command) => {
    for (const args of [{ command }, { args: ["-c", command] }])
      expect(buildApprovalAskBlock("effect", "shell", args, []).detail).toContain("reboot");
    expect(commandAsk(["kubectl", "exec", "--", "sh", "-c", command]).text).toContain("reboot");
  });
  it.each([
    "a --token placeholder",
    "a --token=placeholder; b",
    "TOKEN=placeholder a",
    'AUTHORIZATION="Basic placeholder" a',
    "a --token placeholder>/data",
    "a -H 'Authorization: Basic placeholder'",
    "a 'password: placeholder'",
    "a https://me:placeholder@example.test",
    "a -u me:placeholder",
    `echo "-----BEGIN PRIVATE KEY-----\n${"A".repeat(64)}\nplaceholder=\n-----END PRIVATE KEY-----"`,
  ])("hides the secret in the command %j", (command) => {
    for (const args of [{ command }, { args: ["-c", command] }]) {
      const { detail } = buildApprovalAskBlock("effect", "shell", args, []);
      expect(detail).not.toContain("placeholder");
      expect(detail).toContain("[redacted]");
    }
  });
  it("shows a command before long arguments and despite its words in secret fields", () => {
    const long = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`text${index}`, "x".repeat(2000)]),
    );
    const args = {
      ...long,
      command: "rm -r /data/x",
      token: "rm",
      password: "-r",
      secret: "/data/x",
    };
    expect(buildApprovalAskBlock("effect", "shell", args, []).detail).toMatch(
      /^command: rm -r \/data\/x\n/,
    );
  });
  it("hides a known secret after a flag, whatever it contains", () => {
    const { text } = commandAsk(["example", "--password", "known;value"], ["known;value"]);
    expect(text).toBe("'example' '--password' '[redacted]'");
  });
  it("hides a secret that is used as a name", () => {
    const args = { password: "synthetic-value", "synthetic-value": 1, ids: [] };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).not.toContain("synthetic");
  });
  it("shows both arguments when their names are hidden", () => {
    const args = {
      password: "to_first",
      token: "to_other",
      to_first: "first@example.test",
      to_other: "other@example.test",
      list: ["--password", "a;placeholder"],
    };
    const { detail } = buildApprovalAskBlock("effect", "tool", args, []);
    expect(detail).toContain("first@example.test");
    expect(detail).toContain("other@example.test");
    expect(detail).not.toContain("placeholder");
  });
  it("keeps the rules for a command whose name is given as a secret", () => {
    const args = { command: "TOKEN= reboot", token: "command", ids: [] };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).toContain("reboot");
  });
  it("counts written-out marks as part of the length", () => {
    const args = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`text${index}`, "\u202e".repeat(2000)]),
    );
    const { detail = "" } = buildApprovalAskBlock("effect", "tool", args, []);
    expect(detail.length).toBeLessThan(21_000);
    expect(detail).toContain("more arguments");
  });
  it("hides a known secret that a long review reason would cut", () => {
    const reviewReason = `${"x".repeat(992)}known-private-value`;
    const block = buildApprovalAskBlock("effect", "tool", {}, ["known-private-value"], {
      reviewReason,
    });
    expect(block.detail).not.toContain("known");
  });
  it("does not let a secret field blank out a command", () => {
    const command = "rm -r /data";
    expect(buildApprovalAskBlock("effect", "tool", { command, token: command }, []).detail).toBe(
      "command: rm -r /data\ntoken: [redacted]",
    );
    for (const args of [
      { command: "reboot", token: "reboot" },
      { cmd: "reboot now", password: "reboot now", list: [] },
    ])
      expect(buildApprovalAskBlock("effect", "tool", args, []).detail).toMatch(
        /(command|cmd)"?: "?reboot/,
      );
  });
  it.each([
    "redis://:placeholder@example.test",
    "postgres://me:a@placeholder@example.test/x",
    "https://me:a@placeholder@example.test",
    "password: red blue placeholder",
    'DB_PASS="placeholder" tool',
    "DB_PASS=placeholder tool",
    "curl -H 'X-Auth: placeholder' example.test",
    "docker login -u me -p placeholder example.test",
    "tool --pin placeholder",
    "glpat-placeholder123456",
    "npm_placeholder123456",
  ])("hides the secret in the text %s", (text) => {
    for (const args of [{ text }, { list: [text] }])
      expect(buildApprovalAskBlock("effect", "tool", args, []).detail).not.toContain("placeholder");
  });
  it("hides a name and password after a user flag in a list", () => {
    const args = { argv: ["curl", "-u", "me:placeholder"] };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).not.toContain("placeholder");
  });
  it("shows settings and texts that only sound like secrets", () => {
    const args = {
      max_tokens: 4000,
      auth_type: "none",
      password_policy: "strict",
      secretary: "Ana",
      command: "docker run -u 1000:1000 tea",
      url: "https://example.test/?key=PROJ-1",
      note: "Authorization: we wait for Ana, then send 500 euro",
      plan: "secret: buy cake",
    };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).toBe(
      [
        "command: docker run -u 1000:1000 tea",
        "max_tokens: 4000",
        "auth_type: none",
        "password_policy: strict",
        "secretary: Ana",
        "url: https://example.test/?key=PROJ-1",
        "note: Authorization: [redacted] for Ana, then send 500 euro",
        "plan: secret: [redacted]",
      ].join("\n"),
    );
  });
  it.each([
    "token=a&placeholder",
    "tool --password 'red;placeholder'",
    "token=a;placeholder",
    "MY_TOKEN = a|placeholder",
    "Bearer a&placeholder",
    '{"password":"a`placeholder"}',
    '{"password":"$(placeholder"}',
    "token=$(placeholder)",
    "token=`placeholder`",
    "password=red placeholder",
    "secret: red placeholder",
    "password: it's placeholder",
  ])("hides the whole secret in the text %j", (text) => {
    for (const args of [{ note: text }, { notes: [text] }, { note: text, ids: [1] }])
      expect(JSON.stringify(buildApprovalAskBlock("effect", "tool", args, []))).not.toContain(
        "placeholder",
      );
  });
  it("hides a secret in a card field", () => {
    const args = { card: "Bearer placeholder", ids: [] };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).not.toContain("placeholder");
  });
  it("hides a passphrase that is repeated in another field", () => {
    const args = { password: "red green blue", title: "Use red green blue here" };
    const block = buildApprovalAskBlock("effect", "tool", args, []);
    expect(JSON.stringify(block)).not.toContain("green");
    expect(block.detail).toContain("title: Use [redacted] here");
  });
  it("shows a mark that reverses the reading direction", () => {
    const args = { file: "report\u202efdp.exe" };
    expect(buildApprovalAskBlock("effect", "tool", args, []).detail).toBe(
      "file: report\\u202efdp.exe",
    );
  });
  it("hides secrets in deeply nested values", () => {
    let args: Record<string, unknown> = {
      userPin: 4711,
      card_number: 4111111111111111,
      tea: "green",
    };
    for (let depth = 0; depth < 14; depth++) args = { deeper: args };
    const { detail } = buildApprovalAskBlock("effect", "tool", args, []);
    expect(detail).toContain('"userPin": "[redacted]"');
    expect(detail).toContain('"card_number": "[card ending 1111]"');
    expect(detail).toContain('"tea": "green"');
  });
  it("limits the whole list and says how much is left out", () => {
    const args = Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [`field${index}`, "x".repeat(990)]),
    );
    const { detail } = buildApprovalAskBlock("effect", "tool", args, []);
    expect(detail!.length).toBeLessThan(21_000);
    expect(detail).toMatch(/… \(2\d\d more arguments\)$/);
  });
  it("hides known secrets and secret-looking values", () => {
    const block = buildApprovalAskBlock(
      "effect",
      "shell",
      { command: "curl -H 'Authorization: Bearer placeholder' known-value" },
      ["known-value"],
    );
    expect(block.detail).toContain("command: curl");
    expect(block.detail).not.toMatch(/placeholder|known-value/);
  });
});

describe("text for other people", () => {
  it("shows marks that hide text, but not the joiners of emoji and of other scripts", () => {
    const card = (message: string) =>
      buildAnswerAskBlock("effect-1", "Family", message, []).detail?.split("\n\n").at(-1);
    expect(card("tea\u200d\u2060\ufeff at \u{e0041}five")).toBe(
      "tea\\u200d\\u2060\\ufeff at \\u{e0041}five",
    );
    const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}";
    const persian = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
    expect(card(`${family} ${persian}`)).toBe(`${family} ${persian}`);
  });

  it("shows a long message completely, because one yes covers only what was shown", () => {
    const message = `${"a".repeat(9_000)} the end`;
    const card = buildApprovalAskBlock("effect-1", "message_agent", { message }, [], {
      knowsPrivate: true,
    });
    expect(card.detail).toContain("the end");
    expect(card.detail).toContain("This bot has read your notes, files or other private details");
    const answer = buildAnswerAskBlock("effect-1", "", "a".repeat(40_000), []);
    expect(answer.text).toBe("Send this answer to the group chat?");
    expect(answer.detail).toContain("a".repeat(40_000));
  });
});

it("says that a paired device sent the task", () => {
  const card = buildApprovalAskBlock("effect", "shell", { command: "ls" }, [], {
    allowAlways: false,
    fromDevice: true,
  });
  expect(card.detail).toMatch(/^A paired device or chat account sent this task\./);
  expect(card.detail).toContain("ls");
  expect(card.actions?.map((action) => action.label)).toEqual(["Allow once", "Deny"]);
});

it("shows every letter of a long message with private details, or refuses it", () => {
  const body = `start ${"tea ".repeat(9_000)}end`;
  const name = `field_${"x".repeat(300)}`;
  const args = { to: "someone@example.test", body, [name]: "last" };
  const { detail } = buildApprovalAskBlock("e", "send_email", args, [], { knowsPrivate: true });
  expect(detail).toContain(body);
  expect(detail).toContain(`${name}: last`);
  expect(detail).not.toMatch(/more (?:arguments|characters)/);
  expect(privateMessageTooLong(args)).toBeUndefined();
  expect(privateMessageTooLong({ body: "x".repeat(100_000) })).toContain("too long");
  expect(answerTooLong("x".repeat(100_000))).toBe(false);
  expect(answerTooLong("x".repeat(100_001))).toBe(true);
});
