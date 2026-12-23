import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { visibility } from "../identity";
import type { Env, Principal } from "../platform";
import { runEvents } from "./events";

// One request of an agent about events, as mcp.ts serves it.
export function eventsRequest(
  env: Env,
  agent: Principal,
  method: string,
  params: { name: string; [key: string]: unknown },
  { offersWebhooks = false, signal }: { offersWebhooks?: boolean; signal?: AbortSignal } = {},
) {
  const handler = createMcpHandler(
    async () => {
      const session = { env, agent, call: null as never, visible: await visibility(env, agent) };
      const disconnect = () => void handler.close();
      const { events, guard } = runEvents(session, { offersWebhooks, disconnect });
      const server = new McpServer({ name: "terroir", version: "1" }, { extensions: [events] });
      guard(server);
      return server;
    },
    { legacy: "reject", maxSubscriptions: 0 },
  );
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "Helper", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    "mcp-name": params.name,
  };
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } });
  return handler.fetch(
    new Request("https://terroir.test/mcp", { method: "POST", signal, headers, body }),
  );
}
