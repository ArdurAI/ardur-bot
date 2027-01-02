import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Collects the licence texts of the libraries inside the Beads program that the server image
 * ships, and writes them to infra/compose/beads-notices.txt. Run it after a new BEADS_VERSION:
 *
 *   node scripts/beads-notices.mjs
 *
 * It needs Go, tar and the internet. No text is written by hand: the program itself names its
 * libraries, and each text is a file of that library in exactly that version.
 */

const root = path.resolve(import.meta.dirname, "..");
const TEXT_FILE =
  /(^|[-._])(licen[cs]es?|copying|unlicense|copyright|patents|notices?)([-._]|$)/i;
const CODE_FILE = /\.(go|[cm]?[jt]s|json|ya?ml|tmpl|html?|sh|py|toml)$/i;
/** Dolt's own collection. It also has texts of code that this program is built without. */
const SKIPPED = new Set(["Godeps/LICENSES"]);
const FULL_TEXT = /permission is hereby granted|redistributions? in binary form/i;
const LGPL_LIBRARY = "github.com/dolthub/fslock";

/** Texts that a library itself does not carry. */
const MORE_TEXTS = {
  // This version has no licence file. Its owner added the file in this later commit.
  "github.com/dolthub/eventkit":
    "https://raw.githubusercontent.com/dolthub/eventkit/4c64d587ef68c533f4794fa10eab674fd72a9882/LICENSE",
  // The LGPL asks for a copy of the GPL next to it. The library has only the LGPL.
  [LGPL_LIBRARY]:
    "https://raw.githubusercontent.com/spdx/license-list-data/v3.29.0/text/GPL-3.0-only.txt",
};

const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** What Go wrote into the program: its own version and every library, replacements resolved. */
function contents(program) {
  const libraries = new Map();
  let last;
  const [first, ...lines] = run("go", ["version", "-m", program]).trim().split("\n");
  for (const line of lines) {
    const [kind, name, version] = line.trim().split("\t");
    if (kind === "dep") last = name;
    if (kind === "dep" || kind === "=>") libraries.set(last, { name, version });
  }
  return { go: first.split(" ").at(-1), libraries: [...libraries.values()] };
}

function filesOf(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .sort();
}

const isText = (file) =>
  TEXT_FILE.test(path.basename(file)) && !CODE_FILE.test(file) && !SKIPPED.has(file);

/** The comments of a source file without their comment marks. Lines that follow each other are one. */
function comments(file) {
  const found = readFileSync(file, "utf8").match(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n?)+/gm) ?? [];
  return found.map((comment) =>
    comment
      .replace(/^\/\*+|\*+\/$/g, "")
      .replace(/^[ \t]*(\/\/|\*(?!\*))[ \t]?/gm, "")
      .trim(),
  );
}

const words = (text) => text.replace(/[^a-z0-9]+/gi, " ").toLowerCase();

