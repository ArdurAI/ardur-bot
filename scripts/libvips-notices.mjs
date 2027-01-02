import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Collects the licence texts of libvips, the picture library that "sharp" brings, and of the
 * libraries inside it, and writes them to apps/desktop/licenses/libvips.txt. Run it after an
 * update of sharp:
 *
 *   node scripts/libvips-notices.mjs
 *
 * It needs cargo, curl, tar, xz and the internet. No text is written by hand: the build script of
 * the library names the archives it is made of, and each text is a file or a comment in one of them.
 */

const root = path.resolve(import.meta.dirname, "..");
/** By name, or by standing in a folder LICENSES. Two libraries keep theirs in README.ijg and FTL.TXT. */
const TEXT_FILE =
  /(^|[-._/])(licen[cs]es?|copying|unlicense|copyright|patents|notices?)([-._][^/]*)?$|(^|\/)LICENSES\/|(^|\/)(README\.ijg|FTL\.TXT)$/i;
const CODE_FILE =
  /\.([ch]|cc|cpp|hpp|go|rs|[cm]?[jt]s|json|ya?ml|html?|sh|py|toml|in|build|am|rtf)$/i;
const SOURCE_FILE = /\.([chS]|cc|cpp|hh|hpp|asm|rs)$/;
/** Examples in documentation are not in the library, but some licences stand there. */
const DOCS = /^docs?\//i;
/** Folders with nothing that gets into the library. */
const SKIPPED =
  /(^|\/)(tests?|testing|testsuite|fuzz(ing)?|fuzzers?|examples?|samples?|perf|util|benches|benchmarks?|tools|utils|contrib|win32|java|android|wrappers|subprojects|ci|\.[^/]+)\/|^plugins\//i;
const FULL_TEXT = /permission is hereby granted|redistributions? in binary form/i;
const LICENCE_START = /permission (is hereby granted|to use)|redistributions? /i;
const TARGETS = [
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "aarch64-unknown-linux-gnu",
  "x86_64-unknown-linux-gnu",
];
/** Folder names of the build script that do not say which library it is. */
const NAMES = {
  archive: "libarchive",
  exif: "libexif",
  ffi: "libffi",
  heif: "libheif",
  imagequant: "libimagequant",
  jpeg: "mozjpeg",
  lcms: "Little CMS",
  png: "libpng",
  rsvg: "librsvg",
  tiff: "libtiff",
  uhdr: "libultrahdr",
  vips: "libvips",
  webp: "libwebp",
  xml2: "libxml2",
};
/**
 * librsvg also contains Rust's own library. The makers build with the newest Rust of the day, so
 * this is the source of Rust on the day of their release. Update it together with sharp.
 */
const RUST = "b20a7ebab6f2556bd5461931d146b99f18dba693";
const RUST_CRATES = ["addr2line", "gimli", "hashbrown", "object", "rustc-demangle"];
/** The package has no text, its repository has. */
const MALLOC_BUF =
  "https://raw.githubusercontent.com/SSheldon/malloc_buf/d9a3e539642bd90e07df458d226b19cdfa606863/LICENSE";
const SPDX = "https://raw.githubusercontent.com/spdx/license-list-data/v3.29.0/text";

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });

const download = (url) =>
  execFileSync("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "3", url], {
    maxBuffer: 256 * 1024 * 1024,
  });

const filesOf = (directory) =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .sort();

/** The comments of a source file without their comment marks. */
function comments(file) {
  const found = readFileSync(file, "utf8").match(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+/gm) ?? [];
  return found.map((comment) =>
    comment
      .replace(/^\/\*+|\*+\/$/g, "")
      .replace(/^[ \t]*(\/\/[/!]?|\*(?!\*))[ \t]?/gm, "")
      .trim(),
  );
}

const words = (text) => text.replace(/[^a-z0-9]+/gi, " ").toLowerCase();

/**
 * The licence files of a folder, and full texts that stand only in its source files. When files
 * have the same licence text below other names, the text comes once and the names follow in a list.
 */
