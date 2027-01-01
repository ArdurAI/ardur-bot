import { parse as parseShellCommand } from "shell-quote";

/**
 * Keeps a bot from stopping its own browser or desktop by accident. It reads a shell command before
 * it runs and refuses what stops those programs, and programs whose name only the shell will know.
 * It prevents accidents and is no security boundary.
 */

const MAX_COMMAND_LENGTH = 65_536;
const MAX_DEPTH = 50;
const SHELLS = /^(?:bash|sh|dash|zsh|ksh|fish)$/;
/** These options of a shell take a value. */
const SHELL_VALUE_OPTIONS = /^(?:[-+][a-z]*o|--rcfile|--init-file)$/;
/** These start the program that follows their own options. */
const PROGRAM_STARTERS =
  /^(?:env|exec|nohup|sudo|doas|timeout|xargs|nice|ionice|chrt|setsid|stdbuf|strace|busybox|watch|parallel|systemctl)$/;
/** The word after one of these options is not its value. */
const COMPLETE_OPTION =
  /^(?:-[0er]+|-[a-z][\d{].*|--|--[\w-]+=.*|--(?:null|no-run-if-empty|preserve-env|foreground))$/;
/** These take other arguments before the program or the action. */
const LATE_STARTERS = /^(?:service|flock|script|taskset|su|runuser)$/;
/** After these the shell still expects a program. */
const PREFIXES = /^(?:then|do|else|command|builtin|time|if|elif|while|until|!|\{)$/;
const ASSIGNMENT = /^[a-z_]\w*(?:\[[^\]]*\])?\+?=/;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const STOPS_PROGRAMS = /^(?:kill|pkill|killall|xkill)$/;
const PROTECTED_PATHS =
  /\.browser-(?:profiles|__unknown__|\$|[^/\s]{0,60}[*?])|--user-data-dir|\/tmp\/\.x(?:11-unix|[^/\s]{0,60}(?:-lock|[*?]))/i;
/** Options of a starter such as `sudo -n` or `timeout 5`, with their values. */
const STARTER_OPTIONS = "(?:[ \\t]+(?:-\\S{1,60}(?:[ \\t]+[\\w.]{1,40})?|\\d\\S{0,10})){0,6}";
const STARTERS =
  "then|do|else|if|elif|while|until|time|command|exec|nohup|setsid|sudo|doas|env|nice|timeout|xargs";
/**
 * A place in a text where a command can start, because "kill" is also an ordinary word. `printf`
 * writes a line end as \n.
 */
const COMMAND_START = `(?:^|\\\\n|[;|&({!\`]|\\b(?:${STARTERS})\\b${STARTER_OPTIONS})[ \\t]*`;
/** What a text must not contain that a command writes, because it may run as a script later. */
const PROTECTED_TEXTS = [
  PROTECTED_PATHS,
  /(?:\b|\\n)(?:pkill|killall|xkill)\b/i,
  new RegExp(`${COMMAND_START}kill[ \\t]+["']?[-\\d$\`%]`, "m"),
  // xargs adds the numbers itself.
  new RegExp(`\\bxargs\\b${STARTER_OPTIONS}[ \\t]+kill\\b`),
  new RegExp(`${COMMAND_START}systemctl[ \\t][^\\n]{0,200}\\b(?:stop|restart|kill)\\b`, "m"),
  new RegExp(`${COMMAND_START}service[ \\t]+\\S{1,100}[ \\t]+(?:stop|restart)\\b`, "m"),
];
const STATIC_SHELL_EXPANSIONS: Readonly<Record<string, string>> = {
  HOME: "/home/ardurbot",
  LOGNAME: "ardurbot",
  PATH: "/home/ardurbot/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  PWD: "/home/ardurbot",
  TMPDIR: "/tmp",
  USER: "ardurbot",
  WORKSPACE: "/home/ardurbot/workspace",
  XDG_CONFIG_HOME: "/home/ardurbot/.config",
};
const REDIRECTS = new Set([">", "<", ">>", ">&", "<&"]);
/** After these the shell expects a program again. */
const COMMAND_BOUNDARIES = new Set(["&&", "||", ";", ";;", "|", "|&", "&", "(", ")"]);
const SEPARATOR = /[\s;&|()<>]/;
/** Stands for a value that only the shell knows when the command runs. */
const UNKNOWN = "__unknown__";

const baseName = (word: string) => word.split("/").at(-1) ?? "";

interface Source {
  text: string;
  /** The commands that the shell runs on the way, such as those in `$( )`. */
  programs: string[];
  depth: number;
  /** Where brackets and expansions end, so that nothing is searched twice. */
  ends: Map<string, number | undefined>;
}

function sourceOf(text: string, programs: string[], depth: number): Source {
  if (depth > MAX_DEPTH) throw new Error("nested too deep");
  return { text, programs, depth, ends: new Map() };
}

function remember(
  source: Source,
  kind: string,
  start: number,
  find: () => number | undefined,
): number | undefined {
  const key = `${kind}${start}`;
  if (!source.ends.has(key)) source.ends.set(key, find());
  return source.ends.get(key);
}

interface Heredoc {
  delimiter: string;
  /** With a quoted delimiter the shell expands nothing in the text. */
  literal: boolean;
  tabs: boolean;
}

const HEREDOC =
  /^(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s'"\\;&|<>()$`]+))(?=[\s;&|<>()]|$)/;

/** Reads the delimiter after `<<`. Returns where it ends. */
function readHeredoc(text: string, start: number, heredocs: Heredoc[]): number {
  const match = HEREDOC.exec(text.slice(start));
  if (!match) throw new Error("unreadable here-document");
  const [all, dash, single, double, escaped, plain] = match;
  const delimiter = single ?? double ?? plain ?? "";
  const literal = single !== undefined || double !== undefined || escaped === "\\";
  heredocs.push({ delimiter, literal, tabs: dash === "-" });
  return start + all.length;
}

/** Takes the texts after the line end at `newline`. Returns where the next command line starts. */
function readHeredocTexts(
  text: string,
  newline: number,
  heredocs: Heredoc[],
  each?: (body: string, heredoc: Heredoc) => void,
): number {
  let at = newline + 1;
  for (const heredoc of heredocs.splice(0)) {
    const lines: string[] = [];
    let ended = false;
    while (!ended && at < text.length) {
      const end = lineEnd(text, at);
      const raw = text.slice(at, end);
      const line = heredoc.tabs ? raw.replace(/^\t+/, "") : raw;
      at = end + 1;
      if (line === heredoc.delimiter) ended = true;
      else lines.push(line);
    }
    if (!ended) throw new Error("unclosed here-document");
    each?.(lines.join("\n"), heredoc);
  }
  return at;
}

function lineEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end < 0 ? text.length : end;
}

/** The end of a quotation in which a backslash escapes the next character. */
function quotationEnd(text: string, start: number, quote: string): number {
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "\\") index += 1;
    else if (text[index] === quote) return index;
  }
  throw new Error("unclosed quotation");
}

