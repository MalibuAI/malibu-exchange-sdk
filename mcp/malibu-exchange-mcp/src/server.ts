import { isPlainObject } from "../../../packages/ts/src/index.js";
import { TOOLS, callTool, type ToolContext } from "./tools.js";

export const SERVER_NAME = "malibu-exchange-mcp";
export const SERVER_VERSION = "0.1.0";
export const LATEST_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  LATEST_PROTOCOL_VERSION,
  "2025-03-26",
  "2024-11-05",
] as const;

type JsonRpcId = string | number | null;

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

interface JsonRpcResultResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

type JsonRpcResponse = JsonRpcErrorResponse | JsonRpcResultResponse;

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  const error: { code: number; message: string; data?: unknown } = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function rpcResult(id: JsonRpcId, result: unknown): JsonRpcResultResponse {
  return { jsonrpc: "2.0", id, result };
}

function initializeResult(params: unknown): unknown {
  const requested =
    isPlainObject(params) && typeof params["protocolVersion"] === "string"
      ? params["protocolVersion"]
      : undefined;
  const protocolVersion =
    requested !== undefined &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
  return {
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions:
      "Read-only public tools for Malibu Exchange: live markets, offers, standing demand, verification receipts, and offline Ed25519 receipt verification. No API keys or wallet keys are required.",
  };
}

/** Create a JSON-RPC handler for one MCP server instance. */
export function createServer(ctx: ToolContext): {
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
} {
  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message)) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const hasId = Object.hasOwn(message, "id");
    const rawId = message["id"];
    if (
      hasId &&
      rawId !== null &&
      typeof rawId !== "string" &&
      typeof rawId !== "number"
    ) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;
    const method = message["method"];
    if (typeof method !== "string") {
      return hasId ? rpcError(id, -32600, "Invalid Request") : null;
    }
    // Notifications (no id) never receive a response in JSON-RPC 2.0.
    if (!hasId) {
      return null;
    }
    const params = message["params"];
    try {
      switch (method) {
        case "initialize":
          return rpcResult(id, initializeResult(params));
        case "ping":
          return rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, { tools: TOOLS });
        case "tools/call": {
          if (!isPlainObject(params)) {
            return rpcError(id, -32602, "Invalid params: params must be an object");
          }
          const name = params["name"];
          if (typeof name !== "string" || name.length === 0) {
            return rpcError(id, -32602, "Invalid params: tool name is required");
          }
          if (!TOOLS.some((tool) => tool.name === name)) {
            return rpcError(id, -32602, `Unknown tool: ${name}`);
          }
          const result = await callTool(name, params["arguments"], ctx);
          return rpcResult(id, result);
        }
        default:
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return rpcError(id, -32603, "Internal error", detail);
    }
  }

  return { handleMessage };
}
