import type { HostCommandApproval, MessageBlock } from "@ardurbot/contracts";
import { looksLikeChatSecret } from "@ardurbot/contracts";
import type { OutsideSource } from "@ardurbot/core";
import { humanizeToolName, integrationToolKind, redactSecrets } from "@ardurbot/core";
import { shellQuote } from "@ardurbot/core/node/desktop-runtime";

const MAX_APPROVAL_SUMMARY_LENGTH = 500;
const MAX_REVIEW_REASON_LENGTH = 1_000;
const MAX_ARGUMENT_LENGTH = 2_000;
const MAX_ARGUMENTS_LENGTH = 20_000;
/** A longer message is refused, because a card with private details never leaves anything out. */
const MAX_PRIVATE_ARGUMENTS_LENGTH = 100_000;
const KNOWS_PRIVATE =
  "This bot has read your notes, files or other private details, so it asks before other people get this.";
const FROM_DEVICE =
  "A paired device or chat account sent this task. It may not do this without your OK.";
/** Listed first, because they say most about an action. */
const DETAIL_KEYS = ["collection", "title", "to", "subject", "amount", "body"];
const DESTINATION_KEY =
  /^(parent|parent_id|page_id|pageId|database_id|databaseId|project|projectKey|project_key|space|spaceKey|space_key|channel|channel_id|channelId|to)$/;
const TITLE_KEY = /^(title|subject|summary)$/;
const CONTENT_KEY = /^(body|content|text|markdown|new_str)$/;

export type IntegrationApprovalAction = {
  vendorName: string;
  toolId: string;
  description: string;
  hostCommand?: HostCommandApproval;
  hostCommandRequired?: boolean;
};

/** Why a message with private details cannot be put to the owner, in words for the bot. */
export function privateMessageTooLong(args: Record<string, unknown>): string | undefined {
  return JSON.stringify(args).length > MAX_PRIVATE_ARGUMENTS_LENGTH
    ? "This is too long for the owner to check before it is sent. Send a shorter text."
    : undefined;
}

/** The same for a finished answer. It is not sent, but the owner can still read it in the app. */
export function answerTooLong(answer: string): boolean {
  return answer.length > MAX_PRIVATE_ARGUMENTS_LENGTH;
}

