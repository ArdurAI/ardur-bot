import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hostProbe, setHostCommandGuard } from "./host-environment.js";
import {
  containerEngineGuard,
  GUARDED_DATA_DIR_CHILDREN,
  guardrailConfigFromEnv,
  isGuardedPath,
  knownLoopbackGuardPorts,
  loopbackPortOf,
  resolveGuardrailPaths,
  resolveGuardrailPathsSync,
  seatbeltArgv,
  seatbeltProfile,
} from "./host-guardrails.js";

const cleanup: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  setHostCommandGuard(undefined);
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("seatbeltProfile", () => {
  it("allows normal work and denies exactly the given paths and ports", () => {
    const profile = seatbeltProfile({
      paths: ["/srv/stack/.env", "/srv/data/secrets"],
      ports: [7091, 5433],
      sockets: [],
    });
    expect(profile).toBe(
      [
        "(version 1)",
        "(allow default)",
        '(deny file* (subpath "/srv/data/secrets") (subpath "/srv/stack/.env"))',
        '(deny file-clone file-write-unlink (literal "/srv") (literal "/srv/data") (literal "/srv/stack"))',
        '(deny network-outbound (remote ip "localhost:5433") (remote ip "localhost:7091"))',
      ].join("\n"),
    );
  });

  it("writes no empty rule for a path right under the root", () => {
    expect(seatbeltProfile({ paths: ["/secrets"], ports: [], sockets: [] })).toBe(
      '(version 1)\n(allow default)\n(deny file* (subpath "/secrets"))',
    );
  });

  it("denies each engine socket in its own unix-socket filter clause", () => {
    const profile = seatbeltProfile({
      paths: [],
      ports: [],
      sockets: ["/run/engine-b.sock", "/run/engine-a.sock"],
    });
    expect(profile).toBe(
      [
        "(version 1)",
        "(allow default)",
        '(deny network-outbound (remote unix-socket (literal "/run/engine-a.sock")) (remote unix-socket (literal "/run/engine-b.sock")))',
      ].join("\n"),
    );
  });

  it("escapes quotes and backslashes in paths", () => {
    const profile = seatbeltProfile({
      paths: ['/data/odd "quoted" name', "/data/back\\slash"],
      ports: [],
      sockets: [],
    });
    expect(profile).toContain('(subpath "/data/odd \\"quoted\\" name")');
    expect(profile).toContain('(subpath "/data/back\\\\slash")');
  });

  it("writes a control character the way the profile reads it", () => {
    const profile = seatbeltProfile({
      paths: ["/data/odd\u0001name", "/data/bell\bname", "/data/tab\tname", "/data/del\u007fname"],
      ports: [],
      sockets: ["/run/odd\u001bengine.sock"],
    });
    expect(profile).toContain('(subpath "/data/odd\\x01name")');
    expect(profile).toContain('(subpath "/data/bell\\x08name")');
    expect(profile).toContain('(subpath "/data/tab\\x09name")');
    expect(profile).toContain('(subpath "/data/del\\x7fname")');
    expect(profile).toContain('(literal "/run/odd\\x1bengine.sock")');
    expect(profile).not.toContain("\\u00");
  });

  it("fails closed on paths and ports it cannot express", () => {
    expect(() => seatbeltProfile({ paths: ["relative/.env"], ports: [], sockets: [] })).toThrow(
      "Invalid host guardrail path.",
    );
    expect(() => seatbeltProfile({ paths: ["/data/bad\nname"], ports: [], sockets: [] })).toThrow(
      "Invalid host guardrail path.",
    );
    expect(() => seatbeltProfile({ paths: [], ports: [0], sockets: [] })).toThrow(
      "Invalid host guardrail port.",
    );
    expect(() => seatbeltProfile({ paths: [], ports: [65536], sockets: [] })).toThrow(
      "Invalid host guardrail port.",
    );
    expect(() => seatbeltProfile({ paths: [], ports: [5433.5], sockets: [] })).toThrow(
      "Invalid host guardrail port.",
    );
    expect(() =>
      seatbeltProfile({ paths: [], ports: [], sockets: ["relative/docker.sock"] }),
    ).toThrow("Invalid host guardrail path.");
  });

  it("wraps the command argv for sandbox-exec", () => {
    expect(seatbeltArgv(["/bin/echo", "hi"], "(version 1)")).toEqual([
      "/usr/bin/sandbox-exec",
      "-p",
      "(version 1)",
      "/bin/echo",
      "hi",
    ]);
  });
});

