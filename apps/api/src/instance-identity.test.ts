import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from "node:crypto";
import { EncryptedSecretStore } from "@ardurbot/adapters";
import type { PrismaClient } from "@ardurbot/db";
import { expect, it, vi } from "vitest";
import { ensureInstanceIdentity } from "./instance-identity.js";

it("persists a verifiable home certificate with only an encrypted private key", async () => {
  let saved: Awaited<ReturnType<typeof ensureInstanceIdentity>> | null = null;
  const prisma = {
    instanceIdentity: {
      findUnique: vi.fn(async () => saved),
      upsert: vi.fn(async ({ create }) => {
        saved ??= create;
        return saved;
      }),
    },
  } as unknown as PrismaClient;
  const encryptionKey = randomBytes(32).toString("base64");
  const secrets = new EncryptedSecretStore(encryptionKey);
  const home = await ensureInstanceIdentity(prisma, secrets);
  const certificate = new X509Certificate(home.certificate);
  expect(certificate.verify(certificate.publicKey)).toBe(true);
  expect(createHash("sha256").update(certificate.raw).digest("hex")).toBe(
    home.certificateFingerprint,
  );
  expect(home.privateKeyCiphertext.startsWith("v2:")).toBe(true);
  expect(JSON.stringify(home)).not.toContain("PRIVATE KEY");
  const key = createPrivateKey(secrets.load(home.privateKeyCiphertext, home.instanceId));
  expect(
    verify(
      "sha256",
      Buffer.from("proof"),
      home.publicKey,
      sign("sha256", Buffer.from("proof"), key),
    ),
  ).toBe(true);
  const restarted = await ensureInstanceIdentity(prisma, new EncryptedSecretStore(encryptionKey));
  expect(restarted).toEqual(home);
  expect(
    new X509Certificate(restarted.certificate).checkPrivateKey(
      createPrivateKey(
        new EncryptedSecretStore(encryptionKey).load(
          restarted.privateKeyCiphertext,
          restarted.instanceId,
        ),
      ),
    ),
  ).toBe(true);
  expect(prisma.instanceIdentity.upsert).toHaveBeenCalledOnce();
});

it("uses the identity another process created first on a fresh database", async () => {
  const secrets = new EncryptedSecretStore(randomBytes(32).toString("base64"));
  let winner: Awaited<ReturnType<typeof ensureInstanceIdentity>> | null = null;
  const first = {
    instanceIdentity: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async ({ create }) => {
        winner = create;
        return winner;
      }),
    },
  } as unknown as PrismaClient;
  const created = await ensureInstanceIdentity(first, secrets);

  // The second process read before the first one's insert committed.
  const findUnique = vi.fn(async () => winner);
  findUnique.mockResolvedValueOnce(null);
  const second = {
    instanceIdentity: {
      findUnique,
      upsert: vi.fn(async () => {
        throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
      }),
    },
  } as unknown as PrismaClient;
  await expect(ensureInstanceIdentity(second, secrets)).resolves.toEqual(created);
});

it("still reports other failures while saving the identity", async () => {
  const prisma = {
    instanceIdentity: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => {
        throw new Error("connection lost");
      }),
    },
  } as unknown as PrismaClient;
  await expect(
    ensureInstanceIdentity(prisma, new EncryptedSecretStore(randomBytes(32).toString("base64"))),
  ).rejects.toThrow("connection lost");
});
