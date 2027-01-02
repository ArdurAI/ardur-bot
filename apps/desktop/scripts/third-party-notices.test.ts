import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addedLicenceTexts,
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
      await mkdir(path.dirname(path.join(root, directory, name)), { recursive: true });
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

  it("finds texts in subfolders, under other names and in a README", async () => {
    const readmeText =
      "Copyright (c) 2014 R Author\n\nPermission is hereby granted, sample terms.\n\n" +
      "THE USE OR OTHER DEALINGS IN THE SOFTWARE.";
    const root = await fixture({
      "node_modules/a": {
        "package.json": manifest({ name: "a", version: "1.0.0", license: "MIT" }),
        LICENSE: "Text of a.",
        "license.js": "not a text",
        "src/vendor/LICENSE.md": "Text of code inside a.",
        "CopyrightNotice.txt": "Copyright notice of a.",
        "thirdpartynotices.txt": "Third-party notice of a.",
        "dist/a.min.js.LICENSE.txt": "Extracted text of a.",
        "node_modules/other/LICENSE": "Text of another package.",
      },
      "node_modules/r": {
        "package.json": manifest({ name: "r", version: "1.0.0", license: "MIT" }),
        "README.md": `# r\n\nHow to use r.\n\n## License\n\n${readmeText}\n\n## More\n`,
      },
    });
    const result = await thirdPartyNotices(
      [metafile({ "node_modules/a/index.js": 1, "node_modules/r/index.js": 1 })],
      root,
    );
    for (const text of [
      "Text of a.",
      "Text of code inside a.",
      "Copyright notice of a.",
      "Third-party notice of a.",
      "Extracted text of a.",
      readmeText,
    ])
      expect(result.text).toContain(text);
    for (const text of ["not a text", "Text of another package.", "How to use r.", "## More"])
      expect(result.text).not.toContain(text);
    expect(result.withoutLicenceFile).toEqual([]);
  });

  it("refuses a package without a licence text that is not on the known list", async () => {
    const root = await fixture({
      "node_modules/c": {
        "package.json": manifest({ name: "c", version: "3.0.0", license: "ISC" }),
      },
    });
    const metafiles = [metafile({ "node_modules/c/index.js": 1 })];
    await expect(thirdPartyNotices(metafiles, root, { knownWithoutText: [] })).rejects.toThrow(
      "c@3.0.0",
    );
    const listed = await thirdPartyNotices(metafiles, root, { knownWithoutText: ["c"] });
    expect(listed.withoutLicenceFile).toEqual(["c@3.0.0"]);
  });

  it("takes the texts of its source repository for a package that ships none", async () => {
    const root = await fixture({
      "node_modules/a": {
        "package.json": manifest({ name: "a", version: "1.0.0", license: "MIT" }),
        LICENSE: "Text of a.",
      },
      "node_modules/c": {
        "package.json": manifest({ name: "c", version: "3.0.0", license: "Apache-2.0" }),
      },
    });
    const result = await thirdPartyNotices(
      [metafile({ "node_modules/a/index.js": 1, "node_modules/c/index.js": 1 })],
      root,
      {
        addedTexts: new Map([
          ["a", ["Another text of a."]],
          ["c", ["Licence of c.\n", "Notice of c.\n"]],
        ]),
        knownWithoutText: [],
      },
    );
    expect(result.withoutLicenceFile).toEqual([]);
    expect(result.text).toContain("Licence of c.");
    expect(result.text).toContain("Notice of c.");
    expect(result.text).not.toContain("Another text of a.");
  });

  it("has every added text, names its exact source and lists no such package as without one", async () => {
    const directory = path.resolve(import.meta.dirname, "../licenses");
    const read = async (file: string) =>
      JSON.parse(await readFile(path.join(directory, file), "utf8"));
    const texts: { file: string; source: string; packages: string[] }[] = (
      await read("added-texts.json")
    ).texts;
    expect(texts.map(({ file }) => file).sort()).toEqual(
      (await readdir(path.join(directory, "texts"))).sort(),
    );
    for (const { source } of texts)
      expect(source).toMatch(
        /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\//,
      );
    const added = await addedLicenceTexts(directory);
    for (const list of added.values())
      for (const text of list) expect(text.length).toBeGreaterThan(100);
    const known: string[] = (await read("no-licence-text.json")).packages;
    expect(known.filter((name) => added.has(name))).toEqual([]);
  });

  it("refuses a declared licence that is not on the accepted list", async () => {
    const root = await fixture({
      "node_modules/a": {
        "package.json": manifest({ name: "a", version: "1.0.0", license: "MIT" }),
        LICENSE: "Text of a.",
      },
      "node_modules/g": {
        "package.json": manifest({ name: "g", version: "2.0.0", license: "GPL-3.0" }),
        LICENSE: "Text of g.",
      },
      "node_modules/n": {
        "package.json": manifest({ name: "n", version: "3.0.0" }),
        LICENSE: "Text of n.",
      },
    });
    const only = (name: string) => [metafile({ [`node_modules/${name}/index.js`]: 1 })];
    const options = { acceptedLicences: ["MIT"] };
    expect((await thirdPartyNotices(only("a"), root, options)).packages).toBe(1);
    await expect(thirdPartyNotices(only("g"), root, options)).rejects.toThrow("g@2.0.0 (GPL-3.0)");
    // A second copy of the same version with other terms is not hidden by the first.
    const twoCopies = await fixture({
      "node_modules/.pnpm/one/node_modules/e": {
        "package.json": manifest({ name: "e", version: "1.0.0", license: "MIT" }),
        LICENSE: "Text of e.",
      },
      "node_modules/.pnpm/two/node_modules/e": {
        "package.json": manifest({ name: "e", version: "1.0.0", license: "GPL-3.0" }),
        LICENSE: "Other text of e.",
      },
    });
    await expect(
      thirdPartyNotices(
        [
          metafile({
            "node_modules/.pnpm/one/node_modules/e/index.js": 1,
            "node_modules/.pnpm/two/node_modules/e/index.js": 1,
          }),
        ],
        twoCopies,
        options,
      ),
    ).rejects.toThrow("e@1.0.0 (GPL-3.0)");
    // A licence text without a declared licence still needs a person to read it.
    await expect(thirdPartyNotices(only("n"), root, options)).rejects.toThrow(
      "n@3.0.0 (none declared)",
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
