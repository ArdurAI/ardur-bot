import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

describe("server images", () => {
  // Built as root and run as node: in Corepack's default place the pnpm of the build stays
  // invisible to node, which then downloads it at every new start and fails without internet.
  it.each(["infra/compose/Dockerfile", "infra/compose/Dockerfile.topology"])(
    "%s keeps the pnpm of the build where the running app finds it",
    (file) => {
      const lines = readFileSync(resolve(root, file), "utf8").split(/\r?\n/);
      const home = lines.indexOf("ENV COREPACK_HOME=/usr/local/share/corepack");
      expect(home).toBeGreaterThan(-1);
      expect(home).toBeLessThan(lines.indexOf("RUN corepack enable"));
      expect(lines.indexOf("RUN corepack enable")).toBeLessThan(
        lines.findIndex((line) => line.startsWith("RUN pnpm install")),
      );
    },
  );

  it.each(["infra/compose/Dockerfile", "infra/compose/Dockerfile.topology"])(
    "%s says that it is a container, so bots are never sent to it as the owner's computer",
    (file) => {
      const lines = readFileSync(resolve(root, file), "utf8").split(/\r?\n/);
      expect(lines).toContain("ENV ARDURBOT_CONTAINER=1");
    },
  );
});
