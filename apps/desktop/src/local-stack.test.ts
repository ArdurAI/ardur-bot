import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunDocker, RunDockerResult } from "./docker-cli.js";
import {
  COMPOSE_WAIT_TIMEOUT_S,
  ensureStackEnv,
  ensureStackToken,
  initialStackState,
  LocalStackController,
  type LocalStackDeps,
  parseComposeImageSettings,
  readStackToken,
  reduceStackState,
  renderStackEnv,
  resolveImageTag,
  STACK_COMPOSE_FILE,
  STACK_ENV_FILE,
  STACK_ENV_TEMPLATE,
  STACK_OUTPUT_LINES,
  STACK_PROJECT_NAME,
  STACK_TOKEN_FILE,
  stackDir,
  stackFailureMessage,
  stackResourceDir,
} from "./local-stack.js";

const COMPOSE_DIR = path.resolve(import.meta.dirname, "..", "..", "..", "infra", "compose");
const fakeHex = (bytes: number) => "ab".repeat(bytes);

describe("Compose deployment settings", () => {
  const fixture = readFileSync(path.join(COMPOSE_DIR, "computer-config.fixture.json"), "utf8");

  it("extracts the computer image and selection from recorded Compose JSON", () => {
    expect(parseComposeImageSettings(fixture)).toEqual({
      image: "ghcr.io/ardurai/ardur-bot/computer:1.2.3",
      channel: "release",
      imageTag: "v1.2.3",
      appVersion: "1.2.3",
      explicitImage: "",
      explicitRef: "",
    });
    expect(() => parseComposeImageSettings("not json")).toThrow("invalid configuration JSON");
    expect(() => parseComposeImageSettings('{"services":{}}')).toThrow(
      "omitted the computer image settings",
    );
  });

  const composeAvailable =
    spawnSync("docker", ["compose", "version", "--short"], {
      env: { PATH: process.env.PATH ?? "" },
      stdio: "ignore",
    }).status === 0;
  (composeAvailable ? it : it.skip)(
    composeAvailable
      ? "renders the shared dotenv table with Docker Compose"
      : "renders the shared dotenv table with Docker Compose (skipped: Compose CLI unavailable)",
    async () => {
      const table = await readFile(
        path.join(COMPOSE_DIR, "deployment-settings.fixtures.tsv"),
        "utf8",
      );
      const dir = await mkdtemp(path.join(tmpdir(), "ardurbot-compose-fixture-"));
      try {
        for (const row of table.split("\n")) {
          if (!row || row.startsWith("#")) continue;
          const [name, key, encoded, expected, reference] = row.split("|");
          const envFile = path.join(dir, ".env");
          await writeFile(
            envFile,
            [
              "POSTGRES_PASSWORD=fake",
              "BETTER_AUTH_SECRET=fake",
              "ENCRYPTION_KEY=fake",
              "SCREEN_PROXY_SECRET=fake",
              "SANDBOX_SUPERVISOR_TOKEN=fake",
              "ARDURBOT_APP_VERSION=0.1.0-alpha.1",
              encoded!.replaceAll("\\n", "\n"),
            ].join("\n"),
          );
          const render = (ref: string) =>
            spawnSync(
              "docker",
              [
                "compose",
                // The stack runs beside its .env; resolve env_file entries against this copy.
                "--project-directory",
                dir,
                "--env-file",
                envFile,
                "-f",
                path.join(COMPOSE_DIR, STACK_COMPOSE_FILE),
                "--profile",
                "computer",
                "config",
                "--no-env-resolution",
                "--format",
                "json",
              ],
              {
                env: {
                  PATH: process.env.PATH ?? "",
                  FIXTURE_CHANNEL: "release",
                  ARDURBOT_COMPUTER_IMAGE_REF_BOOTSTRAP: ref,
                },
                encoding: "utf8",
              },
            );
          const initial = render("ghcr.io/ardurai/ardur-bot/computer:dev");
          expect(initial.status, `${name}: Compose render failed: ${initial.stderr}`).toBe(0);
          const selected = parseComposeImageSettings(initial.stdout);
          const field = {
            ARDURBOT_COMPUTER_CHANNEL: selected.channel,
            ARDURBOT_IMAGE_TAG: selected.imageTag,
            ARDURBOT_COMPUTER_IMAGE_REF: selected.explicitRef,
          }[key!];
          expect(field, name).toBe(expected);
          const final = render(reference!);
          expect(final.status, `${name}: final Compose render failed: ${final.stderr}`).toBe(0);
          expect(parseComposeImageSettings(final.stdout).image, name).toBe(reference);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("stack locations", () => {
  it("keeps the compose project under user data", () => {
    expect(stackDir("/data/ardurbot")).toBe(path.join("/data/ardurbot", "stack"));
  });

  it("reads resources from the bundle when packaged and from the repo otherwise", () => {
    expect(
      stackResourceDir({ packaged: true, resourcesPath: "/App/Resources", appPath: "/x" }),
    ).toBe(path.join("/App/Resources", "stack"));
    expect(
      stackResourceDir({ packaged: false, resourcesPath: "/x", appPath: "/repo/apps/desktop" }),
    ).toBe(path.resolve("/repo/infra/compose"));
  });
});

describe("resolveImageTag", () => {
  it("pins installed builds to their own version", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: true })).toBe("v0.2.0");
  });

  it("pins installed prereleases to their own version too", () => {
    expect(resolveImageTag({ version: "0.2.0-beta.1", packaged: true })).toBe("v0.2.0-beta.1");
    expect(resolveImageTag({ version: "0.1.0-alpha.1", packaged: true })).toBe("v0.1.0-alpha.1");
  });

  it("follows edge for development builds and versions that are not releases", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: false })).toBe("edge");
    expect(resolveImageTag({ version: "0.2.0-beta.1", packaged: false })).toBe("edge");
    expect(resolveImageTag({ version: "0.0.0-dev", packaged: true })).toBe("v0.0.0-dev");
  });

  it("lets ARDURBOT_IMAGE_TAG override everything", () => {
    expect(resolveImageTag({ version: "0.2.0", packaged: true, override: " v9.9.9 " })).toBe(
      "v9.9.9",
    );
    expect(resolveImageTag({ version: "0.2.0", packaged: true, override: "" })).toBe("v0.2.0");
  });
});

