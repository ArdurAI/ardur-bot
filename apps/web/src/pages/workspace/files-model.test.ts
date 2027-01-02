import { afterEach, describe, expect, it, vi } from "vitest";
import { ideShortcut, quickMatches, scanFiles, todayRange } from "./files-model";

describe("IDE quick open and keys", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("walks once per directory, matches file names and cancels between directories", async () => {
    const seen: string[] = [],
      received: string[] = [];
    const abort = new AbortController();
    await expect(
      scanFiles(
        async (path) => {
          seen.push(path);
          if (path === "src") abort.abort();
          return [
            { path: "src", kind: "dir", size: 0 },
            { path: `${path || "root"}/file.ts`, kind: "file", size: 10 },
          ];
        },
        abort.signal,
        (files) => received.push(...files.map((file) => file.path)),
      ),
    ).rejects.toThrow();
    expect(seen).toEqual(["", "src"]);
    expect(received).toEqual(["root/file.ts"]);
    expect(quickMatches([{ path: "folder/Test.TS", kind: "file", size: 0 }], "test")).toHaveLength(
      1,
    );
    expect(
      quickMatches([{ path: "folder/Test.TS", kind: "file", size: 0 }], "folder"),
    ).toHaveLength(0);
  });
  it.each([
    ["ctrlKey", "Win32"],
    ["metaKey", "MacIntel"],
  ] as const)("uses %s for each required shortcut on %s", (modifier, platform) => {
    vi.stubGlobal("navigator", { platform });
    const key = (key: string, shiftKey = false, code = "") =>
      ideShortcut({
        key,
        code,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey,
        [modifier]: true,
      });
    expect([key("s"), key("p"), key("f"), key("A", true), key("`", false, "Backquote")]).toEqual([
      "save",
      "open",
      "find",
      "ask",
      "terminal",
    ]);
  });
  it("leaves Control on a Mac to the text, except for the terminal", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const control = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
    for (const key of ["s", "p", "f"])
      expect(ideShortcut({ ...control, key, code: "" })).toBeNull();
    expect(ideShortcut({ ...control, key: "A", code: "", shiftKey: true })).toBeNull();
    expect(ideShortcut({ ...control, key: "`", code: "Backquote" })).toBe("terminal");
  });
  it("uses the person's local calendar day", () => {
    const date = new Date(2026, 0, 2, 23, 59);
    const range = todayRange(date);
    expect(new Date(range.since).getDate()).toBe(2);
    expect(new Date(range.since).getHours()).toBe(0);
    expect(new Date(range.until).getDate()).toBe(3);
  });
});
