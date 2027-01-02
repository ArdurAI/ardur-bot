import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

/** Parts of the Mac package that are not PostgreSQL's own and that the app does not use. */
const UNUSED = /pldbgapi|plugin_debugger|system_stats/;
const LIBRARY = /\.(dylib|so)(\.|$)/;

/** Removes the debugger and the statistics add-on, which have licences of their own. */
export async function removeUnusedModules(native) {
  for (const folder of ["lib/postgresql", "share/postgresql/extension"]) {
    const directory = path.join(native, folder);
    for (const name of await readdir(directory).catch(() => [])) {
      if (UNUSED.test(name)) await rm(path.join(directory, name));
    }
  }
}

/**
 * The licence texts of PostgreSQL and of the libraries in `native/lib`, from `libraries.json`.
 * Fails for another version of the package and for a library that is not in the list, because
 * then somebody has to look which licences the new files bring.
 */
export async function postgresNotices({ native, version, platform, licences }) {
  const list = JSON.parse(await readFile(path.join(licences, "libraries.json"), "utf8"));
  if (version !== list.package) {
    throw new Error(
      `licenses/postgres/libraries.json is for embedded-postgres ${list.package}, not ${version}.`,
    );
  }
  const expected = [...list.own[platform], ...list[platform].flatMap((library) => library.files)];
  const found = (await readdir(path.join(native, "lib"), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && LIBRARY.test(entry.name))
    .map((entry) => entry.name);
  const unknown = found.filter((name) => !expected.includes(name));
  const missing = expected.filter((name) => !found.includes(name));
  if (unknown.length > 0 || missing.length > 0) {
    throw new Error(
      [
        "licenses/postgres/libraries.json does not fit the Postgres package.",
        ...unknown.map((name) => `Not in the list: ${name}`),
        ...missing.map((name) => `Not in the package: ${name}`),
      ].join("\n"),
    );
  }
  const sections = [];
  for (const entry of [{ ...list.postgres, files: list.own[platform] }, ...list[platform]]) {
    const texts = await Promise.all(
      entry.texts.map((name) => readFile(path.join(licences, name), "utf8")),
    );
    sections.push(
      [
        "=".repeat(80),
        `${entry.name} ${entry.version}`,
        `Licence: ${entry.licence}`,
        `Files: ${entry.files.join(", ")}`,
        `Source code: ${entry.source}`,
        "=".repeat(80),
        "",
        texts.join(`\n${"-".repeat(80)}\n\n`),
      ].join("\n"),
    );
  }
  return [
    "The desktop app brings its own PostgreSQL. These are the licences of PostgreSQL and of the",
    "libraries beside it. The libraries are separate files that you can replace.",
    "",
    ...sections,
  ].join("\n");
}
