import {
  KeyRing,
  MalibuError,
  isPlainObject,
  verifyReceiptBundle,
} from "../../../packages/ts/src/index.js";
import { getJson, type FetchLike } from "./http.js";

/** Shared runtime configuration for the MCP tools. */
export interface ToolContext {
  baseUrl: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}

/** One MCP tool descriptor (name, description, JSON Schema input). */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface CallToolResult {
  content: ToolTextContent[];
  isError?: boolean;
}

export const TOOL_NAMES = [
  "list_markets",
  "list_offers",
  "get_standing_demand",
  "get_verification",
  "verify_receipt",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** Tool definitions advertised through `tools/list`. */
export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "list_markets",
    description:
      "List public Malibu Exchange model summaries (active models, offer counts, free availability, best all-in price). Calls GET /v1/exchange/markets. Read-only; no API key required.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "list_offers",
    description:
      "List public named live offers for a model: provider quotes, measured TTFT/tps, uptime, caps and capabilities. Calls GET /v1/exchange/offers?model=<model>. Read-only; no API key required.",
    inputSchema: {
      type: "object",
      properties: {
        model: {
          type: "string",
          description: "Model id (for example deepseek-v4.1-flash-1214).",
        },
      },
      required: ["model"],
      additionalProperties: false,
    },
  },
  {
    name: "get_standing_demand",
    description:
      "Return the standing programmatic buy-order demand announced by the operator (active targets, ceilings, mix, daily budget). Calls GET /v1/exchange/standing-demand. Read-only; no API key required.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_verification",
    description:
      "Get the latest sanitized verification receipt summary for a public offer (L1 fingerprint/logprobs, L2 leak verdict, L3 benchmark, L4 verified/stripped, cache maturity, overall verdict). Calls GET /v1/exchange/offers/{offer_id}/verification. Read-only; no API key required.",
    inputSchema: {
      type: "object",
      properties: {
        offer_id: {
          type: "string",
          description: "Public offer id (for example acme-gpu:example-model-v1-free).",
        },
      },
      required: ["offer_id"],
      additionalProperties: false,
    },
  },
  {
    name: "verify_receipt",
    description:
      "Verify a Malibu Exchange receipt bundle (core_env, buyer_env, provider_env) offline per spec/receipt-verification.md: strict base64url, canonical JCS, Ed25519 signatures, key validity windows, core_sha256 binding, split/display arithmetic and role isolation. Uses a caller-supplied key ring (keys_json) or, if omitted, fetches GET /v1/exchange/.well-known/keys.json. Read-only; no API key required.",
    inputSchema: {
      type: "object",
      properties: {
        bundle_json: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description:
            "Receipt bundle JSON (string or object) with core_env, buyer_env and provider_env detached envelopes.",
        },
        keys_json: {
          anyOf: [{ type: "string" }, { type: "object" }],
          description:
            'Optional key ring document ({"keys":[...]} or bare array of key entries). When omitted, the live key ring is fetched from GET /v1/exchange/.well-known/keys.json.',
        },
        ref_time_ms: {
          type: "integer",
          minimum: 0,
          description:
            "Reference time in Unix milliseconds for key validity windows (defaults to the current time).",
        },
      },
      required: ["bundle_json"],
      additionalProperties: false,
    },
  },
];

function requireString(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MalibuError("invalid_payload", `${name} must be a non-empty string`);
  }
  return value.trim();
}

function parseJsonInput(value: unknown, name: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new MalibuError("json", `${name} is not valid JSON: ${(error as Error).message}`);
  }
}

async function listMarkets(ctx: ToolContext): Promise<unknown> {
  const data = await getJson(ctx.baseUrl, "/v1/exchange/markets", ctx.fetchImpl);
  if (!Array.isArray(data)) {
    throw new Error("unexpected /v1/exchange/markets response: expected a JSON array");
  }
  return data;
}

async function listOffers(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const model = requireString(args, "model");
  const query = new URLSearchParams({ model }).toString();
  const data = await getJson(ctx.baseUrl, `/v1/exchange/offers?${query}`, ctx.fetchImpl);
  if (!Array.isArray(data)) {
    throw new Error("unexpected /v1/exchange/offers response: expected a JSON array");
  }
  return data;
}

