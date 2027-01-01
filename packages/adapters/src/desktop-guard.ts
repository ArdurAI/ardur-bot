import { parse as parseShellCommand } from "shell-quote";

/**
 * Keeps a bot from stopping its own browser or desktop by accident. It reads a shell command before
 * it runs and refuses what stops those programs, and programs whose name only the shell will know.
 * It is no wall: a script file with the same content is not read.
 */

const SHELL_INTERPRETER_NAMES = /^(?:bash|sh|dash|zsh|ksh|fish)$/;
/** These start the program that one of their arguments names. */
const PROGRAM_STARTERS =
  /^(?:env|nohup|sudo|doas|su|timeout|xargs|nice|ionice|setsid|stdbuf|watch|parallel|systemctl|service)$/;
const ASSIGNMENT = /^[a-z_]\w*(?:\[[^\]]*\])?\+?=/;
const PROTECTED_PATHS =
  /(?:\.browser-profiles|--user-data-dir|\/tmp\/\.x11-unix|\/tmp\/\.x\d+-lock)/i;
/** In the text of a file that a command writes, "kill" alone is an ordinary word. */
const PROTECTED_PROGRAM_IN_TEXT = /\b(?:pkill|killall|xkill)\b/i;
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
/** Stands for a value that only the shell knows when the command runs. */
const UNKNOWN = "__unknown__";

const baseName = (word: string) => word.split("/").at(-1) ?? "";

interface Heredoc {
  delimiter: string;
  /** With a quoted delimiter the shell expands nothing in the text. */
  literal: boolean;
  tabs: boolean;
}

