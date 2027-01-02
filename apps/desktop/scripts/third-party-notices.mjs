import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Builds the third-party notices for bundled service files.
 *
 * A bundle merges the code of many packages into one file, so each package's own licence
 * file no longer travels with it. This reads what esbuild really put into the outputs and
 * collects those packages' licence and notice files into one text.
 *
 * Nothing here is written by hand: every licence text is copied from the package's own
 * files or from its source repository, and every other fact comes from its package.json.
 */

const LICENCE_FILE = /^(licen[cs]e|copying|unlicense|copyright(notice)?)([-._].*)?$/i;
const NOTICE_FILE = /^(third[-_. ]?party[-_. ]?)?notices?([-._].*)?$/i;
/** Texts some build tools write beside a file, such as `library.min.js.LICENSE.txt`. */
const EXTRACTED_LICENCE_FILE = /\.licen[cs]e\.txt$/i;
const CODE_FILE = /\.([cm]?[jt]s|map|json)$/i;
/** The full MIT text with its copyright line, which some packages print only in the README. */
const README_LICENCE =
  /[^\n]*copyright[^\n]*\n(?:[^\n]*\n){0,4}?[^\n]*permission is hereby granted[\s\S]*?dealings\s+in\s+the\s+software\.?/i;

const isLicenceText = (name) =>
  !CODE_FILE.test(name) &&
  (LICENCE_FILE.test(name) || NOTICE_FILE.test(name) || EXTRACTED_LICENCE_FILE.test(name));

/** Every licence or notice file of a package, including those of code it carries in subfolders. */
async function licenceFiles(absolute, relative = "") {
  const found = [];
  for (const entry of await readdir(path.join(absolute, relative), { withFileTypes: true })) {
    const file = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      // A nested node_modules holds other packages, which have entries of their own.
      if (entry.name !== "node_modules") found.push(...(await licenceFiles(absolute, file)));
    } else if (entry.isFile() && isLicenceText(entry.name)) {
      found.push(file);
    }
  }
  return found.sort();
}

/** `node_modules/<name>` or `node_modules/@scope/<name>`, taken from the innermost node_modules. */
export function packageDirectoryOf(input) {
  const normalized = input.split(path.sep).join("/");
  const marker = "node_modules/";
  const at = normalized.lastIndexOf(marker);
  if (at === -1) return null;
  const [first, second] = normalized.slice(at + marker.length).split("/");
  if (!first) return null;
  if (first.startsWith("@")) {
    if (!second) return null;
    return `${normalized.slice(0, at + marker.length)}${first}/${second}`;
  }
  return `${normalized.slice(0, at + marker.length)}${first}`;
}

/** Package folders whose code is in at least one output of the given metafiles. */
export function bundledPackageDirectories(metafiles) {
  const directories = new Set();
  for (const metafile of metafiles) {
    for (const output of Object.values(metafile.outputs ?? {})) {
      for (const [input, detail] of Object.entries(output.inputs ?? {})) {
        if (!detail || detail.bytesInOutput <= 0) continue;
        const directory = packageDirectoryOf(input);
        if (directory) directories.add(directory);
      }
    }
  }
  return [...directories].sort();
}

function declaredLicence(manifest) {
  if (typeof manifest.license === "string" && manifest.license.trim()) {
    return manifest.license.trim();
  }
  if (manifest.license && typeof manifest.license.type === "string") return manifest.license.type;
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses
      .map((entry) => (typeof entry === "string" ? entry : entry?.type))
      .filter((type) => typeof type === "string" && type.trim());
    if (types.length) return types.join(" OR ");
  }
  return null;
}

function personOf(value) {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value.name === "string") return value.name.trim() || null;
  return null;
}

function repositoryOf(manifest) {
  const repository = manifest.repository;
  const url = typeof repository === "string" ? repository : repository?.url;
  if (typeof url === "string" && url.trim()) return url.trim();
  return typeof manifest.homepage === "string" && manifest.homepage.trim()
    ? manifest.homepage.trim()
    : null;
}

async function readPackage(root, directory) {
  const absolute = path.resolve(root, directory);
  const manifest = JSON.parse(await readFile(path.join(absolute, "package.json"), "utf8"));
  const texts = [];
  for (const name of await licenceFiles(absolute)) {
    const text = (await readFile(path.join(absolute, name), "utf8")).replace(/\r\n/g, "\n").trim();
    if (text) texts.push({ file: name, text });
  }
  if (texts.length === 0) {
    const readme = (await readdir(absolute)).find((name) => /^readme([-._].*)?$/i.test(name));
    const content = readme ? await readFile(path.join(absolute, readme), "utf8") : "";
    const text = content.replace(/\r\n/g, "\n").match(README_LICENCE)?.[0].trim();
    if (text) texts.push({ file: readme, text });
  }
  return {
    name: String(manifest.name ?? path.basename(directory)),
    version: String(manifest.version ?? "0.0.0"),
    licence: declaredLicence(manifest),
    author: personOf(manifest.author),
    repository: repositoryOf(manifest),
    texts,
  };
}

