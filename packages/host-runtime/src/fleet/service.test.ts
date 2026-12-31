import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, SandboxProvider } from "@ardurbot/adapter-kit";
import type { RemoteComputerCall } from "@ardurbot/contracts";
import { ComputerConnectionSettingsSchema } from "@ardurbot/contracts";
import { HOST_FILE_BYTES } from "@ardurbot/contracts/host-bridge";
import { expect, it, vi } from "vitest";
import { EncryptedSecretStore } from "./secret-store.js";
import { FleetService } from "./service.js";

const context: AdapterContext = {
  operationId: "operation",
  traceId: "operation",
  userId: "owner",
  spaceId: "space",
  signal: new AbortController().signal,
};
const settings = ComputerConnectionSettingsSchema.parse({
  engine: "ssh",
  ssh: { host: "computer.invalid", user: "runner" },
});

it("preserves provision network policy and file preview options at the host boundary", async () => {
  const service = new FleetService("/unused", "fixture-encryption-material");
  const provision = vi.fn(async () => ({}));
  const readFile = vi.fn(async () => new Uint8Array());
  vi.spyOn(service, "provider").mockReturnValue({
    describe: () => ({ id: "remote-docker" }),
    provision,
    readFile,
  } as unknown as SandboxProvider);
  const operation: RemoteComputerCall = {
    op: "computer.remote.call",
    connectionId: "connection",
    homeKey: "home",
    settings: ComputerConnectionSettingsSchema.parse({ engine: "docker" }),
    action: { type: "provision", imageProfile: "base", networkEgress: false },
  };
  await service.call(operation, context, vi.fn());
  expect(provision).toHaveBeenCalledWith(
    expect.objectContaining({ networkEgress: false }),
    context,
  );
  await service.call(
    { ...operation, action: { type: "files.read", path: "notes.txt", maxBytes: 2, preview: true } },
    context,
    vi.fn(),
  );
  expect(readFile).toHaveBeenCalledWith(expect.any(Object), "notes.txt", context, {
    maxBytes: 2,
    preview: true,
  });
});

it.each([
  ["one large file", [HOST_FILE_BYTES + 1], 0],
  ["many files", Array<number>(60).fill(HOST_FILE_BYTES), 47],
])("says that a workspace is too large for a paired computer: %s", async (_name, sizes, sent) => {
  const service = new FleetService("/unused", "fixture-encryption-material");
  vi.spyOn(service, "provider").mockReturnValue({
    describe: () => ({ id: "remote-docker" }),
    async *exportWorkspace() {
      for (const [index, bytes] of sizes.entries())
        yield { path: `file-${index}`, content: new Uint8Array(bytes) };
    },
  } as unknown as SandboxProvider);
  const send = vi.fn(async (_channel: string, _data: unknown) => undefined);
  await service.call(
    {
      op: "computer.remote.call",
      connectionId: "connection",
      homeKey: "home",
      settings: ComputerConnectionSettingsSchema.parse({ engine: "docker" }),
      action: { type: "export" },
    },
    context,
    send,
  );
  expect(send.mock.calls.filter(([channel]) => channel === "file")).toHaveLength(sent);
  expect(send).toHaveBeenLastCalledWith("result", {
    ok: false,
    reason: "too-large",
    engineFailureCategory: "too-large",
  });
});