describe("renderStackEnv", () => {
  it("fills the five secrets and drops the image tag lines of the shipped template", async () => {
    const template = await readFile(path.join(COMPOSE_DIR, STACK_ENV_TEMPLATE), "utf8");
    const rendered = renderStackEnv(template, fakeHex);
    const lines = rendered.split("\n");

    expect(lines).toContain(`POSTGRES_PASSWORD=${"ab".repeat(16)}`);
    for (const name of [
      "BETTER_AUTH_SECRET",
      "ENCRYPTION_KEY",
      "SCREEN_PROXY_SECRET",
      "SANDBOX_SUPERVISOR_TOKEN",
    ]) {
      expect(lines).toContain(`${name}=${"ab".repeat(32)}`);
    }
    expect(lines.some((line) => line.startsWith("ARDURBOT_IMAGE_TAG="))).toBe(false);
    expect(lines.some((line) => line.startsWith("ARDURBOT_COMPUTER_IMAGE_TAG="))).toBe(false);
    // Everything else, including the app image and empty optional keys, stays verbatim.
    expect(lines).toContain("ARDURBOT_IMAGE=ghcr.io/ardurai/ardur-bot/app");
    expect(lines).toContain("ARDURBOT_COMPUTER_IMAGE=");
    expect(lines).toContain("SANDBOX_PROVIDER=docker");
    expect(lines).toContain("OPENROUTER_API_KEY=");
    expect(rendered.endsWith("\n")).toBe(template.endsWith("\n"));
  });

  it("leaves a secret that already has a value alone", () => {
    expect(renderStackEnv("POSTGRES_PASSWORD=keep\n# note=\n", fakeHex)).toBe(
      "POSTGRES_PASSWORD=keep\n# note=\n",
    );
  });
});

describe("ensureStackEnv", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ardurbot-stack-env-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates a private .env from the template", async () => {
    await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("created");
    const file = path.join(dir, STACK_ENV_FILE);
    await expect(readFile(file, "utf8")).resolves.toBe(`POSTGRES_PASSWORD=${"ab".repeat(16)}\n`);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("never touches an existing .env", async () => {
    await writeFile(path.join(dir, STACK_ENV_FILE), "sentinel\n", "utf8");
    await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("kept");
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe("sentinel\n");
  });

  it("upgrades the previous launcher's generated image setting to automatic selection", async () => {
    // The previous launcher removed both image-tag lines and supplied the tag per invocation.
    const previousGenerated =
      "ARDURBOT_IMAGE=ghcr.io/ardurai/ardur-bot/app\n" +
      "ARDURBOT_COMPUTER_IMAGE=ghcr.io/ardurai/ardur-bot/computer\n" +
      "POSTGRES_PASSWORD=fixture-only\n";
    await writeFile(path.join(dir, STACK_ENV_FILE), previousGenerated, "utf8");

    await expect(ensureStackEnv(dir, "unused template\n", fakeHex)).resolves.toBe("kept");
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(
      previousGenerated.replace(
        "ARDURBOT_COMPUTER_IMAGE=ghcr.io/ardurai/ardur-bot/computer",
        "ARDURBOT_COMPUTER_IMAGE=",
      ),
    );
  });

  it("preserves an existing image override and its explicit tag", async () => {
    const custom =
      "ARDURBOT_COMPUTER_IMAGE=ghcr.io/ardurai/ardur-bot/computer\n" +
      "ARDURBOT_COMPUTER_IMAGE_TAG=chosen\n";
    await writeFile(path.join(dir, STACK_ENV_FILE), custom, "utf8");
    await expect(ensureStackEnv(dir, "unused template\n", fakeHex)).resolves.toBe("kept");
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(custom);
  });

  it("keeps oversized existing settings intact when migration cannot inspect them", async () => {
    const oversized = `ARDURBOT_COMPUTER_IMAGE=ghcr.io/ardurai/ardur-bot/computer\n${"x".repeat(64 * 1024)}`;
    await writeFile(path.join(dir, STACK_ENV_FILE), oversized, "utf8");
    await expect(ensureStackEnv(dir, "replacement\n", fakeHex)).rejects.toThrow(
      "could not be checked",
    );
    await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(oversized);
  });

  it.runIf(process.platform !== "win32")(
    "replaces a symlinked .env without touching its target",
    async () => {
      const target = path.join(dir, "outside.env");
      await writeFile(target, "sentinel\n", "utf8");
      await symlink(target, path.join(dir, STACK_ENV_FILE));

      await expect(ensureStackEnv(dir, "POSTGRES_PASSWORD=\n", fakeHex)).resolves.toBe("created");
      await expect(readFile(path.join(dir, STACK_ENV_FILE), "utf8")).resolves.toBe(
        `POSTGRES_PASSWORD=${"ab".repeat(16)}\n`,
      );
      await expect(readFile(target, "utf8")).resolves.toBe("sentinel\n");
    },
  );
});