describe("guardrailConfigFromEnv", () => {
  it("takes paths and ports from the running configuration", () => {
    const config = guardrailConfigFromEnv(
      {
        ARDURBOT_ENV_FILE: "/srv/repo/.env",
        DATA_DIR: "./data",
        ARDURBOT_GUARD_PATHS: ["/u/data/secrets.env", "/u/data/postgres"].join(path.delimiter),
        DATABASE_URL: "postgres://ardurbot:***@127.0.0.1:5433/ardurbot",
        REALTIME_DATABASE_URL: "postgres://ardurbot:***@db.internal:5432/ardurbot",
        API_PORT: "3100",
        API_URL: "http://127.0.0.1:3100",
        SANDBOX_SUPERVISOR_URL: "http://127.0.0.1:7091",
      },
      "/srv/repo",
    );
    expect(config.paths).toContain("/srv/repo/.env");
    expect(config.paths).toContain("/u/data/secrets.env");
    expect(config.paths).toContain("/u/data/postgres");
    for (const child of GUARDED_DATA_DIR_CHILDREN)
      expect(config.paths).toContain(path.join("/srv/repo/data", child));
    // The bots' own homes stay reachable.
    expect(config.paths).not.toContain(path.join("/srv/repo/data", "desktop-computers"));
    // Only loopback services are denied; the remote database URL contributes nothing.
    expect(config.ports).toEqual([5433, 3100, 7091]);
    // The default Docker socket is always denied, even with no engine configuration.
    expect(config.sockets).toContain("/var/run/docker.sock");
    // Postgres's default unix socket for that loopback port is denied too.
    expect(config.sockets).toContain("/tmp/.s.PGSQL.5433");
  });

  it("uses an absolute PGHOST as the Postgres socket directory", () => {
    const moved = guardrailConfigFromEnv(
      {
        DATABASE_URL: "postgres://app@127.0.0.1:23456/ardurbot",
        PGHOST: "/fixture/pg",
        HOME: "/fixture/home",
        DATA_DIR: "/fixture/data",
      },
      "/fixture",
    );
    expect(moved.sockets).toContain("/fixture/pg/.s.PGSQL.23456");
    const fallback = guardrailConfigFromEnv(
      {
        DATABASE_URL: "postgres://app@127.0.0.1:23456/ardurbot",
        PGHOST: "db.internal",
        ARDURBOT_PG_SOCKET_DIR: "/fixture/override",
        HOME: "/fixture/home",
        DATA_DIR: "/fixture/data",
      },
      "/fixture",
    );
    expect(fallback.sockets).toContain("/fixture/override/.s.PGSQL.23456");
    expect(fallback.sockets).not.toContain("/tmp/.s.PGSQL.23456");
  });

  it("ignores unset, relative, and malformed values", () => {
    const config = guardrailConfigFromEnv(
      {
        DATA_DIR: "",
        ARDURBOT_ENV_FILE: "relative/.env",
        ARDURBOT_GUARD_PATHS: ["", "also/relative"].join(path.delimiter),
        DATABASE_URL: "not a url",
        API_PORT: "not a port",
      },
      "/srv/repo",
    );
    expect(config.paths).toEqual(
      GUARDED_DATA_DIR_CHILDREN.map((child) => path.join("/srv/repo/data", child)),
    );
    expect(config.ports).toEqual([]);
  });

  it("denies the database files of a source checkout's cluster, not the open children", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-cluster-"));
    cleanup.push(root);
    const data = path.join(root, "data");
    await mkdir(path.join(data, "base"), { recursive: true });
    await mkdir(path.join(data, "pg_wal"));
    await mkdir(path.join(data, "desktop-computers"));
    await mkdir(path.join(data, "board"));
    await writeFile(path.join(data, "PG_VERSION"), "16\n");
    await writeFile(path.join(data, "credentials.json"), "{}");
    const config = guardrailConfigFromEnv({ DATA_DIR: data, HOME: path.join(root, "no-home") });
    // The cluster entries and the dev credentials are derived from the running stack's data.
    expect(config.paths).toContain(path.join(data, "PG_VERSION"));
    expect(config.paths).toContain(path.join(data, "credentials.json"));
    expect(config.paths).toContain(path.join(data, "base"));
    expect(config.paths).toContain(path.join(data, "pg_wal"));
    // The bots' homes and the board databases stay writable.
    expect(config.paths).not.toContain(path.join(data, "desktop-computers"));
    expect(config.paths).not.toContain(path.join(data, "board"));
  });

  it("adds no database files for a data directory without a cluster", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-plain-"));
    cleanup.push(root);
    const data = path.join(root, "data");
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, "credentials.json"), "{}");
    const config = guardrailConfigFromEnv({ DATA_DIR: data, HOME: path.join(root, "no-home") });
    expect(config.paths).toEqual(GUARDED_DATA_DIR_CHILDREN.map((child) => path.join(data, child)));
  });
});