export function buildApprovalAskBlock(
  effectId: string,
  toolName: string,
  args: Record<string, unknown>,
  secrets: string[],
  options?: {
    reviewReason?: string;
    allowAlways?: boolean;
    integration?: IntegrationApprovalAction;
    requester?: ApprovalRequester;
    /** The bot has read the owner's notes or files, and this would go to other people. */
    knowsPrivate?: boolean;
    /** A paired device or chat account sent the task and may not do this itself. */
    fromDevice?: boolean;
  },
): Extract<MessageBlock, { kind: "ask" }> {
  const found: string[] = [];
  function collect(value: unknown, depth = 0) {
    if (!value || typeof value !== "object" || depth > 12) return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string") {
        if (
          item &&
          isSecretName(key) &&
          (item.length >= 8 ||
            /secret|password|credential|authorization|(?:^|_)(?:api_?key|token)(?:$|_)/i.test(key))
        )
          found.push(item);
      } else if (typeof item === "object") collect(item, depth + 1);
    }
  }
  collect(args);
  const hidden = [...secrets, ...found];
  // A command keeps text from its own arguments: a bot could repeat words there to blank them out.
  const inField: FieldRules = (key) =>
    COMMAND_KEY.test(plainName(key)) ? { secrets, command: true } : { secrets: hidden };
  const requester = options?.requester ? requesterLine(options.requester, hidden) : undefined;
  const hostCommand = options?.integration?.hostCommand;
  if (options?.integration?.hostCommandRequired && !hostCommand)
    throw new Error("The command preview is unavailable. Request approval again.");
  if (hostCommand) {
    return {
      kind: "ask",
      approvalEffectId: effectId,
      preformatted: true,
      text: visible(
        hostCommand.argv
          .map((arg, index, argv) =>
            shellQuote(redactApprovalArgument(arg, inField("command"), argv[index - 1])),
          )
          .join(" "),
      ),
      detail: visible(
        [
          requester,
          options?.fromDevice ? FROM_DEVICE : undefined,
          `Identity: ${redactApprovalText(hostCommand.identity, { secrets: hidden })}`,
          hostCommand.workspace === null
            ? undefined
            : `Workspace: ${redactApprovalText(hostCommand.workspace, { secrets: hidden })}`,
          `Working directory: ${shellQuote(redactApprovalText(hostCommand.cwd, { secrets: hidden }))}`,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
      status: "pending",
      actions: [
        { id: "allow", label: "Allow once" },
        { id: "deny", label: "Deny" },
      ],
    };
  }
  const arrayDetail = arrayApprovalDetail(args, inField);
  const integrationWrite =
    options?.integration &&
    (integrationToolKind(options.integration.toolId, options.integration.description) === "write" ||
      Object.entries(args).some(
        ([key, value]) =>
          /^(action|operation|method|command)$/i.test(key) &&
          (typeof value !== "string" || !/^(get|list|search|find|read|fetch)$/i.test(value)),
      ));
  const preview = integrationWrite
    ? integrationWritePreview(options!.integration!, args, hidden)
    : undefined;
  const summary =
    preview?.question ??
    (options?.integration
      ? describeIntegrationAction(options.integration, args)
      : approvalQuestion(toolName, args, hidden) +
        (requester && toolName === "schedule_create"
          ? " It can run by itself later without asking you again."
          : ""));
  const head = [
    options?.fromDevice ? FROM_DEVICE : undefined,
    options?.knowsPrivate ? KNOWS_PRIVATE : undefined,
    options?.integration
      ? [...new Set([options.integration.toolId, toolName])].join(" · ")
      : undefined,
    preview
      ? preview.detail
      : approvalNotes(
          toolName,
          options?.reviewReason && redactSecrets(options.reviewReason, hidden),
        ),
  ]
    .filter(Boolean)
    .join("\n");
  const detail = [
    head ? redactSecrets(head, hidden) : undefined,
    arrayDetail
      ? redactSecrets(arrayDetail, secrets)
      : listArguments(
          args,
          inField,
          preview?.shown,
          // One yes covers one message, so the person has to see all of it.
          options?.knowsPrivate,
        ),
  ]
    .filter(Boolean)
    .join("\n");
  return {
    kind: "ask",
    approvalEffectId: effectId,
    text: truncate(
      redactSecrets(
        redactText([requester, summary].filter(Boolean).join(" "), { secrets: hidden }),
        hidden,
      ),
      MAX_APPROVAL_SUMMARY_LENGTH,
    ),
    detail: visible(detail) || undefined,
    ...(arrayDetail ? { preformatted: true } : {}),
    status: "pending",
    actions: preview
      ? [
          { id: "allow", label: preview.action },
          { id: "deny", label: "Cancel", outcome: "cancelled" },
        ]
      : toolName === "create_space"
        ? [
            { id: "allow", label: "Create space", outcome: "created" },
            { id: "deny", label: "Cancel", outcome: "cancelled" },
          ]
        : [
            { id: "allow", label: "Allow once" },
            ...(options?.allowAlways === false
              ? []
              : [{ id: "always", label: "Always allow this tool" }]),
            { id: "deny", label: "Deny" },
          ],
  };
}

/** Asks whether a finished answer may go to the people who can read it. It shows all of the text. */
export function buildAnswerAskBlock(
  effectId: string,
  audience: string,
  answer: string,
  secrets: string[],
): Extract<MessageBlock, { kind: "ask" }> {
  const place = shownName(audience, secrets);
  return {
    kind: "ask",
    approvalEffectId: effectId,
    text: `Send this answer to ${place ? `“${place}”` : "the group chat"}?`,
    detail: `${KNOWS_PRIVATE}\n\n${visible(answer)}`,
    status: "pending",
    actions: [
      { id: "allow", label: "Allow once" },
      { id: "deny", label: "Cancel", outcome: "cancelled" },
    ],
  };
}

type Rules = { secrets: string[]; command?: boolean };
type FieldRules = (key: string) => Rules;
const COMMAND_KEY =
  /(?:^|_)(?:commands?|cmd|script|code|sql|query|args|argv|arguments|run|exec|shell|program|entrypoint)$/i;

/** Joiners are part of some emoji and of words in some scripts. */
const JOINER =
  /\u200d(?=\p{Extended_Pictographic})|(?<=(?!\p{Script=Latin})[\p{L}\p{M}])[\u200c\u200d](?=(?!\p{Script=Latin})\p{L})/u;
const UNSEEN = new RegExp(`(?!${JOINER.source})[\\p{Cf}\\u034f]`, "gu");

/** Marks that cannot be seen or reverse the reading direction can hide text or change its look. */
function visible(text: string): string {
  return text.replace(UNSEEN, (mark) => {
    const code = mark.codePointAt(0)!.toString(16);
    return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
  });
}

const SECRET_ARGUMENT =
  /password|passwd|passphrase|passcode|secret(?!ar)|token|credential|authorization|cookie|bearer|jwt|mnemonic|session[_-]?id|(?:recovery|verification|security)[_-]?code|(?:api|access|private|client|ssh|encryption|signing|account)[_-]?key|(?:^|[_-])(?:pin|otp|pwd|pass|cvv|cvc|auth|sig|ssn)(?:$|[_-])/i;
/** Settings about a secret, not one. */
const ABOUT_A_SECRET =
  /[_-](?:type|policy|count|required|enabled|command|cmd|check)$|^(?:no|skip|without)[_-]|key[_-]id$|^max[_-]?(?:[a-z]+[_-])?tokens?$/i;
/** A number under such a name is an amount. */
const AMOUNT = /(?:tokens|cookies|credentials|secrets)$/i;
const CARD_NUMBER = /(?:^|[_-])(?:card(?:[_-]?(?:number|num|no))?|pan)$/i;

/** `userPin` and `user_pin` are the same name. */
function plainName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
}

