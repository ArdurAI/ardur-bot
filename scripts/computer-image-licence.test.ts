import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)));

// The computer image is built from its own folder, which cannot see the repository root,
// so it carries copies. They must not drift from the originals.
it.each(["LICENSE", "NOTICE"])("keeps the computer image's %s equal to the root file", (name) => {
  expect(read(`infra/sandboxes/computer/${name}`).equals(read(name))).toBe(true);
});