describe("stack identity", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ardurbot-stack-token-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("creates one private token and reuses it", async () => {
    const token = await ensureStackToken(dir, fakeHex);
    await expect(ensureStackToken(dir, () => "cd".repeat(32))).resolves.toBe(token);
    await expect(readStackToken(dir)).resolves.toBe(token);
    if (process.platform !== "win32") {
      expect((await stat(path.join(dir, STACK_TOKEN_FILE))).mode & 0o777).toBe(0o600);
    }
  });

  it("replaces an invalid legacy token", async () => {
    await writeFile(path.join(dir, STACK_TOKEN_FILE), "not-a-token\n", "utf8");
    await expect(ensureStackToken(dir, fakeHex)).resolves.toBe("ab".repeat(32));
  });

  it("does not buffer an oversized stack token", async () => {
    await writeFile(path.join(dir, STACK_TOKEN_FILE), "a".repeat(1025), "utf8");
    await expect(readStackToken(dir)).resolves.toBeNull();
  });

  it.runIf(process.platform !== "win32")(
    "does not reuse a stack token through a final symlink",
    async () => {
      const target = path.join(dir, "outside-token");
      await writeFile(target, `${"cd".repeat(32)}\n`, "utf8");
      await symlink(target, path.join(dir, STACK_TOKEN_FILE));

      await expect(readStackToken(dir)).resolves.toBeNull();
      await expect(ensureStackToken(dir, fakeHex)).resolves.toBe("ab".repeat(32));
      await expect(readFile(target, "utf8")).resolves.toBe(`${"cd".repeat(32)}\n`);
    },
  );
});

describe("reduceStackState", () => {
  const start = initialStackState("edge");

  it("walks the happy path and only records output while docker is working", () => {
    let state = reduceStackState(start, { type: "check-start" });
    expect(state.phase).toBe("checking-docker");
    state = reduceStackState(state, { type: "output", line: "ignored" });
    expect(state.output).toEqual([]);
    state = reduceStackState(state, { type: "prepare" });
    state = reduceStackState(state, { type: "pull-start" });
    state = reduceStackState(state, { type: "output", line: "app Pulled" });
    state = reduceStackState(state, { type: "up-start" });
    state = reduceStackState(state, { type: "output", line: "web Started" });
    state = reduceStackState(state, { type: "wait-start" });
    expect(state).toMatchObject({
      phase: "waiting-healthy",
      message: null,
      output: ["app Pulled", "web Started"],
      imageTag: "edge",
    });
    state = reduceStackState(state, { type: "ready" });
    expect(state.phase).toBe("ready");
  });

  it("sums the largest size each layer reports and clears it for the next attempt", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    for (const line of [
      " a235d761c5d1 Downloading 59.47MB",
      " a235d761c5d1 Downloading 1.02GB",
      // Out-of-order and repeated lines must never walk the total backwards.
      " a235d761c5d1 Downloading 900MB",
      " 37d39b5cad9d Downloading 491.5kB",
      " 37d39b5cad9d Extracting 491.5kB",
      " app Pulled",
    ]) {
      state = reduceStackState(state, { type: "output", line });
    }
    expect(state.layerBytes).toEqual({ a235d761c5d1: 1.02e9, "37d39b5cad9d": 491_500 });

    expect(reduceStackState(state, { type: "check-start" }).layerBytes).toEqual({});
  });

  it("keeps only the last lines of output", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    for (let index = 0; index < STACK_OUTPUT_LINES + 5; index += 1) {
      state = reduceStackState(state, { type: "output", line: `line ${index}` });
    }
    expect(state.output).toHaveLength(STACK_OUTPUT_LINES);
    expect(state.output[0]).toBe("line 5");
  });

  it("holds terminal phases until the next check-start clears them", () => {
    let state = reduceStackState(start, { type: "check-start" });
    state = reduceStackState(state, { type: "pull-start" });
    state = reduceStackState(state, { type: "output", line: "manifest unknown" });
    state = reduceStackState(state, { type: "failed", message: "Pull failed." });
    expect(state).toMatchObject({ phase: "failed", message: "Pull failed." });
    expect(reduceStackState(state, { type: "ready" })).toBe(state);
    expect(reduceStackState(state, { type: "output", line: "late" })).toBe(state);

    state = reduceStackState(state, { type: "check-start" });
    expect(state).toMatchObject({ phase: "checking-docker", message: null, output: [] });
  });

  it("records why Docker is unavailable", () => {
    const state = reduceStackState(reduceStackState(start, { type: "check-start" }), {
      type: "docker-missing",
      message: "Docker is not installed on this computer.",
    });
    expect(state).toMatchObject({
      phase: "docker-missing",
      message: "Docker is not installed on this computer.",
    });
  });
});

