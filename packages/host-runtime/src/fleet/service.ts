import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { AdapterContext, ComputerRef, SandboxProvider } from "@ardurbot/adapter-kit";
import type {
  ComputerConnectionSettings,
  HostOperation,
  RemoteComputerCall,
} from "@ardurbot/contracts";
import { ComputerWorkspaceSaveError } from "@ardurbot/contracts";
import { HOST_FILE_BYTES, HOST_TOTAL_BYTES } from "@ardurbot/contracts/host-bridge";
import type { EngineCredentials } from "./docker-sandbox.js";
import { FleetDockerSandboxProvider } from "./docker-sandbox.js";
import { HostKubernetesConnection } from "./kubernetes.js";
import { fleetComputerKey, LinuxFleetSandbox } from "./linux-sandbox.js";
import { EncryptedSecretStore } from "./secret-store.js";
import { SshSandboxProvider } from "./ssh-sandbox.js";

const DELETED_SECRET = "deleted";

export class FleetService {
  private sessions = new Map<
    string,
    {
      provider: SandboxProvider;
      spaceId: string;
      homeKey: string;
      connectionId: string;
      leaseId: string;
      expiresAt: number;
    }
  >();
  private providers = new Map<string, SandboxProvider>();
  private readonly secrets: EncryptedSecretStore;
  constructor(
    private readonly root: string,
    encryptionKey: string,
    /** Where keys were kept before; they are still read, and copied to `root` when used. */
    private readonly earlierRoot?: string,
  ) {
    this.secrets = new EncryptedSecretStore(encryptionKey);
  }
  async importSecret(
    operation: Extract<HostOperation, { op: "computer.remote.secret" }>,
    context: AdapterContext,
  ) {
    if (!/^[a-f0-9-]{36}$/.test(operation.secretId))
      throw new Error("Computer credential id is invalid.");
    context.signal.throwIfAborted();
    const boundedFile = async (file: string) => {
      if (!path.isAbsolute(file) || file.includes("\0"))
        throw new Error("Choose an absolute certificate or key path on this computer.");
      const handle = await open(await realpath(file), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 32768) throw new Error("Key file is invalid.");
        return await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
    };
    const value = operation.kubeconfig
      ? { kubeconfig: operation.kubeconfig }
      : operation.privateKeyPath
        ? { privateKey: await boundedFile(operation.privateKeyPath) }
        : operation.tlsPaths
          ? {
              ca: await boundedFile(operation.tlsPaths.ca),
              cert: await boundedFile(operation.tlsPaths.cert),
              key: await boundedFile(operation.tlsPaths.key),
            }
          : null;
    if (!value) throw new Error("Choose a key or TLS certificates.");
    context.signal.throwIfAborted();
    const secret = await this.secrets.put(JSON.stringify(value), context, operation.secretId);
    await mkdir(path.join(this.root, "fleet-secrets"), { recursive: true, mode: 0o700 });
    context.signal.throwIfAborted();
    const destination = path.join(this.root, "fleet-secrets", secret.id);
    try {
      await writeFile(destination, secret.ciphertext, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW);
      let stored: string;
      try {
        if (!(await existing.stat()).isFile()) throw new Error("Computer credential is invalid.");
        stored = await existing.readFile("utf8");
      } finally {
        await existing.close();
      }
      if (stored === DELETED_SECRET) throw new Error("Computer credential was deleted.");
      if (this.secrets.load(stored, secret.id) !== JSON.stringify(value))
        throw new Error("Computer credential import conflicts with an existing secret.");
    }
    context.signal.throwIfAborted();
    return { id: secret.id };
  }
  async deleteSecret(secretId: string) {
    if (!/^[a-f0-9-]{36}$/.test(secretId)) throw new Error("Computer credential id is invalid.");
    const directory = path.join(this.root, "fleet-secrets");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const tombstone = path.join(directory, `.deleted-${secretId}-${randomUUID()}`);
    try {
      await writeFile(tombstone, DELETED_SECRET, { mode: 0o600, flag: "wx" });
      // Rename replaces an import that won the create race, while later creates see EEXIST.
      await rename(tombstone, path.join(directory, secretId));
    } finally {
      await unlink(tombstone).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    if (this.earlierRoot)
      await rm(path.join(this.earlierRoot, "fleet-secrets", secretId), { force: true });
    for (const key of this.providers.keys()) if (key.includes(secretId)) this.providers.delete(key);
    return { ok: true as const };
  }
  private async load(
    settings: ComputerConnectionSettings,
  ): Promise<{ privateKey?: string; kubeconfig?: string } & Partial<EngineCredentials>> {
    if (!settings.hostSecretId || !/^[a-f0-9-]{36}$/.test(settings.hostSecretId))
      throw new Error("Computer credentials are unavailable.");
    try {
      const ciphertext = await this.stored(settings.hostSecretId);
      return JSON.parse(this.secrets.load(ciphertext, settings.hostSecretId));
    } catch (error) {
      // Gone, or encrypted with another ENCRYPTION_KEY: only entering the file again helps.
      throw new Error("credentials-missing", { cause: error });
    }
  }
  private async stored(secretId: string): Promise<string> {
    const file = path.join(this.root, "fleet-secrets", secretId);
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (!this.earlierRoot || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const earlier = await readFile(path.join(this.earlierRoot, "fleet-secrets", secretId), "utf8");
    const copy = path.join(path.dirname(file), `.copy-${secretId}-${randomUUID()}`);
    try {
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(copy, earlier, { mode: 0o600, flag: "wx" });
      // A link appears whole or not at all, and never replaces a deletion mark.
      await link(copy, file);
    } catch (error) {
      // Another process copied or deleted it in the meantime; its file counts.
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return await readFile(file, "utf8");
      // The key is good where it is; the next use tries to copy it again.
    } finally {
      await rm(copy, { force: true }).catch(() => undefined);
    }
    return earlier;
  }
  provider(connectionId: string, settings: ComputerConnectionSettings, spaceId: string) {
    const key = `${spaceId}:${connectionId}:${JSON.stringify(settings)}`;
    let provider = this.providers.get(key);
    if (!provider) {
      if (this.providers.size > 256) throw new Error("Computer connection limit reached.");
      provider =
        settings.engine === "ssh" && settings.ssh
          ? new SshSandboxProvider(
              settings.ssh,
              undefined,
              async () => {
                const key = (await this.load(settings)).privateKey;
                if (!key) throw new Error("SSH key is unavailable.");
                return key;
              },
              path.join(this.root, "known_hosts"),
            )
          : new FleetDockerSandboxProvider(settings, undefined, async () => {
              const value = await this.load(settings);
              if (!value.ca || !value.cert || !value.key)
                throw new Error("TLS certificates are unavailable.");
              return { ca: value.ca, cert: value.cert, key: value.key };
            });
      this.providers.set(key, provider);
    }
    return provider;
  }
  async close() {
    this.sessions.clear();
    await Promise.all(
      [...this.providers.values()].map((provider) =>
        provider instanceof LinuxFleetSandbox ? provider.terminal.closeAll() : undefined,
      ),
    );
  }
  async call(
    operation: RemoteComputerCall,
    context: AdapterContext,
    send: (
      channel: "stdout" | "stderr" | "exit" | "file" | "result",
      data: unknown,
    ) => Promise<void>,
  ) {
    if (operation.settings.engine === "kubernetes") {
      const connection = new HostKubernetesConnection(operation.settings, async () => {
        const value = (await this.load(operation.settings)).kubeconfig;
        if (!value) throw new Error("Kubeconfig is unavailable.");
        return value;
      });
      return connection.call(operation.homeKey, operation.action, context, send);
    }
    const provider = this.provider(operation.connectionId, operation.settings, context.spaceId);
    const action = operation.action;
    for (const [id, session] of this.sessions)
      if (session.expiresAt <= Date.now()) this.sessions.delete(id);
    const hash = fleetComputerKey(context.spaceId, operation.homeKey);
    const reference =
      provider.describe().id === "ssh" ? `ssh:${hash}` : `ardurbot-${hash.slice(0, 40)}`;
    const computer: ComputerRef = {
      id: reference,
      providerRef: reference,
      botId: operation.homeKey,
      kind: provider.describe().id === "ssh" ? "ssh" : "remote-docker",
      connectionId: operation.connectionId,
    };
    if ("sessionId" in action) {
      const session = this.sessions.get(action.sessionId);
      if (
        !session ||
        session.provider !== provider ||
        session.spaceId !== context.spaceId ||
        session.homeKey !== operation.homeKey ||
        session.connectionId !== operation.connectionId ||
        session.leaseId !== action.leaseId
      )
        throw new Error("Terminal lease is unavailable.");
    }
    switch (action.type) {
      case "capacity":
        return send("result", await provider.capacity!(context));
      case "test":
        return send(
          "result",
          provider instanceof FleetDockerSandboxProvider || provider instanceof SshSandboxProvider
            ? await provider.test(context)
            : { capacity: await provider.capacity!(context) },
        );
      case "provision":
        return send(
          "result",
          await provider.provision(
            {
              botId: operation.homeKey,
              homePath: "",
              imageProfile: action.imageProfile,
              connectionId: operation.connectionId,
              networkEgress: action.networkEgress,
            },
            context,
          ),
        );
      case "prepare":
        return provider.prepare(computer, context);
      case "sleep":
        return provider.stop(computer, context);
      case "destroy":
        return provider.destroy(computer, context);
      case "snapshot":
        return send("result", await provider.snapshot(computer, context));
      case "cwd":
        return send("result", await provider.resolveCommandCwd!(computer, action.cwd, context));
      case "exec":
        for await (const event of provider.execute(computer, action, context))
          await send(event.type, event.type === "exit" ? event.code : event.data);
        return;
      case "files.list":
        return send("result", await provider.listFiles(computer, action.path, context));
      case "files.read":
        return send(
          "file",
          Buffer.from(
            await provider.readFile(computer, action.path, context, {
              maxBytes: action.maxBytes ?? HOST_FILE_BYTES,
              preview: action.preview,
            }),
          ).toString("base64"),
        );
      case "files.write": {
        const bytes = Buffer.from(action.content, "base64");
        if (bytes.length > HOST_FILE_BYTES) throw new Error("Host file exceeds limit.");
        return provider.writeFile(
          computer,
          { path: action.path, content: bytes, executable: action.executable },
          context,
        );
      }
      case "workspace.ready":
        try {
          await provider.ensureWorkspaceReady?.(computer, context);
          return send("result", { ok: true });
        } catch (error) {
          if (!(error instanceof ComputerWorkspaceSaveError)) throw error;
          return send("result", {
            ok: false,
            reason: error.reason,
            engineFailureCategory: error.engineFailureCategory,
          });
        }
      case "export":
        try {
          let sent = 0;
          for await (const file of provider.exportWorkspace(computer, context)) {
            const data = {
              path: file.path,
              content: Buffer.from(file.content).toString("base64"),
              executable: file.executable,
            };
            sent += Buffer.byteLength(JSON.stringify(data));
            // Leave room for the answer itself; the connection ends at HOST_TOTAL_BYTES.
            if (file.content.length > HOST_FILE_BYTES || sent > HOST_TOTAL_BYTES - 1024)
              throw new ComputerWorkspaceSaveError("too-large", "too-large");
            await send("file", data);
          }
        } catch (error) {
          if (!(error instanceof ComputerWorkspaceSaveError)) throw error;
          return send("result", {
            ok: false,
            reason: error.reason,
            engineFailureCategory: error.engineFailureCategory,
          });
        }
        return;
      case "terminal.open": {
        if (this.sessions.size >= 16) throw new Error("Terminal limit reached.");
        const opened = await provider.terminal!.open(computer, action, { ...context, ...action });
        this.sessions.set(opened.id, {
          provider,
          spaceId: context.spaceId,
          homeKey: operation.homeKey,
          connectionId: operation.connectionId,
          leaseId: action.leaseId,
          expiresAt: action.expiresAt,
        });
        return send("result", opened);
      }
      case "terminal.write":
        return provider.terminal!.write(action.sessionId, Buffer.from(action.content, "base64"));
      case "terminal.resize":
        return provider.terminal!.resize(action.sessionId, action.cols, action.rows);
      case "terminal.close":
        this.sessions.delete(action.sessionId);
        return provider.terminal!.close(action.sessionId, "closed");
      case "terminal.output":
        for await (const frame of provider.terminal!.output(action.sessionId))
          await send("result", {
            seq: frame.seq,
            content: Buffer.from(frame.bytes).toString("base64"),
          });
        return;
      case "terminal.revoke":
        for (const [id, session] of this.sessions)
          if (
            session.spaceId === context.spaceId &&
            session.homeKey === operation.homeKey &&
            session.leaseId === action.leaseId
          )
            this.sessions.delete(id);
        return provider.terminal!.revoke(computer, action.leaseId, context);
    }
  }
}