/** Where `((` ends, when it is a calculation. `start` is its second bracket. */
function arithmeticEnd(source: Source, start: number): number | undefined {
  return remember(source, "a", start, () => {
    const { text } = source;
    let quoted = false;
    let depth = 1;
    for (let index = start + 1; index < text.length; index += 1) {
      const character = text[index];
      const expansion = expansionEnd(source, index, true);
      if (expansion !== undefined) index = expansion;
      else if (character === "\\") index += 1;
      else if (character === '"') quoted = !quoted;
      else if (quoted) continue;
      else if (character === "'") return undefined;
      else if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      if (depth === 0) return text[index + 1] === ")" ? index + 1 : undefined;
      if (depth > MAX_DEPTH) break;
    }
    throw new Error("unclosed bracket");
  });
}

/** Finds the `)` for a `(` that stands right before `start`. */
function closingParen(source: Source, start: number): number {
  const end = remember(source, "p", start, () => {
    const { text } = source;
    const heredocs: Heredoc[] = [];
    let quoted = false;
    let wordOpen = false;
    let depth = 1;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index]!;
      if (character === "\\") {
        if (text[index + 1] !== "\n") wordOpen = true;
        index += 1;
        continue;
      }
      if (depth > MAX_DEPTH) return undefined;
      const expansion = expansionEnd(source, index, quoted);
      if (expansion !== undefined) {
        index = expansion;
        wordOpen = true;
      } else if (character === '"') {
        quoted = !quoted;
        wordOpen = true;
      } else if (quoted) {
        // Everything else in quotes is text.
      } else if (character === "$" && text[index + 1] === "'") {
        index = quotationEnd(text, index + 2, "'");
        wordOpen = true;
      } else if (character === "'") {
        index = text.indexOf("'", index + 1);
        if (index < 0) throw new Error("unclosed quotation");
        wordOpen = true;
      } else if (character === "#" && !wordOpen) index = lineEnd(text, index) - 1;
      else if (!wordOpen && /^case\s/.test(text.slice(index, index + 5))) {
        // The brackets of its patterns close nothing.
        throw new Error("case in a substitution");
      } else if ((character === "<" || character === ">") && text[index + 1] === "(") {
        index = closingParen(source, index + 2);
        wordOpen = true;
      } else if (text.startsWith("<<<", index)) {
        index += 2;
        wordOpen = false;
      } else if (text.startsWith("<<", index)) {
        index = readHeredoc(text, index + 2, heredocs) - 1;
      } else if (character === "\n") {
        index = readHeredocTexts(text, index, heredocs) - 1;
        wordOpen = false;
      } else if (character === "(") {
        const calculation =
          text[index + 1] === "(" && !wordOpen ? arithmeticEnd(source, index + 1) : undefined;
        if (calculation === undefined) depth += 1;
        else index = calculation;
        wordOpen = false;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0) return index;
        wordOpen = false;
      } else wordOpen = !SEPARATOR.test(character);
    }
    return undefined;
  });
  if (end === undefined) throw new Error("unclosed bracket");
  return end;
}

