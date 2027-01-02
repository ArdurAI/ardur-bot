import type { ChildProcess } from "node:child_process";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import path from "node:path";

const SSHD = "/usr/sbin/sshd";

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === "string") throw new Error("No port is free.");
  return address.port;
}

const makeKey = (file: string) =>
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", file]);

/**
 * A second computer: an SSH server of its own, with its own key and folder, that only answers on
 * this machine. It runs as the person who runs the test, so it needs no rights.
 */
export async function startStandInMachine(folder: string) {
  await mkdir(folder, { recursive: true });
  const port = await freePort();
  const key = path.join(folder, "key");
  const hostKey = path.join(folder, "host-key");
  const config = path.join(folder, "sshd_config");
  makeKey(key);
  makeKey(hostKey);
  const authorized = path.join(folder, "authorized");
  const allow = () => copyFile(`${key}.pub`, authorized);
  await allow();
  const lines = [
    `Port ${port}`,
    "ListenAddress 127.0.0.1",
    `HostKey ${hostKey}`,
    `AuthorizedKeysFile ${authorized}`,
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "UsePAM no",
    "StrictModes no",
    "PidFile none",
    // It would stop answering this machine for a while after a few refused sign-ins.
    "PerSourcePenalties no",
    "Subsystem sftp internal-sftp",
  ];
  await writeFile(config, `${lines.join("\n")}\n`);

  let server: ChildProcess | undefined;
  const start = () => {
    server = spawn(SSHD, ["-D", "-e", "-f", config], { stdio: "inherit" });
  };
  const [type, publicKey] = (await readFile(`${hostKey}.pub`, "utf8")).split(" ");
  start();
  return {
    port,
    key,
    user: userInfo().username,
    /** The folder for the homes of the bots. */
    homes: path.join(folder, "tea-room"),
    /** What a person's own ssh remembers after the first connection. */
    knownHost: `[127.0.0.1]:${port} ${type} ${publicKey}\n`,
    start,
    stop: () => server?.kill(),
    /** The machine no longer takes the key, until it is allowed again. */
    refuse: () => writeFile(authorized, ""),
    allow,
  };
}
