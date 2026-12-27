import type { PublicKeyEntry } from "./keys.js";

/** `GET /v1/exchange/.well-known/keys.json` / `/v1/exchange/public-keys` body. */
export interface PublicKeysResponse {
  keys: PublicKeyEntry[];
}

/** One entry of `GET /v1/exchange/markets` (OpenAPI `MarketSummary`). */
export interface MarketSummary {
  model_id: string;
  best_price_micro_usd_per_mtok?: number | null;
  offer_count: number;
  affiliation_group_count?: number | null;
  has_free: boolean;
}

/** Per-session options inside `exchange.session` (OpenAPI `ExchangeRequestOptions`). */
export interface SessionOptions {
  conversation_id?: string;
  free_only?: boolean;
  include_receipt_in_stream?: boolean;
}

/** Top-level `exchange` request object; extra documented options pass through. */
export interface ExchangeOptions {
  session?: SessionOptions;
  [key: string]: unknown;
}

/** One chat message (OpenAI-compatible shape). */
export interface ChatMessage {
  role: string;
  content: string | Array<Record<string, unknown>> | null;
  [key: string]: unknown;
}

/** Request body for `POST /v1/chat/completions`. */
export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  exchange?: ExchangeOptions;
  [key: string]: unknown;
}

export interface ToolFunctionCall {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: string;
  function: ToolFunctionCall;
  [key: string]: unknown;
}

export interface ChatResponseMessage {
  role: string;
  content?: string | Array<Record<string, unknown>> | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCall[] | null;
  [key: string]: unknown;
}

export interface ChatChoice {
  index: number;
  message: ChatResponseMessage;
  finish_reason: string | null;
  [key: string]: unknown;
}

/** Non-streaming `chat/completions` response. */
export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: ChatChoice[];
  usage?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface ChatChunkChoice {
  index: number;
  delta: Record<string, unknown>;
  finish_reason: string | null;
  [key: string]: unknown;
}

/** One `chat/completions` SSE chunk. */
export interface ChatCompletionChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: ChatChunkChoice[];
  usage?: Record<string, unknown> | null;
  [key: string]: unknown;
}

/** One Anthropic-style message. */
export interface AnthropicMessage {
  role: string;
  content: string | Array<Record<string, unknown>>;
  [key: string]: unknown;
}

/** Request body for `POST /v1/messages`. */
export interface MessagesRequest {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  stream?: boolean;
  system?: string | Array<Record<string, unknown>>;
  tools?: unknown[];
  tool_choice?: unknown;
  thinking?: unknown;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  exchange?: ExchangeOptions;
  [key: string]: unknown;
}

export interface AnthropicContentBlock {
  type: string;
  [key: string]: unknown;
}

/** Non-streaming `POST /v1/messages` response. */
export interface AnthropicMessagesResponse {
  id: string;
  type: string;
  role: string;
  model?: string;
  content: AnthropicContentBlock[];
  stop_reason?: string | null;
  stop_sequence?: string | null;
  usage: Record<string, unknown>;
  [key: string]: unknown;
}

/** One parsed SSE event from `POST /v1/messages` streaming. */
export interface AnthropicStreamEvent {
  event?: string;
  data: unknown;
}