/** The texts of `added-texts.json` in the given folder, by package name. */
export async function addedLicenceTexts(directory) {
  const added = new Map();
  const { texts } = JSON.parse(await readFile(path.join(directory, "added-texts.json"), "utf8"));
  for (const { file, packages } of texts) {
    const text = await readFile(path.join(directory, "texts", file), "utf8");
    for (const name of packages) added.set(name, [...(added.get(name) ?? []), text]);
  }
  return added;
}

/**
 * @param {object[]} metafiles esbuild metafiles of the bundles that are shipped
 * @param {string} root the directory the metafile paths are relative to
 * @param {{ addedTexts?: ReadonlyMap<string, readonly string[]>, knownWithoutText?: readonly string[], acceptedLicences?: readonly string[] }} [options]
 *   addedTexts: by package name, the texts from the source repository of a package that ships none.
 *   knownWithoutText: package names already known to ship no licence text; any other package
 *   without one fails, so a new one cannot slip in. acceptedLicences: the declared licence
 *   expressions that may be bundled; a package declaring anything else fails, so a new
 *   dependency or a changed licence is noticed.
 * @returns {Promise<{ text: string, packages: number, withoutLicenceFile: string[] }>}
 */
export async function thirdPartyNotices(metafiles, root, options = {}) {
  const byId = new Map();
  const declarations = [];
  for (const directory of bundledPackageDirectories(metafiles)) {
    const found = await readPackage(root, directory);
    if (found.texts.length === 0)
      for (const text of options.addedTexts?.get(found.name) ?? [])
        found.texts.push({ file: "source repository", text: text.trim() });
    const id = `${found.name}@${found.version}`;
    declarations.push({ id, licence: found.licence });
    // The same package version can be installed in more than one place; one entry is enough.
    if (!byId.has(id)) byId.set(id, found);
  }
  const packages = [...byId.entries()].sort(([a], [b]) => a.localeCompare(b));

  const undeclared = packages
    .filter(([, found]) => !found.licence && found.texts.length === 0)
    .map(([id]) => id);
  if (undeclared.length) {
    throw new Error(
      `These bundled packages have no licence file and declare no licence: ${undeclared.join(", ")}. ` +
        "Find out how each may be used before shipping it.",
    );
  }

  // Many packages carry byte-identical texts; print each text once under all its packages.
  const groups = new Map();
  const withoutLicenceFile = [];
  for (const [id, found] of packages) {
    const label = `${id} (${found.licence ?? "see text"})`;
    if (found.texts.length === 0) {
      withoutLicenceFile.push({ id, found });
      continue;
    }
    for (const { text } of found.texts) {
      const key = createHash("sha256").update(text).digest("hex");
      const group = groups.get(key) ?? { text, labels: [] };
      if (!group.labels.includes(label)) group.labels.push(label);
      groups.set(key, group);
    }
  }

  if (options.acceptedLicences) {
    const accepted = new Set(options.acceptedLicences);
    // Every installed copy is checked: two copies of one version can declare different terms.
    const refused = [
      ...new Set(
        declarations
          .filter(({ licence }) => !licence || !accepted.has(licence))
          .map(({ id, licence }) => `${id} (${licence ?? "none declared"})`),
      ),
    ].sort();
    if (refused.length) {
      throw new Error(
        `These bundled packages declare a licence that is not on the accepted list: ${refused.join(", ")}. ` +
          "Read the terms, then add the expression to the list if the package may be shipped.",
      );
    }
  }

  if (options.knownWithoutText) {
    const known = new Set(options.knownWithoutText);
    const unexpected = withoutLicenceFile
      .filter(({ found }) => !known.has(found.name))
      .map(({ id }) => id);
    if (unexpected.length) {
      throw new Error(
        `These bundled packages ship no licence text and are not on the known list: ${unexpected.join(", ")}. ` +
          "Check how each may be used, then add its name to the list.",
      );
    }
  }

  const rule = "=".repeat(78);
  const lines = [
    "Third-party notices",
    "",
    "The service files in this folder contain code from the packages listed below.",
    "Each licence or notice text is copied from the package's own files, or from its source",
    "repository when the package ships none.",
    "",
    `Packages: ${packages.length}`,
    "",
  ];
  const ordered = [...groups.values()].sort((a, b) => a.labels[0].localeCompare(b.labels[0]));
  for (const group of ordered) {
    lines.push(rule, ...group.labels.sort((a, b) => a.localeCompare(b)), rule, "", group.text, "");
  }
  if (withoutLicenceFile.length) {
    lines.push(
      rule,
      "Packages that ship no licence file",
      rule,
      "",
      "These packages state a licence in their package.json and include no licence text.",
      "The facts below are taken from that file.",
      "",
    );
    for (const { id, found } of withoutLicenceFile) {
      lines.push(`${id}`, `  Licence: ${found.licence}`);
      if (found.author) lines.push(`  Author: ${found.author}`);
      if (found.repository) lines.push(`  Source: ${found.repository}`);
      lines.push("");
    }
  }
  return {
    text: `${lines.join("\n").trimEnd()}\n`,
    packages: packages.length,
    withoutLicenceFile: withoutLicenceFile.map(({ id }) => id),
  };
}
