import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

const read = (file: string) => readFileSync(resolve(root, file), "utf8");

describe("server images", () => {
  it("has the Beads that the Board asks for, as the guide and CI do", () => {
    const version = /BEADS_VERSION = "([\d.]+)"/.exec(read("packages/contracts/src/board.ts"))?.[1];
    expect(version).toBeTruthy();
    expect(read("infra/compose/Dockerfile")).toContain(`ARG BEADS_VERSION=${version}\n`);
    expect(read("docs/board.md")).toContain(`npm install -g @beads/bd@${version}`);
    expect(read(".github/workflows/ci.yml")).toContain(`install -g @beads/bd@${version}`);
  });

  // After a new Beads run "node scripts/beads-notices.mjs".
  it("ships the licences of the libraries inside that Beads", () => {
    const dockerfile = read("infra/compose/Dockerfile");
    const notices = read("infra/compose/beads-notices.txt");
    const version = /ARG BEADS_VERSION=(\S+)/.exec(dockerfile)?.[1];
    expect(notices.split("\n")[0]).toBe(`Libraries inside Beads ${version}`);
    const sums = [...dockerfile.matchAll(/ sum=([0-9a-f]{64})/g)].map((match) => match[1]);
    expect(sums).toHaveLength(2);
    for (const sum of sums) expect(notices).toContain(`sha256 ${sum}`);
    const named = [...notices.matchAll(/^ {2}Texts: (.+)$/gm)].flatMap((match) =>
      (match[1] ?? "").split(", "),
    );
    const present = [...notices.matchAll(/^Text (\d+)$/gm)].map((match) => match[1]);
    expect(present.length).toBeGreaterThan(100);
    expect([...new Set(named)].sort()).toEqual(present.sort());
    expect(dockerfile).toContain(
      "COPY --chmod=644 infra/compose/beads-notices.txt /usr/local/share/beads/NOTICES.txt\n",
    );
  });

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
