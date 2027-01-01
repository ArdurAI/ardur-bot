import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "..");

/** The opening tags of a component in the phone app, each with its file. */
function tags(component: string) {
  const tag = new RegExp(`^( *)<${component}(?: .*>$|$[\\s\\S]*?^\\1/?>$)`, "gm");
  return ["app", "components", "lib"].flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
      .flatMap((file) => {
        const source = readFileSync(join(root, folder, file), "utf8");
        return (source.match(tag) ?? []).map((text) => ({ file: `${folder}/${file}`, text }));
      }),
  );
}

// A screen reader reads the grey hint only while a field is empty. The name stays.
test("every text field has a name for screen readers", () => {
  const fields = tags("TextInput");
  expect(fields.length).toBeGreaterThan(40);
  const unnamed = fields.filter(({ text }) => !/accessibilityLabel=|\{\.\.\./.test(text));
  expect(unnamed.map(({ file }) => file)).toEqual([]);
});

// Without a role, a screen reader reads only the words and not that they can be pressed.
test("everything that can be pressed says what it is", () => {
  const pressables = tags("Pressable").filter(({ text }) => text.includes("onPress="));
  expect(pressables.length).toBeGreaterThan(100);
  const said = /accessibilityRole=|accessible=\{false\}|\{\.\.\./;
  const unsaid = pressables.filter(({ text }) => !said.test(text));
  expect(unsaid.map(({ file }) => file)).toEqual([]);
});