const dockerfile = readFileSync(path.join(root, "infra/compose/Dockerfile"), "utf8");
const beads = /^ARG BEADS_VERSION=(\S+)$/m.exec(dockerfile)[1];
const builds = [...dockerfile.matchAll(/^ +(\w+)\) sum=([0-9a-f]{64})/gm)];
const work = mkdtempSync(path.join(tmpdir(), "beads-notices-"));
try {
  const libraries = new Map();
  let go;
  for (const [, arch, sum] of builds) {
    const archive = await download(
      `https://github.com/gastownhall/beads/releases/download/v${beads}/beads_${beads}_linux_${arch}.tar.gz`,
    );
    if (createHash("sha256").update(archive).digest("hex") !== sum)
      throw new Error(`The Beads for ${arch} is not the one the Dockerfile expects.`);
    writeFileSync(path.join(work, "beads.tar.gz"), archive);
    run("tar", ["-xzf", "beads.tar.gz", "bd"], { cwd: work });
    const found = contents(path.join(work, "bd"));
    if (go && go !== found.go) throw new Error(`Built with ${go} and with ${found.go}.`);
    go = found.go;
    for (const library of found.libraries)
      libraries.set(`${library.name}@${library.version}`, library);
  }

  const env = { ...process.env, GOMODCACHE: path.join(work, "modules"), GOFLAGS: "-modcacherw" };
  const texts = [];
  const number = (text) => {
    const clean = `${text.toString("utf8").replace(/\r\n?/g, "\n").trim()}\n`;
    if (!texts.includes(clean)) texts.push(clean);
    return texts.indexOf(clean) + 1;
  };
  const entries = [];
  const add = (title, source, parts) => {
    if (!parts.length) throw new Error(`${title} has no licence text. Find it and add it.`);
    entries.push({ title, source, texts: [...new Set(parts.map(number))] });
  };

  const goFiles = ["LICENSE", "PATENTS"].map((file) =>
    download(`https://raw.githubusercontent.com/golang/go/${go}/${file}`),
  );
  add(`Go standard library ${go}`, "https://go.googlesource.com/go", await Promise.all(goFiles));

  run("go", ["mod", "init", "example.invalid/notices"], { cwd: work, env, stdio: "ignore" });
  for (const key of [...libraries.keys()].sort()) {
    const { name, version } = libraries.get(key);
    const module = JSON.parse(run("go", ["mod", "download", "-json", key], { cwd: work, env }));
    const files = filesOf(module.Dir);
    const parts = files.filter(isText).map((file) => readFileSync(path.join(module.Dir, file)));
    // Code by others can have its full text in the source file and nowhere else.
    for (const file of files.filter((file) => /(?<!_test)\.(go|s)$/i.test(file))) {
      for (const comment of comments(path.join(module.Dir, file)).filter((c) => FULL_TEXT.test(c)))
        if (!words(parts.join("\n")).includes(words(comment))) {
          parts.push(comment);
          process.stdout.write(`From a source file: ${key} ${file}\n`);
        }
    }
    if (MORE_TEXTS[name]) parts.push(await download(MORE_TEXTS[name]));
    const escaped = name.replace(/[A-Z]/g, (letter) => `!${letter.toLowerCase()}`);
    add(`${name} ${version}`, `https://proxy.golang.org/${escaped}/@v/${version}.zip`, parts);
    if (name === "github.com/dolthub/gozstd") {
      // This library carries the C code of zstd, but not its licence. Some of that code is by
      // other authors, whose notices stand only in the files.
      const header = readFileSync(path.join(module.Dir, "zstd.h"), "utf8");
      const zstd = ["MAJOR", "MINOR", "RELEASE"]
        .map((part) => new RegExp(`#define ZSTD_VERSION_${part} +(\\d+)`).exec(header)[1])
        .join(".");
      const source = `https://raw.githubusercontent.com/facebook/zstd/v${zstd}/LICENSE`;
      const notices = files
        .filter((file) => /\.[ch]$/i.test(file))
        .flatMap((file) => comments(path.join(module.Dir, file)))
        .filter((comment) => /copyright/i.test(comment));
      add(`zstd ${zstd}`, "https://github.com/facebook/zstd", [
        await download(source),
        ...new Set(notices),
      ]);
    }
  }

  const lgpl = entries.find((entry) => entry.title.startsWith(`${LGPL_LIBRARY} `));
  const line = "=".repeat(80);
  const notices = [
    `Libraries inside Beads ${beads}`,
    "",
    "The server image of Ardur Bot contains the program Beads (bd). Its own licence is the file",
    "LICENSE in the same folder. This file lists the libraries inside the program, where the source",
    "code of each can be downloaded, and their licence texts. A text that several libraries share",
    "stands here once.",
    "",
    `This program uses the library ${LGPL_LIBRARY}. It is under the GNU Lesser General`,
    `Public License, version 3, with the exception at the top of text ${lgpl.texts[0]}. Text ${lgpl.texts[1]}, the GNU General`,
    "Public License, is here because that licence refers to it.",
    "",
    "Made by scripts/beads-notices.mjs from these programs:",
    ...builds.map(([, arch, sum]) => `  linux ${arch}: sha256 ${sum}`),
    "",
    line,
    "",
    ...entries.flatMap((entry) => [
      entry.title,
      `  Source: ${entry.source}`,
      `  Texts: ${entry.texts.join(", ")}`,
    ]),
    "",
    ...texts.flatMap((text, index) => [line, `Text ${index + 1}`, line, "", text]),
  ].join("\n");
  writeFileSync(path.join(root, "infra/compose/beads-notices.txt"), notices);
  process.stdout.write(`${entries.length} libraries, ${texts.length} texts\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