describe("stackFailureMessage", () => {
  it("names the tag when images are not published yet", () => {
    expect(stackFailureMessage("image-not-found", "pulling", "v0.2.0")).toBe(
      "Images for v0.2.0 are not published yet. Try again in a few minutes.",
    );
  });

  it("points at the ports for a port clash", () => {
    expect(stackFailureMessage("port-in-use", "starting", "edge")).toContain("local port");
  });

  it("explains the docker group for socket permission errors", () => {
    expect(stackFailureMessage("socket-permission", "pulling", "edge")).toContain("docker group");
  });

  it("falls back to phase-specific wording", () => {
    expect(stackFailureMessage("other", "pulling", "edge")).toContain("Downloading");
    expect(stackFailureMessage("other", "starting", "edge")).toContain("did not start");
  });
});

interface RecordedCall {
  binary: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

type Script = (
  args: string[],
  options: Parameters<RunDocker>[2],
) => Partial<RunDockerResult> & { lines?: string[]; wait?: Promise<void> };

function fakeRun(calls: RecordedCall[], script: Script): RunDocker {
  return async (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd, env: options.env });
    const { lines = [], wait, ...reply } = script(args, options);
    for (const line of lines) options.onLine?.(line);
    await wait;
    return { code: 0, stdout: "", stderr: "", ...reply };
  };
}

const ok: Script = (args, options) => {
  if (args[0] === "compose" && args[1] === "version") return { stdout: "2.29.0\n" };
  if (args[0] === "info") return { stdout: "27.1.1\n" };
  if (args.includes("config")) {
    const config = JSON.parse(
      readFileSync(path.join(COMPOSE_DIR, "computer-config.fixture.json"), "utf8"),
    );
    const settings = readFileSync(path.join(options.cwd, STACK_ENV_FILE), "utf8");
    config["x-ardurbot-image-selection"].channel = settings.includes(
      "ARDURBOT_COMPUTER_CHANNEL=invalid",
    )
      ? "invalid"
      : settings.includes("ARDURBOT_COMPUTER_CHANNEL=release")
        ? "release"
        : "";
    config.services.computer.image =
      options.env.ARDURBOT_COMPUTER_IMAGE_REF ?? "ghcr.io/ardurai/ardur-bot/computer:dev";
    return { stdout: JSON.stringify(config) };
  }
  const subcommand = args[7];
  if (subcommand === "pull") return { lines: ["app Pulled"] };
  if (subcommand === "up") return { lines: ["Container ardurbot-web-1 Started"] };
  return {};
};