function isSecretName(name: string): boolean {
  const plain = plainName(name);
  return SECRET_ARGUMENT.test(plain) && !ABOUT_A_SECRET.test(plain);
}

/** `{ name: "Authorization", value: "…" }` names its secret beside it. */
function isSecretEntry(holder: unknown, key: string): boolean {
  if (!holder || typeof holder !== "object") return isSecretName(key);
  if (isSecretName(key))
    return typeof (holder as Record<string, unknown>)[key] !== "number" || !AMOUNT.test(key);
  if (!/^(?:value|val)$/i.test(key)) return false;
  const { name, key: label, header } = holder as Record<string, unknown>;
  return [name, label, header].some((item) => typeof item === "string" && isSecretName(item));
}

function hideInText(_match: string, name = ""): string {
  return `${name}[redacted]`;
}

/**
 * A person must see everything that will run, so a command keeps each value that could start
 * something (`--token "x"; b`, `TOKEN= b`) and each path. Hiding too little is safer here.
 */
function hideInCommand(match: string, name = ""): string {
  // Only the lines of a key follow such a name, and they run nothing.
  if (name.startsWith("-----BEGIN")) return `${name}[redacted]`;
  const value = match.slice(name.length);
  return /[;|&<>\n`(]|\\[a-z0-9]/i.test(value) ||
    /\n|=\s+$/.test(name.replaceAll("\\\n", "")) ||
    /^["']?(?:~|\.{0,2}\/)/.test(value)
    ? match
    : `${name}[redacted]`;
}

const NOT_A_SECRET_FLAG = String.raw`(?!-*(?:max-tokens|(?:no|skip|without)-)|[\w-]*[_-](?:command|cmd|check|type|policy|count|required|enabled)(?![\w-]))`;
const TEXT_RULES = redactionRules(false);
const COMMAND_RULES = redactionRules(true);

/**
 * Two sets of rules. In a command, a hidden value ends where the next command starts, so that
 * `a --token x;b` still shows `b`. Other text runs nothing, so there the whole word is hidden.
 */
function redactionRules(command: boolean) {
  const hide = command ? hideInCommand : hideInText;
  const end = command ? String.raw`\s"';&|<>\x60` : String.raw`\s"'`;
  const quoted = String.raw`"(?:\\.|[^"\\])*"|'[^']*'`;
  // `AUTHORIZATION=x b` runs `b`.
  const sign = command ? ":" : "[:=]";
  const address = command ? String.raw`[^/\s;&|<>\x60$"'()]+` : String.raw`[^/\s]+`;
  const flagValue = String.raw`(?:${quoted}|(?:\\.|[^\s;&|<>\\])+)`;
  const gap = String.raw`(?:[ \t]|\\\n)`;
  const rule = (source: string, flags = "gi") => new RegExp(source, flags);
  return {
    hide,
    flags: [
      rule(
        String.raw`(?<![\w-])(--?${NOT_A_SECRET_FLAG}(?:(?=[\w-]*(?:password|passwd|passphrase|secret|token|credential|authorization|cookie|(?:api|access|private|client)[_-]?key))|(?:[\w-]*-)?(?:pin|otp|pass|pwd)(?![\w-]))[\w-]*(?:=|${gap}+))${flagValue}`,
      ),
      rule(
        String.raw`(\b(?:mysql\w*|mariadb\w*)\b[^|;&\n]{0,400}?\s-p|\b(?:docker|podman)\s+login\b[^|;&\n]{0,400}?\s-p\s*|\bsshpass\s+-p\s*)${flagValue}`,
        "g",
      ),
    ],
    userFlag: rule(
      String.raw`(?<![\w-])((?:-u|--user|--proxy-user)(?:=|${gap}+|))${flagValue}`,
      "g",
    ),
    text: [
      rule(String.raw`(\bauthorization["']?\s*${sign}\s*["']?)(?:[\w-]+[ \t]+)?[^${end}]+`),
      rule(String.raw`((?<![\w-])x-[\w-]*(?:auth|key)[\w-]*\s*:\s*)[^${end}]+`),
      rule(
        String.raw`((?<![\w-])(?:[\w-]*[_-])?(?:pass|pwd|pin|otp|accountkey)=)(?:${quoted}|[^${end}]+)`,
      ),
      ...(command
        ? []
        : [
            // A password may have several words.
            rule(
              String.raw`(?<![\w-])(${NOT_A_SECRET_FLAG}[\w-]*(?:password|passwd|passphrase|secret(?!ar))[\w-]*\s*[:=][ \t]*)[^\s"'][^\n]*`,
            ),
          ]),
      /(\/bot)\d{6,}:[\w-]{20,}/g,
      /()\b(?:glpat-|[sr]k_live_|npm_|AIza)[\w-]{10,}/g,
      rule(String.raw`(\bBearer\s+)[^${end}]+`),
      rule(String.raw`([?&](?:[\w-]*signature|sig)=)[^${end}]+`),
      rule(String.raw`([?&]key=)[^${end}]{16,}`),
      rule(String.raw`(hooks\.slack\.com\/\w+\/|discord(?:app)?\.com\/api\/webhooks\/)[^${end}]+`),
      /()(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bsk-[A-Za-z0-9_-]{8,}|(?<![\w-])(?=[\w-]*\beyJ[\w-])[\w-]+\.[\w-]+\.[\w-]+/g,
      rule(
        String.raw`(?<![\w-])(${NOT_A_SECRET_FLAG}(?=[\w-]*(?:password|passwd|secret|token|credential|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key))[\w-]+["']?\s*[:=]\s*)(?:${quoted}|[^${command ? `${end},}` : String.raw`\s`}]+)`,
      ),
      rule(String.raw`(https?:\/\/)${address}(?=@)`),
      rule(
        String.raw`(:\/\/)[^/\s@:${command ? String.raw`;&|<>\x60$"'()` : ""}]*:${address}(?=@)`,
      ),
      // Text is hidden completely when it still looks like a secret; in a command, only this part.
      ...(command
        ? [
            /()\bxox[a-z]-[\w-]{10,}|\bxapp-[\w-]{10,}|\b\d{6,}:[\w-]{25,}|(?<![\w-])[\w-]{20,}\.[\w-]{6}\.[\w-]{20,}/g,
            /(-----BEGIN [A-Z ]*PRIVATE KEY-----)(?:(?:\s|\\n)+(?!\/)[A-Za-z0-9+/=]{40,})+(?:(?:\s|\\n)+[A-Za-z0-9+/]*={1,2}(?=(?:\s|\\n)*-----END))?/g,
          ]
        : []),
    ],
  };
}

function redactApprovalText(value: string, { secrets, command }: Rules): string {
  const { text, hide } = command ? COMMAND_RULES : TEXT_RULES;
  const redacted = text.reduce(
    (result, pattern) => result.replace(pattern, hide),
    redactSecrets(value, secrets),
  );
  if (command) return redacted;
  // Without the names of what is already hidden: the next word is not their value.
  const rest = redacted
    .replace(/(?<![\w-])[\w-]+["']?(?:\s*[:=]\s*["']?|\s+|)\[redacted\]/g, "")
    .replaceAll("[redacted]", "");
  return looksLikeChatSecret(rest) ? "[redacted]" : redacted;
}

function redactApprovalArgument(value: string, rules: Rules, previous?: unknown): string {
  const flag = typeof previous === "string" ? previous : "";
  return (/^(?:-u|--user|--proxy-user)$/.test(flag) && isSignIn(value)) ||
    (/^-/.test(flag) && !flag.includes("=") && isSecretName(flag.replace(/^-+/, "")))
    ? rules.command
      ? hideInCommand(redactSecrets(value, rules.secrets))
      : "[redacted]"
    : redactApprovalText(value, rules);
}

/** `name:password`, but not the numbers of a user and a group, or a path. */
function isSignIn(value: string): boolean {
  return value.includes(":") && !/^(?:\d+:\d+$|[./~])/.test(value);
}

/** A command is one string here, so a flag's value has no name of its own. */
function redactCommandFlags(value: string, { command }: Rules): string {
  const { flags, userFlag, hide } = command ? COMMAND_RULES : TEXT_RULES;
  return flags
    .reduce((result, pattern) => result.replace(pattern, hide), value)
    .replace(userFlag, (match, flag: string) =>
      isSignIn(match.slice(flag.length)) ? hide(match, flag) : match,
    );
}

function redactText(value: string, rules: Rules): string {
  return redactApprovalText(redactCommandFlags(value, rules), rules);
}

/** Array order, primitive entries and nested payloads are consequential, not summary prose. */
function arrayApprovalDetail(args: Record<string, unknown>, rules: FieldRules): string | undefined {
  return containsArray(args) ? `Arguments:\n${redactedJson(args, rules)}` : undefined;
}

function redactedJson(value: unknown, rules: FieldRules): string {
  return JSON.stringify(
    value,
    function (this: unknown, key: string, value: unknown) {
      if (key && typeof value !== "boolean" && isSecretEntry(this, key)) return "[redacted]";
      if (key && CARD_NUMBER.test(plainName(key))) value = maskedCard(value) ?? value;
      if (Array.isArray(value)) {
        return value.map((item, index) =>
          typeof item === "string"
            ? redactApprovalArgument(
                redactCommandFlags(item, rules(key)),
                rules(key),
                value[index - 1],
              )
            : item,
        );
      }
      if (value && typeof value === "object") {
        const used = new Set<string>();
        return Object.fromEntries(
          Object.entries(value).map(([name, item]) => {
            // A command keeps its name, because the name decides how it is shown.
            const shown = COMMAND_KEY.test(plainName(name))
              ? name
              : redactSecrets(name, rules("").secrets);
            // Two hidden names look the same; the second must not replace the first argument.
            let unique = shown;
            for (let count = 2; used.has(unique); count++) unique = `(${count}) ${shown}`;
            used.add(unique);
            return [unique, item];
          }),
        );
      }
      // The entries of a list were already handled with the name of the list.
      return typeof value === "string" && !Array.isArray(this)
        ? redactText(value, rules(key))
        : value;
    },
    2,
  );
}

function maskedCard(value: unknown): string | undefined {
  const digits = String(value).replace(/[ -]/g, "");
  return /^\d{12,19}$/.test(digits) ? `[card ending ${digits.slice(-4)}]` : undefined;
}

/** Everything that is sent, one per line: nobody should allow an action without seeing it all. */
function listArguments(
  args: Record<string, unknown>,
  rules: FieldRules,
  shown: ReadonlySet<string> = new Set(),
  complete = false,
): string | undefined {
  const lines: string[] = [];
  let length = 0;
  let left = 0;
  function add(path: string[], text: string) {
    // A line break in a value must not look like the next argument.
    const clean = visible(text).replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n");
    const cut = complete ? 0 : clean.length - MAX_ARGUMENT_LENGTH;
    const value =
      cut > 0 ? `${clean.slice(0, MAX_ARGUMENT_LENGTH)}… (${cut} more characters)` : clean;
    const fullName = redactSecrets(path.join("."), rules("").secrets).replace(/\s+/g, " ");
    const name = fullName.length > 200 && !complete ? `${fullName.slice(0, 200)}…` : fullName;
    const line = `${name}: ${value.replaceAll("\n", "\n  ")}`;
    if (!complete && length + line.length > MAX_ARGUMENTS_LENGTH) {
      left++;
      return;
    }
    length += line.length;
    lines.push(line);
  }
  function walk(value: Record<string, unknown>, path: string[]) {
    const keys = Object.keys(value);
    // Commands first, so that long arguments cannot push them past the limit.
    const rank = (key: string) =>
      COMMAND_KEY.test(plainName(key)) ? -1 : DETAIL_KEYS.indexOf(key) + 1 || 99;
    const ordered = path.length ? keys : keys.toSorted((a, b) => rank(a) - rank(b));
    for (const key of ordered) {
      const item = value[key];
      const here = [...path, key];
      if (item === undefined || shown.has(pathId(here))) continue;
      if (item === null || item === "") add(here, "(empty)");
      else if (typeof item === "boolean") add(here, String(item));
      else if (isSecretEntry(value, key)) add(here, "[redacted]");
      else if (typeof item !== "object")
        add(
          here,
          (CARD_NUMBER.test(plainName(key)) ? maskedCard(item) : undefined) ??
            redactText(String(item), rules(key)),
        );
      else if (Object.keys(item).length === 0) add(here, "{}");
      else if (here.length > 10) add(here, redactedJson(item, rules));
      else walk(item as Record<string, unknown>, here);
    }
  }
  walk(args, []);
  if (left) lines.push(`… (${left} more arguments)`);
  return lines.join("\n") || undefined;
}

function pathId(path: string[]): string {
  return JSON.stringify(path);
}

function containsArray(value: unknown): boolean {
  return (
    Array.isArray(value) ||
    (value !== null && typeof value === "object" && Object.values(value).some(containsArray))
  );
}

function integrationWritePreview(
  integration: IntegrationApprovalAction,
  args: Record<string, unknown>,
  secrets: string[],
) {
  const unmarked = (value: string) => value.replace(/[\\`*_[\]]/g, "").trim();
  const plain = (value: string) =>
    unmarked(redactText(value, { secrets }).replace(/<[^<>]*>/g, ""));
  const description =
    plain(integration.description)
      .split(/\n|(?<=[.!?])\s/)[0]
      ?.slice(0, 500) || "Write content";
  const action = /^(post|send)\b/i.test(description)
    ? "Post"
    : /^(delete|remove|archive)\b/i.test(description)
      ? "Delete"
      : /^merge\b/i.test(description)
        ? "Merge"
        : "Save";
  const destinations: string[] = [];
  const titles: string[] = [];
  const content: string[] = [];
  /** Arguments that the preview shows completely; the card lists all the others. */
  const shown = new Set<string>();
  let visited = 0;
  function keep(list: string[], most: number, item: string, preview: string, path: string[]) {
    // A line such as "to: …" would look like an argument, so that text goes to the list instead.
    if (list.length >= most || !preview || /^\s*(?:[-*]\s*)?["']?[\w.-]+["']?\s*:/m.test(preview))
      return;
    list.push(preview);
    if (preview === item.trim()) shown.add(pathId(path));
  }
  function walk(value: unknown, path: string[] = [], parent = "") {
    if (!value || typeof value !== "object" || path.length > 10 || ++visited > 500) return;
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) walk(item, [...path, String(index)], parent);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (isSecretEntry(value, key)) continue;
      const here = [...path, key];
      if (typeof item === "string" && item) {
        if (
          DESTINATION_KEY.test(key) ||
          (/^(id|key)$/.test(key) && /parent|project|space|channel/.test(parent))
        )
          keep(destinations, 5, item, plain(item).replace(/\s+/g, " ").slice(0, 200), here);
        if (TITLE_KEY.test(key))
          keep(titles, 2, item, plain(item).replace(/\s+/g, " ").slice(0, 240), here);
        else if (CONTENT_KEY.test(key))
          keep(
            content,
            3,
            item,
            plain(item).split("\n").slice(0, 6).join("\n").slice(0, 1200),
            here,
          );
      } else if (typeof item === "object") walk(item, here, key);
    }
  }
  walk(args);
  const repo =
    typeof args.owner === "string" && typeof args.repo === "string"
      ? `${args.owner}/${args.repo}`
      : typeof args.repository === "string"
        ? args.repository
        : undefined;
  const number = args.pull_number ?? args.issue_number;
  const reference =
    (typeof number === "number" && Number.isSafeInteger(number) && number > 0) ||
    (typeof number === "string" && /^[1-9][0-9]*$/.test(number))
      ? `#${number}`
      : "";
  if (repo) {
    const target = redactText(`${repo}${reference}`, { secrets });
    destinations.unshift(target);
    if (target === `${repo}${reference}`) {
      for (const key of typeof args.owner === "string" && typeof args.repo === "string"
        ? ["owner", "repo"]
        : ["repository"])
        shown.add(pathId([key]));
      if (reference) shown.add(pathId([args.pull_number == null ? "issue_number" : "pull_number"]));
    }
  }
  const target = [...new Set(destinations)].join(", ");
  const channel =
    typeof args.channel === "string" && args.channel.startsWith("#") ? args.channel : undefined;
  return {
    action,
    shown,
    question:
      action === "Post" && channel
        ? `Post to ${channel}?`
        : action === "Delete"
          ? `Delete this from ${integration.vendorName}?`
          : action === "Merge"
            ? `Merge this on ${integration.vendorName}?`
            : `${action} this to ${integration.vendorName}?`,
    detail: [
      integration.vendorName,
      description,
      target ? `Destination: ${target}` : undefined,
      ...titles,
      ...content,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

function describeIntegrationAction(
  integration: IntegrationApprovalAction,
  args: Record<string, unknown>,
): string {
  // Manifest prose is display data, never Markdown or instructions for the executor.
  const description =
    integration.description.trim().split(/\n|(?<=[.!?])\s/)[0] ||
    integration.toolId.replace(/[_-]+/g, " ");
  const plain = description
    .replace(/<[^<>]*>/g, "")
    .replace(/[\\`*_[\]#]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
  const action = plain.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
  const repo =
    typeof args.repo === "string" && typeof args.owner === "string"
      ? `${args.owner}/${args.repo}`
      : typeof args.repository === "string"
        ? args.repository
        : undefined;
  const number = args.pull_number ?? args.issue_number;
  const reference =
    typeof number === "number" && Number.isSafeInteger(number) && number > 0
      ? `#${number}`
      : typeof number === "string" && /^\d+$/.test(number)
        ? `#${number}`
        : "";
  const target = repo ? `${repo}${reference}` : pickScopeLabel(args);
  return `${integration.vendorName} · ${action}${target ? ` on ${target}` : ""}`;
}

const APPROVAL_QUESTIONS: Record<string, string> = {
  add_mcp_server: "Add this tool server and let this bot use its tools?",
  archive_bot: "Archive this bot?",
  ask_members: "Ask the other bots in this chat?",
  attach_artifact: "Attach this to the chat?",
  attach_file: "Send this file in the chat?",
  browser_act: "Click or type in the browser?",
  browser_navigate: "Open this page in the browser?",
  cloud_agent_cancel: "Stop this cloud agent?",
  cloud_agent_launch: "Start a cloud agent?",
  cloud_agent_reply: "Send this to the cloud agent?",
  computer_act: "Click or type on the computer?",
  complete_task: "Mark this task as done?",
  connect_agent: "Ask this person to connect their bot with yours?",
  delete_bot: "Delete this bot?",
  forget_memory: "Remove this from memory?",
  forget_secret: "Delete this saved credential?",
  handoff_to_bot: "Hand this work to another of your bots?",
  launch_app: "Start this app?",
  message_agent: "Send this message to another person's bot?",
  message_bot: "Send this message to another of your bots?",
  open_path: "Open this on the computer?",
  remember: "Save this to memory?",
  render_plot: "Draw this chart?",
  request_secret: "Ask you to enter a credential?",
  respond_agent_connection: "Answer this connection request?",
  save_memory: "Save this to memory?",
  schedule_cancel: "Cancel this routine?",
  schedule_create: "Create this routine?",
  scratchpad_add: "Add this to the scratchpad?",
  scratchpad_complete: "Mark this as done on the scratchpad?",
  scratchpad_remove: "Remove this from the scratchpad?",
  scratchpad_update: "Change this on the scratchpad?",
  search_connectors: "Search the apps you can connect?",
  secret_request: "Use a saved credential for this request?",
  shell: "Run this command?",
  skill_create: "Create this skill?",
  skill_delete: "Delete this skill?",
  skill_update: "Change this skill?",
  spawn_bot: "Create this bot?",
  stop_delegation: "Stop the work another bot does for this one?",
  update_bot: "Change this bot?",
  write_file: "Write this file?",
};

/** The question of a card, for a place that must not show the command itself. */
export function approvalNotice(
  card: Extract<MessageBlock, { kind: "ask" }>,
  command: boolean,
  requester?: ApprovalRequester,
  secrets: string[] = [],
) {
  // Every other card already names the requester in its text.
  if (!command) return card.text;
  const question = approvalQuestion("shell");
  return requester ? `${requesterLine(requester, secrets)} ${question}` : question;
}

/**
 * A name inside a sentence of the card. It can come from a bot or from another person, so it must
 * not become a link, a heading or a second sentence, and must not cover the lines around it.
 */
function shownName(value: unknown, secrets: string[], maxLength = 80): string {
  const letters = [
    // Secrets go first: a cleaned or shortened one would no longer be recognized.
    ...redactSecrets(redactText(String(value ?? ""), { secrets }), secrets)
      .replace(/\p{Default_Ignorable_Code_Point}+/gu, "")
      .replace(/(\p{M}{3})\p{M}+/gu, "$1")
      .replace(/[^\p{L}\p{M}\p{N}'’.,&+()!-]+|\.(?=[\p{L}\p{N}])/gu, " ")
      .trim(),
  ];
  return letters.length > maxLength ? `${letters.slice(0, maxLength).join("")}…` : letters.join("");
}

/** What the person decides, in words that do not need the name of a tool. */
export function approvalQuestion(
  toolName: string,
  args: Record<string, unknown> = {},
  secrets: string[] = [],
): string {
  if (toolName === "destination.write") {
    const collection = shownName(args.collection, secrets) || "records";
    const title = shownName(args.title, secrets);
    return `Write ${title ? `"${title}"` : "this"} to ${collection}?`;
  }
  if (toolName === "delete_bot" || toolName === "archive_bot") {
    const name = shownName(args.confirm_name ?? args.confirmName, secrets);
    if (name) return `${toolName === "delete_bot" ? "Delete" : "Archive"} the bot “${name}”?`;
  }
  if (toolName === "create_space") {
    return `Create space “${shownName(args.name, secrets) || "Untitled"}”?`;
  }
  return Object.hasOwn(APPROVAL_QUESTIONS, toolName)
    ? APPROVAL_QUESTIONS[toolName]!
    : `Use “${humanizeToolName(toolName)}”?`;
}

/** Who started the run, when it was not the owner. */
export type ApprovalRequester = OutsideSource;

function requesterLine(requester: ApprovalRequester, secrets: string[]): string {
  if (requester.kind === "event") return "An event from outside this chat started this.";
  // Somebody else chose this name, so it also gets no punctuation that could end the sentence.
  const name = shownName(requester.name, secrets, 40)
    .replace(/[.,&+()!\s]+/g, " ")
    .trim();
  const who = requester.kind === "agent" ? "Another person's bot" : "Somebody else in a group chat";
  return `${who}${name ? `, “${name}”,` : ""} asked for this.`;
}

function approvalNotes(toolName: string, reviewReason?: string): string | undefined {
  const lines: string[] = [];
  if (reviewReason?.trim())
    lines.push(
      truncate(reviewReason.trim(), MAX_REVIEW_REASON_LENGTH).replace(/\u2014|\u2013/g, "-"),
    );
  if (toolName === "create_space")
    lines.push(
      "Bots, groups, chats, files, memory, and integrations in this space stay separate from other spaces.",
    );
  return lines.join("\n") || undefined;
}

function pickScopeLabel(args: Record<string, unknown>): string | undefined {
  for (const key of ["to", "title", "collection", "subject", "amount"]) {
    const value = args[key];
    if (typeof value === "number" || (typeof value === "string" && value)) return String(value);
  }
  return undefined;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}
