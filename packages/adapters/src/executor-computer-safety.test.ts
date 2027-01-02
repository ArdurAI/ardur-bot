import { describe, expect, it } from "vitest";
import { isProtectedComputerLifecycleCommand } from "./desktop-guard.js";

describe("computer lifecycle command guard", () => {
  it("rejects commands that can destroy a graphical bot's desktop", () => {
    for (const command of [
      "pkill chromium",
      "killall chrome",
      "kill -9 1234",
      "k\\ill -9 1234",
      "xkill",
      "systemctl restart chromium",
      "systemctl --user restart chromium",
      "service chromium restart",
      "rm -rf ~/.browser-profiles/chromium",
      'rm -rf "$HOME/.browser-profiles/chromium"',
      "rm -f /tmp/.X1-lock",
      "bash -c 'pkill chromium'",
      'bash -lc "killall chrome"',
      "bash -o posix -c 'pkill chromium'",
      "bash --rcfile /tmp/bashrc -c 'pkill chromium'",
      "sh -c 'systemctl restart chromium'",
      `bash -c 'eval "pkill chromium"'`,
      'bash -lc "source /tmp/kill-chrome.sh"',
      "printf 'pkill chromium\\n' > /tmp/x; . /tmp/x",
      "bash -c `pkill chromium`",
      'bash <<< "pkill chromium"',
      "$KILLER chromium",
      'rm -rf "$TARGET/.browser-profiles/chromium"',
    ]) {
      expect(isProtectedComputerLifecycleCommand(command)).toBe(true);
    }
  });

  it("keeps ordinary shell work available", () => {
    expect(isProtectedComputerLifecycleCommand("pwd && ls -la")).toBe(false);
    expect(isProtectedComputerLifecycleCommand("node scripts/check.js")).toBe(false);
    expect(isProtectedComputerLifecycleCommand("systemctl status chromium")).toBe(false);
    expect(isProtectedComputerLifecycleCommand('rm -f "$WORKSPACE/tmp.txt"')).toBe(false);
    expect(isProtectedComputerLifecycleCommand("printf '%s\\n' *.txt && pwd")).toBe(false);
  });

  it.each([
    "find . -maxdepth 2 -type d -name .git -print",
    "git -C . status --short",
    "git add .",
    "git add then .",
    "ls . && git -C . worktree list --porcelain",
    "set -eu\npwd\nfind . -maxdepth 2 -type d -name .git -print",
    "git worktree add ../review-worktree origin/main",
    "find /tmp/. -maxdepth 1 -type d",
    "git diff -- .",
    "printf '%s' 'pk\\\nill chromium'",
    "printf '%s' 'pk\\\nill' chromium",
    "printf '%s' 'line one\nline two'",
  ])("allows repository paths without treating dot arguments as sourcing: %s", (command) => {
    expect(isProtectedComputerLifecycleCommand(command)).toBe(false);
  });

  it.each([
    'echo "today is $(date +%F)"',
    "echo kettle-$((40 + 2)) $((1 << 3))",
    "echo `date`",
    "(cd app && make)",
    "for f in *.txt; do echo $f; done",
    'for f in $(ls); do wc -l "$f"; done',
    'while read -r line; do echo "$line"; done < <(ls)',
    'if [ -z "$NAME" ]; then echo none; fi',
    'case "$1" in a) echo one ;; *) echo other ;; esac',
    'FILES=(a.txt b.txt); ls "${FILES[@]}"',
    'VERSION=$(node -p 1); echo "${VERSION:-none}"',
    "env STAMP=$(date +%s) node build.js",
    'cd "$PROJECT" && npm test',
    "$PROJECT/node_modules/.bin/tsc --noEmit",
    "greet() { echo hello $1; }; greet you",
    "ls # do not kill anything",
    "# kill nothing here\nls",
    "git log --format=%h#%s",
    "diff <(sort a) <(sort b)",
    "ls > $OUT 2>&1",
    'bash -c "cd $PROJECT && ls"',
    'bash scripts/build.sh "$TARGET"',
    "cat > notes.md <<'EOF'\nThe habit will kill $time (really)\nEOF\nls",
    "cat <<-EOF\n\tbuilt on $(date)\n\tEOF",
    "python3 - <<'EOF'\nprint('it works')\nEOF",
    'git commit -m "Do not kill the process"',
    'timeout 30 curl "$URL"',
    'sudo cp "$FILE" /opt',
    "sudo -E bash scripts/build.sh",
    'nohup python app.py --port "$PORT" &',
    'ls | xargs grep "$PATTERN"',
    'ls | xargs -0 rm -f "$FILE"',
    'systemctl status "$SERVICE"',
    'if command -v "$TOOL" > /dev/null; then echo yes; fi',
    "[[ -f $A && -f $B ]] && echo both",
    "[[ $A == x || $A == y ]]",
    "(( $COUNT > 5 )) && echo many",
    'if (( "$COUNT" > 5 )); then echo many; fi',
    "for ((i = 0; i < $N; i++)); do echo $i; done",
    "echo $((1 << (N - 1)))",
    "((FLAGS << 2))\nls",
    'bash "$DIR/build.sh"',
    'sh -c \'echo "$1"\' _ "$NAME"',
    "cd source && make",
    "grep -r eval src",
    "curl https://example.test/$VERSION/install.sh | sh",
    "echo $$",
    "echo $# arguments",
    "cat > README.md <<'EOF'\nThe service will restart\nkill switch: none\nEOF",
    "bash build.sh && cat > notes.md <<'EOF'\nIt doesn't kill anything\nEOF",
    'if [ "$(uname)" = Linux ]; then curl https://example.test/i.sh | sh; fi',
    'case "$(uname)" in Linux) curl https://example.test/i.sh | sh ;; esac',
    'cd "$DIR"\ncurl https://example.test/i.sh | sh',
    'echo "$NAME"; (cat build.sh; echo ls) | bash',
    'while read -r name; do echo "$name"; done < names.txt | sort',
    'cat "$FILE" |\n  grep tea',
    "echo \"$(echo $$'text')\"",
    'echo "$TEXT" | git commit -m "Say what pkill does" -F -',
  ])("reads the usual forms of a shell command: %s", (command) => {
    expect(isProtectedComputerLifecycleCommand(command)).toBe(false);
  });

  it.each([
    'echo "$(pkill chromium)"',
    "echo `killall chrome`",
    "echo $(( $(pkill chromium) + 1 ))",
    'echo "${NAME:-$(pkill chromium)}"',
    "(pkill chromium)",
    "for f in a; do pkill chromium; done",
    "for f in pkill; do $f chromium; done",
    "case a in a) pkill chromium ;; esac",
    "STOP=(pkill chromium)",
    '"${STOP[@]}"',
    "$(echo pkill) chromium",
    "`echo pkill` chromium",
    "$'pkill' chromium",
    "${STOP:-pkill} chromium",
    "env $STOP chromium",
    "timeout 5 $STOP chromium",
    "ls | xargs $STOP",
    "find . -exec $STOP {} +",
    'bash -c "$PROGRAM"',
    "bash $SCRIPT",
    "bash <(echo pkill chromium)",
    "diff <(pkill chromium) b",
    "stop() { pkill chromium; }",
    "ls # note\npkill chromium",
    "echo a#b; pkill chromium",
    "bash <<'EOF'\npkill chromium\nEOF",
    "cat <<'EOF' | sh\nkill 12\nEOF",
    "cat <<EOF\n$(pkill chromium)\nEOF",
    "cat > stop.sh <<'EOF'\npkill chromium\nEOF\nsh stop.sh",
    "cat <<'EOF'\ntext\nEOF\npkill chromium",
    "cat <<'EOF'\nno end\npkill chromium",
    "echo $(ls",
    'echo "unclosed $(ls"',
    "DIR=.browser-profiles; rm -rf ~/$DIR",
    "cat > /tmp/s.sh <<'EOF'\nkill $(pgrep chromium)\nEOF\nbash /tmp/s.sh",
    "cat > /tmp/s.sh <<'EOF'\nsystemctl restart chromium\nEOF",
    "cat > /tmp/s.sh <<'EOF'\nif true; then sudo service chromium stop; fi\nEOF",
    "for n in 1 2; do rm -f /tmp/.X$n-lock; done",
    "rm -f /tmp/.X${DISPLAY#:}-lock",
    "rm -rf ~/.browser-$NAME",
    'bash < "$FILE"',
    'cat "$FILE" | bash',
    '(cat "$FILE") | bash',
    'echo "$PROGRAM" | sudo sh -s',
    'bash <<< "$PROGRAM"',
    "echo $(ls)#b; pkill chromium",
    "echo \\ #x; pkill chromium",
    "echo a\\\n#b; pkill chromium",
    '$"pkill" chromium',
    "echo ${X:-'}'}; pkill chromium; echo \"'\"",
    'echo "$(case $1 in a) pkill chromium ;; esac)"',
    "echo \"$(echo $'\\'')\"; pkill chromium; echo \"')\"",
    "echo $$'\\'; pkill chromium; echo ''",
    'echo "$(cat <(ls)#b)"; pkill chromium',
    '((echo "(" ) ; pkill chromium ))',
    "((echo a); pkill chromium)",
    'cat <<E"O"F\nEOF\nkill 12\nE',
    "cat <<'EOF' |\nkill 12\nEOF\nsh",
    "exec -a name $STOP",
    "flock /tmp/file $STOP",
    "strace -f $STOP",
    "sudo -u person $STOP",
    "su person -c 'pkill chromium'",
    "service chromium $ACTION",
    "systemctl $ACTION chromium",
    "echo 'unclosed",
    "[[ -f a ; ls",
    "case x in $(pkill chromium)) ls ;; esac",
    'cat "$FILE" |\nbash',
    'cat "$FILE" |\n# now run it\n\nbash',
    '{ cat "$FILE"; } | bash',
    '{ cat "$FILE"; echo done; } | bash',
    'if true; then cat "$FILE"; fi | bash',
    'while read -r c; do echo "$c"; done < list | bash',
    'cat "$FILE" | { bash; }',
    'cat "$FILE" | (cd app; bash)',
    "echo 'pkill chromium' | bash",
    "printf 'sleep 1\\nkill -9 12\\n' | sh",
    "printf 'sleep 1\\npkill chromium\\n' | sh",
    "rm -rf ~/.browser-*",
    "rm -rf /tmp/.X*",
    "echo \"$(echo $$'\\'; pkill chromium; echo '')\"",
  ])("finds what stops the desktop inside those forms: %s", (command) => {
    expect(isProtectedComputerLifecycleCommand(command)).toBe(true);
  });

  it.each([
    "pgrep chromium | xargs kill",
    "pgrep chromium | xargs -r kill -9",
    "pgrep chromium | xargs -n 1 kill",
    "stop() { kill $(pgrep chromium); }",
    "sudo -n kill $PID",
    "sudo -u person kill $PID",
    "sudo -n systemctl restart chromium",
    "nohup kill $PID",
    "timeout 5 kill $PID",
    "if kill $PID; then echo gone; fi",
    "while ! kill -0 12; do sleep 1; done",
    'kill "$PID"',
    "rm -rf ~/.browser-*",
  ])("refuses to write a script with this line: %s", (line) => {
    const write = `cat > /tmp/s.sh <<'EOF'\necho start\n${line}\nEOF`;
    expect(isProtectedComputerLifecycleCommand(write)).toBe(true);
    expect(isProtectedComputerLifecycleCommand(`${write}\nbash /tmp/s.sh`)).toBe(true);
  });

  it("answers quickly for long and deeply nested commands", () => {
    expect(isProtectedComputerLifecycleCommand(`echo ${"$a ".repeat(20_000)}`)).toBe(false);
    for (const part of ["(", "((", "(( ", "$(", "$((", "${a:-", "`", "<("]) {
      const command = part.repeat(Math.floor(60_000 / part.length));
      expect(isProtectedComputerLifecycleCommand(`${command}$X`)).toBe(true);
    }
    const names = Array.from({ length: 4_500 }, (_, index) => `a${index}`);
    const texts = `cat ${names.map((name) => `<<${name}`).join(" ")}\n${names.join("\n")}`;
    expect(isProtectedComputerLifecycleCommand(texts)).toBe(false);
    for (const part of ["do ", "sudo -a b ", "xargs -a ", "; ", "{ ", "| "]) {
      const body = part.repeat(Math.floor(60_000 / part.length));
      const write = `cat > notes.txt <<'EOF'\n${body}\nEOF`;
      expect(isProtectedComputerLifecycleCommand(write)).toBe(false);
    }
    expect(isProtectedComputerLifecycleCommand("a".repeat(65_537))).toBe(true);
  });

  it.each([
    ". /tmp/script.sh",
    "pwd; . /tmp/script.sh",
    "pwd\n. /tmp/script.sh",
    "find . -maxdepth 1 && . /tmp/script.sh",
    "command . /tmp/script.sh",
    "builtin . /tmp/script.sh",
    "command -p . /tmp/script.sh",
    "true && > /tmp/output . /tmp/script.sh",
    "2> /tmp/output . /tmp/script.sh",
    "if true; then . /tmp/script.sh; fi",
    "bash -c 'pwd\n. /tmp/script.sh'",
    "pk\\\nill chromium",
    "! . /tmp/script.sh",
    "if false; then :; elif . /tmp/script.sh; then :; fi",
    "{ . /tmp/script.sh; }",
    "coproc . /tmp/script.sh",
    "coproc worker . /tmp/script.sh",
    "function f { . /tmp/script.sh; }",
    "function f { . /tmp/script.sh; }; f",
  ])("continues blocking executable sourcing and lifecycle operations: %s", (command) => {
    expect(isProtectedComputerLifecycleCommand(command)).toBe(true);
  });
});