function textsOf(directory) {
  const files = filesOf(directory).filter((file) => !SKIPPED.test(file));
  const parts = files
    .filter((file) => TEXT_FILE.test(file) && !CODE_FILE.test(file))
    .map((file) => readFileSync(path.join(directory, file), "utf8"));
  let known = words(parts.join("\n"));
  const names = new Map();
  for (const file of files.filter((name) => SOURCE_FILE.test(name) && !DOCS.test(name))) {
    for (const comment of comments(path.join(directory, file))) {
      if (!FULL_TEXT.test(comment)) continue;
      const start = comment.search(LICENCE_START);
      const licence = words(comment.slice(start));
      if (known.includes(licence)) {
        for (const line of comment.slice(0, start).split("\n"))
          if (/copyright|\(c\)|©/i.test(line) && !known.includes(words(line)))
            names.set(words(line), line.trim());
      } else {
        known += ` ${words(comment)}`;
        parts.push(comment);
      }
    }
  }
  const more = [...names].filter(([name]) => !known.includes(name)).map(([, line]) => line);
  if (more.length)
    parts.push(
      ["More names in source files that are under the texts above:", "", ...more].join("\n"),
    );
  return parts;
}

const lock = readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8");
const version = /@img\/sharp-libvips-linux-x64@([\d.]+)/.exec(lock)[1];
const project = `https://raw.githubusercontent.com/lovell/sharp-libvips/v${version}`;
const versions = Object.fromEntries(
  download(`${project}/versions.properties`)
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("=")),
);
/** Fills the versions into an address the way the shell does. */
const fill = (address) =>
  address
    .replace(/\$\(without_patch \$(\w+)\)/g, (_, name) => versions[name].replace(/\.[^.]*$/, ""))
    .replace(/\$\(without_prerelease \$(\w+)\)/g, (_, name) => versions[name].replace(/-.*$/, ""))
    .replace(/\$\{(\w+)\/\/\.\/(.)\}/g, (_, name, mark) => versions[name].replaceAll(".", mark))
    .replace(/\$\{(\w+)\}/g, (_, name) => versions[name]);

