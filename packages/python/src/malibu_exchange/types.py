"""Wire types for the public API and the inference endpoints."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, TypedDict


class PublicKeysResponse(TypedDict):
    keys: list[dict[str, Any]]


class MarketSummaryRequired(TypedDict):
    model_id: str
    offer_count: int
    has_free: bool


class MarketSummary(MarketSummaryRequired, total=False):
    """One entry of ``GET /v1/exchange/markets`` (OpenAPI ``MarketSummary``)."""

    best_price_micro_usd_per_mtok: int | None
    affiliation_group_count: int | None


class SessionOptions(TypedDict, total=False):
    conversation_id: str
    free_only: bool
    include_receipt_in_stream: bool


class ExchangeOptions(TypedDict, total=False):
    session: SessionOptions


class ChatMessage(TypedDict):
    role: str
    content: Any


class ChatCompletionRequestRequired(TypedDict):
    model: str
    messages: list[ChatMessage]


class ChatCompletionRequest(ChatCompletionRequestRequired, total=False):
    """Request body for ``POST /v1/chat/completions``."""

    stream: bool
    max_tokens: int
    max_completion_tokens: int
    exchange: ExchangeOptions
    tools: list[dict[str, Any]]
    tool_choice: Any
    response_format: dict[str, Any]
    reasoning_effort: str
    temperature: float
    top_p: float


class ToolFunctionCall(TypedDict):
    name: str
    arguments: str


class ToolCall(TypedDict):
    id: str
    type: str
    function: ToolFunctionCall


class ChatResponseMessage(TypedDict, total=False):
    role: str
    content: Any
    reasoning_content: str | None
    tool_calls: list[ToolCall] | None


class ChatChoice(TypedDict):
    index: int
    message: ChatResponseMessage
    finish_reason: str | None


class ChatCompletionResponseRequired(TypedDict):
    id: str
    object: str
    created: int
    model: str
    choices: list[ChatChoice]


class ChatCompletionResponse(ChatCompletionResponseRequired, total=False):
    usage: dict[str, Any] | None


class ChatChunkChoice(TypedDict):
    index: int
    delta: dict[str, Any]
    finish_reason: str | None


class ChatCompletionChunkRequired(TypedDict):
    id: str
    object: str
    created: int
    model: str
    choices: list[ChatChunkChoice]


class ChatCompletionChunk(ChatCompletionChunkRequired, total=False):
    usage: dict[str, Any] | None


class AnthropicMessage(TypedDict):
    role: str
    content: Any


class MessagesRequestRequired(TypedDict):
    model: str
    max_tokens: int
    messages: list[AnthropicMessage]


class MessagesRequest(MessagesRequestRequired, total=False):
    """Request body for ``POST /v1/messages``."""

    stream: bool
    system: Any
    tools: list[dict[str, Any]]
    tool_choice: Any
    thinking: Any
    temperature: float
    top_p: float
    top_k: int
    stop_sequences: list[str]
    exchange: ExchangeOptions


class AnthropicContentBlock(TypedDict, total=False):
    type: str
    text: str
    id: str
    name: str
    input: dict[str, Any]


class AnthropicMessagesResponseRequired(TypedDict):
    id: str
    type: str
    role: str
    content: list[AnthropicContentBlock]
    usage: dict[str, Any]


class AnthropicMessagesResponse(AnthropicMessagesResponseRequired, total=False):
    model: str
    stop_reason: str | None
    stop_sequence: str | None


@dataclass
class RequestOptions:
    """Per-request headers and options; ``None`` fields fall back to client defaults."""

    pin_offer: str | None = None
    free_only: bool | None = None
    tag: str | None = None
    idempotency_key: str | None = None
    payment: str | None = None
    explain: bool | None = None
    anthropic_version: str | None = None
    anthropic_beta: str | None = None


@dataclass
class ResponseMeta:
    """``X-CE-*`` response headers exposed on inference calls."""

    job_id: str | None = None
    buyer_limit_nanos: str | None = None
    effective_max_tokens: str | None = None
    remaining_balance_nanos: str | None = None
    ignored_fields: list[str] = field(default_factory=list)


@dataclass
class AnthropicStreamEvent:
    """One parsed SSE event from ``POST /v1/messages`` streaming."""

    event: str | None
    data: Any


__all__ = [
    "AnthropicContentBlock",
    "AnthropicMessage",
    "AnthropicMessagesResponse",
    "AnthropicStreamEvent",
    "ChatChoice",
    "ChatChunkChoice",
    "ChatCompletionChunk",
    "ChatCompletionRequest",
    "ChatCompletionResponse",
    "ChatMessage",
    "ChatResponseMessage",
    "ExchangeOptions",
    "MarketSummary",
    "MessagesRequest",
    "PublicKeysResponse",
    "RequestOptions",
    "ResponseMeta",
    "SessionOptions",
    "ToolCall",
    "ToolFunctionCall",
]
