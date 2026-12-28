/** Minimal read-only JSON HTTP helper used by the MCP tools. */

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<FetchResponseLike>;

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, message: string, body: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

function apiMessage(body: string): string {
  try {
    const value: unknown = JSON.parse(body);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const error = (value as Record<string, unknown>)["error"];
      if (error !== null && typeof error === "object" && !Array.isArray(error)) {
        const message = (error as Record<string, unknown>)["message"];
        if (typeof message === "string" && message.length > 0) return message;
      }
      if (typeof error === "string" && error.length > 0) return error;
      const message = (value as Record<string, unknown>)["message"];
      if (typeof message === "string" && message.length > 0) return message;
    }
  } catch {
    // Non-JSON error body; fall through to the raw body.
  }
  const trimmed = body.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 400) : "(empty body)";
}

/** GET a JSON document from `${baseUrl}${path}` without any credentials. */
export async function getJson(
  baseUrl: string,
  path: string,
  fetchImpl?: FetchLike,
): Promise<unknown> {
  const impl = fetchImpl ??
    (typeof globalThis.fetch === "function"
      ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike)
      : undefined);
  if (impl === undefined) {
    throw new Error("fetch is not available; Node.js 20+ is required");
  }
  const base = baseUrl.replace(/\/+$/, "");
  const url = `${base}${path}`;
  const response = await impl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(
      response.status,
      `GET ${path} failed with HTTP ${response.status}: ${apiMessage(text)}`,
      text,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`GET ${path} returned invalid JSON: ${(error as Error).message}`);
  }
}
