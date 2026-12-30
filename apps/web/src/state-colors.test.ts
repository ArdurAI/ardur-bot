import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// "muted" is the colour of cards, popups and the sidebar, and close to that of the page. A hover,
// a choice or a loading bar painted with it cannot be seen. "accent" and "secondary" can.
const invisibleStates = [
  /(?:hover|focus|focus-visible|active|selected|checked|pressed|expanded|open)[^\s"'`:]*:bg-muted/,
  /animate-pulse[^"'`]*bg-muted|bg-muted[^"'`]*animate-pulse/,
  /\b(?:active|checked|selected|open)\b[^"'`:]*\? "bg-muted/,
];

test("no page marks a state with the muted colour", () => {
  const found = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .flatMap((file) =>
      readFileSync(join(import.meta.dirname, file), "utf8")
        .split("\n")
        .flatMap((line, index) =>
          invisibleStates.some((state) => state.test(line)) ? [`${file}:${index + 1}`] : [],
        ),
    );
  expect(found).toEqual([]);
});
