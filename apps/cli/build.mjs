import { chmod, readFile } from "node:fs/promises";
import { build } from "esbuild";

// The command reports the product version, which the root manifest holds.
const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url)));

await build({
  define: { __ARDUR_VERSION__: JSON.stringify(version) },
  entryPoints: ["src/index.ts"],
  outfile: "dist/ardur.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
});

await chmod("dist/ardur.mjs", 0o755);
