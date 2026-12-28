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
 * files, and every other fact comes from its package.json.
 */

const LICENCE_FILE = /^(licen[cs]e|copying|unlicense)([-._].*)?$/i;
const NOTICE_FILE = /^notice([-._].*)?$/i;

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
  const names = (await readdir(absolute, { withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  const texts = [];
  for (const name of names) {
    if (!LICENCE_FILE.test(name) && !NOTICE_FILE.test(name)) continue;
    const text = (await readFile(path.join(absolute, name), "utf8")).replace(/\r\n/g, "\n").trim();
    if (text) texts.push({ file: name, text });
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

/**
 * @param {object[]} metafiles esbuild metafiles of the bundles that are shipped
 * @param {string} root the directory the metafile paths are relative to
 * @returns {Promise<{ text: string, packages: number, withoutLicenceFile: string[] }>}
 */
export async function thirdPartyNotices(metafiles, root) {
  const byId = new Map();
  for (const directory of bundledPackageDirectories(metafiles)) {
    const found = await readPackage(root, directory);
    const id = `${found.name}@${found.version}`;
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

  const rule = "=".repeat(78);
  const lines = [
    "Third-party notices",
    "",
    "The service files in this folder contain code from the packages listed below.",
    "Each licence or notice text is copied from the package's own files.",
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
