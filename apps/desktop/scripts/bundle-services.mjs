import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addedLicenceTexts, thirdPartyNotices } from "./third-party-notices.mjs";

/**
 * Packages the API and worker as ESM bundles. Top-level await in the API entry
 * stays legal. The generated Prisma client is compiled into the bundles; its
 * query compiler is WASM loaded through `@prisma/client` package exports and
 * `import.meta.url`, so that runtime stays on disk. Native addons stay on disk
 * for the same reason.
 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const servicesDir = path.join(desktopDir, "build", "services");
const esbuildRequire = createRequire(
  fileURLToPath(new URL("../../host-service/package.json", import.meta.url)),
);

export const PRISMA_RUNTIME_FILES = [
  "modules/@prisma/client/runtime/client.js",
  "modules/@prisma/client/runtime/client.mjs",
  "modules/@prisma/client/runtime/query_compiler_fast_bg.postgresql.mjs",
  "modules/@prisma/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.mjs",
];

const PRISMA_CLIENT_FILES = [
  "LICENSE",
  "package.json",
  "runtime/client.js",
  "runtime/client.mjs",
  "runtime/query_compiler_fast_bg.postgresql.mjs",
  "runtime/query_compiler_fast_bg.postgresql.wasm-base64.mjs",
];

export const THIRD_PARTY_NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";

/** Runs before each service entry, so sign-in flows are in the bundle and registered. */
export const SERVICE_PRELUDE = "packages/adapters/src/bundled-oauth-flows.ts";

/** What the prelude must pull into a bundle; a missing one fails there at run time. */
const PRELUDE_INPUTS = [
  ["/pi-ai/dist/auth/oauth/openai-codex.js", "the sign-in flows; sign-in would fail"],
  ["/pi-ai/dist/api/bedrock-converse-stream.js", "Amazon Bedrock; its replies would fail"],
];

/** The module each service bundle starts from: the prelude, then the service itself. */
export function serviceEntrySource(entry) {
  return `import "./${SERVICE_PRELUDE}";\nimport "./${entry}";\n`;
}

export function serviceBundlePlan() {
  return {
    entries: ["api.mjs", "worker.mjs"],
    loader: "services-loader.mjs",
    resolutions: "resolutions.json",
    prismaRuntime: PRISMA_RUNTIME_FILES,
    extraResource: { from: "build/services", to: "services" },
    format: "esm",
    platform: "node",
    target: "node22",
  };
}

function isExternalSpecifier(specifier) {
  return (
    specifier === "koffi" ||
    specifier === "pg-native" ||
    specifier === "sharp" ||
    specifier === "jsdom" ||
    specifier.startsWith("jsdom/") ||
    specifier === "@prisma/client" ||
    specifier === "@prisma/client-runtime-utils" ||
    specifier.startsWith("@prisma/client/") ||
    specifier.startsWith("@koromix/") ||
    specifier.startsWith("@img/") ||
    specifier.endsWith(".node")
  );
}

function packageName(specifier) {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return `${scope}/${name}`;
  }
  return specifier.split("/")[0];
}

const requireFrom = [
  fileURLToPath(new URL("../../../packages/db/package.json", import.meta.url)),
  fileURLToPath(new URL("../../../packages/adapters/package.json", import.meta.url)),
  fileURLToPath(new URL("../../api/package.json", import.meta.url)),
  fileURLToPath(new URL("../../worker/package.json", import.meta.url)),
  fileURLToPath(new URL("../package.json", import.meta.url)),
];

function packageRootFromEntry(entry, name) {
  let dir = path.dirname(entry);
  while (dir !== path.dirname(dir)) {
    const manifestPath = path.join(dir, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.name === name) return dir;
    }
    dir = path.dirname(dir);
  }
  return null;
}

function resolveFrom(origin, name) {
  const require = createRequire(origin);
  try {
    return path.dirname(require.resolve(`${name}/package.json`));
  } catch (error) {
    if (error?.code !== "MODULE_NOT_FOUND" && error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
      throw error;
    }
    try {
      const root = packageRootFromEntry(require.resolve(name), name);
      if (root) return root;
    } catch (inner) {
      if (inner?.code !== "MODULE_NOT_FOUND" && inner?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
        throw inner;
      }
    }
  }
  // Some native packages ship no "exports" main. Node can still load them by
  // path from the depending package's own node_modules. Scoped packages sit one
  // directory deeper than unscoped ones.
  const packageDir = path.dirname(origin);
  const parent = path.dirname(packageDir);
  const nodeModules = path.basename(parent).startsWith("@") ? path.dirname(parent) : parent;
  const sibling = path.join(nodeModules, ...name.split("/"));
  if (existsSync(path.join(sibling, "package.json"))) return realpathSync(sibling);
  return null;
}

