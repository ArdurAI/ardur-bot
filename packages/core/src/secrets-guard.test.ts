import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEV_AUTH_SECRET_PLACEHOLDER,
  DEV_ENCRYPTION_KEY_PLACEHOLDER,
  DEV_SCREEN_PROXY_SECRET_PLACEHOLDER,
  DEV_SUPERVISOR_TOKEN_PLACEHOLDER,
  hasValidBearerToken,
  reachableByOthers,
  resolveAuthSecret,
  resolveEncryptionKey,
  resolveScreenProxySecret,
  resolveSupervisorToken,
  resolveUpdaterToken,
  timingSafeStringEqual,
} from "./secrets-guard.js";

function exampleFileValue(name: string): string {
  const file = fileURLToPath(new URL("../../../.env.example", import.meta.url));
  const text = readFileSync(file, "utf8");
  const line = text.split(/\r?\n/).find((entry) => entry.startsWith(`${name}=`));
  if (!line) throw new Error(`.env.example has no ${name}`);
  return line.slice(name.length + 1);
}

describe("secrets-guard", () => {
  // .env.example sets NODE_ENV=development, so its values must be refused there too.
  it.each(["development", "test", "production"])(
    "refuses every secret value shipped in .env.example in %s mode",
    (NODE_ENV) => {
      const real = "a".repeat(64);
      expect(() =>
        resolveAuthSecret({ NODE_ENV, BETTER_AUTH_SECRET: exampleFileValue("BETTER_AUTH_SECRET") }),
      ).toThrow(/BETTER_AUTH_SECRET still has the example value/);
      expect(() =>
        resolveEncryptionKey({ NODE_ENV, ENCRYPTION_KEY: exampleFileValue("ENCRYPTION_KEY") }),
      ).toThrow(/ENCRYPTION_KEY still has the example value/);
      expect(() =>
        resolveSupervisorToken({
          NODE_ENV,
          BETTER_AUTH_SECRET: real,
          SANDBOX_SUPERVISOR_TOKEN: exampleFileValue("SANDBOX_SUPERVISOR_TOKEN"),
        }),
      ).toThrow(/SANDBOX_SUPERVISOR_TOKEN still has the example value/);
      expect(() =>
        resolveScreenProxySecret({
          NODE_ENV,
          BETTER_AUTH_SECRET: real,
          SCREEN_PROXY_SECRET: exampleFileValue("SCREEN_PROXY_SECRET"),
        }),
      ).toThrow(/SCREEN_PROXY_SECRET still has the example value/);
    },
  );

  it.each(["development", "test", "production"])(
    "refuses the updater token shown in the self-host guide in %s mode",
    (NODE_ENV) => {
      const guide = readFileSync(
        fileURLToPath(new URL("../../../docs/self-host.md", import.meta.url)),
        "utf8",
      );
      const shown = /^# ARDURBOT_UPDATER_TOKEN=(\S+)$/m.exec(guide)?.[1];
      expect(shown).toBeTruthy();
      expect(() =>
        resolveUpdaterToken({ NODE_ENV, ARDURBOT_UPDATER_TOKEN: shown as string }),
      ).toThrow(/ARDURBOT_UPDATER_TOKEN still has the example value/);
    },
  );

  it("still lets local development fall back when a secret is not set at all", () => {
    expect(resolveAuthSecret({ NODE_ENV: "development" })).toBe(DEV_AUTH_SECRET_PLACEHOLDER);
    expect(resolveEncryptionKey({ NODE_ENV: "development" })).toBe(DEV_ENCRYPTION_KEY_PLACEHOLDER);
  });

  it("allows placeholders in test mode", () => {
    expect(resolveAuthSecret({ NODE_ENV: "test" })).toBe(DEV_AUTH_SECRET_PLACEHOLDER);
    expect(resolveEncryptionKey({ NODE_ENV: "test" })).toBe(DEV_ENCRYPTION_KEY_PLACEHOLDER);
    expect(resolveSupervisorToken({ NODE_ENV: "test" })).toBe(DEV_SUPERVISOR_TOKEN_PLACEHOLDER);
    expect(resolveScreenProxySecret({ NODE_ENV: "test" })).toBe(
      DEV_SCREEN_PROXY_SECRET_PLACEHOLDER,
    );
  });

  it("rejects missing secrets outside local/test", () => {
    expect(() => resolveAuthSecret({ NODE_ENV: "production" })).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => resolveEncryptionKey({ NODE_ENV: "production" })).toThrow(/ENCRYPTION_KEY/);
    expect(() => resolveSupervisorToken({ NODE_ENV: "production" })).toThrow(
      /SANDBOX_SUPERVISOR_TOKEN/,
    );
    expect(() => resolveScreenProxySecret({ NODE_ENV: "production" })).toThrow(
      /SCREEN_PROXY_SECRET/,
    );
  });

  it("rejects placeholder values outside local/test", () => {
    expect(() =>
      resolveAuthSecret({
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: DEV_AUTH_SECRET_PLACEHOLDER,
      }),
    ).toThrow(/BETTER_AUTH_SECRET/);
    expect(() =>
      resolveEncryptionKey({
        NODE_ENV: "production",
        ENCRYPTION_KEY: DEV_ENCRYPTION_KEY_PLACEHOLDER,
      }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      resolveSupervisorToken({
        NODE_ENV: "production",
        SANDBOX_SUPERVISOR_TOKEN: DEV_SUPERVISOR_TOKEN_PLACEHOLDER,
      }),
    ).toThrow(/SANDBOX_SUPERVISOR_TOKEN/);
    expect(() =>
      resolveSupervisorToken({
        NODE_ENV: "production",
        SANDBOX_SUPERVISOR_TOKEN: "replace-with-32-plus-character-supervisor-token",
      }),
    ).toThrow(/SANDBOX_SUPERVISOR_TOKEN/);
    expect(() =>
      resolveScreenProxySecret({
        NODE_ENV: "production",
        SCREEN_PROXY_SECRET: DEV_SCREEN_PROXY_SECRET_PLACEHOLDER,
      }),
    ).toThrow(/SCREEN_PROXY_SECRET/);
    expect(() =>
      resolveScreenProxySecret({
        NODE_ENV: "production",
        SCREEN_PROXY_SECRET: "replace-with-32-plus-character-screen-proxy-secret",
      }),
    ).toThrow(/SCREEN_PROXY_SECRET/);
  });

  it("rejects blank and whitespace-padded placeholder secrets in production", () => {
    expect(() => resolveAuthSecret({ NODE_ENV: "production", BETTER_AUTH_SECRET: "   " })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
    expect(() => resolveEncryptionKey({ NODE_ENV: "production", ENCRYPTION_KEY: "\t" })).toThrow(
      /ENCRYPTION_KEY/,
    );
    expect(() =>
      resolveAuthSecret({
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: ` ${DEV_AUTH_SECRET_PLACEHOLDER}\n`,
      }),
    ).toThrow(/BETTER_AUTH_SECRET/);
    expect(() =>
      resolveEncryptionKey({
        NODE_ENV: "production",
        ENCRYPTION_KEY: `${DEV_ENCRYPTION_KEY_PLACEHOLDER} `,
      }),
    ).toThrow(/ENCRYPTION_KEY/);
  });

  it("does not treat disabled Vitest flags as a test environment", () => {
    expect(() => resolveAuthSecret({ NODE_ENV: "production", VITEST: "0" })).toThrow(
      /BETTER_AUTH_SECRET/,
    );
    expect(() => resolveEncryptionKey({ NODE_ENV: "production", VITEST: "false" })).toThrow(
      /ENCRYPTION_KEY/,
    );
  });

  it("accepts real dedicated credentials in production", () => {
    expect(
      resolveSupervisorToken({
        NODE_ENV: "production",
        SANDBOX_SUPERVISOR_TOKEN: "prod-supervisor-token-with-enough-length",
      }),
    ).toBe("prod-supervisor-token-with-enough-length");
    expect(
      resolveScreenProxySecret({
        NODE_ENV: "production",
        SCREEN_PROXY_SECRET: "prod-screen-proxy-secret-with-enough-length",
        SANDBOX_SUPERVISOR_TOKEN: "prod-supervisor-token-with-enough-length",
      }),
    ).toBe("prod-screen-proxy-secret-with-enough-length");
  });

  it("accepts real secrets in production", () => {
    expect(
      resolveAuthSecret({
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: "prod-secret-with-enough-entropy-here",
      }),
    ).toBe("prod-secret-with-enough-entropy-here");
    expect(
      resolveEncryptionKey({
        NODE_ENV: "production",
        ENCRYPTION_KEY: "prod-encryption-key-with-enough-entropy",
      }),
    ).toBe("prod-encryption-key-with-enough-entropy");
  });

  it("keeps an existing non-placeholder encryption key usable during upgrades", () => {
    expect(resolveEncryptionKey({ NODE_ENV: "production", ENCRYPTION_KEY: "existing-key" })).toBe(
      "existing-key",
    );
  });

  it("requires dedicated supervisor and screen-proxy credentials", () => {
    expect(
      resolveSupervisorToken({
        NODE_ENV: "test",
        SANDBOX_SUPERVISOR_TOKEN: "supervisor-only",
        BETTER_AUTH_SECRET: "custom-auth",
      }),
    ).toBe("supervisor-only");
    expect(() =>
      resolveSupervisorToken({
        NODE_ENV: "test",
        SANDBOX_SUPERVISOR_TOKEN: "custom-auth",
        BETTER_AUTH_SECRET: "custom-auth",
      }),
    ).toThrow(/must differ/);
    expect(
      resolveScreenProxySecret({
        NODE_ENV: "test",
        SCREEN_PROXY_SECRET: "screen-only",
        SANDBOX_SUPERVISOR_TOKEN: "supervisor-only",
        BETTER_AUTH_SECRET: "custom-auth",
      }),
    ).toBe("screen-only");
    expect(() =>
      resolveScreenProxySecret({
        NODE_ENV: "test",
        SCREEN_PROXY_SECRET: "supervisor-only",
        SANDBOX_SUPERVISOR_TOKEN: "supervisor-only",
      }),
    ).toThrow(/must differ/);
    expect(() =>
      resolveSupervisorToken({
        NODE_ENV: "production",
        SANDBOX_SUPERVISOR_TOKEN: "too-short",
      }),
    ).toThrow(/at least 32 characters/);
  });

  it("requires the updater to use a dedicated token", () => {
    expect(() =>
      resolveUpdaterToken({ NODE_ENV: "test", BETTER_AUTH_SECRET: "custom-auth" }),
    ).toThrow(/ARDURBOT_UPDATER_TOKEN/);
    expect(
      resolveUpdaterToken({
        NODE_ENV: "test",
        ARDURBOT_UPDATER_TOKEN: "updater-only",
        SANDBOX_SUPERVISOR_TOKEN: "supervisor-only",
        BETTER_AUTH_SECRET: "custom-auth",
      }),
    ).toBe("updater-only");
    expect(() =>
      resolveUpdaterToken({
        NODE_ENV: "test",
        ARDURBOT_UPDATER_TOKEN: "custom-auth",
        BETTER_AUTH_SECRET: "custom-auth",
      }),
    ).toThrow(/must differ/);
    expect(() =>
      resolveUpdaterToken({
        NODE_ENV: "test",
        ARDURBOT_UPDATER_TOKEN: "supervisor-only",
        SANDBOX_SUPERVISOR_TOKEN: "supervisor-only",
      }),
    ).toThrow(/must differ/);
    expect(() =>
      resolveUpdaterToken({
        NODE_ENV: "test",
        ARDURBOT_UPDATER_TOKEN: "screen-only",
        SCREEN_PROXY_SECRET: "screen-only",
      }),
    ).toThrow(/must differ/);
    expect(() =>
      resolveUpdaterToken({
        NODE_ENV: "production",
        ARDURBOT_UPDATER_TOKEN: "too-short",
      }),
    ).toThrow(/at least 32 characters/);
  });

  it("knows a server that other people can reach", () => {
    for (const own of [
      undefined,
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "http://[::1]:5173",
    ])
      expect(reachableByOthers(own), own).toBe(false);
    for (const open of [
      "https://bot.example.test",
      "http://192.168.1.20:5173",
      "http://0.0.0.0",
      "bot",
      "",
    ])
      expect(reachableByOthers("http://127.0.0.1:5173", open), open).toBe(true);
  });

  it("refuses the development secrets on such a server, in development mode too", () => {
    const env = { NODE_ENV: "development", WEB_ORIGIN: "https://bot.example.test" };
    expect(() => resolveAuthSecret(env)).toThrow(/long random strings/);
    expect(() => resolveEncryptionKey(env)).toThrow(/long random strings/);
    expect(() => resolveSupervisorToken(env)).toThrow(/dedicated random/);
    expect(() => resolveScreenProxySecret(env)).toThrow(/dedicated random/);
    expect(resolveAuthSecret({ ...env, BETTER_AUTH_SECRET: "a".repeat(40) })).toBe("a".repeat(40));
    expect(resolveAuthSecret({ ...env, ARDURBOT_ALLOW_DEV_SECRETS: "1" })).toBe(
      DEV_AUTH_SECRET_PLACEHOLDER,
    );
  });

  it("compares raw strings in constant time", () => {
    expect(timingSafeStringEqual("secret-token", "secret-token")).toBe(true);
    expect(timingSafeStringEqual("secret-token-longer", "secret-token")).toBe(false);
    expect(timingSafeStringEqual("secret-toke", "secret-token")).toBe(false);
    expect(timingSafeStringEqual("Secret-token", "secret-token")).toBe(false);
    expect(timingSafeStringEqual(undefined, "secret-token")).toBe(false);
    expect(timingSafeStringEqual("", "")).toBe(true);
  });

  it("compares bearer tokens without leaking a length or a prefix match", () => {
    expect(hasValidBearerToken("Bearer secret-token", "secret-token")).toBe(true);
    expect(hasValidBearerToken("Bearer secret-token-longer", "secret-token")).toBe(false);
    expect(hasValidBearerToken("Bearer secret-toke", "secret-token")).toBe(false);
    expect(hasValidBearerToken("secret-token", "secret-token")).toBe(false);
    expect(hasValidBearerToken("Basic secret-token", "secret-token")).toBe(false);
    expect(hasValidBearerToken(undefined, "secret-token")).toBe(false);
  });
});
