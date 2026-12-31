import { darkTokens, lightTokens } from "@ardurbot/ui-tokens";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { expect, test } from "vitest";

test("state classes do not use bg-muted or bg-input for interaction states", () => {
  const components = readdirSync(__dirname).filter((file) => /(?<!\.test)\.tsx$/.test(file));
  const badClasses = [
    "hover:bg-muted",
    "aria-pressed:bg-muted",
    "aria-expanded:bg-muted",
    "data-selected:bg-muted",
    "data-unchecked:bg-input",
  ];

  for (const component of components) {
    const file = readFileSync(join(__dirname, component), "utf-8");
    for (const badClass of badClasses) {
      expect(file, `${component} should not contain ${badClass}`).not.toContain(badClass);
    }
  }
});

test("a selected row and a loading bar can be seen on cards, popups, the sidebar and the page", () => {
  expect(readFileSync(join(__dirname, "command.tsx"), "utf-8")).toContain(
    "data-selected:bg-accent",
  );
  expect(readFileSync(join(__dirname, "skeleton.tsx"), "utf-8")).toContain("bg-accent");
  for (const tokens of [lightTokens, darkTokens]) {
    for (const surface of ["card", "popover", "sidebar", "background"] as const) {
      expect(tokens.accent).not.toBe(tokens[surface]);
    }
  }
});