/** The last character of the expansion at `start`, if one begins there. */
function expansionEnd(source: Source, start: number, quoted: boolean): number | undefined {
  const { text } = source;
  if (text[start] === "`") return quotationEnd(text, start + 1, "`");
  if (text[start] !== "$") return undefined;
  // $$ is a value of its own, so the second $ starts nothing.
  if (text[start + 1] === "$") return start + 1;
  if (text[start + 1] === "(") {
    const calculation = text[start + 2] === "(" ? arithmeticEnd(source, start + 2) : undefined;
    return calculation ?? closingParen(source, start + 2);
  }
  if (text[start + 1] !== "{") return undefined;
  const end = remember(source, quoted ? "q" : "b", start, () => {
    let inner = false;
    for (let index = start + 2; index < text.length; index += 1) {
      const character = text[index];
      if (character === "\\") index += 1;
      else if (character === '"') inner = !inner;
      else if (character === "}" && !inner) return index;
      else if (character === "'" && !inner) {
        // Inside double quotes its meaning depends on the kind of expansion.
        index = quoted ? -1 : text.indexOf("'", index + 1);
        if (index < 0) return undefined;
      } else index = expansionEnd(source, index, quoted || inner) ?? index;
    }
    return undefined;
  });
  if (end === undefined) throw new Error("unreadable expansion");
  return end;
}