async function getStandingDemand(ctx: ToolContext): Promise<unknown> {
  const data = await getJson(ctx.baseUrl, "/v1/exchange/standing-demand", ctx.fetchImpl);
  if (!isPlainObject(data)) {
    throw new Error("unexpected /v1/exchange/standing-demand response: expected a JSON object");
  }
  return data;
}

async function getVerification(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const offerId = requireString(args, "offer_id");
  const data = await getJson(
    ctx.baseUrl,
    `/v1/exchange/offers/${encodeURIComponent(offerId)}/verification`,
    ctx.fetchImpl,
  );
  if (!isPlainObject(data)) {
    throw new Error("unexpected offer verification response: expected a JSON object");
  }
  return data;
}

async function verifyReceipt(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  if (!("bundle_json" in args) || args["bundle_json"] === undefined || args["bundle_json"] === null) {
    throw new MalibuError("invalid_payload", "bundle_json is required");
  }
  const bundle = parseJsonInput(args["bundle_json"], "bundle_json");
  if (!isPlainObject(bundle)) {
    throw new MalibuError("invalid_payload", "bundle_json must be a JSON object");
  }

  let ring: KeyRing;
  const keysInput = args["keys_json"];
  if (keysInput !== undefined && keysInput !== null) {
    ring = KeyRing.fromJson(parseJsonInput(keysInput, "keys_json"));
  } else {
    const document = await getJson(
      ctx.baseUrl,
      "/v1/exchange/.well-known/keys.json",
      ctx.fetchImpl,
    );
    ring = KeyRing.fromJson(document);
  }

  let refTimeMs = ctx.now ? ctx.now() : Date.now();
  const refInput = args["ref_time_ms"];
  if (refInput !== undefined && refInput !== null) {
    if (typeof refInput !== "number" || !Number.isSafeInteger(refInput) || refInput < 0) {
      throw new MalibuError("invalid_payload", "ref_time_ms must be a non-negative safe integer");
    }
    refTimeMs = refInput;
  }

  const verified = verifyReceiptBundle(ring, bundle, refTimeMs);
  return {
    valid: true,
    core_sha256: verified.coreSha256,
    core: verified.core,
    buyer: verified.buyer,
    provider: verified.provider,
  };
}

async function runTool(
  name: ToolName,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<unknown> {
  switch (name) {
    case "list_markets":
      return listMarkets(ctx);
    case "list_offers":
      return listOffers(ctx, args);
    case "get_standing_demand":
      return getStandingDemand(ctx);
    case "get_verification":
      return getVerification(ctx, args);
    case "verify_receipt":
      return verifyReceipt(ctx, args);
    default: {
      const exhaustive: never = name;
      throw new Error(`unhandled tool: ${String(exhaustive)}`);
    }
  }
}

function errorText(name: ToolName, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (name === "verify_receipt") {
    const code =
      error instanceof MalibuError
        ? error.code
        : typeof (error as { code?: unknown } | null)?.code === "string"
          ? ((error as { code: string }).code)
          : "error";
    return JSON.stringify({ valid: false, code, error: message }, null, 2);
  }
  return message;
}

/** Execute one advertised tool and wrap the outcome as an MCP `CallToolResult`. */
export async function callTool(
  name: string,
  rawArgs: unknown,
  ctx: ToolContext,
): Promise<CallToolResult> {
  const known = (TOOL_NAMES as readonly string[]).includes(name);
  if (!known) {
    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }
  const toolName = name as ToolName;
  if (rawArgs !== undefined && rawArgs !== null && !isPlainObject(rawArgs)) {
    return {
      content: [
        {
          type: "text",
          text: errorText(toolName, new MalibuError("invalid_payload", "arguments must be a JSON object")),
        },
      ],
      isError: true,
    };
  }
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  try {
    const data = await runTool(toolName, args, ctx);
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  } catch (error) {
    return {
      content: [{ type: "text", text: errorText(toolName, error) }],
      isError: true,
    };
  }
}
