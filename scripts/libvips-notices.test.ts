import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(resolve(root, file), "utf8");

// After an update of sharp run "node scripts/libvips-notices.mjs".
describe("licence texts of the picture library", () => {
  const notices = read("apps/desktop/licenses/libvips.txt");

  it("is for the libvips that sharp brings", () => {
    const versions = new Set(
      [...read("pnpm-lock.yaml").matchAll(/@img\/sharp-libvips-[\w-]+@([\d.]+)/g)].map(
        (match) => match[1],
      ),
    );
    expect(versions.size).toBe(1);
    expect(notices).toContain(`\nsharp-libvips ${[...versions][0]}\n`);
  });

  it("has every text that its list names", () => {
    const named = [...notices.matchAll(/^ {2}Texts: (.+)$/gm)].flatMap((match) =>
      (match[1] ?? "").split(", "),
    );
    const present = [...notices.matchAll(/^Text (\d+)$/gm)].map((match) => match[1]);
    expect(present.length).toBeGreaterThan(100);
    expect([...new Set(named)].sort()).toEqual(present.sort());
  });

  it("goes into the desktop app", () => {
    expect(read("apps/desktop/scripts/bundle-services.mjs")).toContain('"LIBVIPS_NOTICES.txt"');
  });
});
