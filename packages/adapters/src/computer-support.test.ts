import { describe, expect, it } from "vitest";
import {
  displayBotWorkspacePath,
  normalizeWorkspacePath,
  resolveBotWorkspaceCwd,
  resolveBotWorkspacePath,
  teamBotWorkspaceDirectory,
} from "./computer-support.js";

describe("Team Computer bot folders", () => {
  it("uses the bot folder for relative paths and cwd", () => {
    expect(teamBotWorkspaceDirectory("bot-1")).toBe("bots/bot-1");
    expect(resolveBotWorkspacePath("team", "bot-1", "notes/result.txt")).toBe(
      "bots/bot-1/notes/result.txt",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "")).toBe("bots/bot-1");
    expect(resolveBotWorkspaceCwd("team", "bot-1", undefined)).toBe("bots/bot-1");
    expect(resolveBotWorkspaceCwd("team", "bot-1", "projects/site")).toBe(
      "bots/bot-1/projects/site",
    );
    expect(resolveBotWorkspaceCwd("team", "bot-1", "/Users/me/project")).toBe("/Users/me/project");
  });

  it("keeps shared, bot-root, and absolute paths at the Team root", () => {
    expect(resolveBotWorkspacePath("team", "bot-1", "shared/brief.md")).toBe("shared/brief.md");
    expect(resolveBotWorkspacePath("team", "bot-1", "bots/bot-2/result.md")).toBe(
      "bots/bot-2/result.md",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", "/root-note.md")).toBe("root-note.md");
    expect(resolveBotWorkspacePath("team", "bot-1", "/shared/brief.md")).toBe("shared/brief.md");
  });

  it("presents the current bot folder as its home without hiding Team paths", () => {
    expect(displayBotWorkspacePath("team", "bot-1", "notes", "bots/bot-1/notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(displayBotWorkspacePath("team", "bot-1", "shared", "shared/brief.md")).toBe(
      "shared/brief.md",
    );
    expect(displayBotWorkspacePath("team", "bot-1", "bots", "bots/bot-1")).toBe("bots/bot-1");
    expect(displayBotWorkspacePath("team", "bot-1", "/", "bots/bot-1")).toBe("bots/bot-1");
    expect(
      displayBotWorkspacePath("team", "bot-1", "bots/bot-1", "bots/bot-1/notes/result.txt"),
    ).toBe("bots/bot-1/notes/result.txt");
  });

  it.each([".", "./", "./notes/result.txt", "notes/./result.txt"])(
    "reads the current folder in %s",
    (requested) => {
      const inside = requested.includes("notes") ? "/notes/result.txt" : "";
      expect(resolveBotWorkspacePath("team", "bot-1", requested)).toBe(`bots/bot-1${inside}`);
      expect(normalizeWorkspacePath(requested)).toBe(inside.slice(1));
    },
  );

  it.each([
    "/home/ardurbot",
    "/home//ardurbot",
    "/home/./ardurbot",
    "/home/user/ardurbot-home",
    "/home/daytona/ardurbot-home",
    "/root/ardurbot-home",
  ])("takes the full path that pwd prints under %s", (home) => {
    expect(resolveBotWorkspacePath("team", "bot-1", `${home}/bots/bot-1/a.txt`)).toBe(
      "bots/bot-1/a.txt",
    );
    expect(resolveBotWorkspacePath("team", "bot-1", home)).toBe("");
    expect(normalizeWorkspacePath(`${home}/a.txt`)).toBe("a.txt");
    expect(normalizeWorkspacePath(`${home}/tmp/a.txt`)).toBe("tmp/a.txt");
    // The home is taken off once, so both functions name the same file.
    for (const inside of ["tmp/a.txt", "home/ardurbot/a.txt"]) {
      expect(resolveBotWorkspacePath("team", "bot-1", `${home}//${inside}`)).toBe(inside);
      expect(normalizeWorkspacePath(`${home}//${inside}`)).toBe(inside);
    }
  });

  it.each([
    "/tmp/a.py",
    "/./tmp/a.py",
    "/etc/hosts",
    "/home/someone/a.txt",
    "/home/ardurbot2/a.txt",
  ])("says that %s is outside instead of using another folder", (requested) => {
    expect(() => resolveBotWorkspacePath("team", "bot-1", requested)).toThrow("outside");
    expect(() => normalizeWorkspacePath(requested)).toThrow("outside");
  });

  it.each([
    "..",
    "../a.txt",
    "notes/../../a.txt",
    "/home/ardurbot/../a.txt",
    "/home/../ardurbot-home/a.txt",
    "/shared/../a.txt",
  ])("still refuses %s", (requested) => {
    expect(() => normalizeWorkspacePath(requested)).toThrow("escapes");
    expect(() => resolveBotWorkspacePath("team", "bot-1", requested)).toThrow("escapes");
  });

  it("leaves Private Computer paths unchanged", () => {
    expect(resolveBotWorkspacePath("dedicated", "bot-1", "notes/result.txt")).toBe(
      "notes/result.txt",
    );
    expect(resolveBotWorkspaceCwd("dedicated", "bot-1", undefined)).toBeUndefined();
    expect(displayBotWorkspacePath("dedicated", "bot-1", "notes", "notes/result.txt")).toBe(
      "notes/result.txt",
    );
  });
});