it("binds terminal control to its connection, home, space and unexpired lease", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fleet-service-"));
  const service = new FleetService(root, "fixture-encryption-material");
  const terminal = {
    open: vi.fn(async () => ({ id: "session", generation: "generation" })),
    write: vi.fn(async () => undefined),
  };
  vi.spyOn(service, "provider").mockReturnValue({
    describe: () => ({ id: "ssh" }),
    terminal,
  } as unknown as SandboxProvider);
  const operation: RemoteComputerCall = {
    op: "computer.remote.call",
    connectionId: "connection",
    homeKey: "home",
    settings,
    action: {
      type: "terminal.open",
      leaseId: "lease",
      fence: 1,
      generation: "generation",
      expiresAt: Date.now() + 60000,
      cols: 80,
      rows: 24,
      shellProfileId: "default",
      workingRoot: "",
    },
  };
  try {
    await service.call(operation, context, vi.fn());
    const write = {
      ...operation,
      action: {
        type: "terminal.write" as const,
        sessionId: "session",
        leaseId: "lease",
        content: "b2s=",
      },
    };
    await service.call(write, context, vi.fn());
    expect(terminal.write).toHaveBeenCalledOnce();
    for (const changed of [
      { ...write, homeKey: "another" },
      { ...write, connectionId: "another" },
      { ...write, action: { ...write.action, leaseId: "another" } },
    ])
      await expect(service.call(changed, context, vi.fn())).rejects.toThrow("lease");
    await expect(service.call(write, { ...context, spaceId: "another" }, vi.fn())).rejects.toThrow(
      "lease",
    );
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
    await expect(service.call(write, context, vi.fn())).rejects.toThrow("lease");
    expect(terminal.write).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("imports host-local key material into encrypted storage and returns only an opaque id", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fleet-service-"));
  const service = new FleetService(root, "fixture-encryption-material");
  const file = path.join(root, "key");
  try {
    await writeFile(file, "fixture-private-material", { mode: 0o600 });
    const result = await service.importSecret(
      {
        op: "computer.remote.secret",
        grantId: "grant",
        secretId: "afdf5a2e-09f0-42c9-917e-35c45f34db37",
        privateKeyPath: file,
      },
      context,
    );
    expect(Object.keys(result)).toEqual(["id"]);
    const stored = path.join(root, "fleet-secrets", result.id);
    const ciphertext = await readFile(stored, "utf8");
    expect(ciphertext).not.toContain("fixture-private-material");
    expect((await stat(stored)).mode & 0o777).toBe(0o600);
    const secrets = new EncryptedSecretStore("fixture-encryption-material");
    expect(JSON.parse(secrets.load(ciphertext, result.id))).toEqual({
      privateKey: "fixture-private-material",
    });
    expect(() => secrets.load(ciphertext, "different-record")).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retries a lost import response under one durable secret id", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fleet-service-"));
  const service = new FleetService(root, "fixture-encryption-material");
  const file = path.join(root, "key");
  const secretId = "afdf5a2e-09f0-42c9-917e-35c45f34db37";
  const operation = {
    op: "computer.remote.secret" as const,
    grantId: "grant",
    secretId,
    privateKeyPath: file,
  };
  try {
    await writeFile(file, "fixture-private-material", { mode: 0o600 });
    await service.importSecret(operation, context);
    const original = await readFile(path.join(root, "fleet-secrets", secretId), "utf8");
    await expect(service.importSecret(operation, context)).resolves.toEqual({ id: secretId });
    expect(await readFile(path.join(root, "fleet-secrets", secretId), "utf8")).toBe(original);
    await writeFile(file, "different-private-material", { mode: 0o600 });
    await expect(service.importSecret(operation, context)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("finds a key where it was kept before, copies it, and deletes both", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "fleet-service-"));
  const earlier = path.join(root, "earlier");
  const current = path.join(root, "data", "fleet");
  const secretId = "afdf5a2e-09f0-42c9-917e-35c45f34db37";
  const file = path.join(root, "key");
  const before = new FleetService(earlier, "fixture-encryption-material");
  const service = new FleetService(current, "fixture-encryption-material", earlier);
  const ssh = {
    ...settings,
    engine: "ssh" as const,
    ssh: {
      host: "computer.invalid",
      port: 22,
      user: "runner",
      authentication: "private-key" as const,
      baseDirectory: "~/.ardurbot/computers",
    },
    hostSecretId: secretId,
  };
  const key = (from = service) =>
    (
      from.provider("connection", ssh, "space") as unknown as {
        privateKey(): Promise<string>;
      }
    ).privateKey();
  try {
    await writeFile(file, "fixture-private-material", { mode: 0o600 });
    await expect(key()).rejects.toThrow("credentials-missing");
    await before.importSecret(
      { op: "computer.remote.secret", grantId: "grant", secretId, privateKeyPath: file },
      context,
    );
    // The API and the worker may need it first at the same moment; no half copy may be seen or left.
    const both = Array.from(
      { length: 8 },
      () => new FleetService(current, "fixture-encryption-material", earlier),
    );
    await expect(Promise.all(both.map((one) => key(one)))).resolves.toEqual(
      both.map(() => "fixture-private-material"),
    );
    expect(await readdir(path.join(current, "fleet-secrets"))).toEqual([secretId]);
    await expect(key()).resolves.toBe("fixture-private-material");
    const otherKey = new FleetService(current, "another-encryption-material");
    await expect(key(otherKey)).rejects.toThrow("credentials-missing");
    const copied = path.join(current, "fleet-secrets", secretId);
    expect((await stat(copied)).mode & 0o777).toBe(0o600);
    await rm(path.join(earlier, "fleet-secrets", secretId));
    await expect(key()).resolves.toBe("fixture-private-material");
    await writeFile(path.join(earlier, "fleet-secrets", secretId), await readFile(copied));
    await service.deleteSecret(secretId);
    await expect(stat(path.join(earlier, "fleet-secrets", secretId))).rejects.toThrow();
    await expect(key()).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