/** Reads the expansion at `start`, if one begins there. `text` is what stands for its value. */
function readExpansion(
  source: Source,
  start: number,
  quoted: boolean,
): { text: string; end: number } | undefined {
  const end = expansionEnd(source, start, quoted);
  if (end === undefined) return undefined;
  const { text, programs } = source;
  if (text[start + 1] === "$") return { text: UNKNOWN, end };
  if (text[start] === "`") {
    programs.push(text.slice(start + 1, end).replace(/\\([`\\$])/g, "$1"));
    return { text: UNKNOWN, end };
  }
  if (text[start + 1] === "{") {
    const name = text.slice(start + 2, end);
    if (/^\w+$/.test(name)) return { text: `\${${name}}`, end };
    readExpansions(sourceOf(name, programs, source.depth + 1));
    return { text: UNKNOWN, end };
  }
  if (text[start + 2] === "(" && arithmeticEnd(source, start + 2) === end) {
    readExpansions(sourceOf(text.slice(start + 3, end - 1), programs, source.depth + 1));
    return { text: "0", end };
  }
  programs.push(text.slice(start + 2, end));
  return { text: UNKNOWN, end };
}

/** Reads text in which only expansions have a meaning, as in an unquoted here-document. */
function readExpansions(source: Source): void {
  for (let index = 0; index < source.text.length; index += 1) {
    if (source.text[index] === "\\") index += 1;
    else index = readExpansion(source, index, true)?.end ?? index;
  }
}

const HEREDOC_MARK = " < heredoc ";

/** Whether a command line gives its here-document to a shell. */
function feedsShell(line: string): boolean {
  return line
    .split(/&&|\|\||;/)
    .filter((part) => part.includes(HEREDOC_MARK))
    .some((part) => part.split(/[\s&|()'"]+/).some((word) => SHELLS.test(baseName(word))));
}

/** Keeps the text that a command writes or feeds to a program. */
function readHeredocBody(source: Source, body: string, literal: boolean, runs: boolean): void {
  if (runs) source.programs.push(body);
  else if (PROTECTED_TEXTS.some((pattern) => pattern.test(body))) {
    throw new Error("writes a command that stops the desktop");
  } else if (!literal) readExpansions(sourceOf(body, source.programs, source.depth + 1));
}

/**
 * Rewrites a command so that the parser understands it: a `;` at every line end, no comments and no
 * here-document texts, and a mark for each value that only the shell will know.
 */
function simplifyShellCommand(source: Source): string {
  const { text: command, programs, depth } = source;
  const heredocs: Heredoc[] = [];
  let quote: string | undefined;
  let text = "";
  let lineStart = 0;
  /** Whether the next character continues a word. Only between words a # starts a comment. */
  let wordOpen = false;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    const next = command[index + 1];
    if (character === "\\" && quote !== "'") {
      // A line continuation is no boundary, and an escaped quote is none either.
      if (next !== "\n") {
        text += character + (next ?? "");
        wordOpen = true;
      }
      index += 1;
      continue;
    }
    if (quote !== "'") {
      const expansion = readExpansion(source, index, quote !== undefined);
      if (expansion) {
        text += expansion.text;
        index = expansion.end;
        wordOpen = true;
        continue;
      }
    }
    if (quote) {
      if (character === quote) quote = undefined;
      text += character;
      continue;
    }
    if (character === "$" && next === "'") {
      const end = quotationEnd(command, index + 2, "'");
      text += command.slice(index, end + 1);
      index = end;
      wordOpen = true;
      continue;
    }
    // The shell looks for a translation of $"text" and otherwise ignores the $.
    if (character === "$" && next === '"') continue;
    if (character === "'" || character === '"') quote = character;
    else if (character === "#") {
      if (!wordOpen) {
        index = lineEnd(command, index) - 1;
        continue;
      }
      // The parser takes every other # for a comment too.
      text += "\\";
    } else if (character === "(" && next === "(" && !wordOpen) {
      const end = arithmeticEnd(source, index + 1);
      if (end !== undefined) {
        readExpansions(sourceOf(command.slice(index + 2, end - 1), programs, depth + 1));
        text += " true ";
        index = end;
        continue;
      }
    } else if ((character === "<" || character === ">") && next === "(") {
      const end = closingParen(source, index + 2);
      programs.push(command.slice(index + 2, end));
      text += ` ${UNKNOWN} `;
      index = end;
      wordOpen = true;
      continue;
    } else if (command.startsWith("<<<", index)) {
      text += "<<<";
      index += 2;
      wordOpen = false;
      continue;
    } else if (command.startsWith("<<", index)) {
      index = readHeredoc(command, index + 2, heredocs) - 1;
      text += HEREDOC_MARK;
      wordOpen = false;
      continue;
    } else if (character === "\n") {
      if (heredocs.length > 0) {
        const runs = feedsShell(text.slice(lineStart));
        const each = (body: string, { literal }: Heredoc) =>
          readHeredocBody(source, body, literal, runs);
        index = readHeredocTexts(command, index, heredocs, each) - 1;
      }
      text += "\n;";
      lineStart = text.length;
      wordOpen = false;
      continue;
    }
    text += character;
    wordOpen = !SEPARATOR.test(character);
  }
  if (quote || heredocs.length > 0) throw new Error("unclosed quotation");
  return text;
}

const OPENS_GROUP = /^(?:\{|if|for|while|until|case|select)$/;
const CLOSES_GROUP = /^(?:\}|fi|done|esac)$/;

/** What is known about the values in a group such as `{ …; }` or `while …; done`. */
interface Group {
  bracket: boolean;
  /** Whether the group itself gets values from a pipe that nobody has read. */
  input: boolean;
  /** Whether such a value stands in the pipeline that is being read. */
  unread: boolean;
  /** Whether one stood in an earlier pipeline. The group passes on what all of them print. */
  earlier: boolean;
}

const newGroup = (bracket: boolean, input: boolean): Group => ({
  bracket,
  input,
  unread: false,
  earlier: false,
});

/** Ends the last group, if it is of this kind. */
function closeGroup(groups: Group[], bracket: boolean): boolean {
  if (groups.length < 2 || groups.at(-1)!.bracket !== bracket) return false;
  const { unread, earlier } = groups.pop()!;
  groups.at(-1)!.unread ||= unread || earlier;
  return true;
}

/** What is known about one simple command while it is read. */
interface SimpleCommand {
  needsProgram: boolean;
  previous: string;
  /** A starter such as `sudo` still waits for its program. */
  starting: boolean;
  lateStarter: boolean;
  /** "script": a shell waits for its script. "text": the next word is the program itself. */
  shell: "none" | "named" | "script" | "text";
  manages: boolean;
  stops: boolean;
  /** Inside `[[ ]]`, where operators start no command. */
  test: boolean;
}

const newCommand = (): SimpleCommand => ({
  needsProgram: true,
  previous: "",
  starting: false,
  lateStarter: false,
  shell: "none",
  manages: false,
  stops: false,
  test: false,
});

/** Takes a word as the name of a program. False when it must not run. */
function startProgram(command: SimpleCommand, word: string, runsUnknownInput: boolean): boolean {
  const name = baseName(word);
  if (name.includes(UNKNOWN) || /^(?:eval|source|\.)$/.test(word)) return false;
  command.needsProgram = false;
  command.starting = PROGRAM_STARTERS.test(name);
  command.lateStarter ||= LATE_STARTERS.test(name);
  command.shell = SHELLS.test(name) ? "script" : "none";
  command.test = name === "[[";
  // `cat "$FILE" | bash` runs a text that nobody has read.
  return !(command.shell === "script" && runsUnknownInput);
}

/** Takes a word after the program. False when it must not run. */
function readArgument(
  command: SimpleCommand,
  original: string,
  runsUnknownInput: boolean,
  programs: string[],
): boolean {
  const word = original.toLowerCase();
  const name = baseName(word);
  const unknown = name.includes(UNKNOWN);
  const option = /^[-+]./.test(word);
  const { previous } = command;
  if (/^-(?:exec|ok)(?:dir)?$/.test(previous)) {
    return startProgram(command, word, runsUnknownInput);
  }
  // `su -c "…"` and `watch "…"` get a whole command as one word.
  if ((command.starting || command.lateStarter) && /\s/.test(word)) programs.push(original);
  if (command.lateStarter && unknown) return false;
  if (command.starting) {
    if (option || ASSIGNMENT.test(word) || DURATION.test(word)) return true;
    if (unknown) return false;
    // After an option it can be the value of that option, or already the program.
    const isValue = previous.startsWith("-") && !COMPLETE_OPTION.test(previous);
    if (isValue && !SHELLS.test(name) && !PROGRAM_STARTERS.test(name)) return true;
    return startProgram(command, word, runsUnknownInput);
  }
  if (command.shell === "none") {
    if (SHELLS.test(name)) command.shell = "named";
  } else if (command.shell === "text") {
    programs.push(original);
    command.shell = "none";
  } else if (word.startsWith("--command=")) {
    programs.push(original.slice("--command=".length));
    command.shell = "none";
  } else if (word === "--command" || /^-[^-]*c/.test(word)) {
    command.shell = "text";
  } else if (command.shell === "script" && !option && !SHELL_VALUE_OPTIONS.test(previous)) {
    if (unknown) return false;
    command.shell = "none";
  }
  return true;
}

/**
 * Whether every program in a simplified command is known and leaves the desktop alone. The programs
 * that a shell gets as text (`bash -c "…"`) go to `programs`.
 */
function runsKnownPrograms(text: string, programs: string[]): boolean {
  const parsed = parseShellCommand(
    text,
    (name) => (name ? (STATIC_SHELL_EXPANSIONS[name] ?? UNKNOWN) : "$"),
    { splitUnquoted: true },
  );
  let command = newCommand();
  let redirect = "";
  let inArray = false;
  const groups = [newGroup(false, false)];
  let unknownInput = false;
  let afterPipe = false;

  for (const [index, entry] of parsed.entries()) {
    const next = parsed[index + 1];
    const nextOperator =
      typeof next === "object" && "op" in next && next.op !== "glob" ? next.op : undefined;
    if (typeof entry === "object" && !("op" in entry)) return false;
    if (typeof entry === "object" && entry.op !== "glob") {
      const operator = entry.op;
      if (command.test) continue;
      if (operator === "<<<") {
        if (command.shell === "script") return false;
        redirect = operator;
      } else if (REDIRECTS.has(operator)) redirect = operator;
      else if (!COMMAND_BOUNDARIES.has(operator)) return false;
      else if (inArray) inArray = operator !== ")";
      else if (operator === "(" && /^[a-z_]\w*\+?=$/.test(command.previous)) inArray = true;
      else if (operator !== ";" || !afterPipe) {
        // A line end right after a pipe does not end the pipeline.
        afterPipe = operator === "|" || operator === "|&";
        if (operator === "(") groups.push(newGroup(true, unknownInput));
        else if (!afterPipe && !(operator === ")" && closeGroup(groups, true))) {
          const ended = groups.at(-1)!;
          ended.earlier ||= ended.unread;
          ended.unread = false;
        }
        const group = groups.at(-1)!;
        unknownInput = group.input || (afterPipe && group.unread);
        redirect = "";
        command = newCommand();
      }
      continue;
    }
    const glob = typeof entry === "object";
    const original = typeof entry === "object" ? entry.pattern : entry;
    const word = original.toLowerCase();
    const name = baseName(word);
    const unknown = name.includes(UNKNOWN);
    afterPipe = false;
    // `echo 'pkill chromium' | bash` gives the shell a whole command as one word.
    const stopping =
      /\s/.test(original) && PROTECTED_TEXTS.some((pattern) => pattern.test(original));
    groups.at(-1)!.unread ||= unknown || stopping;

    if (STOPS_PROGRAMS.test(name) || PROTECTED_PATHS.test(word)) return false;
    command.manages ||= /^(?:systemctl|service)$/.test(name);
    command.stops ||= /^(?:stop|restart|kill)$/.test(word);
    if (command.manages && command.stops) return false;

    if (redirect) {
      if (redirect === "<" && unknown && command.shell === "script") return false;
      redirect = "";
      continue;
    }
    if (inArray) continue;
    if (command.test) {
      command.test = word !== "]]";
      continue;
    }
    if (command.needsProgram) {
      if (OPENS_GROUP.test(word)) groups.push(newGroup(false, unknownInput));
      else if (CLOSES_GROUP.test(word)) closeGroup(groups, false);
    }
    const readsInput = next === undefined || nextOperator !== undefined || next === "-s";
    const runsUnknownInput = readsInput && unknownInput;
    if (!command.needsProgram) {
      if (!readArgument(command, original, runsUnknownInput, programs)) return false;
    } else if (/^\d+$/.test(word) && nextOperator && /^[<>]/.test(nextOperator)) {
      // A leading file descriptor belongs to a redirect, not the command.
    } else if (command.previous === "command" && /^-p?v$/.test(word)) {
      // `command -v name` only looks for the program.
      command.needsProgram = false;
    } else if (word === "coproc" || word === "function") return false;
    else if (!PREFIXES.test(word) && !word.startsWith("-") && !ASSIGNMENT.test(word)) {
      // A pattern names a program only in `case`, where a bracket or a bar follows.
      if (glob && nextOperator !== ")" && nextOperator !== "|") return false;
      if (!startProgram(command, word, runsUnknownInput)) return false;
    }
    command.previous = word;
  }
  return !command.test;
}

function stopsDesktop(command: string, depth: number, seen: Set<string>): boolean {
  if (seen.has(command)) return false;
  seen.add(command);
  const source = sourceOf(command, [], depth);
  if (!runsKnownPrograms(simplifyShellCommand(source), source.programs)) return true;
  return source.programs.some((program) => stopsDesktop(program, depth + 1, seen));
}

export function isProtectedComputerLifecycleCommand(command: string): boolean {
  if (command.length > MAX_COMMAND_LENGTH) return true;
  try {
    return stopsDesktop(command, 0, new Set());
  } catch {
    // What cannot be read is refused.
    return true;
  }
}
