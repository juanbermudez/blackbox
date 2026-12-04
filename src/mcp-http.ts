import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { evidenceServer } from "./mcp.js";

type Options = Parameters<typeof evidenceServer>[0];
type Session = {
  rpc: ReturnType<typeof evidenceServer>;
  transport: StreamableHTTPServerTransport;
  timer?: NodeJS.Timeout;
};

const idleMs = 10 * 60 * 1000;

function reject(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

export async function serveHttp(options: Options, port: number) {
  const sessions = new Map<string, Session>();
  let pending = 0;
  let authorities: string[] = [];

  function touch(id: string, session: Session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      sessions.delete(id);
      void session.rpc.close().catch(() => {});
    }, idleMs).unref();
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { host, origin } = request.headers;
    if (!host || !authorities.includes(host) || (origin && !authorities.some((authority) => origin === `http://${authority}`))) {
      reject(response, 403, "Local MCP accepts requests from its loopback origin only");
      return;
    }
    if (request.url !== "/mcp") {
      reject(response, 404, "MCP endpoint is /mcp");
      return;
    }
    const id = request.headers["mcp-session-id"];
    if (id !== undefined) {
      const session = typeof id === "string" ? sessions.get(id) : undefined;
      if (!session || typeof id !== "string") {
        reject(response, 404, "Unknown MCP session");
        return;
      }
      touch(id, session);
      await session.transport.handleRequest(request, response);
      return;
    }
    if (request.method !== "POST") {
      reject(response, 405, "Open an MCP session with POST");
      return;
    }
    if (sessions.size + pending >= 32) {
      reject(response, 503, "Local MCP session limit reached");
      return;
    }

    const rpc = evidenceServer(options);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true,
      onsessioninitialized(sessionId) {
        sessions.set(sessionId, session);
        touch(sessionId, session);
      },
      onsessionclosed(sessionId) {
        clearTimeout(session.timer);
        sessions.delete(sessionId);
      },
    });
    const session: Session = { rpc, transport };
    pending++;
    try {
      await rpc.connect(transport);
      await transport.handleRequest(request, response);
    } finally {
      pending--;
      if (!transport.sessionId) await rpc.close();
    }
  }

  const http = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) reject(response, 500, "Unable to serve the MCP request");
      else response.destroy();
    });
  });
  http.listen(port, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Local MCP did not bind a loopback port");
  authorities = [`127.0.0.1:${address.port}`, `localhost:${address.port}`];
  return { http, url: `http://${authorities[0]}/mcp` };
}
