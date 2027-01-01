import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

// Browsers leave crypto.randomUUID out on a page opened over plain http, such as a server on the
// own network. A button that calls it does nothing there. newClientNonce() works everywhere.
test("no page asks the browser for an ID it may not give", () => {
  const found = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) =>
      readFileSync(join(import.meta.dirname, file), "utf8").includes("randomUUID("),
    );
  expect(found).toEqual([]);
});