const HEREDOC = /^(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|(\\?)([^\s'"\\;&|<>()]+))/;

/** Reads the delimiter after `<<`. Returns where it ends. */
function readHeredoc(source: string, start: number, heredocs: Heredoc[]): number {
  const match = HEREDOC.exec(source.slice(start));
  if (!match) throw new Error("unreadable here-document");
  const [all, dash, single, double, escaped, plain] = match;
  const delimiter = single ?? double ?? plain ?? "";
  const literal = single !== undefined || double !== undefined || escaped === "\\";
  heredocs.push({ delimiter, literal, tabs: dash === "-" });
  return start + all.length;
}

/** Takes the texts after the line end at `newline`. Returns where the next command line starts. */
function readHeredocTexts(
  source: string,
  newline: number,
  heredocs: Heredoc[],
  each?: (text: string, heredoc: Heredoc) => void,
): number {
  let at = newline + 1;
  for (const heredoc of heredocs.splice(0)) {
    const lines: string[] = [];
    let ended = false;
    while (!ended && at < source.length) {
      const found = source.indexOf("\n", at);
      const end = found < 0 ? source.length : found;
      const raw = source.slice(at, end);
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

function startsComment(before: string | undefined): boolean {
  return before === undefined || /[\s;&|()]/.test(before);
}

function lineEnd(source: string, start: number): number {
  const end = source.indexOf("\n", start);
  return end < 0 ? source.length : end;
}

/** Finds the `)` for a `(` that stands right before `start`. */
function closingParen(source: string, start: number): number {
  const heredocs: Heredoc[] = [];
  let quote: string | undefined;
  let depth = 1;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (character === "\\" && quote !== "'") index += 1;
    else if (character === quote) quote = undefined;
    else if (quote === "'") continue;
    else if (source.startsWith("$(", index)) index = closingParen(source, index + 2);
    else if (quote) continue;
    else if (character === "'" || character === '"') quote = character;
    else if (character === "#" && startsComment(source[index - 1])) {
      index = lineEnd(source, index) - 1;
    } else if (source.startsWith("<<<", index)) index += 2;
    else if (source.startsWith("<<", index)) index = readHeredoc(source, index + 2, heredocs) - 1;
    else if (character === "\n" && heredocs.length > 0) {
      index = readHeredocTexts(source, index, heredocs) - 1;
    } else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  throw new Error("unclosed parenthesis");
}

/**
 * Reads the expansion at `start`, if one begins there. The commands inside it go to `programs`.
 * `end` is its last character.
 */
function readExpansion(
  source: string,
  start: number,
  programs: string[],
): { text: string; end: number } | undefined {
  if (source[start] === "`") {
    let end = start + 1;
    while (end < source.length && source[end] !== "`") end += source[end] === "\\" ? 2 : 1;
    if (end >= source.length) throw new Error("unclosed backtick");
    programs.push(source.slice(start + 1, end).replace(/\\([`\\$])/g, "$1"));
    return { text: UNKNOWN, end };
  }
  if (source.startsWith("$(", start)) {
    const end = closingParen(source, start + 2);
    const inner = source.slice(start + 2, end);
    if (inner.startsWith("(") && closingParen(inner, 1) === inner.length - 1) {
      readExpansions(inner.slice(1, -1), programs);
      return { text: "0", end };
    }
    programs.push(inner);
    return { text: UNKNOWN, end };
  }
  if (!source.startsWith("${", start)) return undefined;
  for (let index = start + 2; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else if (source[index] === "}") {
      const name = source.slice(start + 2, index);
      return { text: /^\w+$/.test(name) ? `\${${name}}` : UNKNOWN, end: index };
    } else index = readExpansion(source, index, programs)?.end ?? index;
  }
  throw new Error("unclosed brace");
}

/** Reads text in which only expansions have a meaning, as in an unquoted here-document. */
function readExpansions(source: string, programs: string[]): void {
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === "\\") index += 1;
    else index = readExpansion(source, index, programs)?.end ?? index;
  }
}

/**
 * Rewrites a command so that the parser understands it: a `;` at every line end, no comments and no
 * here-document texts, and a mark for each value that only the shell will know. `programs` are the
 * commands the shell runs on the way there.
 */
function simplifyShellCommand(command: string): { text: string; programs: string[] } {
  const programs: string[] = [];
  const heredocs: Heredoc[] = [];
  let quote: string | undefined;
  let text = "";
  let lineStart = 0;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    const next = command[index + 1];
    if (character === "\\" && quote !== "'") {
      // A line continuation is no boundary, and an escaped quote is none either.
      if (next !== "\n") text += character + (next ?? "");
      index += 1;
      continue;
    }
    if ((character === "$" || character === "`") && quote !== "'") {
      const expansion = readExpansion(command, index, programs);
      if (expansion) {
        text += expansion.text;
        index = expansion.end;
        continue;
      }
      if (!quote && next === "'") {
        let end = index + 2;
        while (end < command.length && command[end] !== "'") end += command[end] === "\\" ? 2 : 1;
        text += command.slice(index, end + 1);
        index = end;
        continue;
      }
    }
    if (character === quote) quote = undefined;
    else if (!quote && (character === "'" || character === '"')) quote = character;
    else if (quote) {
      // Everything else in quotes is text.
    } else if (character === "#") {
      if (startsComment(command[index - 1])) {
        index = lineEnd(command, index) - 1;
        continue;
      }
      // The parser takes every other # for a comment too.
      text += "\\";
    } else if ((character === "<" || character === ">") && next === "(") {
      const end = closingParen(command, index + 2);
      programs.push(command.slice(index + 2, end));
      text += ` ${UNKNOWN} `;
      index = end;
      continue;
    } else if (command.startsWith("<<<", index)) {
      text += "<<<";
      index += 2;
      continue;
    } else if (command.startsWith("<<", index)) {
      index = readHeredoc(command, index + 2, heredocs) - 1;
      text += " < heredoc ";
      continue;
    } else if (character === "\n") {
      const line = text.slice(lineStart).split(/[\s;&|()'"]+/);
      const runsText = line.some((word) => SHELL_INTERPRETER_NAMES.test(baseName(word)));
      index =
        readHeredocTexts(command, index, heredocs, (body, { literal }) => {
          if (runsText) programs.push(body);
          else if (PROTECTED_PROGRAM_IN_TEXT.test(body) || PROTECTED_PATHS.test(body)) {
            throw new Error("writes a command that stops the desktop");
          } else if (!literal) readExpansions(body, programs);
        }) - 1;
      text += "\n;";
      lineStart = text.length;
      continue;
    }
    text += character;
  }
  return { text, programs };
}

/** The words of a simplified command, or nothing when a program's name cannot be known. */
function shellWords(text: string): string[] | undefined {
  const parsed = parseShellCommand<never>(
    text,
    (name) => (name ? (STATIC_SHELL_EXPANSIONS[name] ?? UNKNOWN) : "$"),
    { splitUnquoted: true },
  );
  const words: string[] = [];
  /** The words of the simple command that is being read. */
  let simple: string[] = [];
  let commandPosition = true;
  let redirectTarget = false;
  let inArray = false;
  for (const [index, entry] of parsed.entries()) {
    if (typeof entry === "object" && "op" in entry && entry.op !== "glob") {
      const operator: string = entry.op;
      if (operator === "<<<") {
        // The text after it is the program of an interpreter.
        if (simple.some((word) => SHELL_INTERPRETER_NAMES.test(baseName(word)))) return undefined;
        redirectTarget = true;
      } else if (REDIRECTS.has(operator)) redirectTarget = true;
      else if (!COMMAND_BOUNDARIES.has(operator)) return undefined;
      else if (operator === "(" && /^[a-z_]\w*\+?=$/.test(simple.at(-1) ?? "")) inArray = true;
      else if (inArray) inArray = operator !== ")";
      else {
        commandPosition = true;
        redirectTarget = false;
        simple = [];
      }
      continue;
    }
    if (typeof entry === "object" && !("op" in entry)) return undefined;
    const glob = typeof entry === "object";
    const word = (glob ? entry.pattern : entry).toLowerCase();
    const previous = simple.at(-1) ?? "";
    // `find .`, `git add .`, and `git -C .` use a path, not the executable `. script` builtin.
    // Keep the path out of the builtin scan.
    words.push(word === "." && (!commandPosition || redirectTarget || inArray) ? "./" : word);
    if (redirectTarget) {
      redirectTarget = false;
      continue;
    }
    simple.push(word);
    if (inArray) continue;
    const unknown = word.includes(UNKNOWN);
    const next = parsed[index + 1];
    if (!commandPosition) {
      if (!unknown) continue;
      if (/^-(?:exec|ok)(?:dir)?$/.test(previous)) return undefined;
      // The program text of `bash -c` is read on its own.
      const programText = previous === "--command" || /^-[^-]*c/.test(previous);
      const starts =
        !ASSIGNMENT.test(word) && simple.some((name) => PROGRAM_STARTERS.test(baseName(name)));
      const shell = simple.findIndex((name) => SHELL_INTERPRETER_NAMES.test(baseName(name)));
      // After the name of a script, `bash build.sh $TARGET` only has arguments for it.
      const script = simple.slice(shell + 1, -1).some((name) => /^[^-].*[./]/.test(name));
      if (starts || (shell >= 0 && !programText && !script)) return undefined;
    } else if (glob) {
      if (unknown) return undefined;
    } else if (
      /^\d+$/.test(word) &&
      typeof next === "object" &&
      "op" in next &&
      /^[<>]/.test(next.op)
    ) {
      // A leading file descriptor belongs to a redirect, not the command.
    } else if (word === "coproc" || word === "function") return undefined;
    else if (
      !/^(?:then|do|else|command|builtin|exec|time|if|elif|while|until|!|\{)$/.test(word) &&
      !word.startsWith("-") &&
      !ASSIGNMENT.test(word)
    ) {
      // Shell prefixes and assignments leave the command word pending.
      if (baseName(word).includes(UNKNOWN)) return undefined;
      commandPosition = false;
    }
  }
  return words;
}

function shellCFlagProgram(words: string[], interpreterIndex: number): string | undefined {
  for (let index = interpreterIndex + 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (word.startsWith("--command=")) return word.slice("--command=".length);
    // bash -c / -lc / -ce and fish --command: the next argument is the program string.
    if (word === "--command" || /^-[^-]*c/.test(word)) return words[index + 1];
  }
  return undefined;
}

export function isProtectedComputerLifecycleCommand(command: string): boolean {
  let words: string[] | undefined;
  let programs: string[];
  try {
    const simplified = simplifyShellCommand(command);
    programs = simplified.programs;
    words = shellWords(simplified.text);
  } catch {
    return true;
  }
  if (!words) return true;
  if (programs.some(isProtectedComputerLifecycleCommand)) return true;

  const commandNames = words.map(baseName);
  if (commandNames.some((word) => /^(?:kill|pkill|killall|xkill)$/.test(word))) return true;
  // eval/source/. can hide protected commands inside an expansion string that the
  // outer tokenizer keeps as a single word (e.g. eval "pkill chromium").
  if (words.includes(".") || commandNames.some((word) => /^(?:eval|source)$/.test(word))) {
    return true;
  }
  if (
    commandNames.some((word) => word === "systemctl" || word === "service") &&
    words.some((word) => /^(?:stop|restart|kill)$/.test(word))
  ) {
    return true;
  }
  if (words.some((word) => PROTECTED_PATHS.test(word))) return true;

  for (let index = 0; index < words.length; index += 1) {
    if (!SHELL_INTERPRETER_NAMES.test(baseName(words[index] ?? ""))) continue;
    const program = shellCFlagProgram(words, index);
    if (program && isProtectedComputerLifecycleCommand(program)) return true;
  }
  return false;
}
