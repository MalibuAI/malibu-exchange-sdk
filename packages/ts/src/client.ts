import { ApiError, MalibuError } from "./errors.js";
import { isPlainObject } from "./jcs.js";
import { KeyRing, type PublicKeyEntry } from "./keys.js";
import { SseDecoder, type SseEvent } from "./sse.js";
import type {
  AnthropicMessagesResponse,
  AnthropicStreamEvent,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  MarketSummary,
  MessagesRequest,
} from "./types.js";

/** Production base URL of Malibu Exchange. */
export const DEFAULT_BASE_URL = "https://exchange.malibu.tech";
/** Default `anthropic-version` header sent to `POST /v1/messages`. */
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

/** Minimal fetch response shape needed by the client (works with Node's fetch or any wrapper). */
export interface FetchLikeResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body: AsyncIterable<Uint8Array | string> | null;
}

/** Minimal fetch function type accepted by `ClientOptions.fetch`. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<FetchLikeResponse>;

/** Per-request headers and options. Unset fields are omitted from the request. */
export interface RequestOptions {
  /** `X-CE-Pin-Offer`: pin the request to one offer id. */
  pinOffer?: string;
  /** `X-CE-Free-Only`: only $0 promo offers may serve the request. */
  freeOnly?: boolean;
  /** `X-CE-Tag`: request tag (max 64 chars). */
  tag?: string;
  /** `Idempotency-Key`: idempotency key. */
  idempotencyKey?: string;
  /** `X-PAYMENT`: stateless x402 payment payload. */
  payment?: string;
  /** `X-CE-Explain: true` when set to `true`. */
  explain?: boolean;
  /** `anthropic-version` header for `/v1/messages` (defaults to `2023-06-01`). */
  anthropicVersion?: string;
  /** `anthropic-beta` header for `/v1/messages`. */
  anthropicBeta?: string;
}

/** Options for constructing a client. */
export interface ClientOptions {
  /** Buyer API key; sent as `Authorization: Bearer <key>`. */
  apiKey?: string;
  /** API root; defaults to `https://exchange.malibu.tech`. */
  baseUrl?: string;
  /** Default request options applied to every call. */
  defaultOptions?: RequestOptions;
  /** Override the fetch implementation (defaults to global `fetch`). */
  fetch?: FetchLike;
}

/** Response headers exposed by the exchange on inference calls. */
export interface ResponseMeta {
  jobId?: string;
  buyerLimitNanos?: string;
  effectiveMaxTokens?: string;
  remainingBalanceNanos?: string;
  ignoredFields: string[];
}

function headerValue(headers: FetchLikeResponse["headers"], name: string): string | undefined {
  const value = headers.get(name);
  return value === null ? undefined : value;
}

