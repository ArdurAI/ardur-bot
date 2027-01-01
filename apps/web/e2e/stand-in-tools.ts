import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const TOOL = {
  name: "get_steep_time",
  description: "Says how long a tea has to steep.",
  inputSchema: { type: "object", properties: { tea: { type: "string" } }, required: ["tea"] },
};

type Call = {
  id?: number | string;
  method: string;
  params: { protocolVersion?: string; arguments?: { tea?: string } };
};

/** What a tool server answers to one call. */
function answer(call: Call) {
  if (call.method === "initialize") {
    const serverInfo = { name: "tea-house", version: "1.0.0" };
    const { protocolVersion } = call.params;
    return { protocolVersion, capabilities: { tools: {} }, serverInfo };
  }
  if (call.method === "tools/list") return { tools: [TOOL] };
  if (call.method === "tools/call") {
    const text = `${call.params.arguments?.tea} needs 5 minutes`;
    return { content: [{ type: "text", text }] };
  }
  return {};
}

async function read(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A tool server on this computer that wants a sign-in in the browser. It keeps its own list of
 * programs, codes and keys, and it refuses everything that does not fit together.
 */
export async function startStandInTools() {
  const programs = new Map<string, string[]>();
  const codes = new Map<string, { client: string; challenge: string; redirect: string }>();
  let keys = new Set<string>();
  let renewals = new Set<string>();
  let origin = "";
  const seen = { renewed: 0 };

  const json = (response: ServerResponse, status: number, body: unknown, more = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...more });
    response.end(JSON.stringify(body));
  };
  const grant = (response: ServerResponse) => {
    const access = randomUUID();
    const renewal = randomUUID();
    keys.add(access);
    renewals.add(renewal);
    const expiry = { token_type: "Bearer", expires_in: 3600 };
    json(response, 200, { access_token: access, refresh_token: renewal, ...expiry });
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    const body = await read(request);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      json(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    } else if (url.pathname === "/.well-known/oauth-authorization-server") {
      json(response, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    } else if (url.pathname === "/register") {
      const wanted = JSON.parse(body) as { redirect_uris: string[] };
      const client = randomUUID();
      programs.set(client, wanted.redirect_uris);
      json(response, 201, { ...wanted, client_id: client });
    } else if (url.pathname === "/authorize") {
      const asked = Object.fromEntries(url.searchParams);
      const known = programs.get(asked.client_id ?? "")?.includes(asked.redirect_uri ?? "");
      if (!known || asked.code_challenge_method !== "S256") {
        json(response, 400, { error: "invalid_request" });
        return;
      }
      const code = randomUUID();
      const redirect = asked.redirect_uri!;
      codes.set(code, { client: asked.client_id!, challenge: asked.code_challenge!, redirect });
      const link = (result: Record<string, string>) =>
        `${redirect}?${new URLSearchParams({ ...result, state: asked.state ?? "" })}`;
      json(response, 200, { allow: link({ code }), deny: link({ error: "access_denied" }) });
    } else if (url.pathname === "/token") {
      const asked = Object.fromEntries(new URLSearchParams(body));
      if (asked.grant_type === "refresh_token") {
        seen.renewed += 1;
        if (renewals.delete(asked.refresh_token ?? "")) grant(response);
        else json(response, 400, { error: "invalid_grant" });
        return;
      }
      const code = codes.get(asked.code ?? "");
      codes.delete(asked.code ?? "");
      const proof = createHash("sha256").update(asked.code_verifier ?? "");
      const fits =
        code?.client === asked.client_id &&
        code?.redirect === asked.redirect_uri &&
        code?.challenge === proof.digest("base64url");
      if (fits) grant(response);
      else json(response, 400, { error: "invalid_grant" });
    } else if (!keys.has((request.headers.authorization ?? "").replace("Bearer ", ""))) {
      const where = `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
      json(response, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer ${where}` });
    } else if (request.method !== "POST") {
      // No stream of its own, and no session to end.
      response.writeHead(405).end();
    } else {
      const call = JSON.parse(body) as Call;
      if (call.id === undefined) response.writeHead(202).end();
      else json(response, 200, { jsonrpc: "2.0", id: call.id, result: answer(call) });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}/mcp`,
    seen,
    /** The keys are too old. The program has to get a new one by itself. */
    expire() {
      keys = new Set();
    },
    /** The person was signed out there. Only a new sign-in helps. */
    signOut() {
      keys = new Set();
      renewals = new Set();
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