describe("LocalStackController", () => {
  let root: string;
  let calls: RecordedCall[];
  let phases: string[];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "ardurbot-stack-"));
    calls = [];
    phases = [];
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function controller(overrides: Partial<LocalStackDeps> = {}, script: Script = ok) {
    const run = fakeRun(calls, script);
    const probe = overrides.probe ?? (async () => "v1.2.3");
    const deps: LocalStackDeps = {
      platform: "linux",
      env: { PATH: "/usr/bin", HOME: "/home/me", OPENROUTER_API_KEY: "sk-secret" },
      exists: (file) => file === "/usr/bin/docker",
      allocatePort: async () => 45174,
      stackDir: path.join(root, "stack"),
      resourceDir: COMPOSE_DIR,
      localWebUrl: "http://127.0.0.1:5173",
      imageTag: "v1.2.3",
      appVersion: "1.2.3",
      randomHex: fakeHex,
      sleep: async () => undefined,
      healthTimeoutMs: 50,
      ...overrides,
      // Record the phase a poller would see while each docker command and probe runs.
      run: (binary, args, options) => {
        phases.push(stack.state().phase);
        return run(binary, args, options);
      },
      probe: (url, signal, token) => {
        phases.push(stack.state().phase);
        return probe(url, signal, token);
      },
    };
    const stack = new LocalStackController(deps);
    return stack;
  }

  it("pushes every state change so the setup window is never left waiting on a poll", async () => {
    const pushed: string[] = [];
    const stack = controller({ onState: (state) => pushed.push(state.phase) });

    await stack.start();
    expect(pushed).toEqual([
      "checking-docker",
      "preparing",
      "pulling",
      "pulling",
      "starting",
      "starting",
      "waiting-healthy",
      "ready",
    ]);
  });

  it("adds the memory override and recreates only authenticated API and worker services", async () => {
    let registered = false;
    const stack = controller({
      exists: (file) =>
        file === "/usr/bin/docker" || (registered && file.endsWith("docker-compose.memory.json")),
    });
    await stack.start();
    registered = true;
    calls.length = 0;
    await stack.applyMemoryFolders();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "compose",
      "--env-file",
      STACK_ENV_FILE,
      "-f",
      STACK_COMPOSE_FILE,
      "-f",
      "docker-compose.memory.json",
      "--project-name",
      STACK_PROJECT_NAME,
      "up",
      "-d",
      "--no-deps",
      "--wait",
      "api",
      "worker",
    ]);
  });

  it("installs the compose project and walks every phase to ready", async () => {
    const stack = controller();
    expect(stack.state()).toEqual(initialStackState("v1.2.3"));

    const state = await stack.start();
    expect(state).toMatchObject({ phase: "ready", message: null, imageTag: "v1.2.3" });
    expect(state.output).toEqual(["app Pulled", "Container ardurbot-web-1 Started"]);
    expect(phases).toEqual([
      "checking-docker",
      "checking-docker",
      "preparing",
      "preparing",
      "pulling",
      "starting",
      "waiting-healthy",
    ]);

    const stackPath = path.join(root, "stack");
    const compose = [
      "compose",
      "--env-file",
      ".env",
      "-f",
      STACK_COMPOSE_FILE,
      "--project-name",
      STACK_PROJECT_NAME,
    ];
    expect(calls.map((call) => call.args)).toEqual([
      ["compose", "version", "--short"],
      ["info", "--format", "{{.ServerVersion}}"],
      [...compose.slice(0, 7), "--profile", "computer", "config", "--format", "json"],
      [...compose.slice(0, 7), "--profile", "computer", "config", "--format", "json"],
      [...compose, "pull"],
      [...compose, "up", "-d", "--wait", "--wait-timeout", String(COMPOSE_WAIT_TIMEOUT_S)],
    ]);
    for (const [index, call] of calls.entries()) {
      expect(call.binary).toBe("/usr/bin/docker");
      expect(call.cwd).toBe(stackPath);
      expect(call.env).toMatchObject({
        ARDURBOT_IMAGE_TAG: "v1.2.3",
        COMPOSE_PROGRESS: "plain",
        // Tells the API that this stack runs on the owner's own computer.
        ARDURBOT_DESKTOP_STACK: "1",
        HOME: "/home/me",
      });
      if (index < 3) {
        expect(call.env).not.toHaveProperty("ARDURBOT_COMPUTER_IMAGE_REF");
      } else {
        expect(call.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
          "ghcr.io/ardurai/ardur-bot/computer:1.2.3",
        );
      }
      expect(call.env).not.toHaveProperty("OPENROUTER_API_KEY");
    }
    expect(calls.at(-1)?.env.ARDURBOT_DESKTOP_STACK_TOKEN).toBe("ab".repeat(32));

    await expect(readFile(path.join(stackPath, STACK_COMPOSE_FILE), "utf8")).resolves.toBe(
      await readFile(path.join(COMPOSE_DIR, STACK_COMPOSE_FILE), "utf8"),
    );
    const env = await readFile(path.join(stackPath, STACK_ENV_FILE), "utf8");
    expect(env).toContain(`POSTGRES_PASSWORD=${"ab".repeat(16)}`);
    expect(env).not.toContain("ARDURBOT_IMAGE_TAG=");
    if (process.platform !== "win32") {
      expect((await stat(path.join(stackPath, STACK_ENV_FILE))).mode & 0o777).toBe(0o600);
      expect((await stat(stackPath)).mode & 0o777).toBe(0o700);
    }
  });

  it("passes the selected channel's version-derived computer reference to Compose", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, STACK_ENV_FILE), "ARDURBOT_COMPUTER_CHANNEL=release\n");
    await controller({ appVersion: "0.1.0-alpha.1" }).start();
    expect(calls.at(-1)?.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
      "ghcr.io/ardurai/ardur-bot/computer:0.1.0-alpha.1",
    );
  });

  it.each([
    ["v0.1.0-alpha.1", "0.1.0-alpha.1"],
    ["edge", "dev"],
  ])("gives the prerelease app image %s the computer %s", async (imageTag, computer) => {
    const probe = async () => imageTag;
    await controller({ appVersion: "0.1.0-alpha.1", imageTag, probe }).start();
    expect(calls.at(-1)?.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
      `ghcr.io/ardurai/ardur-bot/computer:${computer}`,
    );
  });

  it("uses the final Compose image when an explicit image has a legacy tag", async () => {
    const stack = controller({}, (args, options) => {
      if (!args.includes("config")) return ok(args, options);
      const config = JSON.parse(
        readFileSync(path.join(COMPOSE_DIR, "computer-config.fixture.json"), "utf8"),
      );
      config["x-ardurbot-image-selection"].explicit_image = "registry.example.test/computer";
      config.services.computer.image = "registry.example.test/computer:release";
      return { stdout: JSON.stringify(config) };
    });
    expect((await stack.start()).phase).toBe("ready");
    expect(calls.at(-1)?.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
      "registry.example.test/computer:release",
    );
  });

  it("accepts a channel with an inline comment", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, STACK_ENV_FILE),
      "ARDURBOT_COMPUTER_CHANNEL=release # pin the release\n",
    );
    expect((await controller({ appVersion: "0.1.0-alpha.1" }).start()).phase).toBe("ready");
    expect(calls.at(-1)?.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
      "ghcr.io/ardurai/ardur-bot/computer:0.1.0-alpha.1",
    );
  });

  it("re-reads a corrected channel on Retry using the same controller", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, STACK_ENV_FILE), "ARDURBOT_COMPUTER_CHANNEL=invalid\n");
    const stack = controller({ appVersion: "0.1.0-alpha.1" });
    expect((await stack.start()).phase).toBe("failed");
    expect(calls.map((call) => call.args[1])).toEqual(["version", "--format", "--env-file"]);

    await writeFile(path.join(dir, STACK_ENV_FILE), "ARDURBOT_COMPUTER_CHANNEL=release\n");
    expect((await stack.start()).phase).toBe("ready");
    expect(calls.at(-1)?.env.ARDURBOT_COMPUTER_IMAGE_REF).toBe(
      "ghcr.io/ardurai/ardur-bot/computer:0.1.0-alpha.1",
    );
  });

  it("fails closed on a Compose render error, then retries without affecting Stop", async () => {
    let renderFails = true;
    const stack = controller({}, (args, options) =>
      args.includes("config") && renderFails
        ? { code: 1, stderr: "private-setting=fake" }
        : ok(args, options),
    );
    expect(await stack.start()).toMatchObject({
      phase: "failed",
      message:
        "Could not prepare the local stack. Retry. Docker Compose could not render the settings.",
    });
    expect(calls.some((call) => call.args.includes("pull"))).toBe(false);
    expect(calls.some((call) => call.args.includes("up"))).toBe(false);
    expect((await stack.stop()).phase).toBe("idle");
    expect(calls.at(-1)?.args.at(-1)).toBe("stop");
    renderFails = false;
    expect((await stack.start()).phase).toBe("ready");
  });

  it("does not pull when the second Compose render fails", async () => {
    let renders = 0;
    const stack = controller({}, (args, options) => {
      if (args.includes("config") && ++renders === 2) return { code: 1, stderr: "private=fake" };
      return ok(args, options);
    });
    expect(await stack.start()).toMatchObject({
      phase: "failed",
      message:
        "Could not prepare the local stack. Retry. Docker Compose could not render the settings.",
    });
    expect(calls.some((call) => call.args.includes("pull"))).toBe(false);
  });

  it("stops after an invalid channel without resolving the image", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, STACK_ENV_FILE), "ARDURBOT_COMPUTER_CHANNEL=invalid\n");
    const stack = controller();
    expect((await stack.start()).phase).toBe("failed");
    await expect(stack.stop()).resolves.toMatchObject({ phase: "idle" });
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("keeps lifecycle commands off the standalone project despite environment overrides", async () => {
    const dir = path.join(root, "stack");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, STACK_ENV_FILE), "COMPOSE_PROJECT_NAME=ardurbot\n");
    const stack = controller({ env: { COMPOSE_PROJECT_NAME: "ardurbot" } }, (args, options) =>
      args[7] === "up" ? { code: 1, stderr: "port is already allocated" } : ok(args, options),
    );
    expect((await stack.start()).phase).toBe("failed");
    // A fresh process must stop the same desktop project without discovering or adopting ardurbot.
    expect((await controller().stop()).phase).toBe("idle");
    const commands = calls.filter(
      (call) =>
        call.args[0] === "compose" && call.args[1] !== "version" && !call.args.includes("config"),
    );
    expect(commands.map((call) => call.args[7])).toEqual([
      "pull",
      "up",
      "up",
      "up",
      "logs",
      "stop",
    ]);
    for (const call of commands) {
      expect(call.args.slice(5, 7)).toEqual(["--project-name", "ardurbot-desktop"]);
      expect(call.env).not.toHaveProperty("COMPOSE_PROJECT_NAME");
    }
  });

  it("reuses only the privately identified stack on the desired image", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    const token = await ensureStackToken(stackPath, fakeHex);
    const probedUrls: string[] = [];
    const stack = controller({
      probe: async (url, _signal, supplied) => {
        probedUrls.push(url);
        return supplied === token ? "v1.2.3" : null;
      },
    });

    await expect(stack.matchesDesiredStack()).resolves.toBe(true);
    expect(probedUrls).toEqual(["http://127.0.0.1:5173"]);
    await expect(stack.matchesDesiredStack("http://127.0.0.1:5199")).resolves.toBe(true);
    expect(probedUrls).toEqual(["http://127.0.0.1:5173", "http://127.0.0.1:5199"]);
    expect(calls).toEqual([]);
  });

  it("rejects another listener and a managed stack from an older release", async () => {
    const stackPath = path.join(root, "stack");
    await mkdir(stackPath, { recursive: true });
    await ensureStackToken(stackPath, fakeHex);

    await expect(controller({ probe: async () => null }).matchesDesiredStack()).resolves.toBe(
      false,
    );
    await expect(controller({ probe: async () => "v1.2.2" }).matchesDesiredStack()).resolves.toBe(
      false,
    );
  });

  it("uses a plain up -d for Compose plugins older than 2.17", async () => {
    const stack = controller({}, (args, options) =>
      args[1] === "version" ? { stdout: "2.12.2\n" } : ok(args, options),
    );
    await stack.start();
    expect(calls.at(-1)?.args.slice(7)).toEqual(["up", "-d"]);
  });

  it("stops at docker-missing when no binary exists and touches nothing", async () => {
    const stack = controller({ exists: () => false });
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "docker-missing",
      message: "Docker is not installed on this computer.",
    });
    expect(calls).toEqual([]);
    await expect(stat(path.join(root, "stack", STACK_ENV_FILE))).rejects.toThrow();
  });

  it("reports a missing Compose plugin as docker-missing", async () => {
    const stack = controller({}, (args, options) =>
      args[1] === "version"
        ? { code: 1, stderr: "docker: 'compose' is not a docker command" }
        : ok(args, options),
    );
    const state = await stack.start();
    expect(state.phase).toBe("docker-missing");
    expect(state.message).toContain("Docker Compose is missing");
    expect(calls).toHaveLength(1);
  });

  it("waits for the daemon when docker info fails", async () => {
    const stack = controller({}, (args, options) =>
      args[0] === "info"
        ? { code: 1, stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" }
        : ok(args, options),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "docker-not-running",
      message: "Docker is installed but not running. Start Docker, then check again.",
    });
    expect(calls).toHaveLength(2);
  });

  it("explains the docker group when the socket is not accessible", async () => {
    const stack = controller({}, (args, options) =>
      args[0] === "info"
        ? { code: 1, stderr: "permission denied while trying to connect to the Docker daemon" }
        : ok(args, options),
    );
    const state = await stack.start();
    expect(state.phase).toBe("docker-not-running");
    expect(state.message).toContain("docker group");
  });

  it("fails with a tag-specific message when the images are not published", async () => {
    const stack = controller({}, (args, options) =>
      args[7] === "pull"
        ? {
            code: 1,
            stderr: "Error response from daemon: manifest unknown",
            lines: ["Error response from daemon: manifest unknown"],
          }
        : ok(args, options),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Images for v1.2.3 are not published yet. Try again in a few minutes.",
      output: ["Error response from daemon: manifest unknown"],
    });
    expect(calls.map((call) => call.args[7] ?? call.args[0])).toEqual([
      "compose",
      "info",
      "--profile",
      "--profile",
      "pull",
    ]);
  });

  it("reports interruption instead of a pull failure when docker returns 130", async () => {
    const stack = controller({}, (args, options) =>
      args[7] === "pull" ? { code: 130, stderr: "got 3 SIGTERM" } : ok(args, options),
    );
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "The start was interrupted. Retry to continue.",
    });
  });

  it("retries port conflicts on a new origin and uses it for auth, health, and saved launches", async () => {
    let starts = 0;
    const probed: string[] = [];
    const stack = controller(
      {
        probe: async (url) => {
          probed.push(url);
          return "v1.2.3";
        },
      },
      (args, options) => {
        if (args[7] === "up" && starts++ === 0)
          return { code: 1, stderr: "port is already allocated" };
        return ok(args, options);
      },
    );
    expect((await stack.start()).phase).toBe("ready");
    expect(starts).toBe(2);
    expect(probed).toEqual(["http://127.0.0.1:45174"]);
    expect(stack.webUrl()).toBe("http://127.0.0.1:45174");
    expect(calls.filter((call) => call.args[7] === "pull")).toHaveLength(1);
    expect(
      calls.filter((call) => call.args[7] === "up").map((call) => call.env.ARDURBOT_WEB_PORT),
    ).toEqual(["5173", "45174"]);
    expect(calls.at(-1)?.env).toMatchObject({
      ARDURBOT_API_PORT: "0",
      WEB_ORIGIN: stack.webUrl(),
      BETTER_AUTH_URL: stack.webUrl(),
      API_URL: stack.webUrl(),
    });
    expect(await readFile(path.join(root, "stack", ".desktop-web-url"), "utf8")).toBe(
      stack.webUrl(),
    );
    expect(await stack.matchesDesiredStack()).toBe(true);
    expect(probed.at(-1)).toBe(stack.webUrl());
  });

  it("bounds retries when another process repeatedly takes the selected port", async () => {
    const stack = controller({}, (args, options) =>
      args[7] === "up" ? { code: 1, stderr: "port is already allocated" } : ok(args, options),
    );
    expect(await stack.start()).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("local port"),
    });
    expect(calls.filter((call) => call.args[7] === "up")).toHaveLength(3);
    expect(phases).not.toContain("waiting-healthy");
  });

  it("collects service logs when up fails", async () => {
    const stack = controller({}, (args, options) => {
      if (args[7] === "up") {
        return { code: 1, stderr: "service exited", lines: ["web Error"] };
      }
      if (args[7] === "logs") return { lines: ["web-1 | EADDRINUSE"] };
      return ok(args, options);
    });
    const state = await stack.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toContain("did not start");
    expect(state.output).toEqual(["app Pulled", "web Error", "web-1 | EADDRINUSE"]);
    expect(calls.at(-1)?.args.slice(7)).toEqual(["logs", "--tail", "30", "--no-color"]);
  });

  it.each(["stdout", "stderr"] as const)(
    "explains exhausted address pools from %s and can retry after recovery",
    async (stream) => {
      let exhausted = true;
      const stack = controller({}, (args, options) => {
        if (args[7] === "up" && exhausted) {
          return {
            code: 1,
            [stream]:
              "failed to create network ardurbot-desktop_data: Error response from daemon: all predefined address pools have been fully subnetted",
          };
        }
        return ok(args, options);
      });
      expect(await stack.start()).toMatchObject({
        phase: "failed",
        message:
          "Docker has no free network address pools. Remove unused Docker networks or expand Docker’s address pools, then retry.",
      });
      expect(phases).not.toContain("waiting-healthy");
      expect(calls.every((call) => call.args[0] === "compose" || call.args[0] === "info")).toBe(
        true,
      );
      exhausted = false;
      expect(await stack.start()).toMatchObject({ phase: "ready", message: null });
    },
  );

  it("fails when the web app never answers after up", async () => {
    let probes = 0;
    const stack = controller({
      probe: async () => {
        probes += 1;
        return null;
      },
    });
    const state = await stack.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toContain("did not answer");
    expect(probes).toBeGreaterThan(1);
  });

  it("returns the same attempt while one is in flight and restarts after failure", async () => {
    let attempts = 0;
    const stack = controller({}, (args, options) => {
      if (args[7] === "pull") {
        attempts += 1;
        return attempts === 1 ? { code: 1, stderr: "no such host" } : ok(args, options);
      }
      return ok(args, options);
    });
    const first = stack.start();
    expect(stack.start()).toBe(first);
    const failed = await first;
    expect(failed).toMatchObject({ phase: "failed" });
    expect(failed.message).toContain("registry");

    const second = await stack.start();
    expect(second.phase).toBe("ready");
    expect(attempts).toBe(2);
  });

  it("does not leak randomness or docker output into the message", async () => {
    const stack = controller({}, (args, options) =>
      args[7] === "pull" ? { code: 1, stderr: "private-path: boom" } : ok(args, options),
    );
    const state = await stack.start();
    expect(state.message).not.toContain("/Users/me");
  });

  it("stops the containers with compose stop and returns to idle", async () => {
    const stack = controller();
    await stack.start();
    const state = await stack.stop();
    expect(state).toEqual(initialStackState("v1.2.3"));
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("reports a stop when docker has gone missing since the start", async () => {
    let installed = true;
    const stack = controller({ exists: (file) => installed && file === "/usr/bin/docker" });
    await stack.start();
    installed = false;
    const state = await stack.stop();
    expect(state).toMatchObject({
      phase: "failed",
      message: expect.stringContaining("Could not stop"),
    });
    expect(calls.at(-1)?.args.slice(7)).not.toEqual(["stop"]);
  });

  it("reports a stop that docker refused instead of pretending the stack is down", async () => {
    const stack = controller({}, (args, options) =>
      args[7] === "stop"
        ? { code: 1, stderr: "/Users/me/secret-path: Cannot connect to the Docker daemon" }
        : ok(args, options),
    );
    await stack.start();
    expect(stack.state().phase).toBe("ready");
    const state = await stack.stop();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Could not stop the local stack. Check that Docker is running, then try again.",
      imageTag: "v1.2.3",
    });
    expect(state.message).not.toContain("/Users/me");
    expect(state).not.toEqual(initialStackState("v1.2.3"));
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
  });

  it("queues a start behind a stop so up and stop never overlap", async () => {
    let releaseStop: () => void = () => undefined;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stack = controller({}, (args, options) => {
      if (args[7] === "stop") return { wait: stopGate };
      return ok(args, options);
    });
    await stack.start();
    const stopping = stack.stop();
    const restarted = stack.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.at(-1)?.args.slice(7)).toEqual(["stop"]);
    releaseStop();
    await stopping;
    expect((await restarted).phase).toBe("ready");
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.indexOf("stop")).toBeLessThan(order.lastIndexOf("compose"));
  });

  it("queues a fresh start behind a stop instead of joining the aborted attempt", async () => {
    let releaseStop: () => void = () => undefined;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let probes = 0;
    let markProbeStarted: () => void = () => undefined;
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve;
    });
    const stack = controller(
      {
        probe: (_url, signal) => {
          probes += 1;
          if (probes > 1) return Promise.resolve("v1.2.3");
          markProbeStarted();
          if (signal.aborted) return Promise.resolve(null);
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve(null)));
        },
      },
      (args, options) => (args[7] === "stop" ? { wait: stopGate } : ok(args, options)),
    );
    const first = stack.start();
    await probeStarted;
    const stopping = stack.stop();
    const second = stack.start();
    expect(second).not.toBe(first);
    expect(stack.start()).toBe(second);
    releaseStop();
    await stopping;
    expect((await first).message).toBe("The start was interrupted. Retry to continue.");
    expect((await second).phase).toBe("ready");
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.indexOf("stop")).toBeLessThan(order.lastIndexOf("up"));
  });

  it("honours a second stop over a start queued behind a slow first stop", async () => {
    let releaseStop: () => void = () => undefined;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let stops = 0;
    const stack = controller({}, (args, options) => {
      if (args[7] !== "stop") return ok(args, options);
      stops += 1;
      return stops === 1 ? { wait: stopGate } : {};
    });
    await stack.start();
    const firstStop = stack.stop();
    const queuedStart = stack.start();
    const secondStop = stack.stop();
    expect(secondStop).not.toBe(firstStop);
    releaseStop();
    await Promise.all([firstStop, queuedStart, secondStop]);
    expect(stack.state()).toEqual(initialStackState("v1.2.3"));
    const order = calls.map((call) => call.args[7] ?? call.args[0]);
    expect(order.lastIndexOf("up")).toBeLessThan(order.indexOf("stop"));
  });

  it("does not wait out a slow health probe when stopped", async () => {
    const stack = controller({
      probe: (_url, signal) =>
        signal.aborted
          ? Promise.resolve(null)
          : new Promise((resolve) => signal.addEventListener("abort", () => resolve(null))),
    });
    const started = stack.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await stack.stop();
    expect(stopped).toEqual(initialStackState("v1.2.3"));
    expect((await started).message).toBe("The start was interrupted. Retry to continue.");
  });

  it("surfaces a broken resource bundle instead of hanging", async () => {
    const resourceDir = path.join(root, "empty");
    await mkdir(resourceDir);
    const stack = controller({ resourceDir });
    const state = await stack.start();
    expect(state).toMatchObject({
      phase: "failed",
      message: "Could not prepare the local stack. Retry.",
    });
    // copyFile/readFile ENOENT must not leak absolute paths into user-facing state.
    expect(state.message).not.toContain(resourceDir);
    expect(state.message).not.toContain(root);
  });
});