describe("containerEngineGuard", () => {
  it("includes every documented engine socket", () => {
    const home = "/fixture/home";
    const { sockets } = containerEngineGuard({
      HOME: home,
      XDG_RUNTIME_DIR: "/fixture/run",
      XDG_DATA_HOME: "/fixture/data",
    });
    const documented = [
      "/var/run/docker.sock",
      "/fixture/home/.docker/run/docker.sock",
      "/fixture/home/.docker/desktop/docker.sock",
      "/fixture/home/Library/Containers/com.docker.docker/Data/docker.raw.sock",
      "/fixture/home/.rd/docker.sock",
      "/fixture/home/.orbstack/run/docker.sock",
      "/fixture/home/.colima/default/docker.sock",
      "/fixture/home/.lima/default/sock/docker.sock",
      "/fixture/home/.lima/docker/sock/docker.sock",
      "/fixture/home/.lima/docker-rootful/sock/docker.sock",
      "/fixture/home/.lima/podman/sock/podman.sock",
      "/fixture/home/.lima/podman-rootful/sock/podman.sock",
      "/fixture/home/.local/share/containers/podman/machine/podman.sock",
    ];
    for (const socket of documented) expect(sockets).toContain(socket);
  });

  it("lists every known engine socket under the configured home", () => {
    const { sockets } = containerEngineGuard({ HOME: "/fixture/home" });
    expect(sockets).toContain("/var/run/docker.sock");
    expect(sockets).toContain("/fixture/home/.docker/run/docker.sock");
    expect(sockets).toContain("/fixture/home/.docker/desktop/docker.sock");
    expect(sockets).toContain("/fixture/home/.orbstack/run/docker.sock");
    expect(sockets).toContain("/fixture/home/.colima/default/docker.sock");
    expect(sockets).toContain("/fixture/home/.local/share/containers/podman/machine/podman.sock");
  });

  it("discovers Colima profiles and Podman machine providers from disk", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-engines-"));
    cleanup.push(root);
    const home = path.join(root, "home");
    await mkdir(path.join(home, ".colima", "default"), { recursive: true });
    await mkdir(path.join(home, ".colima", "work"));
    await writeFile(path.join(home, ".colima", "socket.log"), "not a profile");
    await mkdir(path.join(home, "xdg", "containers", "podman", "machine", "applehv"), {
      recursive: true,
    });
    await mkdir(path.join(home, "xdg", "containers", "podman", "machine", "qemu"));
    const { sockets } = containerEngineGuard({
      HOME: home,
      XDG_DATA_HOME: path.join(home, "xdg"),
    });
    expect(sockets).toContain(path.join(home, ".colima", "work", "docker.sock"));
    expect(sockets).not.toContain(path.join(home, ".colima", "socket.log", "docker.sock"));
    expect(sockets).toContain(
      path.join(home, "xdg", "containers", "podman", "machine", "applehv", "podman.sock"),
    );
    expect(sockets).toContain(
      path.join(home, "xdg", "containers", "podman", "machine", "qemu", "podman.sock"),
    );
  });

  it("follows DOCKER_HOST and CONTAINER_HOST, unix and loopback tcp only", () => {
    const { sockets, ports } = containerEngineGuard({
      HOME: "/fixture/home",
      DOCKER_HOST: "unix:///custom/run/docker.sock",
      CONTAINER_HOST: "tcp://127.0.0.1:2375",
    });
    expect(sockets).toContain("/custom/run/docker.sock");
    expect(ports).toEqual([2375]);
    const remote = containerEngineGuard({
      HOME: "/fixture/home",
      DOCKER_HOST: "tcp://192.0.2.10:2375",
      CONTAINER_HOST: "unix://relative/docker.sock",
    });
    expect(remote.sockets).not.toContain("relative/docker.sock");
    expect(remote.ports).toEqual([]);
  });

  it("uses XDG_RUNTIME_DIR for the rootless Podman socket when set", () => {
    const { sockets } = containerEngineGuard({
      HOME: "/fixture/home",
      XDG_RUNTIME_DIR: "/fixture/xdg-runtime",
    });
    expect(sockets).toContain("/fixture/xdg-runtime/podman/podman.sock");
  });
});