function resolvePackageRoot(name, origin, roots = requireFrom) {
  const origins = origin ? [origin, ...roots] : roots;
  for (const candidate of origins) {
    const root = resolveFrom(candidate, name);
    if (root) return root;
  }
  return null;
}

async function copyPackageContents(name, directory, source, destinationRoot) {
  const destination = path.join(destinationRoot, directory);
  if (name === "@prisma/client") {
    for (const relative of PRISMA_CLIENT_FILES) {
      const target = path.join(destination, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await cp(path.join(source, relative), target);
    }
    return;
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: false,
    filter(candidate) {
      const relative = path.relative(source, candidate);
      return !relative.split(path.sep).includes("node_modules");
    },
  });
}

const REQUIRED_EXTERNALS = new Set(["@prisma/client", "@prisma/client-runtime-utils", "koffi"]);

/**
 * Copies the externals and everything they depend on, each as its importer resolves it.
 * electron-builder drops nested `node_modules`, so the layout is flat: the first version of
 * a package found (breadth-first, so the bundles' own imports come first) goes to
 * `<name>`, and another version goes to `<name>__<version>`. `resolutions` maps each
 * importer that needs such a copy to it, and the services loader follows that map, so every
 * package loads the version it declared.
 */
export async function copyExternals(names, destinationRoot, roots = requireFrom) {
  const placed = new Map();
  const taken = new Set();
  const resolutions = {};
  const queue = names.map((name) => ({ name, origin: undefined, importer: undefined }));
  while (queue.length) {
    const { name, origin, importer } = queue.shift();
    const found = resolvePackageRoot(name, origin, roots);
    if (!found) {
      if (REQUIRED_EXTERNALS.has(name)) {
        throw new Error(`Cannot find the package to ship beside the service bundles: ${name}`);
      }
      if (!origin) {
        process.stdout.write(
          `Service bundles: skipped optional package ${name}; it is not installed.\n`,
        );
      }
      continue;
    }
    const source = realpathSync(found);
    let directory = placed.get(source);
    if (directory === undefined) {
      const manifest = JSON.parse(await readFile(path.join(source, "package.json"), "utf8"));
      directory = name;
      for (let copy = 1; taken.has(directory); copy += 1) {
        directory = `${name}__${manifest.version}${copy > 1 ? `__${copy}` : ""}`;
      }
      placed.set(source, directory);
      taken.add(directory);
      await copyPackageContents(name, directory, source, destinationRoot);
      const dependencies = {
        ...(manifest.dependencies ?? {}),
        ...(manifest.optionalDependencies ?? {}),
      };
      for (const dependency of Object.keys(dependencies)) {
        queue.push({
          name: dependency,
          origin: path.join(source, "package.json"),
          importer: directory,
        });
      }
    }
    // The bundles' own imports come first in the queue, so they always hold `<name>`.
    if (importer && directory !== name) {
      resolutions[importer] = { ...resolutions[importer], [name]: directory };
    }
  }
  return resolutions;
}

