import { ComputerConnectionSettingsSchema } from "@ardurbot/contracts";
import { unreachableStatus } from "@ardurbot/contracts/fleet";
import { expect, it, vi } from "vitest";
import {
  discoverFleet,
  discoverFleetReport,
  dockerContextName,
  parseDockerContexts,
  parseTailscalePeers,
  withoutEngines,
} from "./discovery.js";
import { engineCommand } from "./docker-sandbox.js";
import { engineFailureReason, probeEngineEndpoint } from "./probe.js";
import type { FleetProcess } from "./process.js";

it("reads JSON-lines Docker contexts and preserves every Kubernetes context", async () => {
  expect(
    parseDockerContexts(
      '{"Name":"local","DockerEndpoint":"unix:///fixture/engine.sock"}\n{"Name":"remote","DockerEndpoint":"ssh://runner@computer.invalid"}',
    ).map((target) => target.context),
  ).toEqual(["local", "remote"]);
  const processes = {
    start: vi.fn(),
    run: vi.fn(async (name) => ({
      code: name === "kubectl" ? 0 : 1,
      stdout: Buffer.from('{"contexts":[{"name":"kind-test"},{"name":"cluster-test"}]}'),
      stderr: Buffer.alloc(0),
    })),
  } as FleetProcess;
  expect(
    (await discoverFleet(processes))
      .filter((target) => target.kind === "kubernetes")
      .map((target) => target.context),
  ).toEqual(["kind-test", "cluster-test"]);
});

it("distinguishes empty local discovery from timeout and never probes a Tailscale peer", async () => {
  const output: Record<string, string> = {
    kubectl: '{"contexts":[]}',
    docker: "",
    tailscale: JSON.stringify({
      BackendState: "Running",
      Peer: {
        one: {
          ID: "peer",
          Online: true,
          OS: "linux",
          DNSName: "peer.invalid",
          TailscaleIPs: ["100.64.0.2"],
        },
        two: {
          ID: "offline-peer",
          Online: false,
          OS: "linux",
          DNSName: "offline.invalid",
          TailscaleIPs: ["100.64.0.3"],
        },
      },
    }),
    podman: "[]",
  };
  const processes: FleetProcess = {
    start: vi.fn(),
    run: vi.fn(async (name) => ({
      code: 0,
      stdout: Buffer.from(output[name] ?? ""),
      stderr: Buffer.alloc(0),
    })),
  };
  const report = await discoverFleetReport(processes, new AbortController().signal, () => false);
  expect(report).toMatchObject({ timedOut: false, failed: false });
  expect(report.targets.map((target) => target.state)).toEqual(["discovered", "unavailable"]);
  expect(vi.mocked(processes.run).mock.calls.map(([name]) => name)).toEqual([
    "kubectl",
    "docker",
    "tailscale",
    "podman",
  ]);
  output.tailscale = '{"BackendState":"Stopped"}';
  const empty = await discoverFleetReport(processes, new AbortController().signal, () => false);
  expect(empty).toMatchObject({ targets: [], timedOut: false, failed: false });

  vi.useFakeTimers();
  try {
    const slow: FleetProcess = {
      start: vi.fn(),
      run: vi.fn(async (name, _argv, signal) =>
        name === "kubectl"
          ? new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
            )
          : { code: 0, stdout: Buffer.from(output[name] ?? ""), stderr: Buffer.alloc(0) },
      ),
    };
    const pending = discoverFleetReport(slow, new AbortController().signal, () => false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ timedOut: true });
  } finally {
    vi.useRealTimers();
  }
});

