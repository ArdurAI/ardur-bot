import type { AddressInfo } from "node:net";
import type { TLSSocket } from "node:tls";
import { createServer } from "node:tls";

/** Quoted-printable, as mail programs send text, back to what was written. */
function plain(mail: string) {
  const letter = (_: string, code: string) => String.fromCharCode(Number.parseInt(code, 16));
  return mail.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, letter);
}

/** A mail server on this machine that keeps what it gets. Speaks as much SMTP as the app needs. */
export async function startStandInMail(key: Buffer, cert: Buffer, port: number) {
  const mails: string[] = [];
  const server = createServer({ key, cert }, (socket: TLSSocket) => {
    let text = "";
    let mail: string | null = null;
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      text += part;
      for (let end = text.indexOf("\r\n"); end >= 0; end = text.indexOf("\r\n")) {
        const line = text.slice(0, end);
        text = text.slice(end + 2);
        if (mail !== null) {
          if (line === ".") {
            mails.push(mail);
            mail = null;
            say("250 Kept");
          } else mail += `${line.replace(/^\./, "")}\r\n`;
          continue;
        }
        const command = line.slice(0, 4).toUpperCase();
        if (command === "DATA") {
          mail = "";
          say("354 Go on");
        } else if (command === "QUIT") {
          say("221 Bye");
          socket.end();
        } else say("250 Good");
      }
    });
    say("220 Stand-in mail server");
  });
  await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    /** The first link of the newest mail to this address. */
    link(to: string) {
      const mail = mails.filter((kept) => new RegExp(`^To: .*${to}`, "im").test(kept)).at(-1);
      return mail && plain(mail).match(/https:\/\/\S+/)?.[0];
    },
    close: () => server.close(),
  };
}