const work = mkdtempSync(path.join(tmpdir(), "libvips-notices-"));
try {
  const texts = [];
  const number = (text) => {
    const clean = `${text.toString("utf8").replace(/\r\n?/g, "\n").replaceAll("\f", "").trim()}\n`;
    if (!texts.includes(clean)) texts.push(clean);
    return texts.indexOf(clean) + 1;
  };
  const entries = [];
  const add = (title, source, parts, stated) => {
    if (!parts.length && !stated)
      throw new Error(`${title} has no licence text. Find it and add it.`);
    const numbers = [...new Set(parts.map(number))].join(", ");
    entries.push({
      title,
      source,
      texts: numbers ? `Texts: ${numbers}` : `No text in the package, which states: ${stated}`,
    });
  };

  // The LGPL first, with the GPL that it refers to: libvips itself and some parts are under it.
  const lgpl = download(`${SPDX}/LGPL-3.0-only.txt`);
  const gpl = download(`${SPDX}/GPL-3.0-only.txt`);
  add(`sharp-libvips ${version}`, `https://github.com/lovell/sharp-libvips/tree/v${version}`, [
    lgpl,
    gpl,
    download(`${project}/THIRD-PARTY-NOTICES.md`),
  ]);

  const script = download(`${project}/build/posix.sh`).toString("utf8");
  const archives = script.matchAll(/^ *\$CURL (.+?) \| tar x(\w)C \$\{DEPS\}\/([\w-]+)/gm);
  let found = 0;
  for (const [, address, kind, name] of archives) {
    const source = fill(address);
    const directory = path.join(work, name);
    mkdirSync(directory);
    writeFileSync(path.join(work, "download.tar"), download(source));
    run("tar", [`-x${kind}f`, "download.tar", "-C", directory, "--strip-components=1"], {
      cwd: work,
    });
    const number = versions[/VERSION_\w+/.exec(address)[0]];
    add(`${NAMES[name] ?? name} ${number}`, source, textsOf(directory));
    found += 1;
    if (name !== "rsvg") continue;

    // librsvg is written in Rust and carries the libraries it uses inside itself.
    const env = { ...process.env, CARGO_HOME: path.join(work, "cargo") };
    const crates = new Set();
    for (const target of TARGETS) {
      const tree = ["tree", "--locked", "-p", "librsvg-c", "-e", "normal,no-proc-macro"];
      const listed = run("cargo", [...tree, "--target", target, "--prefix", "none"], {
        cwd: directory,
        env,
      });
      for (const [, crate, number] of listed.matchAll(/^(\S+) v(\S+?)(?: \(\*\))?$/gm))
        crates.add(`${crate}-${number}`);
    }
    const registry = path.join(work, "cargo/registry/src");
    const sources = path.join(registry, readdirSync(registry)[0]);
    for (const crate of [...crates].sort()) {
      const [, short, number] = /^(.+?)-(\d+\..*)$/.exec(crate);
      const folder = path.join(sources, crate);
      if (!existsSync(folder)) throw new Error(`cargo did not fetch ${crate}.`);
      const parts = textsOf(folder);
      const manifest = readFileSync(path.join(folder, "Cargo.toml"), "utf8");
      const stated = /^license = "(.+)"$/m.exec(manifest)?.[1];
      if (!parts.length && stated === "MPL-2.0") parts.push(download(`${SPDX}/MPL-2.0.txt`));
      if (!parts.length && short === "malloc_buf") parts.push(download(MALLOC_BUF));
      const source = `https://crates.io/crates/${short}/${number}`;
      const author = /^authors = \["(.+?)(?: <.*)?"/m.exec(manifest)?.[1];
      add(
        `${short} ${number} (Rust)`,
        source,
        parts,
        stated && author ? `${stated}, by ${author}` : stated,
      );
    }

    const rust = `https://raw.githubusercontent.com/rust-lang/rust/${RUST}`;
    add(
      "Rust standard library (the makers do not state the version)",
      `https://github.com/rust-lang/rust/tree/${RUST}/library`,
      ["LICENSE-MIT", "LICENSE-APACHE", "library/compiler-builtins/LICENSE.txt"].map((file) =>
        download(`${rust}/${file}`),
      ),
    );
    const rustLock = download(`${rust}/library/Cargo.lock`).toString("utf8");
    for (const crate of RUST_CRATES) {
      const number = new RegExp(`name = "${crate}"\nversion = "(.+?)"`).exec(rustLock)[1];
      if (crates.has(`${crate}-${number}`)) continue;
      const folder = path.join(work, `rust-${crate}`);
      mkdirSync(folder);
      const address = `https://static.crates.io/crates/${crate}/${crate}-${number}.crate`;
      writeFileSync(path.join(work, "download.tar"), download(address));
      run("tar", ["-xzf", "download.tar", "-C", folder, "--strip-components=1"], { cwd: work });
      const source = `https://crates.io/crates/${crate}/${number}`;
      add(`${crate} ${number} (Rust standard library)`, source, textsOf(folder));
    }
  }

  const expected = Object.keys(versions).length;
  if (found !== expected) throw new Error(`Found ${found} of ${expected} parts.`);

  const line = "=".repeat(80);
  const notices = [
    `libvips ${versions.VERSION_VIPS} and the libraries inside it`,
    "",
    `Ardur Bot uses "sharp" for pictures. It brings sharp-libvips ${version}: one library file with`,
    "libvips and the libraries below. This file lists them, where the source code of each can be",
    "downloaded, and their licence texts. A text that several libraries share stands here once.",
    "",
    "That file is under the GNU Lesser General Public License, version 3 or later. Text 1 is that",
    "licence, and text 2 the GNU General Public License that it refers to. Text 3 is the list of",
    "its makers, which names the licence of each part. The library is a separate file in the",
    "folder services/modules/@img of the desktop app, and you can replace it with your own build.",
    "On a Mac, sign the library and the app again afterwards.",
    "",
    "The makers change some of these sources a little before they build them, for example glib and",
    "librsvg. The file build/posix.sh at the first address below names every change.",
    "",
    "Made by scripts/libvips-notices.mjs.",
    "",
    line,
    "",
    ...entries.flatMap((entry) => [entry.title, `  Source: ${entry.source}`, `  ${entry.texts}`]),
    "",
    ...texts.flatMap((text, index) => [line, `Text ${index + 1}`, line, "", text]),
  ].join("\n");
  writeFileSync(path.join(root, "apps/desktop/licenses/libvips.txt"), notices);
  process.stdout.write(`${entries.length} entries, ${texts.length} texts\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