function responseMeta(headers: FetchLikeResponse["headers"]): ResponseMeta {
  const meta: ResponseMeta = { ignoredFields: [] };
  const jobId = headerValue(headers, "x-ce-job-id");
  if (jobId !== undefined) meta.jobId = jobId;
  const buyerLimit = headerValue(headers, "x-ce-buyer-limit-nanos");
  if (buyerLimit !== undefined) meta.buyerLimitNanos = buyerLimit;
  const effectiveMax = headerValue(headers, "x-ce-effective-max-tokens");
  if (effectiveMax !== undefined) meta.effectiveMaxTokens = effectiveMax;
  const remaining = headerValue(headers, "x-ce-remaining-balance-nanos");
  if (remaining !== undefined) meta.remainingBalanceNanos = remaining;
  const ignored = headerValue(headers, "x-ce-ignored-fields");
  if (ignored !== undefined) {
    meta.ignoredFields = ignored
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return meta;
}

function mergeOptions(base: RequestOptions, call: RequestOptions): RequestOptions {
  const merged: RequestOptions = {};
  const pinOffer = call.pinOffer ?? base.pinOffer;
  if (pinOffer !== undefined) merged.pinOffer = pinOffer;
  const freeOnly = call.freeOnly ?? base.freeOnly;
  if (freeOnly !== undefined) merged.freeOnly = freeOnly;
  const tag = call.tag ?? base.tag;
  if (tag !== undefined) merged.tag = tag;
  const idempotencyKey = call.idempotencyKey ?? base.idempotencyKey;
  if (idempotencyKey !== undefined) merged.idempotencyKey = idempotencyKey;
  const payment = call.payment ?? base.payment;
  if (payment !== undefined) merged.payment = payment;
  const explain = call.explain ?? base.explain;
  if (explain !== undefined) merged.explain = explain;
  const anthropicVersion = call.anthropicVersion ?? base.anthropicVersion;
  if (anthropicVersion !== undefined) merged.anthropicVersion = anthropicVersion;
  const anthropicBeta = call.anthropicBeta ?? base.anthropicBeta;
  if (anthropicBeta !== undefined) merged.anthropicBeta = anthropicBeta;
  return merged;
}

function buildHeaders(
  apiKey: string | undefined,
  options: RequestOptions,
  anthropic: boolean,
  accept: string,
  hasBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  if (apiKey !== undefined) {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  if (options.pinOffer !== undefined) {
    headers["X-CE-Pin-Offer"] = options.pinOffer;
  }
  if (options.freeOnly !== undefined) {
    headers["X-CE-Free-Only"] = options.freeOnly ? "true" : "false";
  }
  if (options.tag !== undefined) {
    headers["X-CE-Tag"] = options.tag;
  }
  if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  if (options.payment !== undefined) {
    headers["X-PAYMENT"] = options.payment;
  }
  if (options.explain === true) {
    headers["X-CE-Explain"] = "true";
  }
  if (anthropic) {
    headers["anthropic-version"] = options.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION;
    if (options.anthropicBeta !== undefined) {
      headers["anthropic-beta"] = options.anthropicBeta;
    }
  }
  return headers;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function buildApiError(response: FetchLikeResponse): Promise<ApiError> {
  const status = response.status;
  let body = "";
  try {
    body = await response.text();
  } catch {
    // Keep an empty body when the error response could not be read.
  }

  let apiCode: string | undefined;
  let message = body.trim().length > 0 ? body : `HTTP ${status}`;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isPlainObject(parsed) && isPlainObject(parsed["error"])) {
      const errorObj = parsed["error"];
      const code = errorObj["code"];
      const errorText = errorObj["message"];
      if (typeof code === "string") {
        apiCode = code;
      }
      if (typeof errorText === "string" && errorText.length > 0) {
        message = errorText;
      }
    }
  } catch {
    // Body is not JSON; fall back to the raw text above.
  }
  return new ApiError(status, message, { apiCode, body });
}

type FetchInit = { method: string; headers: Record<string, string>; body?: string };

/** Typed client for the Malibu Exchange HTTP API. */
export class MalibuClient {
  private readonly baseUrl: string;
  private readonly authKey: string | undefined;
  private readonly defaultOptions: RequestOptions;
  private readonly fetchImpl: FetchLike;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.authKey = options.apiKey;
    this.defaultOptions = options.defaultOptions ?? {};
    const fetchImpl =
      options.fetch ??
      (typeof globalThis.fetch === "function"
        ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike)
        : undefined);
    if (fetchImpl === undefined) {
      throw new MalibuError("http", "global fetch is not available; Node.js 20+ is required");
    }
    this.fetchImpl = fetchImpl;
  }

  /** Unauthenticated client (enough for markets and key endpoints). */
  static anonymous(options: Omit<ClientOptions, "apiKey"> = {}): MalibuClient {
    return new MalibuClient(options);
  }

  /** Base URL this client talks to. */
  baseUrlValue(): string {
    return this.baseUrl;
  }

  private async sendRaw(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    options: RequestOptions | undefined,
    anthropic: boolean,
    accept: string,
  ): Promise<FetchLikeResponse> {
    const merged = options === undefined ? this.defaultOptions : mergeOptions(this.defaultOptions, options);
    const headers = buildHeaders(this.authKey, merged, anthropic, accept, body !== undefined);
    const init: FetchInit = { method, headers };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (error) {
      throw new MalibuError("http", `request failed: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async sendOk(
    method: "GET" | "POST",
    path: string,
    body: unknown,
    options: RequestOptions | undefined,
    anthropic: boolean,
    accept: string,
  ): Promise<FetchLikeResponse> {
    const response = await this.sendRaw(method, path, body, options, anthropic, accept);
    if (!response.ok) {
      throw await buildApiError(response);
    }
    return response;
  }

  private async decodeJson(response: FetchLikeResponse, what: string): Promise<unknown> {
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw new MalibuError("http", `failed to read ${what} response: ${errorMessage(error)}`, {
        cause: error,
      });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw new MalibuError("http", `failed to decode ${what} response JSON: ${errorMessage(error)}`, {
        cause: error,
      });
    }
  }

  private async decodeObject<T>(response: FetchLikeResponse, what: string): Promise<T> {
    const body = await this.decodeJson(response, what);
    if (!isPlainObject(body)) {
      throw new MalibuError("http", `${what} response must be a JSON object`);
    }
    return body as unknown as T;
  }

  private decodeKeys(body: unknown): PublicKeyEntry[] {
    if (!isPlainObject(body) || !Array.isArray(body["keys"])) {
      throw new MalibuError("http", 'expected a {"keys": [...]} key document');
    }
    return [...new KeyRing(body["keys"] as PublicKeyEntry[]).entries()];
  }

  /**
   * `GET /v1/exchange/public-keys`: live public verification keys.
   *
   * Falls back to [`wellKnownKeys`](#wellknownkeys) when that path answers
   * 404 (production serves the key ring at the spec-documented
   * `.well-known/keys.json`).
   */
  async publicKeys(): Promise<PublicKeyEntry[]> {
    const response = await this.sendRaw(
      "GET",
      "/v1/exchange/public-keys",
      undefined,
      undefined,
      false,
      "application/json",
    );
    if (response.status === 404) {
      return this.wellKnownKeys();
    }
    if (!response.ok) {
      throw await buildApiError(response);
    }
    return this.decodeKeys(await this.decodeJson(response, "public-keys"));
  }

  /** `GET /v1/exchange/.well-known/keys.json`: active and historical keys. */
  async wellKnownKeys(): Promise<PublicKeyEntry[]> {
    const response = await this.sendOk(
      "GET",
      "/v1/exchange/.well-known/keys.json",
      undefined,
      undefined,
      false,
      "application/json",
    );
    return this.decodeKeys(await this.decodeJson(response, "well-known keys"));
  }

  /** Fetch the live key document and return a [`KeyRing`]. */
  async keyRing(): Promise<KeyRing> {
    return new KeyRing(await this.publicKeys());
  }

  /** `GET /v1/exchange/markets`: public model summaries. */
  async markets(): Promise<MarketSummary[]> {
    const response = await this.sendOk(
      "GET",
      "/v1/exchange/markets",
      undefined,
      undefined,
      false,
      "application/json",
    );
    const body = await this.decodeJson(response, "markets");
    if (!Array.isArray(body)) {
      throw new MalibuError("http", "markets response must be a JSON array");
    }
    return body as MarketSummary[];
  }

  /** `POST /v1/chat/completions` (non-streaming). */
  async chatCompletion(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<ChatCompletionResponse> {
    return (await this.chatCompletionWithMeta(request, options)).body;
  }

  /** `POST /v1/chat/completions` (non-streaming), also returning `X-CE-*` metadata. */
  async chatCompletionWithMeta(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; body: ChatCompletionResponse }> {
    const response = await this.sendOk(
      "POST",
      "/v1/chat/completions",
      request,
      options,
      false,
      "application/json",
    );
    const meta = responseMeta(response.headers);
    const body = await this.decodeObject<ChatCompletionResponse>(response, "chat completion");
    return { meta, body };
  }

  /**
   * `POST /v1/chat/completions` with `stream: true`.
   *
   * Resolves once the HTTP response is accepted; iterate `events` to consume
   * parsed SSE chunks until `[DONE]` or EOF.
   */
  async chatCompletionStream(
    request: ChatCompletionRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; events: AsyncGenerator<ChatCompletionChunk> }> {
    const streaming: ChatCompletionRequest = { ...request, stream: true };
    const response = await this.sendOk(
      "POST",
      "/v1/chat/completions",
      streaming,
      options,
      false,
      "text/event-stream",
    );
    const meta = responseMeta(response.headers);
    return { meta, events: this.parseChatStream(response) };
  }

  /** `POST /v1/messages` (Anthropic-compatible, non-streaming). */
  async messages(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<AnthropicMessagesResponse> {
    return (await this.messagesWithMeta(request, options)).body;
  }

  /** `POST /v1/messages` (non-streaming), also returning `X-CE-*` metadata. */
  async messagesWithMeta(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; body: AnthropicMessagesResponse }> {
    const response = await this.sendOk(
      "POST",
      "/v1/messages",
      request,
      options,
      true,
      "application/json",
    );
    const meta = responseMeta(response.headers);
    const body = await this.decodeObject<AnthropicMessagesResponse>(response, "messages");
    return { meta, body };
  }

  /**
   * `POST /v1/messages` with `stream: true`.
   *
   * Yields each SSE event with its parsed JSON `data` (or the raw string when
   * the data is not JSON).
   */
  async messagesStream(
    request: MessagesRequest,
    options?: RequestOptions,
  ): Promise<{ meta: ResponseMeta; events: AsyncGenerator<AnthropicStreamEvent> }> {
    const streaming: MessagesRequest = { ...request, stream: true };
    const response = await this.sendOk(
      "POST",
      "/v1/messages",
      streaming,
      options,
      true,
      "text/event-stream",
    );
    const meta = responseMeta(response.headers);
    return { meta, events: this.parseMessagesStream(response) };
  }

  private async *iterateEvents(response: FetchLikeResponse): AsyncGenerator<SseEvent> {
    const body = response.body;
    if (body === null) {
      throw new MalibuError("http", "streaming response has no body");
    }
    const decoder = new TextDecoder("utf-8");
    const sse = new SseDecoder();
    for await (const chunk of body) {
      const text =
        typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      for (const event of sse.push(text)) {
        yield event;
      }
    }
    for (const event of sse.push(decoder.decode())) {
      yield event;
    }
    for (const event of sse.finish()) {
      yield event;
    }
  }

  private async *parseChatStream(
    response: FetchLikeResponse,
  ): AsyncGenerator<ChatCompletionChunk> {
    for await (const event of this.iterateEvents(response)) {
      const data = event.data.trim();
      if (data === "[DONE]") {
        return;
      }
      if (data.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch (error) {
        throw new MalibuError("json", `invalid SSE chunk JSON: ${errorMessage(error)}`);
      }
      if (!isPlainObject(parsed)) {
        throw new MalibuError("json", "SSE chat chunk must be a JSON object");
      }
      yield parsed as unknown as ChatCompletionChunk;
    }
  }

  private async *parseMessagesStream(
    response: FetchLikeResponse,
  ): AsyncGenerator<AnthropicStreamEvent> {
    for await (const event of this.iterateEvents(response)) {
      const data = event.data.trim();
      if (data === "[DONE]") {
        return;
      }
      if (data.length === 0) {
        continue;
      }
      let parsed: unknown = data;
      try {
        parsed = JSON.parse(data) as unknown;
      } catch {
        // Keep raw text when the event data is not JSON.
      }
      const out: AnthropicStreamEvent = { data: parsed };
      if (event.event !== undefined) {
        out.event = event.event;
      }
      yield out;
    }
  }
}