it("lists an engine once when two local addresses lead to it", async () => {
  const contexts = [
    ["one", "unix:///fixture/engine.sock"],
    ["link", "unix:///fixture/link.sock"],
    ["other", "unix:///fixture/other.sock"],
    ["remote", "ssh://runner@computer.invalid"],
    ["silent", "unix:///fixture/silent.sock"],
  ];
  const ids: Record<string, string> = { one: "A", link: "A", other: "B", remote: "A" };
  const processes: FleetProcess = {
    start: vi.fn(),
    run: vi.fn(async (name, argv) => {
      const reply = (code: number, text = "") => ({
        code,
        stdout: Buffer.from(text),
        stderr: Buffer.alloc(0),
      });
      if (name !== "docker") return reply(1);
      if (argv[0] === "context") {
        const lines = contexts.map(([Name, DockerEndpoint]) => ({ Name, DockerEndpoint }));
        return reply(0, lines.map((line) => JSON.stringify(line)).join("\n"));
      }
      const id = ids[argv[1] ?? ""];
      return id ? reply(0, JSON.stringify({ ID: id })) : reply(1);
    }),
  };
  const report = await discoverFleetReport(processes, undefined, () => false);
  expect(report.targets.map((target) => target.context)).toEqual([
    "one",
    "other",
    "remote",
    "silent",
  ]);
  expect(withoutEngines(report.targets, ["A"]).map((target) => target.context)).toEqual([
    "other",
    "remote",
    "silent",
  ]);
});

