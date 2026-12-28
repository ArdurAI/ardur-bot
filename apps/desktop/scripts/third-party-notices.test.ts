import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bundledPackageDirectories,
  packageDirectoryOf,
  thirdPartyNotices,
} from "./third-party-notices.mjs";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(packages: Record<string, Record<string, string>>) {
  const root = await mkdtemp(path.join(tmpdir(), "notices-"));
  roots.push(root);
  for (const [directory, files] of Object.entries(packages)) {
    await mkdir(path.join(root, directory), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      await writeFile(path.join(root, directory, name), text);
    }
  }
  return root;
}
const manifest = (fields: object) => JSON.stringify(fields);
const metafile = (inputs: Record<string, number>) => ({
  outputs: {
    "out.mjs": {
      inputs: Object.fromEntries(
        Object.entries(inputs).map(([input, bytesInOutput]) => [input, { bytesInOutput }]),
      ),
    },
  },
});

describe("third-party notices", () => {
  it("finds the package folder from the innermost node_modules, scoped or not", () => {
    expect(packageDirectoryOf("node_modules/.pnpm/a@1.0.0/node_modules/a/lib/index.js")).toBe(
      "node_modules/.pnpm/a@1.0.0/node_modules/a",
    );
    expect(packageDirectoryOf("node_modules/@scope/b/dist/x.js")).toBe("node_modules/@scope/b");
    // A nested package.json inside a package does not make a new package.
    expect(packageDirectoryOf("node_modules/c/build/esm/package.json")).toBe("node_modules/c");
    expect(packageDirectoryOf("packages/core/src/index.ts")).toBeNull();
  });

  it("lists only packages whose code is in an output", () => {
    expect(
      bundledPackageDirectories([
        metafile({
          "node_modules/used/index.js": 10,
          "node_modules/tree-shaken/index.js": 0,
          "packages/core/src/index.ts": 50,
        }),
      ]),
    ).toEqual(["node_modules/used"]);
  });

  it("copies each licence text once and names every package that carries it", async () => {
    const mit = "MIT License\n\nPermission is hereby granted, sample text.";
    const root = await fixture({
      "node_modules/a": {
        "package.json": manifest({ name: "a", version: "1.0.0", license: "MIT" }),
        LICENSE: mit,
      },
      "node_modules/@scope/b": {
        "package.json": manifest({ name: "@scope/b", version: "2.0.0", license: "MIT" }),
        "LICENSE.md": `${mit}\r\n`,
        NOTICE: "b includes work by Example.",
      },
      "node_modules/c": {
        "package.json": manifest({
          name: "c",
          version: "3.0.0",
          license: "ISC",
          author: { name: "C Author" },
          repository: { url: "https://example.test/c" },
        }),
      },
    });
    const result = await thirdPartyNotices(
      [
        metafile({
          "node_modules/a/index.js": 1,
          "node_modules/@scope/b/index.js": 1,
          "node_modules/c/index.js": 1,
        }),
      ],
      root,
    );
    expect(result.packages).toBe(3);
    expect(result.withoutLicenceFile).toEqual(["c@3.0.0"]);
    expect(result.text.split(mit)).toHaveLength(2);
    expect(result.text).toContain("@scope/b@2.0.0 (MIT)\na@1.0.0 (MIT)");
    expect(result.text).toContain("b includes work by Example.");
    expect(result.text).toContain(
      "c@3.0.0\n  Licence: ISC\n  Author: C Author\n  Source: https://example.test/c",
    );
  });

  it("refuses a bundled package with no licence file and no declared licence", async () => {
    const root = await fixture({
      "node_modules/unknown": { "package.json": manifest({ name: "unknown", version: "0.1.0" }) },
    });
    await expect(
      thirdPartyNotices([metafile({ "node_modules/unknown/index.js": 1 })], root),
    ).rejects.toThrow("unknown@0.1.0");
  });
});