describe("loopbackPortOf", () => {
  it("reads only loopback ports, with scheme defaults", () => {
    expect(loopbackPortOf("postgres://u:***@127.0.0.1:5433/db")).toBe(5433);
    expect(loopbackPortOf("postgres://u:***@localhost/db")).toBe(5432);
    expect(loopbackPortOf("postgres://u:***@[::1]:5433/db")).toBe(5433);
    expect(loopbackPortOf("http://127.0.0.1:3100")).toBe(3100);
    expect(loopbackPortOf("postgres://u:p://db.internal:5432/db")).toBeUndefined();
    expect(loopbackPortOf("postgres://u:***@192.0.2.10:5432/db")).toBeUndefined();
    expect(loopbackPortOf(undefined)).toBeUndefined();
    expect(loopbackPortOf("")).toBeUndefined();
  });
});

describe("knownLoopbackGuardPorts", () => {
  it("keeps loopback database and supervisor ports and skips a remote host", () => {
    expect(
      knownLoopbackGuardPorts({
        DATABASE_URL: "postgres://app:fake-db-marker@127.0.0.1:23456/ardurbot",
        REALTIME_DATABASE_URL: "postgres://app@10.1.2.3:5432/remote",
        SANDBOX_SUPERVISOR_URL: "http://127.0.0.1:17091",
      }),
    ).toEqual([23456, 17091]);
    expect(
      knownLoopbackGuardPorts({
        DATABASE_URL: "postgres://app@127.0.0.1/ardurbot",
        SANDBOX_SUPERVISOR_URL: "http://db.internal:7091",
      }),
    ).toEqual([5432]);
    expect(knownLoopbackGuardPorts({})).toEqual([]);
  });
});

describe("resolveGuardrailPaths", () => {
  it("denies both the spelled and the resolved form of a symlinked path", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-paths-"));
    cleanup.push(root);
    const real = path.join(root, "real");
    await mkdir(real);
    await writeFile(path.join(real, "secrets.env"), "fake");
    const link = path.join(root, "linked");
    await symlink(real, link);
    const missing = path.join(root, "not-created-yet");
    const resolved = await resolveGuardrailPaths([link, missing]);
    expect(resolved).toContain(link);
    expect(resolved).toContain(await realpath(real));
    expect(resolved).toContain(missing);
    expect(resolveGuardrailPathsSync([link])).toEqual(await resolveGuardrailPaths([link]));
  });

  it("denies a missing path in the spelling its nearest existing ancestor resolves to", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-missing-"));
    cleanup.push(root);
    const spelled = path.join(root, "linked-parent");
    const target = path.join(root, "real-parent");
    await mkdir(target);
    await symlink(target, spelled);
    const missing = path.join(spelled, "future", "secrets.env");
    const resolved = await resolveGuardrailPaths([missing]);
    expect(resolved).toContain(missing);
    expect(resolved).toContain(path.join(await realpath(target), "future", "secrets.env"));
    expect(resolveGuardrailPathsSync([missing])).toEqual(resolved);
  });
});

