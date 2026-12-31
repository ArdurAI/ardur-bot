import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllEnvs());

it("saves keys of added computers in the data folder, for every process of the server", async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "fleet-data-"));
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ENCRYPTION_KEY", "fixture-encryption-material-0123456789");
  const file = path.join(dataDir, "key");
  await writeFile(file, "fixture-private-material");
  try {
    const { localFleetService } = await import("./service.js");
    const secretId = "afdf5a2e-09f0-42c9-917e-35c45f34db37";
    await localFleetService().importSecret(
      { op: "computer.remote.secret", grantId: "grant", secretId, privateKeyPath: file },
      { userId: "user", spaceId: "space", signal: new AbortController().signal } as never,
    );
    expect(await readdir(path.join(dataDir, "fleet", "fleet-secrets"))).toEqual([secretId]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
