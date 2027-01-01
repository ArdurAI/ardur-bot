import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:https";
import path from "node:path";

/** Lets Git read the repositories in a folder. Git needs only their files for that. */
export async function startStandInGit(folder: string, key: Buffer, cert: Buffer, port: number) {
  const server = createServer({ key, cert }, (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "https://git.test");
    const file = path.join(folder, pathname);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    createReadStream(file).pipe(response);
  });
  await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
  return { close: () => server.close() };
}