describe("isGuardedPath", () => {
  const paths = ["/srv/data/secrets", "/srv/stack/.env"];
  it("matches the path itself and its children, not its siblings", () => {
    expect(isGuardedPath(paths, "/srv/data/secrets", "linux")).toBe(true);
    expect(isGuardedPath(paths, "/srv/data/secrets/keys.txt", "linux")).toBe(true);
    expect(isGuardedPath(paths, "/srv/data/secrets-extra", "linux")).toBe(false);
    expect(isGuardedPath(paths, "/srv/other", "linux")).toBe(false);
  });
  it("folds case on macOS and Windows but not Linux", () => {
    expect(isGuardedPath(paths, "/SRV/DATA/SECRETS", "darwin")).toBe(true);
    expect(isGuardedPath(paths, "/SRV/DATA/SECRETS", "win32")).toBe(true);
    expect(isGuardedPath(paths, "/SRV/DATA/SECRETS", "linux")).toBe(false);
  });
});

/**
 * The profile text tests above pin the generated string; these run that string through the
 * real `/usr/bin/sandbox-exec` against temporary files, a temporary unix socket and a local
 * port, so a rule shape the kernel ignores cannot stay green. macOS-only: the wrapper does
 * not exist elsewhere.
 */
describe.skipIf(process.platform !== "darwin")("seatbelt profile under real sandbox-exec", () => {
  const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

  function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(argv[0]!, argv.slice(1), { timeout: 15_000 }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      });
    });
  }

  function sandboxed(profile: string, argv: string[]) {
    return run([SANDBOX_EXEC, "-p", profile, ...argv]);
  }

  /** A client one-liner run under the profile; prints *_OK on connect, exits 1 on error. */
  function connectArgv(kind: "tcp" | "unix", target: string | number) {
    const script =
      kind === "tcp"
        ? `const s=require("node:net").connect({host:"127.0.0.1",port:${target}});` +
          `s.on("connect",()=>{console.log("TCP_OK");process.exit(0)});` +
          `s.on("error",(e)=>{console.error("TCP_FAIL",e.code);process.exit(1)});`
        : `const s=require("node:net").connect({path:${JSON.stringify(target)}});` +
          `s.on("connect",()=>{console.log("UNIX_OK");process.exit(0)});` +
          `s.on("error",(e)=>{console.error("UNIX_FAIL",e.code);process.exit(1)});`;
    return [process.execPath, "-e", script];
  }

  async function listenTcp(): Promise<number> {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return address.port;
  }

  async function listenUnix(socketPath: string): Promise<void> {
    const server = createServer();
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
  }

  it("fails reading a denied file while an allowed temporary file still reads", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-file-"));
    cleanup.push(root);
    const deniedDir = path.join(root, "control-plane");
    await mkdir(deniedDir);
    await writeFile(path.join(deniedDir, "secrets.env"), "FAKE=1\n");
    const allowed = path.join(root, "notes.txt");
    await writeFile(allowed, "ordinary work\n");
    const profile = seatbeltProfile({
      paths: await resolveGuardrailPaths([deniedDir]),
      ports: [],
      sockets: [],
    });
    const denied = await sandboxed(profile, ["/bin/cat", path.join(deniedDir, "secrets.env")]);
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).not.toContain("FAKE=1");
    expect(denied.stderr).toContain("Operation not permitted");
    const allowedRun = await sandboxed(profile, ["/bin/cat", allowed]);
    expect(allowedRun.code).toBe(0);
    expect(allowedRun.stdout).toBe("ordinary work\n");
  });

  it.each([
    ["renaming the folder above", 'mv "$1/docs" "$1/moved" && cat "$1/moved/vault/note.md"'],
    ["a hard link", 'ln "$1/docs/vault/note.md" "$1/link.md" && cat "$1/link.md"'],
    ["a clone of the file", 'cp -c "$1/docs/vault/note.md" "$1/clone.md" && cat "$1/clone.md"'],
    ["a clone of the folder above", 'cp -cR "$1/docs" "$1/clone"; cat "$1/clone/vault/note.md"'],
  ])("does not give out a denied file through %s", async (_way, script) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "guard-exec-way-")));
    cleanup.push(root);
    const vault = path.join(root, "docs", "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(path.join(vault, "note.md"), "FAKE=1\n");
    const profile = seatbeltProfile({
      paths: await resolveGuardrailPaths([vault]),
      ports: [],
      sockets: [],
    });
    const argv = ["/bin/sh", "-c", script, "sh", root];
    const denied = await sandboxed(profile, argv);
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).not.toContain("FAKE=1");
    // Work beside it goes on, and the same command gives the file out without the profile.
    const beside = 'echo x > "$1/docs/a" && mv "$1/docs/a" "$1/docs/b" && rm "$1/docs/b"';
    expect((await sandboxed(profile, ["/bin/sh", "-c", beside, "sh", root])).code).toBe(0);
    // A refused copy can leave an empty folder behind, and the next copy would go inside it.
    await rm(path.join(root, "clone"), { recursive: true, force: true });
    expect((await run(argv)).stdout).toContain("FAKE=1");
  });

  it("does not give out a denied file through one clone call for the folder above", async () => {
    // cp makes each folder itself. The system call can also take a whole folder at once.
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "guard-exec-clone-")));
    cleanup.push(root);
    const vault = path.join(root, "docs", "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(path.join(vault, "note.md"), "FAKE=1\n");
    const adapters = path.resolve(import.meta.dirname, "../../adapters/package.json");
    const clone = (from: string, to: string) => [
      process.execPath,
      "-e",
      `const koffi=require("node:module").createRequire(${JSON.stringify(adapters)})("koffi");` +
        `const clonefile=koffi.load("/usr/lib/libSystem.B.dylib")` +
        `.func("int clonefile(const char *from, const char *to, int flags)");` +
        `const code=clonefile(${JSON.stringify(path.join(root, from))},${JSON.stringify(path.join(root, to))},0);` +
        `console.log("CLONE",code);`,
    ];
    const profile = seatbeltProfile({
      paths: await resolveGuardrailPaths([vault]),
      ports: [],
      sockets: [],
    });
    // The call itself ran and was refused, and nothing arrived.
    expect((await sandboxed(profile, clone("docs", "copy"))).stdout).toContain("CLONE -1");
    const read = ["/bin/cat", path.join(root, "copy", "vault", "note.md")];
    expect((await run(read)).stdout).not.toContain("FAKE=1");
    // Two folders up as well.
    const higher = path.join(tmpdir(), `${path.basename(root)}-higher`);
    cleanup.push(higher);
    expect((await sandboxed(profile, clone(".", `../${path.basename(higher)}`))).stdout).toContain(
      "CLONE -1",
    );
    // A folder beside it can still be cloned, and the same call works without the profile.
    await mkdir(path.join(root, "beside"));
    expect((await sandboxed(profile, clone("beside", "other"))).stdout).toContain("CLONE 0");
    expect((await run(clone("docs", "free"))).stdout).toContain("CLONE 0");
    expect((await run(clone(".", `../${path.basename(higher)}`))).stdout).toContain("CLONE 0");
    expect((await run(["/bin/cat", path.join(root, "free", "vault", "note.md")])).stdout).toBe(
      "FAKE=1\n",
    );
  });

  it("fails reading a denied folder whose name has a control character", async () => {
    // JSON writes such a character as `\u0001` or `\b`. The profile reads those as the
    // letters themselves, so the rule names another path and denies nothing.
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-name-"));
    cleanup.push(root);
    for (const character of ["\u0001", "\b", "\t", "\u000b", "\f", "\u001b", "\u001f", "\u007f"]) {
      const deniedDir = path.join(root, `odd${character}name`);
      await mkdir(deniedDir);
      await writeFile(path.join(deniedDir, "secrets.env"), "FAKE=1\n");
      const profile = seatbeltProfile({
        paths: await resolveGuardrailPaths([deniedDir]),
        ports: [],
        sockets: [],
      });
      const denied = await sandboxed(profile, ["/bin/cat", path.join(deniedDir, "secrets.env")]);
      expect(denied.code, JSON.stringify(character)).not.toBe(0);
      expect(denied.stdout, JSON.stringify(character)).not.toContain("FAKE=1");
    }
  });

  it("fails connecting to a denied loopback port while another local port still connects", async () => {
    const deniedPort = await listenTcp();
    const allowedPort = await listenTcp();
    const profile = seatbeltProfile({ paths: [], ports: [deniedPort], sockets: [] });
    const denied = await sandboxed(profile, connectArgv("tcp", deniedPort));
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).not.toContain("TCP_OK");
    const allowed = await sandboxed(profile, connectArgv("tcp", allowedPort));
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).toContain("TCP_OK");
  });

  it("fails connecting to a Postgres socket while another socket in that directory still connects", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-pg-"));
    cleanup.push(root);
    const deniedSocket = path.join(root, ".s.PGSQL.23456");
    const allowedSocket = path.join(root, "other.sock");
    await listenUnix(deniedSocket);
    await listenUnix(allowedSocket);
    const profile = seatbeltProfile({
      paths: [],
      ports: [],
      sockets: await resolveGuardrailPaths([deniedSocket]),
    });
    expect(profile).not.toContain("other.sock");
    const denied = await sandboxed(profile, connectArgv("unix", deniedSocket));
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).not.toContain("UNIX_OK");
    const allowed = await sandboxed(profile, connectArgv("unix", allowedSocket));
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).toContain("UNIX_OK");
  });

  it("runs a host probe inside the same profile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-probe-"));
    cleanup.push(root);
    const deniedDir = path.join(root, "denied");
    await mkdir(deniedDir);
    const secret = path.join(deniedDir, "secrets.env");
    await writeFile(secret, "FAKE_MARKER=1\n");
    const env = { HOME: root, PATH: "/bin:/usr/bin" };
    setHostCommandGuard({ paths: [deniedDir], ports: [], sockets: [] });
    try {
      const denied = await hostProbe("/bin/cat", [secret], env, true, 5_000, "darwin");
      expect(denied.code).not.toBe(0);
      expect(denied.output).not.toContain("FAKE_MARKER");
      const allowed = await hostProbe("/bin/echo", ["probe-ok"], env, true, 5_000, "darwin");
      expect(allowed.code).toBe(0);
      expect(allowed.output).toContain("probe-ok");
    } finally {
      setHostCommandGuard(undefined);
    }
  });

  it("fails connecting to a denied unix socket while another socket still connects", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-sock-"));
    cleanup.push(root);
    const deniedSocket = path.join(root, "engine.sock");
    const allowedSocket = path.join(root, "other.sock");
    await listenUnix(deniedSocket);
    await listenUnix(allowedSocket);
    // The production flow resolves the spelled temp path to the kernel's spelling.
    const profile = seatbeltProfile({
      paths: [],
      ports: [],
      sockets: await resolveGuardrailPaths([deniedSocket]),
    });
    const denied = await sandboxed(profile, connectArgv("unix", deniedSocket));
    expect(denied.code).not.toBe(0);
    expect(denied.stdout).not.toContain("UNIX_OK");
    const allowed = await sandboxed(profile, connectArgv("unix", allowedSocket));
    expect(allowed.code).toBe(0);
    expect(allowed.stdout).toContain("UNIX_OK");
  });

  it("fails closed on an invalid profile: the command never runs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-exec-invalid-"));
    cleanup.push(root);
    const marker = path.join(root, "marker");
    const result = await sandboxed("(version 1)(this is not a rule", ["/usr/bin/touch", marker]);
    expect(result.code).not.toBe(0);
    await expect(realpath(marker)).rejects.toThrow();
  });
});

describe("host probe fail closed", () => {
  it("does not start a command when the profile cannot be built", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "guard-probe-closed-"));
    cleanup.push(root);
    const marker = path.join(root, "marker");
    setHostCommandGuard({ paths: ["/bad\npath"], ports: [], sockets: [] });
    try {
      const result = await hostProbe(
        "/usr/bin/touch",
        [marker],
        { HOME: root, PATH: "/bin:/usr/bin" },
        true,
        5_000,
        "darwin",
      );
      expect(result.failure).toBe("not started");
      expect(result.code).toBeNull();
      await expect(realpath(marker)).rejects.toThrow();
    } finally {
      setHostCommandGuard(undefined);
    }
  });
});