export async function bundleServices() {
  const generated = fileURLToPath(
    new URL("../../../packages/db/src/generated/prisma/client.ts", import.meta.url),
  );
  try {
    await stat(generated);
  } catch {
    throw new Error("Run pnpm db:generate before bundling the API and worker.");
  }
  const { build } = esbuildRequire("esbuild");
  const plan = serviceBundlePlan();
  await rm(servicesDir, { recursive: true, force: true });
  await mkdir(servicesDir, { recursive: true });
  const externals = new Set();
  const metafiles = [];
  const entries = [
    ["apps/api/src/index.ts", "api.mjs"],
    ["apps/worker/src/index.ts", "worker.mjs"],
  ];
  for (const [entry, outfile] of entries) {
    const result = await build({
      absWorkingDir: repoRoot,
      stdin: {
        contents: serviceEntrySource(entry),
        resolveDir: repoRoot,
        sourcefile: `${outfile}.entry.ts`,
        loader: "ts",
      },
      outfile: path.join(servicesDir, outfile),
      bundle: true,
      format: plan.format,
      platform: plan.platform,
      target: plan.target,
      packages: "bundle",
      sourcemap: false,
      metafile: true,
      banner: {
        js: 'import { createRequire as __ardurCreateRequire } from "node:module"; const require = __ardurCreateRequire(import.meta.url);',
      },
      define: {
        "process.env.WS_NO_BUFFER_UTIL": '"1"',
        "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
      },
      plugins: [
        {
          name: "service-externals",
          setup(pluginBuild) {
            pluginBuild.onResolve({ filter: /.*/ }, (args) => {
              if (!isExternalSpecifier(args.path)) return undefined;
              return { path: args.path, external: true };
            });
          },
        },
      ],
      logLevel: "warning",
    });
    metafiles.push(result.metafile);
    const inputs = Object.keys(result.metafile.inputs);
    for (const [suffix, consequence] of PRELUDE_INPUTS) {
      if (!inputs.some((input) => input.endsWith(suffix))) {
        throw new Error(`${outfile} does not contain ${consequence}.`);
      }
    }
    for (const output of Object.values(result.metafile.outputs)) {
      for (const imported of output.imports) {
        if (!imported.external) continue;
        if (imported.path.startsWith("node:")) continue;
        if (builtinModules.includes(imported.path)) continue;
        externals.add(packageName(imported.path));
      }
    }
  }
  const modulesDir = path.join(servicesDir, "modules");
  await mkdir(modulesDir, { recursive: true });
  const resolutions = await copyExternals([...externals], modulesDir);
  await writeFile(
    path.join(servicesDir, plan.resolutions),
    `${JSON.stringify(resolutions, null, 2)}\n`,
  );
  for (const relative of PRISMA_RUNTIME_FILES) {
    await stat(path.join(servicesDir, relative));
  }
  const koffiPackage = `@koromix/koffi-${process.platform}-${process.arch}`;
  await stat(path.join(modulesDir, koffiPackage, "package.json"));
  await cp(
    fileURLToPath(new URL("./services-loader.mjs", import.meta.url)),
    path.join(servicesDir, plan.loader),
  );
  // Bundling merges many packages into two files, so their licence texts are gathered here
  // and shipped beside those files. Packages copied whole into modules/ keep their own.
  const known = JSON.parse(
    await readFile(path.join(desktopDir, "licenses", "no-licence-text.json"), "utf8"),
  );
  const accepted = JSON.parse(
    await readFile(path.join(desktopDir, "licenses", "accepted-licences.json"), "utf8"),
  );
  const notices = await thirdPartyNotices(metafiles, repoRoot, {
    addedTexts: await addedLicenceTexts(path.join(desktopDir, "licenses")),
    knownWithoutText: known.packages,
    acceptedLicences: accepted.licences,
  });
  await writeFile(path.join(servicesDir, THIRD_PARTY_NOTICES_FILE), notices.text);
  // The package of libvips names the libraries inside it but has none of their texts.
  await cp(
    path.join(desktopDir, "licenses", "libvips.txt"),
    path.join(servicesDir, "LIBVIPS_NOTICES.txt"),
  );
  return { servicesDir, externals: [...externals].sort(), noticePackages: notices.packages };
}

/**
 * The main process applies migrations with the database package's SQL migrator. It is
 * bundled into dist with only `pg` external, so app.asar carries neither that package
 * nor Prisma. `src/db-migrate.d.ts` gives main.ts the migrator's own types.
 */
export async function bundleMigrator(outfile = path.join(desktopDir, "dist", "db-migrate.js")) {
  const { build } = esbuildRequire("esbuild");
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: ["packages/db/src/migrate-sql.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    external: ["pg"],
    metafile: true,
    logLevel: "warning",
  });
  const externals = new Set();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports) {
      if (imported.external && !builtinModules.includes(imported.path.replace(/^node:/, ""))) {
        externals.add(imported.path);
      }
    }
  }
  return { outfile, externals: [...externals].sort() };
}

/** The desktop entry must load only JavaScript; fleet discovery comes from TypeScript sources. */
export async function bundleFleetDiscovery(
  outfile = path.join(desktopDir, "dist", "fleet-discovery.js"),
) {
  const { build } = esbuildRequire("esbuild");
  await build({
    absWorkingDir: repoRoot,
    entryPoints: ["apps/desktop/scripts/fleet-discovery-entry.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "warning",
  });
  return outfile;
}

/** Electron cannot strip TypeScript inside packaged node_modules. */
export async function bundleHostGuardrails(
  outfile = path.join(desktopDir, "dist", "desktop-guardrails.js"),
) {
  const { build } = esbuildRequire("esbuild");
  await build({
    absWorkingDir: repoRoot,
    entryPoints: ["apps/desktop/scripts/host-guardrails-entry.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "warning",
  });
  return outfile;
}

/** Bundle the same bounded listener used by the server for Electron's JavaScript runtime. */
export async function bundleDeviceListener(
  outfile = path.join(desktopDir, "dist", "device-listener.js"),
) {
  const { build } = esbuildRequire("esbuild");
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: ["apps/desktop/scripts/device-listener-entry.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    metafile: true,
    logLevel: "warning",
  });
  return { outfile, inputs: Object.keys(result.metafile.inputs) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const staged = await bundleServices();
  process.stdout.write(
    `Service bundles staged with ${staged.externals.join(", ")} at ${staged.servicesDir}\n`,
  );
  const migrator = await bundleMigrator();
  process.stdout.write(`Migrator bundled with ${migrator.externals.join(", ")}\n`);
  await bundleFleetDiscovery();
  process.stdout.write("Fleet discovery bundled for desktop main.\n");
  await bundleDeviceListener();
  await bundleHostGuardrails();
  process.stdout.write("Host guardrails bundled for desktop main.\n");
}