it("names Docker contexts by their actual engine and profile", () => {
  expect(dockerContextName("desktop-linux")).toContain("Docker Desktop");
  expect(dockerContextName("orbstack")).toContain("OrbStack");
  expect(dockerContextName("colima")).toContain("Colima (default)");
  expect(dockerContextName("colima-atrium-beta")).toContain("Colima (atrium-beta)");
  expect(dockerContextName("kind-ardur-test")).toBe("kind (ardur-test)");
});
it.each([
  "permission-denied",
  "socket-missing",
  "timed-out",
  "engine-not-running",
  "not-reachable",
  "program-missing",
  "sign-in-refused",
  "host-key-unknown",
  "host-key-changed",
  "credentials-missing",
] as const)("keeps the stable %s engine failure reason", (reason) =>
  expect(engineFailureReason(new Error(reason))).toBe(reason),
);
it.each([
  ["Install docker on this computer and try again.", "program-missing"],
  ["Install ssh on this computer and try again.", "program-missing"],
  ["Host key verification failed.", "host-key-unknown"],
  [
    "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.",
    "host-key-changed",
  ],
  ["ssh: connect to host engine.example port 22: Connection refused", "not-reachable"],
  ["ssh: connect to host engine.example port 22: Operation timed out", "timed-out"],
  ["runner@example: Permission denied (publickey,password).", "sign-in-refused"],
  ["ssh: Could not resolve hostname engine.example: Name or service not known", "not-reachable"],
  [
    "kex_exchange_identification: Connection closed by remote host\nConnection closed by 192.0.2.10 port 22",
    "not-reachable",
  ],
  ["Connection reset by 192.0.2.10 port 22", "not-reachable"],
  ["ssh_exchange_identification: read: Connection reset by peer", "not-reachable"],
  ["dial unix /var/run/docker.sock: connect: permission denied", "permission-denied"],
] as const)("names the cause of %j", (message, reason) =>
  expect(engineFailureReason(new Error(message))).toBe(reason),
);
it("calls only a local engine installed but not running", () => {
  expect(unreachableStatus({ engine: "docker" }, "engine-not-running")).toBe(
    "installed-not-running",
  );
  expect(unreachableStatus({ endpoint: "ssh://runner@example" }, "timed-out")).toBe(
    "not-reachable",
  );
  expect(unreachableStatus({ engine: "ssh" }, "sign-in-refused")).toBe("not-reachable");
  expect(unreachableStatus({ engine: "docker" }, "program-missing")).toBe("not-reachable");
  expect(unreachableStatus({ engine: "docker" }, "credentials-missing")).toBe("not-reachable");
});
it("recognizes the structured engine unavailable sentence", () => {
  expect(
    engineFailureReason(new Error("Docker is not running or not reachable at a socket.")),
  ).toBe("engine-not-running");
});
it.each([
  ["answered", { code: 0, stderr: "" }, "running", undefined],
  [
    "refused",
    { code: 1, stderr: "connection refused" },
    "installed-not-running",
    "engine-not-running",
  ],
  [
    "missing",
    { code: 1, stderr: "no such file or directory" },
    "installed-not-running",
    "socket-missing",
  ],
  ["timeout", { code: 1, stderr: "timed out" }, "installed-not-running", "timed-out"],
] as const)("classifies a %s engine probe", async (_case, result, status, reason) => {
  const run = vi.fn(async (_name: string, _argv: string[]) => ({
    code: result.code,
    stdout: Buffer.alloc(0),
    stderr: Buffer.from(result.stderr),
  }));
  const probed = await probeEngineEndpoint(
    { kind: "docker", endpoint: "unix:///fixture/engine.sock" },
    { run, start: vi.fn() } as FleetProcess,
  );
  expect(probed.reachability).toMatchObject({ status, ...(reason ? { reason } : {}) });
  expect(probed.engineId).toBeUndefined();
  expect(run.mock.calls[0]?.[1]).toEqual([
    "--host",
    "unix:///fixture/engine.sock",
    "info",
    "--format",
    "{{json .}}",
  ]);
});
it("lists only online Linux peers, with MagicDNS, IP and advertised Tailscale SSH", () => {
  const peers = parseTailscalePeers(
    JSON.stringify({
      BackendState: "Running",
      Peer: {
        one: {
          ID: "peer",
          Online: true,
          OS: "linux",
          DNSName: "peer.example.invalid.",
          TailscaleIPs: ["100.64.0.2"],
          Tags: ["tag:ardurbot-user-runner"],
          sshHostKeys: ["public-host-key"],
        },
        two: { Online: true, OS: "linux", TailscaleIPs: ["100.64.0.3"], Tags: ["tag:server"] },
        three: { Online: false, OS: "linux", TailscaleIPs: ["100.64.0.4"] },
        four: { Online: true, OS: "windows", TailscaleIPs: ["100.64.0.5"] },
      },
    }),
    "localuser",
  );
  expect(peers).toHaveLength(2);
  expect(peers[0]).toMatchObject({
    name: "peer.example.invalid",
    endpoint: "100.64.0.2",
    ssh: { authentication: "tailscale", user: "runner" },
  });
  expect(peers[1]?.ssh).toMatchObject({ authentication: "agent", user: "localuser" });
  expect(parseTailscalePeers('{"BackendState":"NeedsLogin"}', "runner")).toEqual([]);
});
it("selects the request's engine without exporting SSH keys or disabling TLS", () => {
  const remote = engineCommand(
    ComputerConnectionSettingsSchema.parse({
      engine: "docker",
      endpoint: "ssh://runner@computer.invalid:2222",
    }),
  );
  expect(remote).toMatchObject({ name: "ssh", remote: true });
  expect(remote.prefix).toEqual(
    expect.arrayContaining(["BatchMode=yes", "2222", "runner@computer.invalid"]),
  );
  const settings = ComputerConnectionSettingsSchema.parse({
    engine: "docker",
    endpoint: "tcp://computer.invalid:2376",
  });
  expect(() => engineCommand(settings)).toThrow("TLS");
  expect(engineCommand(settings, "/fixture/certificates").prefix).toContain("--tlsverify");
  expect(
    engineCommand(
      ComputerConnectionSettingsSchema.parse({
        engine: "podman",
        endpoint: "unix:///fixture/podman.sock",
      }),
    ).name,
  ).toBe("podman");
});

it("uses each CLI's socket and TLS flags without accepting unauthenticated TCP", () => {
  for (const engine of ["docker", "podman"] as const) {
    const settings = ComputerConnectionSettingsSchema.parse({
      engine,
      endpoint: "/fixture/engine.sock",
    });
    expect(engineCommand(settings).prefix).toEqual([
      engine === "podman" ? "--url" : "--host",
      "unix:///fixture/engine.sock",
    ]);
    const tls = engineCommand(
      { ...settings, endpoint: "tcp://computer.invalid:2376" },
      "/fixture/tls",
    );
    expect(tls.prefix).toContain(engine === "podman" ? "--tls-ca" : "--tlscacert");
    expect(tls.prefix).toContain(engine === "podman" ? "--tls-key" : "--tlskey");
    expect(
      ComputerConnectionSettingsSchema.safeParse({
        engine,
        endpoint: "tcp://computer.invalid:2375",
      }).success,
    ).toBe(false);
  }
});
